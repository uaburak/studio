import Foundation
import Testing
@testable import StudioKit

// The owner sees nothing of Studio's data while the Mac is not connected (2026-12-04): the gate,
// the two cloud surfaces, and a clean start after a reinstall.

private let lan = MacRoute(.lan, URL(string: "http://192.168.1.20:8791")!)

@Suite("Mac gate (no data without the Mac)")
struct MacGateTests {
    // MARK: The gate

    @Test func theOwnerOnTheCloudGetsTheGateWithTheCloudSurfaces() {
        let gate = MacGate.make(isOwnerOnCloud: true, mode: .cloud, phase: .connected(lan), macWasConnected: false, retrying: false)
        #expect(gate == .offline(cloud: true, refused: false))
        #expect(gate?.offersCloud == true)
        #expect(gate?.title == "Mac'e bağlı değil")
        #expect(gate?.message.contains("yayın takvimini ve bulut sohbetini") == true)
        // Also while the cloud itself is out of reach: the gate stays, nothing else shows.
        #expect(MacGate.make(isOwnerOnCloud: true, mode: .cloud, phase: .failed(.notFound), macWasConnected: false, retrying: true)?.offersCloud == true)
    }

    @Test func aCustomerOrAnAdminOnTheCloudHasNoGate() {
        for phase in [MacLinkPhase.idle, .searching, .connected(lan), .failed(.notFound)] {
            #expect(MacGate.make(isOwnerOnCloud: false, mode: .cloud, phase: phase, macWasConnected: false, retrying: false) == nil)
        }
    }

    @Test func lookingForTheMacShowsConnectingNotTheLastData() {
        #expect(MacGate.make(isOwnerOnCloud: false, mode: .mac, phase: .idle, macWasConnected: false, retrying: false) == .connecting)
        #expect(MacGate.make(isOwnerOnCloud: false, mode: .mac, phase: .searching, macWasConnected: false, retrying: false) == .connecting)
        #expect(MacGate.connecting.title == "Mac'e bağlanıyor…")
        #expect(!MacGate.connecting.offersCloud)
        // Connected: no gate.
        #expect(MacGate.make(isOwnerOnCloud: false, mode: .mac, phase: .connected(lan), macWasConnected: true, retrying: false) == nil)
        // A quiet new search after the Mac answered (it moved): the screens stay.
        #expect(MacGate.make(isOwnerOnCloud: false, mode: .mac, phase: .searching, macWasConnected: true, retrying: false) == nil)
    }

    @Test func aMacThatDoesNotAnswerIsSaidCalmlyAndStaysSaidWhileRetrying() {
        let failed = MacGate.make(isOwnerOnCloud: false, mode: .mac, phase: .failed(.notFound), macWasConnected: true, retrying: false)
        #expect(failed == .offline(cloud: false, refused: false))
        #expect(failed?.offersCloud == false)
        // The automatic retry does not flip the screen back to "bağlanıyor".
        #expect(MacGate.make(isOwnerOnCloud: false, mode: .mac, phase: .searching, macWasConnected: false, retrying: true) == failed)
        let refused = MacGate.make(isOwnerOnCloud: false, mode: .mac, phase: .failed(.notRecognized), macWasConnected: false, retrying: false)
        #expect(refused == .offline(cloud: false, refused: true))
        #expect(refused?.message == "Mac bu iPhone'u artık tanımıyor. Telefonu yeniden eşle.")
    }

    @Test func theTextsOnTheScreen() {
        #expect(MacGate.pairingSteps == "Mac'te sağ paneldeki “Aynı Wi-Fi” ya da “Uzaktan erişim”i açıp “Telefon eşle” ile QR'ı okut.")
        #expect(MacGate.retryTitle == "Tekrar dene")
        #expect(MacGate.scheduleTitle == "Yayın takvimi")
        #expect(MacGate.chatTitle == "Bulut sohbeti")
        #expect(MacGate.connecting.screenKey != MacGate.offline(cloud: true, refused: false).screenKey)
        #expect(MacGate.connecting.screenKey == MacGate.offline(cloud: false, refused: false).screenKey)
    }

    // MARK: The surfaces

