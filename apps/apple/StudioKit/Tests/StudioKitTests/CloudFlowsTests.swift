import Foundation
import Testing
@testable import StudioKit

/// The phone's side of the 2026-12-04 API additions: the overall AI budget error, plan → takvim,
/// the cloud's account connect flow (followed only while the login page is open) and a reel's
/// music.
@Suite("Cloud flows: budget, plan schedule, account connect, reel music")
struct CloudFlowsTests {
    private func client(_ handler: @escaping StubURLProtocol.Handler) -> (APIClient, String) {
        let host = uniqueHost()
        let session = StubURLProtocol.session(host: host, handler: handler)
        return (APIClient(baseURL: URL(string: "http://\(host):8787/")!, auth: NoAuth(), session: session), host)
    }

    private static func json(_ body: Data) throws -> [String: Any] {
        try #require(try JSONSerialization.jsonObject(with: body) as? [String: Any])
    }

    // MARK: Budget

    @MainActor
    @Test func theOverallBudgetHasItsOwnPlainMessage() {
        let body = Data(#"{"error":{"code":"ai_budget_exhausted","message":"Aylık yapay zekâ bütçesi doldu (12,40 $ / 10,00 $) ve “Bütçe dolunca dur” açık; yeni ücretli iş başlatılmadı."}}"#.utf8)
        let error = StudioAPIError.from(status: 409, body: body)
        #expect(error.code == .aiBudgetExhausted)
        #expect(error.isAIBudgetExhausted && error.isBudgetExhausted && !error.isBrandBudgetExhausted)
        #expect(error.errorDescription == StudioAPIError.aiBudgetMessage)
        #expect(StudioAPIError.aiBudgetMessage.contains("Bütçe dolunca dur"))
        // The brand cap keeps its own sentence; both read the same way.
        let cap = StudioAPIError.from(status: 409, body: Data(#"{"error":{"code":"brand_budget_exhausted","message":"x"}}"#.utf8))
        #expect(cap.isBudgetExhausted && !cap.isAIBudgetExhausted)
        #expect(cap.errorDescription == StudioAPIError.brandBudgetMessage)
        for message in [StudioAPIError.brandBudgetMessage, StudioAPIError.aiBudgetMessage] {
            #expect(message.contains("Yeni üretim için süper admin"))
            #expect(message.hasSuffix("ay başını beklemelisin."))
        }
        #expect(PostEditSession.describe(error) == StudioAPIError.aiBudgetMessage)
    }

    // MARK: Requests

    @Test func planScheduleSendsTheDryRunAndTheAccounts() async throws {
        let answer = Data(#"{"planId":"p1","dryRun":true,"basis":"own","basisNote":"Son 180 gün","entries":[{"itemId":"i1","contentId":"c1","title":"Hasat","date":"2026-12-10","scheduledAt":"2026-12-10T16:00:00.000Z","targets":[{"socialAccountId":"a1","platform":"instagram","handle":"mtm","status":"blocked","scheduleId":null,"errors":["Açıklama çok uzun."]}],"skipped":null,"note":"Açıklama çok uzun."},{"itemId":"i2","contentId":"c2","title":"Bayi","date":null,"scheduledAt":null,"targets":[],"skipped":"not_approved","note":"Onaylanmamış"}],"counts":{"posts":1,"schedules":1,"notApproved":1,"skipped":0,"problems":1},"summary":"1 post zamanlanacak. 1 onaylanmamış post atlandı. 1 postun ön kontrolünde sorun var."}"#.utf8)
        let (api, host) = client { _, _ in .init(status: 200, body: answer) }
        let result = try await api.schedulePlan("p 1", PlanScheduleInput(socialAccountIds: ["a1"], dryRun: true))
        let (request, body) = try #require(StubURLProtocol.recorded(host: host).first)
        #expect(request.httpMethod == "POST")
        #expect(request.url?.path == "/api/plans/p 1/schedule")
        let sent = try Self.json(body)
        #expect(sent["dryRun"] as? Bool == true)
        #expect(sent["socialAccountIds"] as? [String] == ["a1"])
        #expect(sent["itemIds"] == nil)
        #expect(result.basis == .own)
        #expect(result.entries[0].problem == "Açıklama çok uzun.")
        #expect(result.entries[1].skipped == .notApproved)
        #expect(PlanScheduleModel.entryDetail(result.entries[1]) == "Onaylanmamış")
        #expect(PlanScheduleModel.entryDetail(result.entries[0]).hasSuffix(" · sorun var"))
        #expect(result.summary.hasPrefix("1 post zamanlanacak"))
    }

    @Test func connectFlowRequests() async throws {
        let flow = #"{"id":"f1","platform":"meta","brandId":"b1","status":"pending","expiresAt":"2026-12-04T10:30:00.000Z","pages":[],"missingScopes":[],"longLived":false,"connectedAccounts":[],"error":null}"#
        let (api, host) = client { request, _ in
            let body = request.url?.path == "/api/social-accounts/oauth/start"
                ? #"{"flow":\#(flow),"authorizeUrl":"https://www.facebook.com/v21.0/dialog/oauth?state=x","redirectUri":"https://api.example.com/api/oauth/meta/callback"}"#
                : flow
            return .init(status: 200, body: Data(body.utf8))
        }
        let started = try await api.startOAuthFlow(OAuthFlowStart(platform: .meta, brandId: "b1", clientId: " 1688 ", clientSecret: "  ", returnTo: .app))
        #expect(started.authorizeUrl.host == "www.facebook.com")
        _ = try await api.oauthFlow("f1")
        _ = try await api.confirmOAuthFlow("f1", OAuthFlowConfirm(selections: [MetaPageSelection(pageId: "p1", facebook: true, instagram: false)]))
        _ = try await api.cancelOAuthFlow("f1")
        let recorded = StubURLProtocol.recorded(host: host)
        #expect(recorded.map { "\($0.0.httpMethod ?? "") \($0.0.url?.path ?? "")" } == [
            "POST /api/social-accounts/oauth/start", "GET /api/social-accounts/oauth/f1",
            "POST /api/social-accounts/oauth/f1/confirm", "POST /api/social-accounts/oauth/f1/cancel",
        ])
        let start = try Self.json(recorded[0].1)
        #expect(start["clientId"] as? String == "1688")
        #expect(start["clientSecret"] == nil, "a blank secret is left out (the API may have its own)")
        #expect(start["platform"] as? String == "meta")
        #expect(start["returnTo"] as? String == "app")
        let plain = try JSONSerialization.jsonObject(with: JSONEncoder().encode(OAuthFlowStart(platform: .linkedin, brandId: "b1", clientId: "x"))) as? [String: Any]
        #expect(plain?["returnTo"] == nil, "no returnTo unless asked (the API's result page)")
        let confirm = try Self.json(recorded[2].1)
        let selections = try #require(confirm["selections"] as? [[String: Any]])
        #expect(selections.first?["pageId"] as? String == "p1")
    }

    @Test func musicTracksAreAskedForTheBrand() async throws {
        let (api, host) = client { _, _ in .init(status: 200, body: Data(#"{"items":[],"generationEnabled":true,"canManageGlobal":false}"#.utf8)) }
        let list = try await api.musicTracks(brandId: "b1")
        #expect(list.generationEnabled)
        let request = try #require(StubURLProtocol.recorded(host: host).first?.0)
        #expect(request.url?.path == "/api/music/tracks")
        #expect(request.url?.query == "brandId=b1")
    }

    // MARK: Plan → takvim

    @Test func onlyApprovedPostsCountAndConnectedAccountsAreOffered() {
        let data = SampleData()
        let plan = try! #require(data.plans.first { $0.status == .accepted })
        let statuses = Dictionary(uniqueKeysWithValues: data.contents.map { ($0.id, $0.status) })
        #expect(PlanScheduling.approvedUnscheduled(plan, status: { statuses[$0] }) == 2)
        var proposed = plan
        proposed.status = .proposed
        #expect(PlanScheduling.approvedUnscheduled(proposed, status: { statuses[$0] }) == 0)
        let offered = PlanScheduling.accounts(for: plan, among: data.accounts)
        #expect(offered.map(\.id) == ["sa-ig", "sa-fb"], "LinkedIn is not on the plan; another brand's account never")
    }

    @MainActor
    @Test func theSheetShowsThePreflightAndSchedulesOnlyAfterIt() async throws {
        let backend = SampleBackend(data: SampleData(), uploadDelay: .zero)
        let data = SampleData()
        let plan = try #require(data.plans.first { $0.status == .accepted })
        let model = PlanScheduleModel(plan: plan, accounts: data.accounts, service: backend)
        #expect(model.selected == ["sa-ig", "sa-fb"])
        #expect(!model.canSchedule, "nothing is scheduled before the preflight")
        model.refreshPreview()
        #expect(model.isChecking)
        await model.waitForPreview()
        let preview = try #require(model.preview)
        #expect(preview.dryRun)
        #expect(preview.counts.notApproved == 9)
        #expect(preview.counts.posts == 3)
        #expect(model.scheduleTitle == "3 postu zamanla")
        #expect(model.canSchedule)

        // Facebook off: the post already waiting on Instagram has nothing left to schedule.
        model.setAccount("sa-fb", on: false)
        await model.waitForPreview()
        #expect(model.preview?.counts.posts == 2)
        #expect(model.preview?.entries.contains { $0.skipped == .alreadyScheduled } == true)
        model.setAccount("sa-ig", on: false)
        await model.waitForPreview()
        #expect(model.preview == nil && !model.canSchedule)
        model.setAccount("sa-ig", on: true)
        await model.waitForPreview()

        let done = try #require(await model.schedule())
        #expect(!done.dryRun)
        #expect(done.counts.posts == 2)
        #expect(done.summary == "2 post zamanlandı. 9 onaylanmamış post atlandı. 1 post başka nedenle atlandı.")
        #expect(await backend.cloudFlowLog == ["schedule-plan-kasim-taslak-dry", "schedule-plan-kasim-taslak-dry", "schedule-plan-kasim-taslak-dry", "schedule-plan-kasim-taslak"])
        let scheduled = try await backend.schedules(brandId: SampleData.mtm).filter { $0.socialAccountId == "sa-ig" }
        #expect(scheduled.count == 3)
    }

    @MainActor
    @Test func aRefusedPreflightIsShownAndBlocksScheduling() async throws {
        let backend = SampleBackend(data: SampleData(), uploadDelay: .zero)
        var plan = try #require(SampleData().plans.first { $0.status == .accepted })
        plan.id = "plan-yok"
        let model = PlanScheduleModel(plan: plan, accounts: SampleData().accounts, service: backend)
        model.refreshPreview()
        await model.waitForPreview()
        #expect(model.previewError == "Kayıt bulunamadı.")
        #expect(!model.canSchedule)
        #expect(await model.schedule() == nil)
    }

    // MARK: Account connect

    @MainActor
    final class FakeBrowser: OAuthBrowser {
        var opened: [URL] = []
        var closed = 0
        private var onEnd: (@MainActor (URL?) -> Void)?

        func open(_ url: URL, onEnd: @escaping @MainActor (URL?) -> Void) {
            opened.append(url)
            self.onEnd = onEnd
        }

        func close() {
            closed += 1
            onEnd = nil
        }

        var isOpen: Bool { onEnd != nil }

        /// The person closes the login page.
        func userCloses() {
            let end = onEnd
            onEnd = nil
            end?(nil)
        }

        /// The redirect sends the page back to the app (`studio://oauth-done?…`): it closes itself.
        func comesBack(_ url: URL) {
            let end = onEnd
            onEnd = nil
            end?(url)
        }
    }

    @MainActor
    private func waitFor(_ flow: SocialConnectFlow, _ done: (SocialConnectFlow.Phase) -> Bool) async {
        for _ in 0..<400 where !done(flow.phase) {
            try? await Task.sleep(for: .milliseconds(5))
        }
    }

    @MainActor
    @Test func aMissingSecretIsAskedForAndNothingOpens() async throws {
        let backend = SampleBackend(data: SampleData(), uploadDelay: .zero)
        let browser = FakeBrowser()
        let flow = SocialConnectFlow(service: backend, browser: browser, pollInterval: .milliseconds(5))
        do {
            try await flow.start(OAuthFlowStart(platform: .meta, brandId: SampleData.mtm, clientId: "1688"))
            Issue.record("the start should need the secret")
        } catch {
            #expect(SocialConnectFlow.needsSecret(error))
        }
        #expect(flow.phase == .idle)
        #expect(browser.opened.isEmpty)
        #expect(!SocialConnectFlow.needsSecret(StudioAPIError.server(status: 400, code: .validationError, message: "x", issues: [])))
    }

    @MainActor
    @Test func theCloudsOwnSecretIsNotAskedForItsAppId() async throws {
        let backend = SampleBackend(data: SampleData(), uploadDelay: .zero)
        let config = try await backend.oauthAppConfig()
        #expect(config.clientId(for: .meta) == "4242424242")
        #expect(config.hasSecret(for: .meta, clientId: " 4242424242 "))
        #expect(!config.hasSecret(for: .meta, clientId: "1688"), "another App ID needs its own secret")
        #expect(!config.hasSecret(for: .linkedin, clientId: "4242424242"))
        #expect(config.clientId(for: .linkedin) == nil)
        let browser = FakeBrowser()
        let flow = SocialConnectFlow(service: backend, browser: browser, pollInterval: .milliseconds(5))
        try await flow.start(OAuthFlowStart(platform: .meta, brandId: SampleData.mtm, clientId: "4242424242"))
        #expect(flow.phase == .waiting(.meta))
        let sent = try #require(await backend.lastOAuthStart)
        #expect(sent.clientSecret == nil)
        #expect(sent.returnTo == .app, "the redirect comes back to the app")
        flow.cancel()

        // The API's answer (OAuthAppConfig): a secret is only ever there or not.
        let decoded = try StudioJSON.decoder().decode(OAuthAppConfig.self, from: Data(#"{"meta":{"appId":"1688702","secretConfigured":true},"linkedin":{"clientId":null,"secretConfigured":false}}"#.utf8))
        #expect(decoded.clientId(for: .meta) == "1688702")
        #expect(decoded.hasSecret(for: .meta, clientId: "1688702"))
        #expect(!decoded.hasSecret(for: .linkedin, clientId: ""))
    }

    @Test func theReturnLinkIsOnlyTheFlowsWayBack() throws {
        let back = try #require(OAuthAppReturn(url: URL(string: "studio://oauth-done?flow=oauth-7&status=ready")!))
        #expect(back.flowId == "oauth-7")
        #expect(back.status == .ready)
        #expect(OAuthAppReturn(url: URL(string: "studio://oauth-done?flow=oauth-7&status=paused")!)?.status == .unknown)
        #expect(OAuthAppReturn(url: URL(string: "studio://oauth-done?status=connected")!) == nil, "no flow id")
        #expect(OAuthAppReturn(url: URL(string: "studio://oauth-done?flow=%20&status=connected")!) == nil)
        #expect(OAuthAppReturn(url: URL(string: "studio://open/oauth-done?flow=a")!) == nil)
        #expect(OAuthAppReturn(url: URL(string: "https://oauth-done/?flow=a")!) == nil)
        // The app's other `studio://` links do not take it (and it takes none of theirs).
        let link = URL(string: "studio://oauth-done?flow=oauth-7&status=connected")!
        #expect(OAuthAppReturn.isReturnLink(link))
        #expect(StudioLink(url: link) == nil)
        #expect(!PairingInvite.isPairingLink(link))
        #expect(!OAuthAppReturn.isReturnLink(StudioLink.post("p1").url))
        #expect(!OAuthAppReturn.isReturnLink(URL(string: "studio://pair?v=1")!))
        #expect(!OAuthAppReturn.isReturnLink(URL(string: "studio://invite?token=sui_x")!))
    }

    @MainActor
    @Test func theLoginComesBackToTheAppAndTheFlowIsReadOnce() async throws {
        let backend = SampleBackend(data: SampleData(), uploadDelay: .zero)
        let browser = FakeBrowser()
        // Following every 10 s: the way back comes long before the fallback's first look.
        let flow = SocialConnectFlow(service: backend, browser: browser, pollInterval: .seconds(10))
        try await flow.start(OAuthFlowStart(platform: .meta, brandId: SampleData.mtm, clientId: "1688", clientSecret: "s3cret"))
        #expect(flow.phase == .waiting(.meta))
        let id = try #require(await backend.oauthFlows.keys.first)
        browser.comesBack(URL(string: "studio://oauth-done?flow=\(id)&status=ready")!)
        await waitFor(flow) { if case .picking = $0 { true } else { false } }
        guard case .picking(let pick) = flow.phase else {
            Issue.record("expected the Page pick, got \(flow.phase)")
            return
        }
        #expect(pick.flowId == id)
        #expect(!browser.isOpen)
        let log = await backend.cloudFlowLog
        #expect(log.filter { $0 == "follow-\(id)" }.count == 1, "read once after the way back: \(log)")
        flow.cancel()
    }

    @MainActor
    @Test func aWayBackForAnotherFlowIsNotTaken() async throws {
        let backend = SampleBackend(data: SampleData(), uploadDelay: .zero)
        await backend.holdOAuthRedirect(looks: 1_000)
        let browser = FakeBrowser()
        let flow = SocialConnectFlow(service: backend, browser: browser, pollInterval: .seconds(10))
        try await flow.start(OAuthFlowStart(platform: .linkedin, brandId: SampleData.mtm, clientId: "77abc", clientSecret: "s3cret"))
        let id = try #require(await backend.oauthFlows.keys.first)
        // A link naming another flow (anyone can open one): its status is not believed; this
        // app's own flow gets its one last look, is still pending, and is given up.
        browser.comesBack(URL(string: "studio://oauth-done?flow=oauth-baska&status=connected")!)
        await waitFor(flow) { $0 == .idle }
        #expect(flow.phase == .idle)
        try await Task.sleep(for: .milliseconds(30))
        let log = await backend.cloudFlowLog
        #expect(!log.contains { $0.contains("oauth-baska") }, "another flow is never touched: \(log)")
        #expect(log.contains("follow-\(id)"))
        #expect(log.last == "cancel-\(id)")
        let linkedIn = try await backend.socialAccounts(brandId: SampleData.mtm).first { $0.platform == .linkedin && $0.externalId == "urn:li:person:sample" }
        #expect(linkedIn == nil, "nothing connected by the link")
    }

    @MainActor
    @Test func metaLogsInThenThePagesArePickedAndConnected() async throws {
        let backend = SampleBackend(data: SampleData(), uploadDelay: .zero)
        let browser = FakeBrowser()
        let flow = SocialConnectFlow(service: backend, browser: browser, pollInterval: .milliseconds(5))
        try await flow.start(OAuthFlowStart(platform: .meta, brandId: SampleData.mtm, clientId: "1688", clientSecret: "s3cret"))
        #expect(flow.phase == .waiting(.meta))
        #expect(browser.opened.first?.host == "www.facebook.com")
        await waitFor(flow) { if case .picking = $0 { true } else { false } }
        guard case .picking(let pick) = flow.phase else {
            Issue.record("expected the Page pick, got \(flow.phase)")
            return
        }
        #expect(browser.closed == 1, "the login page closes by itself once the redirect came")
        #expect(pick.pages.count == 3)
        #expect(pick.initial == [
            MetaPageSelection(pageId: "1022", facebook: true, instagram: true),
            MetaPageSelection(pageId: "2044", facebook: false, instagram: false),
        ], "connected ones stay ticked; a Page without publishing rights is not offered")
        await flow.confirm(pick.initial)
        #expect(flow.phase == .finished("Bağlandı: Facebook · MTM Agro, Instagram · mtmagro."))
        let log = await backend.cloudFlowLog
        #expect(log.first == "start-meta")
        #expect(log.last?.hasPrefix("confirm-") == true)
        flow.acknowledge()
        #expect(flow.phase == .idle)
    }

    @MainActor
    @Test func linkedInIsConnectedAtTheRedirect() async throws {
        let backend = SampleBackend(data: SampleData(), uploadDelay: .zero)
        let browser = FakeBrowser()
        let flow = SocialConnectFlow(service: backend, browser: browser, pollInterval: .milliseconds(5))
        try await flow.start(OAuthFlowStart(platform: .linkedin, brandId: SampleData.mtm, clientId: "77abc", clientSecret: "s3cret"))
        await waitFor(flow) { if case .finished = $0 { true } else { false } }
        #expect(flow.phase == .finished("LinkedIn bağlandı: MTM Agro. Anahtar 60 gün geçerli; bitmeden hatırlatılır."))
        let linkedIn = try await backend.socialAccounts(brandId: SampleData.mtm).first { $0.platform == .linkedin }
        #expect(linkedIn?.status == .connected)
    }

    @MainActor
    @Test func closingTheLoginPageStopsFollowingAndDropsTheFlow() async throws {
        let backend = SampleBackend(data: SampleData(), uploadDelay: .zero)
        await backend.holdOAuthRedirect(looks: 1_000)
        let browser = FakeBrowser()
        let flow = SocialConnectFlow(service: backend, browser: browser, pollInterval: .milliseconds(5))
        try await flow.start(OAuthFlowStart(platform: .meta, brandId: SampleData.mtm, clientId: "1688", clientSecret: "s3cret"))
        try await Task.sleep(for: .milliseconds(40))
        #expect(await backend.cloudFlowLog.contains { $0.hasPrefix("follow-") }, "followed while the page is open")
        browser.userCloses()
        await waitFor(flow) { $0 == .idle }
        #expect(flow.phase == .idle)
        try await Task.sleep(for: .milliseconds(30))
        let log = await backend.cloudFlowLog
        #expect(log.last?.hasPrefix("cancel-") == true, "the API drops what the flow held")
        try await Task.sleep(for: .milliseconds(40))
        #expect(await backend.cloudFlowLog == log, "nothing polls once the page is closed")
    }

    @MainActor
    @Test func vazgecAndTheTimeLimitEndTheFlow() async throws {
        let backend = SampleBackend(data: SampleData(), uploadDelay: .zero)
        await backend.holdOAuthRedirect(looks: 1_000)
        let browser = FakeBrowser()
        let flow = SocialConnectFlow(service: backend, browser: browser, pollInterval: .milliseconds(5))
        try await flow.start(OAuthFlowStart(platform: .linkedin, brandId: SampleData.mtm, clientId: "77abc", clientSecret: "s3cret"))
        flow.cancel()
        #expect(flow.phase == .idle)
        #expect(browser.closed == 1)
        try await Task.sleep(for: .milliseconds(30))
        #expect(await backend.cloudFlowLog.last?.hasPrefix("cancel-") == true)

        let quick = SocialConnectFlow(service: backend, browser: browser, pollInterval: .milliseconds(5), followFor: .milliseconds(30))
        try await quick.start(OAuthFlowStart(platform: .linkedin, brandId: SampleData.mtm, clientId: "77abc", clientSecret: "s3cret"))
        await waitFor(quick) { if case .failed = $0 { true } else { false } }
        #expect(quick.phase == .failed("Tarayıcıdaki giriş 5 dakika içinde tamamlanmadı."))
        #expect(!browser.isOpen)
    }

    // MARK: Reel music

    private static func reelHTML(_ spec: String) -> String {
        let b64 = Data(spec.utf8).base64EncodedString()
        return #"<main data-artboard data-video-asset-id="v1" data-reel-recipe="motion_graphics" data-reel-spec-b64="\#(b64)"></main>"#
    }

    @Test func aReelsMusicIsReadFromItsComposition() throws {
        let composed = ReelVersionInfo(html: Self.reelHTML(#"{"v":1,"recipe":"motion_graphics","hook":"Hasat","durationMs":9000,"composition":{"v":1,"engine":"gsap","css":"","markup":"","timeline":"","sceneCount":2,"music":{"source":"asset","name":"Tarlada sabah","assetId":"asset-mt-sabah","trackId":"mt-sabah","sha256":null,"startMs":3200,"bpm":104}}}"#))
        let spec = try #require(composed.spec)
        #expect(spec.hasComposition && spec.hasMusicControl)
        #expect(spec.music == ReelMusicChoice.Current(name: "Tarlada sabah", trackId: "mt-sabah", assetId: "asset-mt-sabah"))
        #expect(spec.musicHint.hasPrefix("Yeni parça videonun girişine"))
        let tracks = [
            MusicTrack(id: "mt-x", brandId: nil, assetId: "asset-mt-sabah", assetBrandId: "b1", title: "Aynı dosya", createdAt: .now, updatedAt: .now),
        ]
        #expect(spec.currentTrackId(in: tracks) == "mt-x", "found by its file when the id is not in the list")

        // A composition shape this build does not know still counts as one; its music is unknown.
        let future = ReelVersionInfo(html: Self.reelHTML(#"{"recipe":"narration","durationMs":9000,"composition":{"music":{"source":42}}}"#)).spec
        #expect(future?.hasComposition == true)
        #expect(future?.music == nil)

        let footage = ReelVersionInfo(html: Self.reelHTML(#"{"recipe":"footage_edit","durationMs":12000,"audioAssetId":"a9"}"#)).spec
        #expect(footage?.hasMusicControl == false)
        #expect(footage?.music?.name == "Seçilen ses")
        #expect(footage?.musicHint == "Parça videonun ses kanalı olur.")

        let patch = ContentRenderRequest.reel(version: 4, patch: ReelMusicChoice.patch(trackId: nil)).payload
        #expect(patch["reel"] == .object(["music": .object(["trackId": .null])]))
        #expect(ReelMusicChoice.patch(trackId: "mt-hasat")["music"] == .object(["trackId": .string("mt-hasat")]))
    }

    @MainActor
    @Test func changingAReelsMusicRendersANewVersion() async throws {
        var data = SampleData()
        let index = try #require(data.contents.firstIndex { $0.id == "post-02a" })
        data.contents[index].type = .reel
        let backend = SampleBackend(data: data, uploadDelay: .zero)
        let html = Self.reelHTML(#"{"recipe":"motion_graphics","hook":"Hasat","durationMs":9000,"composition":{"music":{"source":"asset","name":"Hasat","trackId":"mt-hasat","startMs":0}}}"#)
        let stored = try await backend.storeVersion(contentId: "post-02a", slides: [Slide(html: html, width: 1080, height: 1920, renderedAssetId: "cover")])
        let session = PostEditSession(service: backend, card: PostCard(content: try await backend.content("post-02a"), version: stored))
        session.pollInterval = .milliseconds(5)
        #expect(session.reelMusicBlocker == nil)
        #expect(session.reelSpec?.music?.trackId == "mt-hasat")
        session.changeReelMusic(trackId: "mt-sabah")
        await session.waitUntilIdle()
        #expect(session.error == nil)
        #expect(session.activeVersion?.version == stored.version + 1)
        let job = try #require(try await backend.jobs(brandId: SampleData.mtm).first { $0.type == .contentRender })
        #expect(job.payload["format"] == .string("mp4"))
        #expect(job.payload["reel"] == .object(["music": .object(["trackId": .string("mt-sabah")])]))

        let tracks = try await backend.musicTracks(brandId: SampleData.mtm)
        #expect(tracks.brandTracks.map(\.id) == ["mt-sabah", "mt-hasat"])
        #expect(tracks.generalTracks.map(\.title) == ["Sakin gitar"])
        #expect(tracks.items[0].meta == "2:05 · 104 BPM · Orta tempo")
    }
}
