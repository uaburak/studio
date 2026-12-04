import Foundation
import Synchronization
import Testing
@testable import StudioKit

// Stage 7 of the Mac-first plan: the owner's phone tries the paired Mac first, the cloud only
// when the Mac does not answer; a customer stays on the cloud.

private let token = "sus_" + String(repeating: "c", count: 43)

private func account(_ role: UserRole, host: String = "cloud.studio.test") -> AccountSession {
    AccountSession(token: token, serverURL: URL(string: "https://\(host)")!, userId: "u-\(role.rawValue)", email: "a@b.com",
                   name: "Deniz", role: role, expiresAt: Date().addingTimeInterval(86_400),
                   access: .fallback(role: role, brands: [AccessBrand(id: "b1", name: "Gituar")]))
}

private func pairing(lan: String = "192.168.1.20", tunnel: URL? = URL(string: "https://studio.ornek.net")) -> DeviceCredential {
    DeviceCredential(
        token: "sdt_x", deviceId: "d1", serverURL: URL(string: "http://\(lan):8791")!, serverName: "Mac", macId: "mac-1",
        routes: MacRoutes(macName: "Deniz'in Mac'i", macId: "mac-1", lanAddresses: [lan], lanPort: 8791, tunnelUrl: tunnel))
}

/// The probes a connector made, in order, with their limits.
private final class ProbeLog: @unchecked Sendable {
    private let lock = NSLock()
    private var entries: [(URL, Duration)] = []
    func add(_ url: URL, _ timeout: Duration) { lock.withLock { entries.append((url, timeout)) } }
    var urls: [URL] { lock.withLock { entries.map(\.0) } }
    var timeouts: [String: Duration] { lock.withLock { Dictionary(entries.map { ($0.0.host() ?? "", $0.1) }, uniquingKeysWith: { a, _ in a }) } }
    var count: Int { lock.withLock { entries.count } }
}

/// A connector with the ordered limits whose probe answers only for `answering` hosts.
private func connector(_ log: ProbeLog, answering: @escaping @Sendable (String) -> Bool) -> MacConnector {
    var made = StudioPathFinder.orderedConnector
    made.probe = { url, timeout in
        log.add(url, timeout)
        return answering(url.host() ?? "") ? .reachable(instance: "mac-1") : .unreachable
    }
    made.sleep = { _ in try await Task.sleep(for: .milliseconds(1)) }
    return made
}

@Suite("Mac first, then the cloud (stage 7)")
struct StudioPathTests {
    // MARK: Plan

    @Test func onlyTheOwnerWithAPairingTriesTheMacFirst() {
        #expect(StudioPathPlan.make(account: account(.owner), hasPairing: true) == .macThenCloud)
        #expect(StudioPathPlan.make(account: account(.owner), hasPairing: false) == .cloudOnly)
        // A customer is cloud only, whatever the phone keeps; an Admin too (the pairing is the owner's).
        #expect(StudioPathPlan.make(account: account(.client), hasPairing: true) == .cloudOnly)
        #expect(StudioPathPlan.make(account: account(.member), hasPairing: true) == .cloudOnly)
        #expect(StudioPathPlan.make(account: nil, hasPairing: true) == .macOnly)
        #expect(StudioPathPlan.make(account: nil, hasPairing: false) == StudioPathPlan.none)

        #expect(StudioPathPlan.macThenCloud.firstMode == .mac)
        #expect(StudioPathPlan.macThenCloud.mode(active: nil) == .mac)
        #expect(StudioPathPlan.macThenCloud.mode(active: .cloud) == .cloud)
        #expect(StudioPathPlan.cloudOnly.mode(active: .mac) == .cloud, "a customer never switches to a Mac")
        #expect(StudioPathPlan.macOnly.mode(active: .cloud) == .mac)
    }

    // MARK: Order and limits

