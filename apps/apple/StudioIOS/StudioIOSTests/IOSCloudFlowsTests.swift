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
        private var onEnd: (@MainActor (URL?) -> Void)?
        func open(_ url: URL, onEnd: @escaping @MainActor (URL?) -> Void) {
            opened.append(url)
            self.onEnd = onEnd
        }
        func close() { onEnd = nil }
        /// The redirect sends the page back to the app; it closes by itself.
        func comesBack(_ url: URL) {
            let end = onEnd
            onEnd = nil
            end?(url)
        }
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

    /// The form reads what the cloud keeps (`oauth/config`): its App ID comes filled in, and the
    /// secret the cloud holds for that very ID is neither shown nor sent; another ID asks for one.
    @Test func theFormTakesTheCloudsIdAndLeavesItsSecretThere() async throws {
        let (app, backend) = await makeApp()
        let flow = SocialConnectFlow(service: app.dataService, browser: StandInBrowser())
        let meta = SocialConnectFormViewController(app: app, platform: .meta, flow: flow, brandId: SampleData.mtm, clientId: "1688")
        meta.loadViewIfNeeded()
        #expect(meta.cloud == .loading)
        #expect(!meta.showsSecret, "nothing asked while the cloud is read")
        #expect(meta.navigationItem.rightBarButtonItem?.isEnabled == false)
        await meta.waitForConfig()
        #expect(await backend.cloudFlowLog.contains("config"))
        #expect(meta.clientIdText == "4242424242", "the cloud's App ID replaces the Mac's")
        #expect(meta.cloudHasSecret && !meta.showsSecret)
        #expect(meta.tableView(meta.tableView, numberOfRowsInSection: 2) == 0, "no secret row")
        #expect(meta.input == OAuthFlowStart(platform: .meta, brandId: SampleData.mtm, clientId: "4242424242"))
        #expect(meta.navigationItem.rightBarButtonItem?.isEnabled == true)

        // Another App ID needs its own secret: the row comes back; the cloud's ID hides it again.
        meta.type(clientId: "1688")
        #expect(meta.showsSecret)
        #expect(meta.tableView(meta.tableView, numberOfRowsInSection: 2) == 1)
        meta.type(clientId: "4242424242")
        #expect(!meta.showsSecret)

        // LinkedIn: nothing in the cloud, so the Client ID and its secret are asked.
        let linkedIn = SocialConnectFormViewController(app: app, platform: .linkedin, flow: flow, brandId: SampleData.mtm, clientId: nil)
        linkedIn.loadViewIfNeeded()
        await linkedIn.waitForConfig()
        #expect(linkedIn.clientIdText.isEmpty)
        #expect(linkedIn.showsSecret)

        // The cloud could not be read: as before, the secret shown (Meta may leave it empty).
        let offline = SocialConnectFormViewController(app: app, platform: .meta, flow: flow, brandId: SampleData.mtm, clientId: "1688")
        offline.loadViewIfNeeded()
        offline.apply(nil)
        #expect(offline.showsSecret)
        #expect(offline.clientIdText == "1688")
    }

    /// The login page comes back by itself (`studio://oauth-done`) and the flow moves on with one
    /// read; the same link opened from outside the page does nothing in the app.
    @Test func theWayBackClosesThePageAndOpensNothingElse() async throws {
        let (app, backend) = await cloudOwnerApp()
        let accounts = SettingsAccountsViewController(app: app)
        let browser = StandInBrowser()
        accounts.connect = SocialConnectFlow(service: backend, browser: browser, pollInterval: .seconds(10))
        let nav = UINavigationController(rootViewController: accounts)
        let window = ClientTestKit.host(nav)
        defer { window.isHidden = true }
        try await accounts.connect.start(OAuthFlowStart(platform: .linkedin, brandId: SampleData.mtm, clientId: "77abc", clientSecret: "s3cret"))
        #expect(await backend.lastOAuthStart?.returnTo == .app)
        let id = try #require(await backend.oauthFlows.keys.first)
        browser.comesBack(URL(string: "studio://oauth-done?flow=\(id)&status=connected")!)
        await waitUntil { accounts.rowTitles.contains("Bağlandı") }
        #expect(accounts.rowTitles.contains("Bağlandı"))
        #expect(await backend.cloudFlowLog.filter { $0 == "follow-\(id)" }.count == 1)

        // From Safari, Messages, anywhere: taken by no other link handling, no screen opens.
        let before = app.surfaceRevision
        #expect(app.openLink(URL(string: "studio://oauth-done?flow=\(id)&status=connected")!))
        #expect(app.pendingInvite == nil && app.pendingInviteToken == nil && app.linkNotice == nil)
        #expect(app.surfaceRevision == before)
    }

    // MARK: The canvas worker follows the account

    /// Signing in or out while the app is open asks the canvas worker again at once (the
    /// scene's `onConnectionReset`), not only when the app next comes to the front.
    @Test func everyStartOverAsksTheCanvasWorkerAgain() async throws {
        let (app, _, _) = await ClientTestKit.app(
            session: nil, me: (ClientTestKit.user(role: .owner, id: "user-owner", brands: []), AccessInfo.fallback(role: .owner)))
        var resets: [Bool] = []
        // As the scene sets it (tests decide without starting a connection).
        app.onConnectionReset = { resets.append(PhoneCanvasWorker.shared.mayRun($0)) }
        let worker = PhoneCanvasWorker.shared
        #expect(!worker.mayRun(app), "signed out: no worker")

        // Signed in while the app is open (what `signIn` does once the server answered; a server
        // that never answers: nothing leaves the simulator).
        try app.settings.saveAccountSession(ClientTestKit.account(
            role: .owner, access: AccessInfo.fallback(role: .owner), server: URL(string: "https://studio-api.invalid")!, userId: "user-owner"))
        app.reconnect()
        let eligible = WecraWebHost.isAvailable && worker.isEnabled && !worker.editorOpen
        #expect(resets == [eligible], "the worker is asked at once with the new account")
        #expect(app.isCloud && app.surface.isOwner)

        // Signed out: asked again, and it may not run.
        _ = await app.signOut(timeout: .milliseconds(200))
        #expect(resets == [eligible, false])
        #expect(!worker.mayRun(app))
        #expect(!worker.isRunning)
    }

    // MARK: Kontroller: "Görselden okuma" and what the phone does not know

    /// Saving the brand's check settings on the phone keeps what the Mac set that this build
    /// cannot name (a check, a field), and "Görselden okuma" has its switch.
    @Test func savingChecksOnThePhoneKeepsWhatTheMacSet() async throws {
        let (app, backend) = await makeApp()
        await backend.setCheckSettings(BrandCheckSettings(
            brandId: SampleData.mtm, disabledChecks: ["visual.vision", "layout.motion"], strictness: .unknown,
            unknownFields: ["visionBudget": .object(["perMonth": .number(25)])], unknownStrictness: "paranoid"))
        let model = BrandPageModel(app: app, brandId: SampleData.mtm)
        await model.load()
        let screen = BrandChecksViewController(model: model)
        let nav = UINavigationController(rootViewController: screen)
        let window = ClientTestKit.host(nav)
        defer { window.isHidden = true }
        await waitUntil { texts(in: screen.view).contains("Görselden okuma") }
        #expect(texts(in: screen.view).contains("Görselden okuma"))
        #expect(model.checks?.isEnabled("visual.vision") == false, "switched off on the Mac")

        model.changeChecks { $0.bannedWords.append("bedava") }
        await waitUntil { model.settingsSave == .saved }
        let saved = try await backend.checkSettings(brandId: SampleData.mtm)
        #expect(saved.bannedWords == ["bedava"])
        #expect(saved.disabledChecks == ["visual.vision", "layout.motion"], "still off after the phone's save")
        #expect(saved.unknownStrictness == "paranoid")
        #expect(saved.unknownFields["visionBudget"] == .object(["perMonth": .number(25)]))
    }

    /// The Kontroller list of a post: a finding read from the picture says where it was seen and
    /// carries "AI · görsel".
    @Test func aVisionFindingShowsItsPlaceAndPill() async throws {
        let result = ContentCheckResult(
            checkId: "layout.overflow", category: .layout, status: .fail, message: "Başlık kesilmiş.",
            refs: [CheckRef(slide: 0, layer: "headline")], source: "model",
            evidence: ["rule": .string("vision"), "where": .string("başlık, sol üst")])
        #expect(ContentChecks.placeLabel(result) == "Slayt 1 · headline · başlık, sol üst")
        #expect(ContentChecks.modelPill(result) == "AI · görsel")
        #expect(ContentChecks.label("visual.vision") == "Görselden okuma")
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
