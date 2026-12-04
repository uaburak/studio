import Foundation
import StudioKit
import Synchronization
import Testing
import UIKit
@testable import StudioIOS

// Stage 7 of the Mac-first plan on the phone: the owner with a pairing and an account uses the
// Mac first, the cloud when the Mac does not answer, and moves back to the Mac by itself.

private let ownerSession = AccountSession(
    token: "sus_" + String(repeating: "d", count: 43), serverURL: URL(string: "https://cloud.macfirst.test")!, userId: "user-owner",
    email: "sahip@ornek.com", name: "Deniz Kaya", role: .owner, expiresAt: Date().addingTimeInterval(30 * 86_400),
    access: .fallback(role: .owner))

private let macCredential = DeviceCredential(
    token: "sdt_mac", deviceId: "dev-1", serverURL: URL(string: "http://192.168.1.40:8791")!, serverName: "Deniz'in Mac'i", macId: "mac-1",
    routes: MacRoutes(macName: "Deniz'in Mac'i", macId: "mac-1", lanAddresses: ["192.168.1.40"], lanPort: 8791,
                      tunnelUrl: URL(string: "https://studio.ornek.net")))

/// Whether the fake Mac answers, and every probe's host.
private final class FakeMac: @unchecked Sendable {
    private let lock = NSLock()
    private var answering = false
    private var answeringHosts: Set<String>?
    private var probed: [String] = []
    func set(_ on: Bool, only hosts: Set<String>? = nil) { lock.withLock { answering = on; answeringHosts = hosts } }
    func probe(_ url: URL) -> MacConnector.ProbeResult {
        let host = url.host() ?? ""
        return lock.withLock {
            probed.append(host)
            guard answering, answeringHosts.map({ $0.contains(host) }) ?? true else { return .unreachable }
            return .reachable(instance: "mac-1")
        }
    }
    var hosts: [String] { lock.withLock { probed } }
}

@MainActor
private func makeOwnerApp(session: AccountSession? = ownerSession, device: DeviceCredential? = macCredential)
    -> (IOSAppModel, FakeMac) {
    let backend = SampleBackend(data: SampleData(now: .now), uploadDelay: .zero)
    let defaults = UserDefaults(suiteName: "studio.ios.macfirst.\(UUID().uuidString)")!
    let settings = IOSAppSettings(defaults: defaults, tokenStore: InMemoryDeviceTokenStore(device),
                                  accountStore: InMemoryAccountSessionStore(session), useSampleData: false)
    let app = IOSAppModel(settings: settings, conversationService: backend, dataService: backend,
                          notifier: IOSNotifier(delivering: .silent), treatAsRemote: true)
    app.autoRetry = false
    app.keepsServicesOnReconnect = true
    let mac = FakeMac()
    var connector = StudioPathFinder.orderedConnector
    connector.probe = { url, _ in mac.probe(url) }
    connector.sleep = { _ in try await Task.sleep(for: .milliseconds(1)) }
    app.connector = connector
    app.locateOnNetwork = { _, _ in [] }
    app.fetchRoutes = { _ in nil }
    return (app, mac)
}

@MainActor
private func waitUntil(_ condition: () -> Bool) async {
    for _ in 0..<300 where !condition() { try? await Task.sleep(for: .milliseconds(10)) }
}

@Suite("Mac first, then the cloud (iPhone)")
@MainActor
struct IOSMacFirstTests {
    @Test func theMacOnTheSameWiFiIsUsedAndTheCloudIsNot() async {
        let (app, mac) = makeOwnerApp()
        mac.set(true)
        #expect(app.settings.pathPlan == .macThenCloud)
        #expect(app.connectionMode == .mac, "every start tries the Mac first")
        await app.load()
        #expect(!app.isCloud)
        #expect(app.connection == .connected)
        #expect(app.client.baseURL.host() == "192.168.1.40")
        #expect(app.pathBadge?.text == "Mac'e bağlı · Aynı Wi-Fi")
        #expect(app.surface.isOwner && !app.surface.isMacOff && app.surface.canProduce)
        #expect(!mac.hosts.contains("cloud.macfirst.test"))
        #expect(!mac.hosts.contains("studio.ornek.net"), "the LAN answered: the tunnel was not needed")
        // The client the services use is the Mac's: nothing can go to the cloud.
        #expect(app.settings.makeClient().baseURL.host() == "192.168.1.40")
    }