    @Test func lanWithinTwoSecondsTunnelWithinSixThenTheCloud() async {
        #expect(StudioPathFinder.orderedConnector.localTimeout == .seconds(2))
        #expect(StudioPathFinder.orderedConnector.remoteTimeout == .seconds(6))

        let credential = pairing()
        let candidates = MacRoutePlanner.candidates(lastKnown: credential.serverURL, routes: credential.routes)
        // Nothing answers: every Mac address was tried (LAN before the tunnel), then the cloud.
        let silent = ProbeLog()
        let outcome = await StudioPathFinder(connector: connector(silent) { _ in false })
            .find(plan: .macThenCloud, candidates: candidates, macId: "mac-1")
        #expect(outcome == .cloud)
        #expect(silent.urls.map { $0.host() ?? "" } == ["192.168.1.20", "studio.ornek.net"])
        #expect(silent.timeouts["192.168.1.20"] == .seconds(2))
        #expect(silent.timeouts["studio.ornek.net"] == .seconds(6))

        // Only the tunnel answers: the Mac, over the tunnel ("Uzaktan").
        let away = ProbeLog()
        let remote = await StudioPathFinder(connector: connector(away) { $0 == "studio.ornek.net" })
            .find(plan: .macThenCloud, candidates: candidates, macId: "mac-1")
        guard case .mac(let route) = remote else { Issue.record("expected the tunnel"); return }
        #expect(route.kind == .tunnel && route.isRemote)
        #expect(StudioPathBadge.make(plan: .macThenCloud, mode: .mac, phase: .connected(route)) == .macRemote)

        // Bonjour finds it on the same Wi-Fi: the Mac, locally.
        let home = ProbeLog()
        let local = await StudioPathFinder(connector: connector(home) { $0 == "10.0.0.7" })
            .find(plan: .macThenCloud, candidates: candidates, macId: "mac-1") { [MacRoute(.bonjour, URL(string: "http://10.0.0.7:8791")!)] }
        guard case .mac(let found) = local else { Issue.record("expected Bonjour"); return }
        #expect(found.kind == .bonjour && !found.isRemote)
        #expect(StudioPathBadge.make(plan: .macThenCloud, mode: .mac, phase: .connected(found)) == .macLocal)
    }

    @Test func macOnlyFindsNothingAndTheCloudPlanProbesNothing() async {
        let credential = pairing()
        let candidates = MacRoutePlanner.candidates(lastKnown: credential.serverURL, routes: credential.routes)
        let log = ProbeLog()
        let finder = StudioPathFinder(connector: connector(log) { _ in false })
        #expect(await finder.find(plan: .macOnly, candidates: candidates, macId: nil) == StudioPathOutcome.none)
        let before = log.count
        #expect(await finder.find(plan: .cloudOnly, candidates: candidates, macId: nil) == .cloud)
        #expect(log.count == before, "the cloud-only plan never probes a Mac")
    }

    // MARK: No cloud request when the Mac answers (widget, share sheet, background check)