    @Test func theOwnerOnTheCloudHasOnlyTheCalendarAndTheCloudChat() {
        let owner = RoleSurface(access: .fallback(role: .owner), macOff: true)
        #expect(owner.isMacOff)
        #expect(owner.drawerSections == [.cloudSchedule, .cloudChat])
        #expect(owner.canReschedule && owner.canCancelPublish && !owner.canProduce)
        let customer = RoleSurface(access: .fallback(role: .client, brands: [AccessBrand(id: "b1", name: "G")]), macOff: true)
        #expect(!customer.isMacOff)
        #expect(customer.drawerSections == [.profile, .approvals, .calendar, .results, .uploads], "the customer's pages, unchanged")
        let admin = RoleSurface(access: .fallback(role: .member, brands: [AccessBrand(id: "b1", name: "G")]), macOff: true)
        #expect(!admin.isMacOff)
        #expect(admin.drawerSections == [.profile, .calendar, .media, .products, .brands])
    }

    // MARK: Bulut sohbeti

    private func conversation(_ id: String, title: String, at minutes: Double, status: ConversationStatus = .active, client: Bool = false) -> Conversation {
        var conversation = Conversation(
            id: id, brandId: nil, title: title, status: status, lastSeq: 0,
            lastActivityAt: Date(timeIntervalSince1970: minutes * 60), createdAt: Date(timeIntervalSince1970: 0),
            updatedAt: Date(timeIntervalSince1970: minutes * 60))
        if client { conversation.audience = .client }
        return conversation
    }

    @Test func theMacOffChatIsFoundByItsKeptIdThenItsTitle() {
        let list = [
            conversation("c-old", title: "Kasım planı", at: 50),
            conversation("c-macoff-1", title: "Mac kapalı", at: 10),
            conversation("c-macoff-2", title: "Mac kapalı", at: 20),
            conversation("c-archived", title: "Mac kapalı", at: 90, status: .archived),
            conversation("c-client", title: "Mac kapalı", at: 95, client: true),
        ]
        #expect(MacOffConversation.pick(from: list, keptId: "c-macoff-1")?.id == "c-macoff-1")
        #expect(MacOffConversation.pick(from: list, keptId: nil)?.id == "c-macoff-2", "the newest with the title")
        #expect(MacOffConversation.pick(from: list, keptId: "gone")?.id == "c-macoff-2")
        #expect(MacOffConversation.pick(from: list, keptId: "c-old")?.id == "c-old", "the kept chat, even renamed")
        #expect(MacOffConversation.pick(from: [conversation("x", title: "Başka", at: 1)], keptId: nil) == nil, "none: make one")
        #expect(MacOffConversation.title == "Mac kapalı")
        let key = MacOffConversation.defaultsKey(server: URL(string: "https://studio-api.burakkoc.net")!, userId: "u1")
        #expect(key == "studio.ios.macOffConversation.studio-api.burakkoc.net.u1")
    }

    // MARK: Yayın takvimi

    private func schedule(_ id: String, content: String, platform: Platform, at date: Date, status: ScheduleStatus = .pending) -> Schedule {
        Schedule(
            id: id, contentId: content, brandId: "b1", platform: platform, socialAccountId: "sa-\(platform.rawValue)", versionId: "v",
            contentHash: "h", scheduledAt: date, status: status, createdAt: Date(timeIntervalSince1970: 0), updatedAt: Date(timeIntervalSince1970: 0))
    }

    @Test func theCalendarGroupsAPostsPlatformsAndSkipsWhatIsNotPending() {
        let now = Date(timeIntervalSince1970: 1_000_000)
        let soon = now.addingTimeInterval(3600)
        let later = now.addingTimeInterval(7200)
        let rows = CloudScheduleList.build(
            schedules: [
                schedule("s3", content: "c2", platform: .instagram, at: later),
                schedule("s1", content: "c1", platform: .instagram, at: soon),
                schedule("s2", content: "c1", platform: .facebook, at: soon),
                schedule("s4", content: "c3", platform: .instagram, at: soon, status: .cancelled),
                schedule("s5", content: "c4", platform: .instagram, at: now.addingTimeInterval(-3600)),
                schedule("s6", content: "c5", platform: .instagram, at: soon, status: .published),
            ],
            titles: ["c1": "Hasat zamanı", "c2": "  "], brandNames: ["b1": "Gituar"], now: now)
        #expect(rows.map(\.contentId) == ["c1", "c2"])
        #expect(rows[0].scheduleIds == ["s1", "s2"])
        #expect(rows[0].platforms == [.instagram, .facebook])
        #expect(rows[0].title == "Hasat zamanı")
        #expect(rows[0].brandName == "Gituar")
        #expect(rows[1].title == "Adsız post")
        #expect(CloudScheduleList.isValidNewDate(now.addingTimeInterval(600), now: now))
        #expect(!CloudScheduleList.isValidNewDate(now.addingTimeInterval(-600), now: now))
    }

