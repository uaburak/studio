import Foundation
import Security
import StudioKit
import Testing
import UIKit
@testable import StudioIOS

// The owner sees nothing of Studio's data while the phone is not talking to the Mac: not the
// disk cache, not the cloud's old copy. "Mac'e bağlı değil" with "Tekrar dene" and how to pair,
// and on the cloud only "Yayın takvimi" and "Bulut sohbeti", read live.

private let ownerSession = AccountSession(
    token: "sus_" + String(repeating: "g", count: 43), serverURL: URL(string: "https://cloud.macgate.test")!, userId: "user-owner",
    email: "sahip@ornek.com", name: "Deniz Kaya", role: .owner, expiresAt: Date().addingTimeInterval(30 * 86_400),
    access: .fallback(role: .owner))

private func pairing(macId: String = "mac-gate-\(UUID().uuidString)") -> DeviceCredential {
    DeviceCredential(
        token: "sdt_gate", deviceId: "dev-g", serverURL: URL(string: "http://192.168.7.40:8791")!, serverName: "Deniz'in Mac'i", macId: macId,
        routes: MacRoutes(macName: "Deniz'in Mac'i", macId: macId, lanAddresses: ["192.168.7.40"], lanPort: 8791, tunnelUrl: nil))
}

/// A connector whose Mac never answers (nothing leaves the simulator).
private func silentMac() -> MacConnector {
    var connector = StudioPathFinder.orderedConnector
    connector.probe = { _, _ in .unreachable }
    connector.sleep = { _ in try await Task.sleep(for: .milliseconds(1)) }
    return connector
}

/// The owner (account + pairing, or one of them) over the in-memory sample services; the Mac
/// does not answer.
@MainActor
private func ownerApp(session: AccountSession? = ownerSession, device: DeviceCredential? = pairing(), data: SampleData = SampleData(now: .now))
    -> (IOSAppModel, SampleBackend) {
    let backend = SampleBackend(data: data, uploadDelay: .zero)
    let defaults = UserDefaults(suiteName: "studio.ios.macgate.\(UUID().uuidString)")!
    let settings = IOSAppSettings(defaults: defaults, tokenStore: InMemoryDeviceTokenStore(device),
                                  accountStore: InMemoryAccountSessionStore(session), useSampleData: false)
    let app = IOSAppModel(settings: settings, conversationService: backend, dataService: backend,
                          notifier: IOSNotifier(delivering: .silent), treatAsRemote: true)
    app.autoRetry = false
    app.keepsServicesOnReconnect = true
    app.updatesErrorWording = false
    app.connector = silentMac()
    app.locateOnNetwork = { _, _ in [] }
    app.fetchRoutes = { _ in nil }
    ClientTestKit.retained.append(app)
    return (app, backend)
}

@MainActor
private func waitUntil(_ condition: () -> Bool) async {
    for _ in 0..<300 where !condition() { try? await Task.sleep(for: .milliseconds(10)) }
}

/// Every label's and button's text in a view tree.
@MainActor
private func texts(in view: UIView) -> [String] {
    var found: [String] = []
    if let label = view as? UILabel, let text = label.text, !label.isHiddenInTree { found.append(text) }
    if let button = view as? UIButton, !button.isHiddenInTree, let title = button.configuration?.title ?? button.title(for: .normal) { found.append(title) }
    for sub in view.subviews { found += texts(in: sub) }
    return found
}

private extension UIView {
    var isHiddenInTree: Bool {
        var view: UIView? = self
        while let current = view {
            if current.isHidden { return true }
            view = current.superview
        }
        return false
    }
}

@Suite("Mac gate: no data without the Mac (iPhone)", .serialized)
@MainActor
struct IOSMacGateTests {
    // MARK: Nothing from the disk cache

