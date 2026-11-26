import Foundation
import StudioKit
import StudioUI
import Testing
import UIKit
@testable import StudioClient

@MainActor
@Suite("Customer app: model, requests, screens", .serialized)
struct ClientAppTests {
    // MARK: Model

    @Test func startLoadsBrandsAndTheCurrentBrandsPosts() async {
        let backend = FakeClientBackend()
        let model = await ClientTestKit.model(backend)
        #expect(model.brands.count == 2)
        #expect(model.currentBrand?.id == "b1")
        #expect(model.posts.map(\.id) == ["c1", "c2", "c3"])
        #expect(model.awaiting.map(\.id) == ["c1"])
        #expect(model.changesRequested.map(\.id) == ["c2"])
        #expect(backend.count("contents-b1") == 1)
    }

    @Test func freshCopiesAreNotAskedForAgainButAPullIs() async {
        let backend = FakeClientBackend()
        let model = await ClientTestKit.model(backend)
        await model.refresh(force: false)
        model.didBecomeActive()
        await ClientTestKit.settle(0.1)
        #expect(backend.count("brands") == 1, "foreground within two minutes costs no request")
        #expect(backend.count("contents-b1") == 1)
        await model.refresh(force: true)
        #expect(backend.count("brands") == 2)
        #expect(backend.count("contents-b1") == 2)
    }

    @Test func switchingBrandLoadsThatBrandAndIsRemembered() async {
        let backend = FakeClientBackend()
        let defaults = ClientTestKit.defaults()
        let model = ClientAppModel(server: ClientTestKit.server, sessionStore: InMemoryAccountSessionStore(ClientTestKit.account()), defaults: defaults) { _, _ in backend }
        await model.start()
        model.selectBrand("b2")
        await ClientTestKit.settle()
        #expect(model.currentBrand?.name == "Kahve Evi")
        #expect(model.posts.map(\.id) == ["d1"])
        #expect(defaults.string(forKey: ClientAppModel.brandKey) == "b2")
    }

    @Test func offlineShowsTheDiskCopyAndActionsSayWhy() async {
        let backend = FakeClientBackend()
        backend.cachedPosts["b1"] = [FakeClientBackend.summary("old")]
        backend.offline = true
        let model = ClientAppModel(server: ClientTestKit.server, sessionStore: InMemoryAccountSessionStore(ClientTestKit.account()), defaults: ClientTestKit.defaults()) { _, _ in backend }
        backend.brandList = []
        await model.start()
        #expect(model.isOffline)
        await #expect(throws: StudioAPIError.self) { _ = try await model.approve(FakeClientBackend.summary("c1"), comment: nil) }
        #expect(ClientErrors.describe(StudioAPIError.offline).contains("bağlantı"))
    }

    @Test func approvingSendsTheHashAndUpdatesTheLists() async throws {
        let backend = FakeClientBackend()
        let model = await ClientTestKit.model(backend)
        let post = try #require(model.awaiting.first)
        let revision = model.contentRevision
        let fresh = try await model.approve(post, comment: "Harika")
        #expect(fresh.state == .approved)
        #expect(backend.lastApprove?.hash == FakeClientBackend.hash)
        #expect(backend.lastApprove?.comment == "Harika")
        #expect(model.awaiting.isEmpty)
        #expect(model.post("c1")?.state == .approved)
        #expect(model.contentRevision == revision + 1)
    }

    @Test func aHashMismatchBringsTheNewVersionIn() async throws {
        let backend = FakeClientBackend()
        backend.approveError = .server(status: 409, code: .hashMismatch, message: "değişti", issues: [])
        let model = await ClientTestKit.model(backend)
        let post = try #require(model.awaiting.first)
        await #expect(throws: StudioAPIError.self) { _ = try await model.approve(post, comment: nil) }
        #expect(backend.count("content-c1") == 1, "the newer version is read at once")
        #expect(ClientErrors.describe(backend.approveError!).contains("yeni bir sürümünü"))
    }

    @Test func revisionRequestsCarryThePin() async throws {
        let backend = FakeClientBackend()
        let model = await ClientTestKit.model(backend)
        let fresh = try await model.requestChanges(contentId: "c1", ClientFeedbackCreate(body: "Logo", pin: ClientPin(slideIndex: 1, x: 0.2, y: 0.9)))
        #expect(fresh.state == .changesRequested)
        #expect(backend.lastChanges?.slideIndex == 1 && backend.lastChanges?.x == 0.2)
        #expect(model.changesRequested.map(\.id).contains("c1"))
    }

    @Test func aSessionOfAnotherServerIsNotUsed() {
        let store = InMemoryAccountSessionStore(ClientTestKit.account(server: URL(string: "https://other.example.com")!))
        let model = ClientAppModel(server: ClientTestKit.server, sessionStore: store, defaults: ClientTestKit.defaults()) { _, _ in FakeClientBackend() }
        #expect(!model.isSignedIn)
        #expect((try? store.load()) == nil)
    }