    @Test func theCalendarIsReadLiveThroughTheService() async throws {
        let backend = SampleBackend(data: SampleData(now: .now), uploadDelay: .zero)
        var istanbul = Calendar(identifier: .gregorian)
        istanbul.timeZone = TimeZone(identifier: "Europe/Istanbul")!
        let before = istanbul.date(from: DateComponents(year: 2026, month: 11, day: 29, hour: 9))!
        let rows = try await CloudScheduleList.load(from: backend, now: before)
        #expect(rows.count == 1)
        #expect(rows.first?.scheduleIds == ["sch-1"])
        #expect(rows.first?.title.isEmpty == false)
        #expect(rows.first?.brandName != "Marka")
    }

    // MARK: A clean start after a reinstall

    private final class Wipes: @unchecked Sendable {
        var keychain = 0
        var files = 0
    }

    private func freshDefaults() -> UserDefaults {
        UserDefaults(suiteName: "studio.freshinstall.\(UUID().uuidString)")!
    }

    @Test func theFirstLaunchAfterAnInstallDeletesTheKeychainItemsOnce() throws {
        let defaults = freshDefaults()
        let accounts = InMemoryAccountSessionStore(AccountSession(
            token: "sus_x", serverURL: URL(string: "https://cloud.test")!, userId: "u1", email: "a@b.com", name: "D",
            role: .owner, expiresAt: Date().addingTimeInterval(3600)))
        let devices = InMemoryDeviceTokenStore(DeviceCredential(token: "sdt_x", deviceId: "d", serverURL: URL(string: "http://10.0.0.2:8791")!, serverName: "Mac"))
        let wipes = Wipes()
        let cleanup = FreshInstallCleanup(defaults: defaults, wipeKeychain: {
            wipes.keychain += 1
            try? accounts.delete()
            try? devices.delete()
        }, wipeSharedFiles: { wipes.files += 1 })

        #expect(cleanup.runIfNeeded() == .wiped)
        #expect(try accounts.load() == nil, "no sign-in")
        #expect(try devices.load() == nil, "no pairing")
        #expect(wipes.keychain == 1 && wipes.files == 1)
        #expect(defaults.bool(forKey: FreshInstallCleanup.markerKey))

        // The second launch: nothing is deleted again (a new sign-in and pairing stay).
        try accounts.save(AccountSession(
            token: "sus_y", serverURL: URL(string: "https://cloud.test")!, userId: "u1", email: "a@b.com", name: "D",
            role: .owner, expiresAt: Date().addingTimeInterval(3600)))
        #expect(cleanup.runIfNeeded() == .alreadyDone)
        #expect(try accounts.load()?.token == "sus_y")
        #expect(wipes.keychain == 1 && wipes.files == 1)
    }

    @Test func anUpdateOverAnExistingInstallKeepsTheSignInAndPairing() {
        let defaults = freshDefaults()
        defaults.set(Date(), forKey: "studio.ios.notices.lastCheck")
        let wipes = Wipes()
        let cleanup = FreshInstallCleanup(defaults: defaults, wipeKeychain: { wipes.keychain += 1 }, wipeSharedFiles: { wipes.files += 1 })
        #expect(cleanup.runIfNeeded() == .kept)
        #expect(wipes.keychain == 0 && wipes.files == 0)
        #expect(cleanup.runIfNeeded() == .alreadyDone)
    }

    @Test func theSharedContainersCopiesGo() throws {
        let root = FileManager.default.temporaryDirectory.appendingPathComponent("studio-fresh-\(UUID().uuidString)", isDirectory: true)
        defer { try? FileManager.default.removeItem(at: root) }
        for name in FreshInstallCleanup.sharedFolders + ["Other"] {
            let folder = root.appendingPathComponent(name, isDirectory: true)
            try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
            try Data("x".utf8).write(to: folder.appendingPathComponent("file"))
        }
        let container = StudioSharedContainer(baseBundleId: "studio.fresh.test", keychainGroup: nil, containerURL: root)
        FreshInstallCleanup.wipeSharedContainer(container)
        for name in FreshInstallCleanup.sharedFolders {
            #expect(!FileManager.default.fileExists(atPath: root.appendingPathComponent(name).path))
        }
        #expect(FileManager.default.fileExists(atPath: root.appendingPathComponent("Other").path), "only Studio's own folders")
    }
}
