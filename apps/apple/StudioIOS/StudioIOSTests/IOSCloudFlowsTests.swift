import StudioKit
import Testing
import UIKit
@testable import StudioIOS

/// The 2026-12-04 additions on the phone: plan → takvim from the plan card, connecting Meta /
/// LinkedIn from Ayarlar → Hesaplar in cloud mode (the owner), a reel's music, the overall budget
/// error. Sample data, a stand-in browser; nothing leaves the simulator.
@Suite("StudioIOS cloud flows", .serialized)
@MainActor
struct IOSCloudFlowsTests {
    private func makeApp(data: SampleData = SampleData(), credential: DeviceCredential? = nil) async -> (IOSAppModel, SampleBackend) {
        let backend = SampleBackend(data: data, uploadDelay: .zero)
        let defaults = UserDefaults(suiteName: "studio.ios.cloudflows.\(UUID().uuidString)")!
        let settings = IOSAppSettings(defaults: defaults, tokenStore: InMemoryDeviceTokenStore(credential), useSampleData: true)
        let app = IOSAppModel(settings: settings, conversationService: backend, dataService: backend, notifier: IOSNotifier(delivering: .silent))
        // Screens hosted in a window outlive the test; they hold the app unowned.
        ClientTestKit.retained.append(app)
        await app.load()
        app.posts.month = MonthKey(year: 2026, month: 11)
        await app.posts.load()
        return (app, backend)
    }

    /// The owner signed in to the cloud (sample services behind it).
    private func cloudOwnerApp() async -> (IOSAppModel, SampleBackend) {
        let access = AccessInfo.fallback(role: .owner)
        let (app, backend, _) = await ClientTestKit.app(
            session: ClientTestKit.account(role: .owner, access: access, userId: "user-owner"),
            me: (ClientTestKit.user(role: .owner, id: "user-owner", brands: []), access))
        await app.load()
        return (app, backend)
    }

    /// Every label's and button's text in a view tree.
    private func texts(in view: UIView) -> [String] {
        var found: [String] = []
        if let label = view as? UILabel, let text = label.text { found.append(text) }
        if let button = view as? UIButton, let title = button.configuration?.title ?? button.title(for: .normal) { found.append(title) }
        for sub in view.subviews { found += texts(in: sub) }
        return found
    }

    private func waitUntil(_ done: () -> Bool) async {
        for _ in 0..<200 where !done() { try? await Task.sleep(for: .milliseconds(10)) }
    }

    // MARK: Plan → takvim

    @Test func theAcceptedPlanCardOffersSchedulingItsApprovedPosts() async throws {
        let (app, _) = await makeApp()
        let model = app.conversationModel(SampleData.kasimConversation)
        await waitUntil { model.state != nil }
        let accepted = try #require(model.state?.plans.first { $0.status == .accepted })
        #expect(model.approvedToSchedule(accepted) == 2, "Soru cevap and Ay sonu are approved")
        let context = ChatCellContext(model: model, onMention: { _ in }, onAttachment: { _, _ in }, onOpenPost: { _ in }, onEditPlan: { _ in })
        let card = ChatViews.planCard(accepted, context: context)
        #expect(texts(in: card).contains("Onaylananları zamanla (2)"))
        // A proposed plan has nothing to schedule yet.
        let proposed = try #require(model.state?.plans.first { $0.status == .proposed })
        #expect(model.approvedToSchedule(proposed) == 0)
        #expect(!texts(in: ChatViews.planCard(proposed, context: context)).contains { $0.hasPrefix("Onaylananları zamanla") })
    }