    @Test func withoutTheMacNothingTheDiskKeptIsShown() async throws {
        // The real services and disk cache (no injected services); the Mac never answers.
        let defaults = UserDefaults(suiteName: "studio.ios.macgate.disk.\(UUID().uuidString)")!
        let settings = IOSAppSettings(defaults: defaults, tokenStore: InMemoryDeviceTokenStore(pairing()),
                                      accountStore: InMemoryAccountSessionStore(nil), useSampleData: false)
        let app = IOSAppModel(settings: settings, notifier: IOSNotifier(delivering: .silent))
        app.autoRetry = false
        app.updatesErrorWording = false
        app.connector = silentMac()
        app.locateOnNetwork = { _, _ in [] }
        app.fetchRoutes = { _ in nil }
        ClientTestKit.retained.append(app)
        let sync = try #require(app.localSync, "the Mac's disk cache is there")
        defer { Task { await sync.clear() } }

        // What an earlier session kept on disk: brands and chats.
        let now = Date()
        let brand = Brand(id: "b-kept", name: "Eski Marka", slug: "eski", status: .active, createdAt: now, updatedAt: now)
        await sync.store.save(LocalStore.Snapshot(items: [brand], syncToken: nil), SyncSpecs.brands().key)
        let kept = Conversation(id: "c-kept", brandId: "b-kept", title: "Eski sohbet", lastActivityAt: now, createdAt: now, updatedAt: now)
        await sync.store.save(LocalStore.Snapshot(items: [kept], syncToken: nil), SyncSpecs.conversations().key)
        #expect(await sync.cached(SyncSpecs.brands())?.map(\.id) == ["b-kept"])

        // Opening: "Mac'e bağlanıyor…", not the last data.
        #expect(app.macGate == .connecting)
        #expect(!app.mayShowKeptData)
        await app.fillFromDisk()
        #expect(app.brands.isEmpty && app.conversations.isEmpty)

        // The Mac does not answer: "Mac'e bağlı değil", still nothing.
        await app.load()
        #expect(app.macGate == .offline(cloud: false, refused: false))
        #expect(app.brands.isEmpty, "no brand from the disk")
        #expect(app.conversations.isEmpty, "no chat from the disk")
        #expect(app.posts.board.cards.isEmpty, "no post from the disk")
        await app.fillFromDisk()
        #expect(app.brands.isEmpty && app.conversations.isEmpty)
    }

    // MARK: The owner on the cloud

    @Test func onTheCloudTheOwnerSeesOnlyTheCalendarAndTheCloudChat() async {
        let (app, _) = ownerApp()
        await app.load()
        await waitUntil { app.isCloud && app.connection == .connected }
        #expect(app.isCloud)
        #expect(app.macGate == .offline(cloud: true, refused: false))
        #expect(app.surface.isMacOff)
        #expect(app.surface.drawerSections == [.cloudSchedule, .cloudChat])
        // None of the cloud's old copy: no brands, no chat list, no posts, no customer chats.
        #expect(app.brands.isEmpty)
        #expect(app.conversations.isEmpty, "the cloud's old conversation list is not shown")
        #expect(app.posts.board.cards.isEmpty)
        #expect(app.clientConversations.isEmpty)
        #expect(app.agencyChat == nil)
        // No disk copy is made or read for the owner on the cloud.
        #expect(app.settings.cacheScope == nil)
        #expect(app.settings.makeCaches(client: app.client).sync == nil)
        #expect(!app.mayShowKeptData)
    }

    @Test func anOwnerWithoutAPairingGetsTheSameGateWithPairingSteps() async {
        let (app, _) = ownerApp(device: nil)
        await app.load()
        #expect(app.isCloud)
        #expect(app.macGate?.offersCloud == true)
        #expect(app.brands.isEmpty && app.conversations.isEmpty)

        let gate = MacGateViewController(app: app)
        let window = ClientTestKit.host(gate)
        defer { window.isHidden = true }
        gate.render()
        let shown = texts(in: gate.view)
        #expect(shown.contains("Mac'e bağlı değil"))
        #expect(shown.contains(MacGate.offline(cloud: true, refused: false).message))
        #expect(shown.contains("Mac'te sağ paneldeki “Aynı Wi-Fi” ya da “Uzaktan erişim”i açıp “Telefon eşle” ile QR'ı okut."))
        #expect(shown.contains("Tekrar dene"))
        #expect(shown.contains("QR'ı okut"))
        #expect(shown.contains("Yayın takvimi"))
        #expect(shown.contains("Bulut sohbeti"))
    }