    @Test func signingOutAndExpiredSessionsForgetEverything() async {
        let backend = FakeClientBackend()
        let store = InMemoryAccountSessionStore(ClientTestKit.account())
        let model = ClientAppModel(server: ClientTestKit.server, sessionStore: store, defaults: ClientTestKit.defaults()) { _, _ in backend }
        await model.start()
        await model.signOut()
        #expect(!model.isSignedIn && model.brands.isEmpty && model.posts.isEmpty)
        #expect(backend.count("logout") == 1 && backend.cleared)
        #expect((try? store.load()) == nil)

        let again = ClientAppModel(server: ClientTestKit.server, sessionStore: InMemoryAccountSessionStore(ClientTestKit.account()), defaults: ClientTestKit.defaults()) { _, _ in backend }
        await again.sessionEnded()
        #expect(!again.isSignedIn)
        #expect(again.sessionEndedNotice != nil)
    }

    @Test func deletingTheAccountSignsOut() async throws {
        let backend = FakeClientBackend()
        let model = await ClientTestKit.model(backend)
        try await model.deleteAccount(password: "uzun-bir-parola")
        #expect(backend.count("delete") == 1)
        #expect(!model.isSignedIn)
    }

    // MARK: Debug launch (Debug builds only)

    #if DEBUG
    @Test func debugLaunchSignsInLikeALogin() async throws {
        let token = "sus_" + String(repeating: "d", count: 43)
        let me = #"{"user":{"id":"u5","tenantId":"t","email":"ayse@musteri.com","name":"Ayşe","role":"client","status":"active","brandIds":["b1"],"createdAt":"2026-11-20T10:00:00.000Z","updatedAt":"2026-11-20T10:00:00.000Z"},"session":{"id":"s1","deviceName":"iPhone","platform":"ios","createdAt":"2026-11-20T10:00:00.000Z","lastSeenAt":"2026-11-26T10:00:00.000Z","expiresAt":"2026-12-26T10:00:00.000Z","current":true}}"#
        let urlSession = ClientStubProtocol.session { request in
            request.value(forHTTPHeaderField: "Authorization") == "Bearer \(token)" && request.url?.path == "/api/auth/me"
                ? (200, Data(me.utf8)) : (401, Data(#"{"error":{"code":"unauthorized","message":"no"}}"#.utf8))
        }
        let request = try #require(DebugSessionLaunch.parse(
            arguments: ["StudioClient", "-StudioDebugServerURL", "http://127.0.0.1:8790", "-StudioDebugSessionToken", token], environment: [:]))
        let store = InMemoryAccountSessionStore()
        let model = ClientAppModel(server: request.server, serverIsOverride: true, sessionStore: store, defaults: ClientTestKit.defaults()) { _, _ in FakeClientBackend() }
        try await model.applyDebugLaunch(request, urlSession: urlSession)
        #expect(model.isSignedIn)
        #expect(try store.load()?.userId == "u5")
        #expect(try store.load()?.token == token)
        // Under test no launch arguments are given: nothing happens by itself.
        #expect(ClientAppModel.debugLaunchRequest == nil)
    }
    #endif

    // MARK: Screens

    @Test func signedOutShowsTheWelcomeAndInviteLinksFillIt() async throws {
        let model = await ClientTestKit.model(signedIn: false)
        let root = ClientRootViewController(app: model)
        let window = ClientTestKit.host(root)
        defer { window.isHidden = true }
        let welcome = try #require((root.children.first as? UINavigationController)?.viewControllers.first as? WelcomeViewController)
        #expect(welcome.mode == .signIn)
        let token = "sui_" + String(repeating: "Q", count: 43)
        root.openLink(URL(string: "studio-client://invite?token=\(token)")!)
        #expect(welcome.mode == .invite)
        #expect(welcome.codeField.text == token)
    }

    @Test func signedInShowsFiveTabsWithTheInboxBadge() async throws {
        let model = await ClientTestKit.model()
        let root = ClientRootViewController(app: model)
        let window = ClientTestKit.host(root)
        defer { window.isHidden = true }
        await ClientTestKit.settle()
        let tabs = try #require(root.tabs)
        #expect(tabs.viewControllers?.count == 5)
        #expect(tabs.inboxBadge == "1")
        #expect(tabs.viewControllers?.map { $0.tabBarItem.title ?? "" } == ["Onay", "Profil", "Takvim", "Sonuçlar", "Hesap"])
    }