    @Test func theSheetPreflightsThenSchedules() async throws {
        let (app, backend) = await makeApp()
        let plan = try #require(SampleData().plans.first { $0.status == .accepted })
        let sheet = PlanScheduleSheetViewController(app: app, plan: plan)
        let nav = UINavigationController(rootViewController: sheet)
        let window = ClientTestKit.host(nav)
        defer { window.isHidden = true }
        await sheet.model.waitForPreview()
        await waitUntil { texts(in: sheet.view).contains { $0.hasPrefix("3 post zamanlanacak") } }
        let shown = texts(in: sheet.view)
        #expect(shown.contains("3 post zamanlanacak (5 hesap). 9 onaylanmamış post atlandı."))
        #expect(shown.contains("9 onaylanmamış post atlanacak; zamanlanması için önce onaylanmalı."))
        #expect(shown.contains("Onaylanmamış"))
        #expect(shown.contains("3 postu zamanla"))
        #expect(shown.contains { $0.hasPrefix("Saatler: ") })
        #expect(await backend.cloudFlowLog == ["schedule-plan-kasim-taslak-dry"], "only the preflight until the button")
        let done = try #require(await sheet.model.schedule())
        #expect(done.counts.posts == 3)
        #expect(await backend.cloudFlowLog.last == "schedule-plan-kasim-taslak")
    }

    @Test func customersNeverScheduleAPlan() async {
        let (client, _, _) = await ClientTestKit.app()
        #expect(!client.surface.canSchedulePlan(brandId: "b1"))
        let admin = await ClientTestKit.app(session: ClientTestKit.account(role: .member, access: ClientTestKit.adminAccess),
                                            me: (ClientTestKit.user(role: .member, brands: ["b1"]), ClientTestKit.adminAccess)).0
        #expect(admin.surface.canSchedulePlan(brandId: "b1"))
        #expect(!admin.surface.canSchedulePlan(brandId: "b-other"), "an Admin only on its own brands")
    }

    // MARK: Hesaplar → Hesap bağla

    @MainActor
    final class StandInBrowser: OAuthBrowser {
        var opened: [URL] = []
        private var onClose: (@MainActor () -> Void)?
        func open(_ url: URL, onClose: @escaping @MainActor () -> Void) {
            opened.append(url)
            self.onClose = onClose
        }
        func close() { onClose = nil }
    }

    @Test func theOwnerConnectsMetaFromTheAccountsScreen() async throws {
        let (app, backend) = await cloudOwnerApp()
        #expect(app.isCloud && app.surface.isOwner)
        let accounts = SettingsAccountsViewController(app: app)
        let browser = StandInBrowser()
        accounts.connect = SocialConnectFlow(service: backend, browser: browser, pollInterval: .milliseconds(10))
        let nav = UINavigationController(rootViewController: accounts)
        let window = ClientTestKit.host(nav)
        defer { window.isHidden = true }
        accounts.rebuild()
        #expect(accounts.rowTitles.contains("Instagram ve Facebook bağla"))
        #expect(accounts.rowTitles.contains("LinkedIn bağla"))
        #expect(accounts.sections.contains { $0.header == "Hesap bağla" })

        try await accounts.connect.start(OAuthFlowStart(platform: .meta, brandId: SampleData.mtm, clientId: "1688", clientSecret: "s3cret"))
        accounts.rebuild()
        #expect(accounts.rowTitles.contains("Giriş bekleniyor"))
        #expect(accounts.rowTitles.contains("Vazgeç"))
        #expect(!accounts.rowTitles.contains("LinkedIn bağla"), "one login at a time")
        #expect(browser.opened.count == 1)

        // The redirect came: the Page pick opens over the screen.
        await waitUntil { (accounts.presentedViewController as? UINavigationController)?.topViewController is MetaPagePickerViewController }
        let picker = try #require((accounts.presentedViewController as? UINavigationController)?.topViewController as? MetaPagePickerViewController)
        picker.loadViewIfNeeded()
        picker.rebuild()
        #expect(picker.rowTitles.contains("Bu Sayfada yayın yetkin yok"))
        #expect(picker.picked == [MetaPageSelection(pageId: "1022", facebook: true, instagram: true)])
        #expect(picker.isModalInPresentation, "closing is Vazgeç, not a swipe")

        await accounts.connect.confirm(picker.picked)
        await waitUntil { accounts.rowTitles.contains("Bağlandı") }
        #expect(accounts.rowTitles.contains("Bağlandı"))
        #expect(accounts.rowTitles.contains("Instagram ve Facebook bağla"))
        #expect(await backend.cloudFlowLog.contains { $0.hasPrefix("confirm-") })
    }