    @Test func theCloudCalendarIsReadLiveAndDatesMoveOrCancel() async throws {
        var data = SampleData(now: .now)
        let soon = Date().addingTimeInterval(2 * 86_400)
        let template = try #require(data.schedules.first)
        var instagram = template
        instagram.id = "sch-gate-ig"
        instagram.scheduledAt = soon
        var facebook = template
        facebook.id = "sch-gate-fb"
        facebook.platform = .facebook
        facebook.socialAccountId = "sa-fb"
        facebook.scheduledAt = soon
        data.schedules = [instagram, facebook]
        let (app, backend) = ownerApp(data: data)
        await app.load()
        await waitUntil { app.isCloud && app.connection == .connected }

        let rows = try await app.loadCloudSchedules()
        let row = try #require(rows.first)
        #expect(rows.count == 1, "one row per post and time")
        #expect(Set(row.scheduleIds) == ["sch-gate-ig", "sch-gate-fb"])
        #expect(row.platforms.contains(.instagram) && row.platforms.contains(.facebook))

        // Move the date: every platform of the row.
        let later = soon.addingTimeInterval(3600)
        try await app.rescheduleCloud(row, to: later)
        let moved = try await backend.schedules(brandId: row.brandId).filter { row.scheduleIds.contains($0.id) }
        #expect(moved.allSatisfy { abs($0.scheduledAt.timeIntervalSince(later)) < 1 })
        // A date in the past is refused before anything is sent.
        await #expect(throws: (any Error).self) { try await app.rescheduleCloud(row, to: Date().addingTimeInterval(-3600)) }

        // Cancel: gone from the calendar.
        let current = try #require(try await app.loadCloudSchedules().first)
        try await app.cancelCloud(current)
        let cancelled = try await backend.schedules(brandId: row.brandId).filter { row.scheduleIds.contains($0.id) }
        #expect(cancelled.allSatisfy { $0.status == .cancelled })
        #expect(try await app.loadCloudSchedules().isEmpty)
    }

    @Test func theCloudScheduleScreenListsTheRows() async throws {
        var data = SampleData(now: .now)
        var schedule = try #require(data.schedules.first)
        schedule.scheduledAt = Date().addingTimeInterval(86_400)
        data.schedules = [schedule]
        let (app, _) = ownerApp(data: data)
        await app.load()
        await waitUntil { app.isCloud && app.connection == .connected }
        let screen = CloudScheduleViewController(app: app)
        let window = ClientTestKit.host(UINavigationController(rootViewController: screen))
        defer { window.isHidden = true }
        await screen.model.load()
        #expect(screen.model.rows.count == 1)
        #expect(screen.model.phase == .loaded)
        screen.tableView.reloadData()
        await waitUntil { screen.tableView.numberOfRows(inSection: 0) == 1 }
        #expect(screen.tableView.numberOfRows(inSection: 0) == 1)
        #expect(screen.title == "Yayın takvimi")
    }

    @Test func theCloudChatIsOneMacOffConversationNotTheOldList() async throws {
        let (app, backend) = ownerApp()
        await app.load()
        await waitUntil { app.isCloud && app.connection == .connected }
        let before = try await backend.conversations().count
        #expect(before > 0, "the cloud has an old list")
        #expect(app.conversations.isEmpty)

        let id = try await app.openMacOffConversation()
        #expect(app.macOffConversationId == id)
        #expect(app.conversations.map(\.id) == [id], "only the Mac kapalı chat")
        #expect(app.conversations.first?.title == "Mac kapalı")
        #expect(try await backend.conversations().count == before + 1)

        // Opened again: the same chat, nothing new made.
        #expect(try await app.openMacOffConversation() == id)
        #expect(try await backend.conversations().count == before + 1)
    }

    @Test func theRootShowsTheGateAndOpensOnlyTheCloudSurfaces() async throws {
        let (app, _) = ownerApp()
        await app.load()
        await waitUntil { app.isCloud && app.connection == .connected }
        let root = StudioRootViewController(app: app)
        let window = ClientTestKit.host(root)
        defer { window.isHidden = true }
        #expect(root.mainNav.viewControllers.first is MacGateViewController)
        #expect(root.drawer.destinationRows == [.cloudSchedule, .cloudChat])
        root.drawer.reload()
        #expect(root.drawer.newChatButton.isHidden, "no new chats while the Mac is not connected")

        // Studio's pages do not open: a post, the profile, brands land on the gate.
        for route in [IOSRoute.posts, .brands, .media, .post("post-12a"), .newConversation, .conversation("conv-kasim")] {
            root.follow(route)
            #expect(root.mainNav.viewControllers.first is MacGateViewController, "\(route)")
        }
        root.follow(.calendar)
        #expect(root.mainNav.viewControllers.first is CloudScheduleViewController)
        root.follow(.macOffChat)
        await waitUntil { root.chat != nil }
        let chat = try #require(root.chat)
        #expect(chat.model.id == app.macOffConversationId)
    }