    @Test func inboxAndGridListThePosts() async throws {
        let model = await ClientTestKit.model()
        let inbox = InboxViewController(app: model)
        var window = ClientTestKit.host(UINavigationController(rootViewController: inbox))
        await ClientTestKit.settle()
        #expect(inbox.collectionView.numberOfSections == 2)
        #expect(inbox.collectionView.numberOfItems(inSection: 0) == 1)
        window.isHidden = true

        let grid = PostsGridViewController(app: model)
        window = ClientTestKit.host(UINavigationController(rootViewController: grid))
        defer { window.isHidden = true }
        await ClientTestKit.settle()
        #expect(grid.collectionView.numberOfItems(inSection: 0) == 3)
    }

    @Test func postPageShowsSlidesNotesAndPins() async throws {
        let model = await ClientTestKit.model()
        let detail = PostDetailViewController(app: model, contentId: "c1", summary: model.post("c1"))
        let window = ClientTestKit.host(UINavigationController(rootViewController: detail))
        defer { window.isHidden = true }
        await ClientTestKit.settle()
        #expect(detail.content?.slides.count == 2)
        #expect(detail.feedback.count == 1)
        #expect(detail.pager.slides.count == 2)
        #expect(detail.pager.pins.first?.number == 1)
        #expect(detail.pictureRect(in: detail.view).height > 100)
    }

    @Test func reelPageBuildsItsVideoSlide() async throws {
        let model = await ClientTestKit.model()
        let detail = PostDetailViewController(app: model, contentId: "c3", summary: model.post("c3"))
        let window = ClientTestKit.host(UINavigationController(rootViewController: detail))
        defer { window.isHidden = true }
        await ClientTestKit.settle()
        #expect(detail.content?.slides.first?.videoAssetId == "vid-c3")
        #expect(detail.pager.collectionView.numberOfItems(inSection: 0) == 1)
    }

    @Test func composerPinsATapAndSendsIt() async throws {
        let backend = FakeClientBackend()
        let model = await ClientTestKit.model(backend)
        let content = try #require(backend.details["c1"])
        let composer = FeedbackComposerViewController(app: model, content: content, mode: .requestChanges)
        let window = ClientTestKit.host(UINavigationController(rootViewController: composer))
        defer { window.isHidden = true }
        composer.setPin(ClientPin(slideIndex: 1, x: 0.5, y: 0.25))
        composer.textView.text = "  Yazı okunmuyor  "
        composer.textViewDidChange(composer.textView)
        #expect(composer.draft == ClientFeedbackCreate(body: "Yazı okunmuyor", pin: ClientPin(slideIndex: 1, x: 0.5, y: 0.25)))
        composer.setPin(nil)
        #expect(composer.draft.x == nil)
        #expect(composer.draft.slideIndex == 0, "a carousel note names the slide shown")
    }

    @Test func calendarResultsUploadsAndAccountLoad() async throws {
        let backend = FakeClientBackend()
        let model = await ClientTestKit.model(backend)

        let calendar = ClientCalendarViewController(app: model)
        var window = ClientTestKit.host(UINavigationController(rootViewController: calendar))
        await ClientTestKit.settle()
        #expect(calendar.calendar?.items.count == 2)
        #expect(calendar.collectionView.numberOfSections == 2)
        window.isHidden = true

        let results = PerformanceViewController(app: model)
        window = ClientTestKit.host(UINavigationController(rootViewController: results))
        await ClientTestKit.settle()
        #expect(results.performance?.posts == 3)
        #expect(backend.count("performance-30") == 1)
        window.isHidden = true

        let uploads = UploadsViewController(app: model)
        window = ClientTestKit.host(UINavigationController(rootViewController: uploads))
        await uploads.load(force: true)
        #expect(uploads.uploads.map(\.id) == ["u1"])
        window.isHidden = true

        let account = AccountViewController(app: model)
        window = ClientTestKit.host(UINavigationController(rootViewController: account))
        defer { window.isHidden = true }
        await ClientTestKit.settle(0.1)
        #expect(account.sections.count == 5)
        #expect(account.tableView.numberOfRows(inSection: 0) == 3)
    }

    @Test func uploadsRefuseFilesOverTheLimitBeforeSending() {
        let big = UploadFile(filename: "dev.jpg", mimeType: "image/jpeg", data: Data(count: AssetMimeRules.imageMaxBytes + 1))
        #expect(UploadsViewController.sizeProblem(big) != nil)
        #expect(UploadsViewController.sizeProblem(UploadFile(filename: "k.jpg", mimeType: "image/jpeg", data: Data(count: 10))) == nil)
    }

    @Test func formattingIsTurkish() {
        #expect(ClientFormat.metric(nil) == "—")
        #expect(ClientFormat.metric(1240) == "1.240")
        #expect(ClientFormat.metric(12_500) == "12,5 B")
        #expect(ClientFormat.dayHeader(Date()) == "Bugün")
        #expect(ClientContentState.awaitingApproval.label == "Onayını bekliyor")
    }
}