    @Test func theTunnelIsUsedAwayFromHome() async {
        let (app, mac) = makeOwnerApp()
        mac.set(true, only: ["studio.ornek.net"])
        await app.load()
        #expect(!app.isCloud)
        #expect(app.pathBadge?.text == "Mac'e bağlı · Uzaktan")
    }

    @Test func aMacThatIsOffMeansTheCloudQuietlyAndBackToTheMacLater() async {
        let (app, mac) = makeOwnerApp()
        mac.set(false)
        await app.load()
        await waitUntil { app.isCloud && app.connection == .connected }
        #expect(app.isCloud)
        #expect(app.connection == .connected, "no warning: the cloud is connected")
        #expect(app.client.baseURL == ownerSession.serverURL)
        #expect(app.pathBadge?.text == "Bulut · Mac kapalı")
        // "Mac kapalı": the calendar and the cloud chat only; nothing produced, nothing of the
        // cloud's old copy shown.
        #expect(app.surface.isMacOff)
        #expect(!app.surface.canProduce)
        #expect(app.surface.productionNote == "Mac açılınca yapılacak")
        #expect(app.surface.drawerSections == [.cloudSchedule, .cloudChat])
        #expect(app.surface.hasAgentChat)
        #expect(app.macGate == .offline(cloud: true, refused: false))
        #expect(app.brands.isEmpty && app.conversations.isEmpty)
        #expect(app.posts.permissions.contains(.schedule))
        #expect(!app.posts.permissions.contains(.create))
        #expect(mac.hosts.contains("192.168.1.40") && mac.hosts.contains("studio.ornek.net"), "LAN and tunnel were tried first")

        // Back in the foreground with the Mac awake: moves to the Mac by itself.
        mac.set(true)
        app.sceneDidEnterBackground()
        app.sceneDidBecomeActive()
        await waitUntil { !app.isCloud && app.connection == .connected }
        #expect(!app.isCloud)
        #expect(app.connection == .connected)
        #expect(app.client.baseURL.host() == "192.168.1.40")
        #expect(app.pathBadge == .macLocal)
        #expect(!app.surface.isMacOff && app.surface.canProduce)
        #expect(app.macGate == nil)
    }

    @Test func tekrarDeneOnTheCloudLooksForTheMacFirst() async {
        let (app, mac) = makeOwnerApp()
        mac.set(false)
        await app.load()
        await waitUntil { app.isCloud && app.connection == .connected }
        mac.set(true)
        #expect(await app.lookForMac())
        await waitUntil { !app.isCloud && app.connection == .connected }
        #expect(!app.isCloud)
    }

    @Test func aCustomerIsCloudOnlyAndNeverSearches() async {
        let client = AccountSession(
            token: ownerSession.token, serverURL: ownerSession.serverURL, userId: "user-client", email: "m@ornek.com", name: "Müşteri",
            role: .client, expiresAt: ownerSession.expiresAt, access: .fallback(role: .client, brands: [AccessBrand(id: "b1", name: "G")]))
        let (app, mac) = makeOwnerApp(session: client)
        mac.set(true)
        #expect(app.settings.pathPlan == .cloudOnly)
        #expect(app.isCloud)
        #expect(await app.lookForMac() == false)
        #expect(mac.hosts.isEmpty)
        #expect(app.pathBadge == nil)
        #expect(!app.surface.isMacOff)
    }

    @Test func anOwnerWithoutAPairingIsMacOffToo() async {
        let (app, mac) = makeOwnerApp(device: nil)
        await app.load()
        #expect(app.isCloud)
        // The cloud's copy of the owner's data is old: the same "Mac'e bağlı değil" with the
        // pairing steps and the two cloud surfaces (2026-12-04).
        #expect(app.surface.isMacOff)
        #expect(app.macGate?.offersCloud == true)
        #expect(app.brands.isEmpty)
        #expect(app.pathBadge == nil)
        #expect(mac.hosts.isEmpty)
    }

    @Test func signingInAsTheOwnerKeepsThePairing() throws {
        let (app, _) = makeOwnerApp(session: nil)
        try app.settings.saveAccountSession(ownerSession)
        #expect(app.settings.savedCredential != nil)
        #expect(app.settings.pathPlan == .macThenCloud)
        // Any other account forgets it.
        let customer = AccountSession(
            token: ownerSession.token, serverURL: ownerSession.serverURL, userId: "user-client", email: "m@ornek.com", name: "Müşteri",
            role: .client, expiresAt: ownerSession.expiresAt, access: .fallback(role: .client))
        try app.settings.saveAccountSession(customer)
        #expect(app.settings.savedCredential == nil)
    }
}