    @Test func theMacAnsweringAgainBringsTheDataBack() async {
        let (app, _) = ownerApp()
        await app.load()
        await waitUntil { app.isCloud && app.connection == .connected }
        #expect(app.macGate != nil)
        var connector = StudioPathFinder.orderedConnector
        connector.probe = { _, _ in .reachable(instance: nil) }
        connector.sleep = { _ in try await Task.sleep(for: .milliseconds(1)) }
        app.connector = connector
        #expect(await app.lookForMac())
        await waitUntil { !app.isCloud && app.connection == .connected && !app.brands.isEmpty }
        #expect(app.macGate == nil)
        #expect(!app.brands.isEmpty, "the Mac's data")
        #expect(app.mayShowKeptData)
    }

    // MARK: A clean start after a reinstall (the real Keychain of the simulator)

    @Test func theFirstLaunchDeletesTheKeychainItemsAndTheSecondDoesNot() throws {
        let service = "studio.test.fresh.\(UUID().uuidString)"
        let accounts = KeychainAccountSessionStore(service: service, account: SharedAccountSessionStore.appAccount)
        let devices = KeychainDeviceTokenStore(service: service, account: SharedDeviceTokenStore.legacyAccount)
        // An unsigned simulator test host has no Keychain entitlement (-34018): nothing to try
        // there (StudioKit's tests cover the logic); a signed host runs the real thing.
        do { try accounts.save(ownerSession) } catch let error as KeychainError where error.status == errSecMissingEntitlement { return }
        try devices.save(pairing())
        #expect(try accounts.load() != nil && devices.load() != nil, "what an earlier install left in the Keychain")

        let defaults = UserDefaults(suiteName: "studio.ios.fresh.\(UUID().uuidString)")!
        let cleanup = FreshInstallCleanup(
            defaults: defaults,
            wipeKeychain: { StudioKeychain.deleteAll(service: service, accessGroups: [nil]) },
            wipeSharedFiles: {})
        #expect(cleanup.runIfNeeded() == .wiped)
        #expect(try accounts.load() == nil, "no cloud session")
        #expect(try devices.load() == nil, "no Mac pairing")

        // Signed in and paired again: the next launch deletes nothing.
        try accounts.save(ownerSession)
        try devices.save(pairing())
        #expect(cleanup.runIfNeeded() == .alreadyDone)
        #expect(try accounts.load()?.token == ownerSession.token)
        #expect(try devices.load() != nil)
        try accounts.delete()
        try devices.delete()
    }

    // MARK: Unchanged roles

    @Test func aCustomerIsUnchanged() async {
        let (app, _, _) = await ClientTestKit.app()
        await app.load()
        #expect(app.macGate == nil)
        #expect(app.isClientSurface)
        #expect(app.surface.isClient && !app.surface.isMacOff)
        #expect(app.surface.drawerSections == [.profile, .approvals, .calendar, .results, .uploads])
        #expect(app.mayShowKeptData, "the customer's own disk copy, as before")
        #expect(app.settings.cacheScope != nil)
        #expect(app.screenKey.hasPrefix("scope|"))
    }

    @Test func anAdminIsUnchanged() async {
        let access = AccessInfo.fallback(role: .member, brands: [AccessBrand(id: SampleData().brands[0].id, name: "M")])
        let (app, _, _) = await ClientTestKit.app(
            session: ClientTestKit.account(role: .member, access: access, userId: "user-admin"),
            me: (ClientTestKit.user(role: .member, id: "user-admin", brands: [SampleData().brands[0].id]), access))
        await app.load()
        #expect(app.macGate == nil)
        #expect(app.surface.isAdmin && !app.surface.isMacOff)
        #expect(!app.brands.isEmpty, "an Admin's cloud data, as before")
        #expect(app.settings.cacheScope != nil)
    }
}
