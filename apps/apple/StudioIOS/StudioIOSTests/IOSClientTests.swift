import Foundation
import StudioKit
import StudioUI
import Testing
import UIKit
@testable import StudioIOS

/// The customer surface of the one Studio app (formerly the separate customer app): its model,
/// the requests it makes, its pages, and its profile, which is the owner's own profile.
@MainActor
@Suite("Customer surface: model, requests, screens", .serialized)
struct IOSClientTests {
    // MARK: Model

    @Test func startLoadsBrandsAndTheCurrentBrandsPosts() async throws {
        let backend = FakeClientBackend()
        let model = await ClientTestKit.model(backend)
        let app = try #require(model.app)
        #expect(app.isClientSurface)
        #expect(model.brands.count == 2)
        #expect(app.brands.map(\.name) == ["Gituar", "Kahve Evi"], "the brand picker lists the customer's brands")
        #expect(model.currentBrand?.id == "b1")
        #expect(model.posts.map(\.id) == ["c1", "c2", "c3"])
        #expect(model.awaiting.map(\.id) == ["c1"])
        #expect(model.changesRequested.map(\.id) == ["c2"])
        #expect(backend.count("contents-b1") == 1)
        #expect(model.conversations.map(\.id) == ["cc1"])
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

    @Test func switchingBrandLoadsThatBrandAndIsRemembered() async throws {
        let backend = FakeClientBackend()
        let model = await ClientTestKit.model(backend)
        model.selectBrand("b2")
        await ClientTestKit.settle()
        #expect(model.currentBrand?.name == "Kahve Evi")
        #expect(model.posts.map(\.id) == ["d1"])
        #expect(model.app?.settings.lastBrandId == "b2")
        #expect(model.app?.posts.board.cards.map(\.id) == ["d1"], "the profile follows the brand")
    }

    @Test func offlineShowsTheDiskCopyAndActionsSayWhy() async {
        let backend = FakeClientBackend()
        backend.cachedPosts["b1"] = [FakeClientBackend.summary("old")]
        backend.offline = true
        backend.brandList = []
        let (app, _, _) = await ClientTestKit.app(backend)
        let model = app.clientModel!
        await model.start()
        #expect(model.isOffline)
        await #expect(throws: StudioAPIError.self) { _ = try await model.approve(FakeClientBackend.summary("c1"), comment: nil) }
        #expect(ClientErrors.describe(StudioAPIError.offline).contains("bağlantı"))
    }

    @Test func approvingSendsTheHashAndUpdatesTheListsAndTheProfile() async throws {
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
        #expect(model.app?.posts.card("c1")?.statusLabel == "Onaylandı", "the profile's card follows at once")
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

    @Test func signingOutAndExpiredSessionsForgetEverything() async throws {
        let backend = FakeClientBackend()
        let (app, _, store) = await ClientTestKit.app(backend)
        await app.load()
        #expect(app.clientModel != nil)
        _ = await app.signOut()
        #expect(app.clientModel == nil, "no customer data without its session")
        #expect(backend.cleared)
        #expect((try? store.load()) == nil)
        #expect(app.brands.isEmpty)

        let (again, _, _) = await ClientTestKit.app(FakeClientBackend())
        await again.load()
        await again.sessionRejected()
        #expect(again.clientModel == nil)
        #expect(again.sessionNotice != nil)
    }

    @Test func deletingTheAccountSignsOut() async throws {
        let backend = FakeClientBackend()
        let model = await ClientTestKit.model(backend)
        let app = try #require(model.app)
        try await model.deleteAccount(password: "uzun-bir-parola")
        #expect(backend.count("delete") == 1)
        #expect(app.clientModel == nil)
        #expect(app.settings.accountSession == nil)
        #expect(app.pendingRoute == .signIn)
    }

    // MARK: Profil: the owner's own screens and cells

    @Test func theCustomersProfileIsTheOwnersProfileWithItsCellsAndPages() async throws {
        let model = await ClientTestKit.model()
        let app = try #require(model.app)
        let grid = IOSPostsViewController(app: app)
        let window = ClientTestKit.host(UINavigationController(rootViewController: grid))
        defer { window.isHidden = true }
        await ClientTestKit.settle()
        // Gönderiler: the carousels (c1, c2); the Reel (c3) is on the Reels tab.
        #expect(grid.collectionView.numberOfItems(inSection: 1) == 2)
        let cell = grid.collectionView.cellForItem(at: IndexPath(item: 0, section: 1))
        #expect(cell is PostGridCell, "the same grid cell as the owner's")
        #expect(app.posts.permissions == .client)
        #expect(grid.navigationItem.rightBarButtonItems?.isEmpty ?? true, "no “+” (new posts) for a customer")
        // The cards carry every slide (a carousel read once per version) and the customer's state.
        let card = try #require(app.posts.card("c1"))
        #expect(card.renderedAssetIds == ["img-c1-0", "img-c1-1"])
        #expect(card.statusLabel == "Onayını bekliyor")
        #expect(PostActions.canApprove(card))
        // The feed, Reels and story pages are the owner's (zoom pages over the same cards).
        let feed = PostFeedViewController(app: app, ids: ["c1", "c2"], start: "c1", sourceFor: { _ in nil })
        #expect(feed.cards.count == 2)
        let reels = PostReelsViewController(app: app, ids: ["c3"], start: "c3", sourceFor: { _ in nil })
        #expect(reels.cards.first?.version?.slides.first?.html.contains("vid-c3") == true)
    }

    @Test func theCustomersPostMenuHasNoEditDeleteOrSchedule() async throws {
        let model = await ClientTestKit.model()
        let app = try #require(model.app)
        let host = UIViewController()
        let card = try #require(app.posts.card("c1"))
        let menu = PostActions(app: app, host: host).menu(for: card, source: nil)
        let titles = Self.titles(menu)
        #expect(titles.contains("Onayla"))
        #expect(titles.contains("Revize iste…"))
        #expect(titles.contains("Not bırak…"))
        for forbidden in ["Düzenle", "Zamanla", "Zamanı değiştir", "Çoğalt", "Sil…"] { #expect(!titles.contains(forbidden)) }
        // A post already decided: no "Onayla".
        let decided = try #require(app.posts.card("c2"))
        #expect(!Self.titles(PostActions(app: app, host: host).menu(for: decided, source: nil)).contains("Onayla"))
    }

    static func titles(_ menu: UIMenu) -> [String] {
        menu.children.flatMap { element -> [String] in
            if let sub = element as? UIMenu { return (sub.title.isEmpty ? [] : [sub.title]) + titles(sub) }
            if let action = element as? UIAction { return [action.title] }
            return []
        }
    }

    // MARK: Pages

    @Test func inboxListsWhatWaits() async throws {
        let model = await ClientTestKit.model()
        let inbox = ClientInboxViewController(app: model)
        let window = ClientTestKit.host(UINavigationController(rootViewController: inbox))
        defer { window.isHidden = true }
        await ClientTestKit.settle()
        #expect(inbox.collectionView.numberOfSections == 2)
        #expect(inbox.collectionView.numberOfItems(inSection: 0) == 1)
    }

    @Test func postPageShowsSlidesNotesAndPins() async throws {
        let model = await ClientTestKit.model()
        let detail = ClientPostPageViewController(app: model, contentId: "c1", summary: model.post("c1"))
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
        let detail = ClientPostPageViewController(app: model, contentId: "c3", summary: model.post("c3"))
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
        let composer = ClientFeedbackComposerViewController(app: model, content: content, mode: .requestChanges)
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

        let results = ClientResultsViewController(app: model)
        window = ClientTestKit.host(UINavigationController(rootViewController: results))
        await ClientTestKit.settle()
        #expect(results.performance?.posts == 3)
        #expect(backend.count("performance-30") == 1)
        window.isHidden = true

        let uploads = ClientUploadsViewController(app: model)
        window = ClientTestKit.host(UINavigationController(rootViewController: uploads))
        await uploads.load(force: true)
        #expect(uploads.uploads.map(\.id) == ["u1"])
        window.isHidden = true

        let account = ClientAccountViewController(app: model)
        window = ClientTestKit.host(UINavigationController(rootViewController: account))
        defer { window.isHidden = true }
        await ClientTestKit.settle(0.1)
        #expect(account.sections.count == 5)
        #expect(account.tableView.numberOfRows(inSection: 0) == 3)
    }

    // MARK: Chat with the agency

    @Test func clientChatShowsTheStreamAndSendsToTheAgency() async throws {
        let backend = FakeClientBackend()
        let model = await ClientTestKit.model(backend)
        let app = try #require(model.app)
        let chat = ClientChatViewController(app: app, client: model, conversationId: "cc1")
        let window = ClientTestKit.host(UINavigationController(rootViewController: chat))
        defer { window.isHidden = true }
        await ClientTestKit.settle()
        #expect(chat.rows.map(\.author) == [.client, .agency, .assistant], "hidden parts never show, authors stay apart")
        #expect(ClientChatCell.bubbleColor(.client) != ClientChatCell.bubbleColor(.agency))
        chat.type("Yeni post ne zaman?")
        await chat.send()
        #expect(backend.sent.last?.conversation == "cc1")
        #expect(backend.sent.last?.text == "Yeni post ne zaman?")
        #expect(chat.textView.text.isEmpty)
        #expect(chat.chat?.conversation.agentBusy == true)
    }

    @Test func aNewClientChatIsCreatedWithItsFirstMessage() async throws {
        let backend = FakeClientBackend()
        let model = await ClientTestKit.model(backend)
        let chat = ClientChatViewController(app: try #require(model.app), client: model, conversationId: nil)
        let window = ClientTestKit.host(UINavigationController(rootViewController: chat))
        defer { window.isHidden = true }
        chat.type("Merhaba")
        await chat.send()
        #expect(backend.count("createConversation") == 1)
        #expect(chat.conversationId == "cc-new")
        #expect(model.conversations.first?.id == "cc-new")
    }

    // MARK: Small rules

    @Test func uploadsRefuseFilesOverTheLimitBeforeSending() {
        let big = UploadFile(filename: "dev.jpg", mimeType: "image/jpeg", data: Data(count: AssetMimeRules.imageMaxBytes + 1))
        #expect(ClientUploadsViewController.sizeProblem(big) != nil)
        #expect(ClientUploadsViewController.sizeProblem(UploadFile(filename: "k.jpg", mimeType: "image/jpeg", data: Data(count: 10))) == nil)
    }

    @Test func formattingIsTurkish() {
        #expect(ClientFormat.metric(nil) == "—")
        #expect(ClientFormat.metric(1240) == "1.240")
        #expect(ClientFormat.metric(12_500) == "12,5 B")
        #expect(ClientFormat.dayHeader(Date()) == "Bugün")
        #expect(ClientContentState.awaitingApproval.label == "Onayını bekliyor")
    }
}