    @Test func theMacOnTheSameWiFiMeansNoRequestToTheCloud() async throws {
        let cloudHost = uniqueHost()
        let lan = "10.\(Int.random(in: 1...250)).\(Int.random(in: 1...250)).\(Int.random(in: 2...250))"
        // One URL session for both ends: every request is recorded by host.
        let session = StubURLProtocol.session(host: lan) { _, _ in .init(status: 200, body: Data(#"{"items":[],"nextCursor":null}"#.utf8)) }
        _ = StubURLProtocol.session(host: cloudHost) { _, _ in .init(status: 200, body: Data(#"{"items":[],"nextCursor":null}"#.utf8)) }
        let log = ProbeLog()
        let connection = try await StudioReach.connect(
            accountStore: InMemoryAccountSessionStore(account(.owner, host: cloudHost)),
            deviceStore: InMemoryDeviceTokenStore(pairing(lan: lan)),
            connector: connector(log) { $0 == lan }, session: session)
        #expect(connection.mode == .mac)
        #expect(!connection.macOff)
        #expect(connection.client.baseURL.host() == lan)
        // What the widget / share sheet / background check then read goes to the Mac.
        _ = try await connection.client.brands()
        #expect(StubURLProtocol.recorded(host: lan).count == 1)
        #expect(StubURLProtocol.recorded(host: cloudHost).isEmpty, "nothing went to the cloud")
        #expect(!log.urls.contains { $0.host() == cloudHost }, "the cloud is never probed either")
        #expect(!log.urls.contains { $0.host() == "studio.ornek.net" }, "the LAN answered: the tunnel was not needed")
    }

    @Test func aCustomerStaysOnTheCloudEvenWithAPairing() async throws {
        let log = ProbeLog()
        let connection = try await StudioReach.connect(
            accountStore: InMemoryAccountSessionStore(account(.client)),
            deviceStore: InMemoryDeviceTokenStore(pairing()),
            connector: connector(log) { _ in true })
        #expect(connection.mode == .cloud)
        #expect(connection.surface == .client)
        #expect(!connection.macOff)
        #expect(log.count == 0, "no Mac search for a customer")
    }

    // MARK: Cloud → Mac

    @Test func theOwnerOnTheCloudLooksForTheMacAgain() {
        #expect(StudioPathPolicy.shouldLookForMac(plan: .macThenCloud, mode: .cloud, macRefused: false))
        #expect(!StudioPathPolicy.shouldLookForMac(plan: .macThenCloud, mode: .mac, macRefused: false), "already on the Mac")
        #expect(!StudioPathPolicy.shouldLookForMac(plan: .macThenCloud, mode: .cloud, macRefused: true), "the Mac refused this phone")
        #expect(!StudioPathPolicy.shouldLookForMac(plan: .cloudOnly, mode: .cloud, macRefused: false), "customer / Admin / no pairing")
        #expect(StudioPathPolicy.fallsBackToCloud(plan: .macThenCloud, mode: .mac))
        #expect(!StudioPathPolicy.fallsBackToCloud(plan: .macOnly, mode: .mac), "no account: the Mac-only retries")
    }

    // MARK: The line at the top

    @Test func theBadgeSaysHowThePhoneTalksToStudio() {
        let lan = MacRoute(.lan, URL(string: "http://192.168.1.20:8791")!)
        let tunnel = MacRoute(.tunnel, URL(string: "https://studio.ornek.net")!)
        let cloud = MacRoute(.manual, URL(string: "https://cloud.studio.test")!)
        #expect(StudioPathBadge.make(plan: .macThenCloud, mode: .mac, phase: .connected(lan))?.text == "Mac'e bağlı · Aynı Wi-Fi")
        #expect(StudioPathBadge.make(plan: .macThenCloud, mode: .mac, phase: .connected(tunnel))?.text == "Mac'e bağlı · Uzaktan")
        #expect(StudioPathBadge.make(plan: .macThenCloud, mode: .cloud, phase: .connected(cloud))?.text == "Bulut · Mac kapalı")
        #expect(StudioPathBadge.make(plan: .macThenCloud, mode: .mac, phase: .searching) == nil, "nothing while searching")
        #expect(StudioPathBadge.make(plan: .cloudOnly, mode: .cloud, phase: .connected(cloud)) == nil, "a customer sees no Mac line")
        #expect(StudioPathBadge.make(plan: .macOnly, mode: .mac, phase: .connected(lan)) == .macLocal)
    }

    // MARK: "Mac kapalı" surface

    @Test func theMacOffSurfaceProducesNothing() {
        let owner = RoleSurface(access: .fallback(role: .owner))
        #expect(owner.canProduce && owner.productionNote == nil)

        let off = owner.withMacOff(true)
        #expect(off.isOwner && off.isMacOff)
        #expect(!off.canProduce)
        #expect(off.productionNote == "Mac açılınca yapılacak")
        #expect(off.hasAgentChat, "the cloud's Gemini chat stays")
        #expect(off.canReschedule && off.canCancelPublish)
        #expect(off.drawerSections == [.cloudSchedule, .cloudChat], "only the two cloud surfaces")
        #expect(!off.settingsAreas(cloud: true).contains(.ai))

        // A customer's surface does not change.
        let client = RoleSurface(access: .fallback(role: .client, brands: [AccessBrand(id: "b1", name: "G")]))
        let clientOff = client.withMacOff(true)
        #expect(!clientOff.isMacOff)
        #expect(clientOff.drawerSections == client.drawerSections)
        #expect(clientOff.settingsAreas(cloud: true) == client.settingsAreas(cloud: true))
        #expect(!clientOff.canReschedule && !clientOff.canProduce)

        // An Admin's surface does not change either (cloud only, as before).
        let admin = RoleSurface(access: .fallback(role: .member, brands: [AccessBrand(id: "b1", name: "G")]))
        let adminOff = admin.withMacOff(true)
        #expect(admin.isAdmin && !adminOff.isMacOff)
        #expect(adminOff.drawerSections == admin.drawerSections)
        #expect(adminOff.canProduce == admin.canProduce)
    }
}