    @Test func theFormSendsTheIdsAndNeverKeepsTheSecret() async throws {
        let (app, _) = await makeApp()
        let flow = SocialConnectFlow(service: app.dataService, browser: StandInBrowser())
        let meta = SocialConnectFormViewController(app: app, platform: .meta, flow: flow, brandId: SampleData.mtm, clientId: " 1688 ")
        meta.loadViewIfNeeded()
        #expect(meta.input == OAuthFlowStart(platform: .meta, brandId: SampleData.mtm, clientId: "1688"))
        #expect(meta.input?.clientSecret == nil, "Meta may leave the secret to the cloud")
        let linkedIn = SocialConnectFormViewController(app: app, platform: .linkedin, flow: flow, brandId: "nope", clientId: nil)
        linkedIn.loadViewIfNeeded()
        #expect(linkedIn.input == nil, "no Client ID yet")
        #expect(linkedIn.title == "LinkedIn bağla")
    }

    @Test func anAdminKeepsTheOwnerNoteAndAPairedPhoneConnectsOnTheMac() async {
        let admin = await ClientTestKit.app(session: ClientTestKit.account(role: .member, access: ClientTestKit.adminAccess),
                                            me: (ClientTestKit.user(role: .member, brands: ["b1"]), ClientTestKit.adminAccess)).0
        let adminRows = SettingsAccountsViewController(app: admin).buildSections().flatMap(\.rows).map(\.title)
        #expect(adminRows.contains("Yeni hesap bağlama"))
        #expect(!adminRows.contains("LinkedIn bağla"))

        let paired = DeviceCredential(token: "sdt_test", deviceId: "d-1", serverURL: URL(string: "http://192.168.1.20:8791")!, serverName: "Mac", macId: "mac-1")
        let (mac, _) = await makeApp(credential: paired)
        #expect(!mac.isCloud)
        let macRows = SettingsAccountsViewController(app: mac).buildSections().flatMap(\.rows).map(\.title)
        #expect(!macRows.contains("Instagram ve Facebook bağla"), "paired with a Mac, the browser sign-in runs on the Mac")
        #expect(macRows.contains("App ID"))
    }

    // MARK: Reels music

    @Test func aReelShowsItsMusicWithAChangeMenu() async throws {
        var data = SampleData()
        let index = try #require(data.contents.firstIndex { $0.id == "post-02a" })
        data.contents[index].type = .reel
        let (app, backend) = await makeApp(data: data)
        let spec = #"{"recipe":"motion_graphics","hook":"Hasat","durationMs":9000,"composition":{"music":{"source":"asset","name":"Hasat","trackId":"mt-hasat","startMs":0}}}"#
        let html = #"<main data-artboard data-video-asset-id="v1" data-reel-recipe="motion_graphics" data-reel-spec-b64="\#(Data(spec.utf8).base64EncodedString())"></main>"#
        _ = try await backend.storeVersion(contentId: "post-02a", slides: [Slide(html: html, width: 1080, height: 1920, renderedAssetId: "cover")])
        await app.posts.load()
        let card = try #require(app.posts.card("post-02a"))
        let detail = IOSPostDetailViewController(app: app, card: card)
        let nav = UINavigationController(rootViewController: detail)
        let window = ClientTestKit.host(nav)
        defer { window.isHidden = true }
        await waitUntil { texts(in: detail.view).contains("Müzik") }
        let shown = texts(in: detail.view)
        #expect(shown.contains("Müzik"))
        #expect(shown.contains("Hasat"))
        #expect(shown.contains("Değiştir"))
        #expect(shown.contains { $0.hasPrefix("Yeni parça videonun girişine") })
        #expect(detail.session.reelMusicBlocker == nil)
    }

    @Test func theOverallBudgetReadsLikeTheBrandCap() {
        let error = StudioAPIError.from(status: 409, body: Data(#"{"error":{"code":"ai_budget_exhausted","message":"Aylık yapay zekâ bütçesi doldu"}}"#.utf8))
        #expect(IOSAppModel.describe(error) == StudioAPIError.aiBudgetMessage)
        #expect(IOSSettingsStore.describe(error) == StudioAPIError.aiBudgetMessage)
    }
}
