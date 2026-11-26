import Foundation
import Security
import Synchronization
import Testing
@testable import StudioKit

@Suite("Engine support, slot scanning, and F1/F2/F6 audit fixes")
struct EngineAndAuditFixesTests {
    private static let t0 = Date(timeIntervalSince1970: 1_800_000_000)

    private static func json(_ text: String) -> Data { Data(text.utf8) }

    private func makeClient(_ handler: @escaping StubURLProtocol.Handler) -> (APIClient, String) {
        let host = uniqueHost()
        let session = StubURLProtocol.session(host: host, handler: handler)
        return (APIClient(baseURL: URL(string: "http://\(host):8787/")!, session: session), host)
    }

    private static func makeContent(
        id: String = "c1",
        brandId: String = "b1",
        status: ContentStatus = .draft,
        version: Int? = 1,
        hash: String = "h",
        title: String = "Test Post"
    ) -> Content {
        Content(
            id: id, brandId: brandId, type: .post, title: title, status: status,
            targetPlatforms: [.instagram], caption: "",
            currentVersion: version.map { ContentVersionRef(id: "\(id)-v\($0)", version: $0, contentHash: hash) },
            createdAt: t0, updatedAt: t0)
    }

    // MARK: - F2.2 & F6.4: StudioEngine, editorDocument, edit blockers, chat references

    /// The API's real wire shape is `{ kind, assetId, format }` (packages/contract content.ts
    /// `EditorDocument`). The model once required `formatVersion`, so every Wecra post failed to
    /// decode on the phone (title placeholder in the grid, dark screen on open).
    @Test func decodesEditorDocumentAsTheAPISendsIt() throws {
        let json = #"""
        {
          "id": "v2", "contentId": "c1", "version": 2, "origin": "manual_edit",
          "contentHash": "sha256:abc", "slideCount": 1, "note": null, "jobId": null,
          "editorDocument": { "kind": "wecra", "assetId": "asset-doc-1", "format": 1 },
          "createdAt": "2026-11-25T10:00:00.000Z", "updatedAt": "2026-11-25T10:00:00.000Z",
          "slides": [{ "html": "<html></html>", "width": 1080, "height": 1350,
                       "renderedAssetId": "asset-render-1", "layers": null }]
        }
        """#
        let version = try StudioJSON.decoder().decode(ContentVersion.self, from: Self.json(json))
        #expect(version.editorDocument?.assetId == "asset-doc-1")
        #expect(version.editorDocument?.formatVersion == 1)
        #expect(version.editorDocument?.kind == "wecra")
        #expect(version.slides.first?.renderedAssetId == "asset-render-1")

        // Written back with the API's key, never the old one.
        let encoded = try JSONSerialization.jsonObject(
            with: StudioJSON.encoder().encode(version.editorDocument)) as? [String: Any]
        #expect(encoded?["format"] as? Int == 1)
        #expect(encoded?["formatVersion"] == nil)
    }

    @Test func detectsAllStudioEnginesAndEditorDocument() throws {
        let wecraDocJSON = #"""
        {
          "id": "v1",
          "contentId": "c1",
          "version": 1,
          "origin": "manual_edit",
          "contentHash": "sha256:123",
          "slideCount": 1,
          "editorDocument": { "assetId": "asset-wecra-1", "formatVersion": 1 },
          "createdAt": "2026-11-21T10:00:00.000Z",
          "updatedAt": "2026-11-21T10:00:00.000Z",
          "slides": [{ "html": "<!doctype html><html><body><img src=\"/media/r1.jpg\"></body></html>", "width": 1080, "height": 1350 }]
        }
        """#
        let wecraVersion = try StudioJSON.decoder().decode(ContentVersion.self, from: Self.json(wecraDocJSON))
        #expect(wecraVersion.hasEditorDocument)
        #expect(wecraVersion.editorDocument == EditorDocumentRef(assetId: "asset-wecra-1", formatVersion: 1))
        #expect(wecraVersion.isCanvasVersion)
        #expect(wecraVersion.studioEngine == .wecra)
        #expect(chatOnlyEngine(in: wecraVersion) == nil)

        let svgVersion = ContentVersion(
            id: "v-svg", contentId: "c1", version: 2, contentHash: "h",
            createdAt: Self.t0, updatedAt: Self.t0,
            slides: [Slide(html: #"<html lang="tr" data-studio-engine="svg"><body><svg></svg></body></html>"#, width: 1080, height: 1350)])
        #expect(svgVersion.studioEngine == .svg)
        #expect(chatOnlyEngine(in: svgVersion) == .svg)
        #expect(!svgVersion.isCanvasVersion)

        let codeVersion = ContentVersion(
            id: "v-code", contentId: "c1", version: 3, contentHash: "h",
            createdAt: Self.t0, updatedAt: Self.t0,
            slides: [Slide(html: #"<html data-studio-engine="code"><head><meta name="studio:code-record" content="{}"></head><body></body></html>"#, width: 1080, height: 1350)])
        #expect(codeVersion.studioEngine == .code)
        #expect(chatOnlyEngine(in: codeVersion) == .code)
        #expect(!codeVersion.isCanvasVersion)

        let htmlVersion = ContentVersion(
            id: "v-html", contentId: "c1", version: 4, contentHash: "h",
            createdAt: Self.t0, updatedAt: Self.t0,
            slides: [Slide(html: #"<html data-studio-engine="html"><body><h1 data-layer="t">Merhaba</h1></body></html>"#, width: 1080, height: 1350)])
        #expect(htmlVersion.studioEngine == .html)
        #expect(chatOnlyEngine(in: htmlVersion) == nil)
    }

    @Test func engineSpecificChatReferencesMatchDesktop() {
        let svgRef = CanvasOrigin.postReference(title: "Hasat", contentId: "c1", version: 3, engine: .svg)
        #expect(svgRef.contains("“Hasat” postu (id: c1, güncel sürüm v3) için:"))
        #expect(svgRef.contains("v3 SVG motoruyla üretildi"))
        #expect(svgRef.contains("engine: \"svg\""))

        let codeRef = CanvasOrigin.postReference(title: "Hasat", contentId: "c1", version: 4, engine: .code)
        #expect(codeRef.contains("v4 kod motoruyla üretildi"))
        #expect(codeRef.contains("engine: \"code\""))

        let wecraRef = CanvasOrigin.postReference(title: "Hasat", contentId: "c1", version: 5, engine: .wecra)
        #expect(wecraRef == CanvasOrigin.postReference(title: "Hasat", contentId: "c1", version: 5, canvas: true))

        let htmlRef = CanvasOrigin.postReference(title: "Hasat", contentId: "c1", version: 2, engine: .html)
        #expect(htmlRef == "“Hasat” postu (id: c1, güncel sürüm v2) için:")
    }

    @MainActor
    @Test func svgAndCodeBlockLayerEditsWhileAllowingSlotFillingWithSlotAssignments() async throws {
        let backend = SampleBackend(data: SampleData(now: Self.t0), uploadDelay: .zero)

        // 1. SVG post with an empty `<rect data-slot="hero">`
        let svgHTML = #"""
        <!doctype html>
        <html lang="tr" data-studio-engine="svg">
        <body>
          <svg viewBox="0 0 1080 1350">
            <rect data-slot="hero" data-slot-ratio="4:5" data-slot-label="Ürün fotoğrafı" width="800" height="1000"/>
          </svg>
        </body>
        </html>
        """#
        let storedSVG = try await backend.storeVersion(
            contentId: "post-02a",
            slides: [Slide(html: svgHTML, width: 1080, height: 1350, renderedAssetId: "r-svg")])
        let svgContent = try await backend.content("post-02a")
        let svgSession = PostEditSession(service: backend, card: PostCard(content: svgContent, version: storedSVG))
        svgSession.pollInterval = .milliseconds(5)

        #expect(!svgSession.canEdit)
        #expect(svgSession.editBlocker == "Bu sürüm SVG motoruyla üretildi; değişiklikler sohbetten yapılır.")
        #expect(svgSession.canFillSlots)
        #expect(svgSession.slots.count == 1)
        #expect(svgSession.slots.first?.isEmpty == true)

        svgSession.setText("title", "Deneme")
        #expect(svgSession.error == "Bu sürüm SVG motoruyla üretildi; değişiklikler sohbetten yapılır.")
        svgSession.error = nil

        svgSession.fillSlot(with: UploadFile(filename: "urun.jpg", mimeType: "image/jpeg", data: Data([0xFF, 0xD8, 0xFF])))
        await svgSession.waitUntilIdle()
        #expect(svgSession.error == nil)
        #expect(svgSession.activeVersion?.version == storedSVG.version + 1)
        #expect(svgSession.slots.first?.state == .filled)

        // 2. Code post with `<meta name="studio:code-record">`
        let codeHTML = #"""
        <!doctype html>
        <html lang="tr" data-studio-engine="code">
        <head>
          <meta name="studio:code-record" content="{&quot;slots&quot;:[{&quot;id&quot;:&quot;packshot&quot;,&quot;label&quot;:&quot;Paket&quot;,&quot;ratio&quot;:&quot;1:1&quot;,&quot;filled&quot;:false}]}">
        </head>
        <body><canvas id="c"></canvas></body>
        </html>
        """#
        let storedCode = try await backend.storeVersion(
            contentId: "post-02a",
            slides: [Slide(html: codeHTML, width: 1080, height: 1080, renderedAssetId: "r-code")])
        let codeContent = try await backend.content("post-02a")
        let codeSession = PostEditSession(service: backend, card: PostCard(content: codeContent, version: storedCode))
        codeSession.pollInterval = .milliseconds(5)

        #expect(!codeSession.canEdit)
        #expect(codeSession.editBlocker == "Bu sürüm kod motoruyla üretildi; değişiklikler sohbetten yapılır.")
        #expect(codeSession.canFillSlots)
        #expect(codeSession.slots.first?.layerId == "packshot")
        #expect(codeSession.slots.first?.isEmpty == true)

        codeSession.fillSlot(with: UploadFile(filename: "paket.jpg", mimeType: "image/jpeg", data: Data([0xFF, 0xD8, 0xFF])))
        await codeSession.waitUntilIdle()
        #expect(codeSession.error == nil)
        #expect(codeSession.activeVersion?.version == storedCode.version + 1)
        #expect(codeSession.slots.first?.state == .filled)
    }

    // MARK: - F2.3: SlotScanner across HTML, SVG, and Code + PostBoard.approvable + ShareDelivery

    @Test func slotScannerParsesHTMLSVGAndCodeSlotsAndDeduplicatesByLayerId() {
        // SVG: `<rect>` defaults to empty, `<g data-slot="x"><image data-slot="x"/></g>` deduplicates to 1 filled slot.
        let svg = #"""
        <html data-studio-engine="svg"><body><svg>
          <rect data-slot="main" data-slot-ratio="4:5" data-slot-label="Ana &amp; Kapak"/>
          <g data-slot="secondary" data-slot-ratio="1:1" data-slot-label="İkinci">
            <image data-slot="secondary" href="/media/a.jpg"/>
          </g>
          <g data-slot="explicit-empty" data-slot-state="empty"><rect width="10" height="10"/></g>
        </svg></body></html>
        """#
        let svgSlots = SlotScanner.slots(inHTML: svg, slideIndex: 1)
        #expect(svgSlots.count == 3)
        #expect(svgSlots[0] == ImageSlot(slideIndex: 1, layerId: "main", state: .empty, ratio: "4:5", label: "Ana & Kapak"))
        #expect(svgSlots[1] == ImageSlot(slideIndex: 1, layerId: "secondary", state: .filled, ratio: "1:1", label: "İkinci"))
        #expect(svgSlots[2] == ImageSlot(slideIndex: 1, layerId: "explicit-empty", state: .empty, ratio: nil, label: nil))

        // Code: decodes named, decimal, and hex entities; `>` inside quoted attribute does not break tag scan.
        let code = #"""
        <!doctype html>
        <html data-studio-engine="code">
        <head>
          <meta name="studio:code-record" content="{&quot;code&quot;:&quot;const ok = a > b &amp;&amp; c < d;&quot;,&quot;slots&quot;:[{&quot;id&quot;:&quot;hero&quot;,&quot;label&quot;:&quot;Ürün &#39;A&#39; &amp; &#x42;&quot;,&quot;ratio&quot;:&quot;9:16&quot;,&quot;filled&quot;:false},{&quot;id&quot;:&quot;bg&quot;,&quot;label&quot;:&quot;Arka plan&quot;,&quot;filled&quot;:true}]}">
        </head>
        <body></body>
        </html>
        """#
        let codeSlots = SlotScanner.slots(inHTML: code, slideIndex: 2)
        #expect(codeSlots.count == 2)
        #expect(codeSlots[0] == ImageSlot(slideIndex: 2, layerId: "hero", state: .empty, ratio: "9:16", label: "Ürün 'A' & B"))
        #expect(codeSlots[1] == ImageSlot(slideIndex: 2, layerId: "bg", state: .filled, ratio: nil, label: "Arka plan"))
    }

    @Test func postBoardMarksEmptySVGAndCodePostsAsImageNeededAndNeverBulkApprovesThem() {
        let svgSlide = Slide(html: #"<html data-studio-engine="svg"><body><svg><rect data-slot="s1"/></svg></body></html>"#, width: 1080, height: 1350, renderedAssetId: "r1")
        let codeSlide = Slide(html: #"<html data-studio-engine="code"><head><meta name="studio:code-record" content="{&quot;slots&quot;:[{&quot;id&quot;:&quot;s2&quot;,&quot;filled&quot;:false}]}"></head><body></body></html>"#, width: 1080, height: 1350, renderedAssetId: "r2")
        let readySlide = Slide(html: #"<html data-studio-engine="svg"><body><svg><g data-slot="s3"><image href="/media/x.jpg"/></g></svg></body></html>"#, width: 1080, height: 1350, renderedAssetId: "r3")

        let v1 = ContentVersion(id: "v1", contentId: "c-svg", version: 1, contentHash: ContentHash.compute([svgSlide]), createdAt: Self.t0, updatedAt: Self.t0, slides: [svgSlide])
        let v2 = ContentVersion(id: "v2", contentId: "c-code", version: 1, contentHash: ContentHash.compute([codeSlide]), createdAt: Self.t0, updatedAt: Self.t0, slides: [codeSlide])
        let v3 = ContentVersion(id: "v3", contentId: "c-ready", version: 1, contentHash: ContentHash.compute([readySlide]), createdAt: Self.t0, updatedAt: Self.t0, slides: [readySlide])

        let c1 = Self.makeContent(id: "c-svg", hash: v1.contentHash)
        let c2 = Self.makeContent(id: "c-code", hash: v2.contentHash)
        let c3 = Self.makeContent(id: "c-ready", hash: v3.contentHash)

        let board = PostBoard(contents: [c1, c2, c3], versions: ["c-svg": v1, "c-code": v2, "c-ready": v3], plans: [], schedules: [])
        let byId = Dictionary(uniqueKeysWithValues: board.cards.map { ($0.id, $0) })

        #expect(byId["c-svg"]?.needsImage == true)
        #expect(byId["c-svg"]?.state == .imageNeeded)
        #expect(byId["c-code"]?.needsImage == true)
        #expect(byId["c-code"]?.state == .imageNeeded)
        #expect(byId["c-ready"]?.needsImage == false)
        #expect(byId["c-ready"]?.state == .ready)

        let approvable = PostBoard.approvable(board.cards)
        #expect(approvable.map(\.id) == ["c-ready"])
    }

    @Test func shareDeliveryFillsSlotViaSlotAssignments() async throws {
        let (api, host) = makeClient { request, _ in
            #expect(request.url?.path == "/api/jobs")
            return .init(status: 201, body: Self.json(#"{"id":"job-1","type":"content.render","status":"queued","payload":{},"brandId":"b1","contentId":"c1","createdAt":"2026-11-21T10:00:00Z","updatedAt":"2026-11-21T10:00:00Z"}"#))
        }
        let share = PendingShare(
            id: "sh1",
            brandId: "b1",
            destination: .slot(contentId: "c1", version: 4, slide: 0, layerId: "hero"),
            items: [.init(tag: "share-sh1-0", filename: "a.jpg", mimeType: "image/jpeg", assetId: "asset-99")])
        let result = try await ShareDelivery.deliver(share, client: api)
        #expect(result == .post("c1", jobId: "job-1"))

        let recorded = try #require(StubURLProtocol.recorded(host: host).first)
        let body = try #require(JSONSerialization.jsonObject(with: recorded.1) as? [String: Any])
        #expect(body["type"] as? String == "content.render")
        #expect(body["contentId"] as? String == "c1")
        let payload = try #require(body["payload"] as? [String: Any])
        #expect(payload["version"] as? Int == 4)
        #expect(payload["format"] as? String == "jpeg")
        #expect(payload["slotAssignments"] as? [String: String] == ["hero": "asset-99"])
        #expect(payload["patches"] == nil)
    }

    // MARK: - F1.3: HostKeyName contract parity & forward compatibility

    @Test func hostKeyNameRemovesLegacyCloudPublisherKeysAndDecodesUnknownSafely() throws {
        let rawKnown = Set(HostKeyName.knownCases.map(\.rawValue))
        #expect(!rawKnown.contains("STUDIO_CLOUD_PUBLISHER_URL"))
        #expect(!rawKnown.contains("STUDIO_CLOUD_PUBLISHER_TOKEN"))
        let sampleRaw = Set(SampleSettings.defaultHost.keys.map(\.name.rawValue))
        #expect(!sampleRaw.contains("STUDIO_CLOUD_PUBLISHER_URL"))
        #expect(!sampleRaw.contains("STUDIO_CLOUD_PUBLISHER_TOKEN"))

        let futureKey = try StudioJSON.decoder().decode(HostKeyState.self, from: Self.json(#"""
        {"name":"FUTURE_HOST_SECRET","label":"Gelecek Anahtar","group":"worker","secret":true,"saved":true}
        """#))
        #expect(futureKey.name == .unknown)
        #expect(futureKey.saved == true)
    }

    // MARK: - F6.3: Lazy non-nil Keychain cache & PairedMac Before First Unlock

    @Test func lazyNonNilCacheRetriesAfterNilAndPairedMacDistinguishesBFU() async throws {
        let attempts = Mutex(0)
        let cache = LazyNonNilCache<String> {
            attempts.withLock { count in
                count += 1
                return count < 3 ? nil : "TEAM123456."
            }
        }
        #expect(cache.value == nil)
        #expect(cache.value == nil)
        #expect(cache.value == "TEAM123456.")
        #expect(cache.value == "TEAM123456.")
        #expect(attempts.withLock { $0 } == 3)

        final class LockedKeychainStore: DeviceTokenStore {
            func load() throws -> DeviceCredential? { throw KeychainError(status: errSecInteractionNotAllowed) }
            func save(_ credential: DeviceCredential) throws { throw KeychainError(status: errSecInteractionNotAllowed) }
            func delete() throws { throw KeychainError(status: errSecInteractionNotAllowed) }
        }

        do {
            _ = try await PairedMac.connect(store: LockedKeychainStore())
            Issue.record("Expected PairedMac.connect to throw on BFU")
        } catch {
            #expect(error == .unreachable("iPhone kilidi açılınca güncellenir."))
            #expect(error != .notPaired)
        }
    }

    // MARK: - F6.4: Missing JobType constants, labels, refresh planning, and PostBoard active jobs

    @Test func newJobTypesPlanPostRefreshesAndAppearOnBoard() {
        let expected: [(JobType, String, String)] = [
            (.canvasCreate, "canvas.create", "Tuval oluşturma"),
            (.contentDetails, "content.details", "Post ayrıntıları"),
            (.mediaAnalyze, "media.analyze", "Medya analizi"),
            (.insightsSync, "insights.sync", "İstatistik eşitleme"),
            (.commentsSync, "comments.sync", "Yorum eşitleme"),
            (.commentsSuggest, "comments.suggest", "Yorum yanıtı önerisi"),
        ]
        for (type, raw, label) in expected {
            #expect(type.rawValue == raw)
            #expect(type.label == label)
        }

        func makeJob(_ type: JobType, status: JobStatus = .running) -> Job {
            Job(id: "j-\(type.rawValue)", type: type, status: status, contentId: "c1", createdAt: Self.t0, updatedAt: Self.t0)
        }

        #expect(PostRefreshPlanner.affectedContent(of: makeJob(.canvasCreate, status: .succeeded)) == "c1")
        #expect(PostRefreshPlanner.affectedContent(of: makeJob(.canvasApply, status: .succeeded)) == "c1")
        #expect(PostRefreshPlanner.affectedContent(of: makeJob(.contentDetails, status: .succeeded)) == "c1")
        #expect(PostRefreshPlanner.affectedContent(of: makeJob(.mediaAnalyze, status: .succeeded)) == nil)
        #expect(PostRefreshPlanner.affectedContent(of: makeJob(.insightsSync, status: .succeeded)) == nil)
        #expect(PostRefreshPlanner.affectedContent(of: makeJob(.commentsSync, status: .succeeded)) == nil)
        #expect(PostRefreshPlanner.affectedContent(of: makeJob(.commentsSuggest, status: .succeeded)) == nil)

        let draftWithoutVersion = Self.makeContent(id: "c1", version: nil)
        let board = PostBoard(contents: [draftWithoutVersion], versions: [:], plans: [], schedules: [], jobs: [makeJob(.canvasCreate)])
        #expect(board.cards.first?.job?.type == .canvasCreate)
        #expect(board.cards.first?.state == .generating)
    }

    // MARK: - F6.6: PlanItem & Content contract fields + acceptAndGenerateResult .sendable

    @Test func planItemAndContentDecodeNewContractFieldsAndSanitizeUnknownModel() async throws {
        let itemJSON = #"""
        {
          "id": "pi-1",
          "planId": "pl-1",
          "position": 1,
          "date": "2026-11-22",
          "platforms": ["instagram"],
          "contentType": "post",
          "title": "Yeni Ürün",
          "brief": "Kısa brief",
          "pillar": "Ürün",
          "productIds": ["prod-1", "prod-2"],
          "imageSlot": "user_upload",
          "imageBrief": "Önden çekim",
          "imageView": "front",
          "hook": "Bu sezon fark yaratın",
          "templateId": "tpl-1",
          "similar": { "contentId": "c-prev" },
          "status": "planned",
          "createdAt": "2026-11-21T10:00:00.000Z",
          "updatedAt": "2026-11-21T10:00:00.000Z"
        }
        """#
        let item = try StudioJSON.decoder().decode(PlanItem.self, from: Self.json(itemJSON))
        #expect(item.productIds == ["prod-1", "prod-2"])
        #expect(item.imageView == "front")
        #expect(item.hook == "Bu sezon fark yaratın")
        #expect(item.templateId == "tpl-1")
        #expect(item.similar?["contentId"]?.stringValue == "c-prev")

        let contentJSON = #"""
        {
          "id": "c-1",
          "brandId": "b-1",
          "type": "post",
          "title": "Başlık",
          "brief": "",
          "status": "draft",
          "targetPlatforms": ["instagram"],
          "caption": "",
          "currentVersion": null,
          "approval": null,
          "templateId": "tpl-9",
          "source": { "kind": "plan", "planId": "pl-1" },
          "publishDetails": { "collaborators": ["ortağım"] },
          "createdAt": "2026-11-21T10:00:00.000Z",
          "updatedAt": "2026-11-21T10:00:00.000Z"
        }
        """#
        let decodedContent = try StudioJSON.decoder().decode(Content.self, from: Self.json(contentJSON))
        #expect(decodedContent.templateId == "tpl-9")
        #expect(decodedContent.source?["kind"]?.stringValue == "plan")
        #expect(decodedContent.publishDetails?["collaborators"]?.arrayValue?.first?.stringValue == "ortağım")

        let planJSON = #"""
        {"id":"pl-1","brandId":"b-1","conversationId":"conv-1","runId":null,"title":"Kasım","periodStart":"2026-11-01","periodEnd":"2026-11-30","status":"accepted","summary":"","revision":1,"decidedAt":"2026-11-21T10:00:00Z","rejectionReason":null,"items":[],"createdAt":"2026-11-21T10:00:00Z","updatedAt":"2026-11-21T10:00:00Z"}
        """#
        let (api, host) = makeClient { request, _ in
            switch request.url!.path {
            case "/api/plans/pl-1/accept":
                return .init(status: 200, body: Self.json(planJSON))
            case "/api/plans/pl-1/generate":
                return .init(status: 200, body: Self.json("{\"plan\":\(planJSON),\"jobs\":[],\"skipped\":[]}"))
            default:
                return .init(status: 404, body: Self.json(#"{"error":{"code":"not_found","message":"x"}}"#))
            }
        }
        let service = RemoteConversationService(client: api)
        let plan = try StudioJSON.decoder().decode(Plan.self, from: Self.json(planJSON))
        _ = try await service.acceptAndGenerateResult(plan, model: .unknown, effort: .unknown)
        let genReq = try #require(StubURLProtocol.recorded(host: host).first { $0.0.url?.path == "/api/plans/pl-1/generate" })
        let body = try #require(JSONSerialization.jsonObject(with: genReq.1) as? [String: Any])
        #expect(body["model"] == nil)
        #expect(body["effort"] == nil)
    }

    // MARK: - F6.7: BackgroundUploadTransport pre-cancelled continuation safety

    @Test func backgroundUploadTransportDoesNotLeakContinuationWhenPreCancelled() async {
        let transport = BackgroundUploadTransport(identifier: "studio.tests.bg.\(UUID().uuidString)")
        var request = URLRequest(url: URL(string: "http://127.0.0.1:9/api/assets")!)
        request.httpMethod = "POST"

        let cancelledUpload = Task<(Data, URLResponse), any Error> {
            withUnsafeCurrentTask { $0?.cancel() }
            return try await transport.upload(request, body: Data([1, 2, 3]), progress: nil)
        }
        await #expect(throws: CancellationError.self) {
            _ = try await cancelledUpload.value
        }
    }

    // MARK: - F6.8 & F6.9 & F6.10: SlotTarget, StudioLink, WidgetSnapshot, AssetMimeRules, ReelRecipe, CheckCatalog

    @Test func slotTargetsExcludeScheduledAndPreferDraftsAndStudioLinkAcceptsShortApprovalsURL() async throws {
        let html = #"<main data-artboard><div data-layer="photo" data-type="slot" data-slot-state="empty" data-slot-label="Ürün"></div></main>"#
        let version = ContentVersion(id: "v1", contentId: "c1", version: 1, contentHash: "h", createdAt: Self.t0, updatedAt: Self.t0, slides: [
            Slide(html: html, width: 1080, height: 1350),
        ])

        let scheduled = Self.makeContent(id: "c1", status: .scheduled, version: 1)
        #expect(SlotTarget.targets(content: scheduled, version: version).isEmpty)
        #expect(SlotTarget.targets(content: scheduled, version: version, includeScheduled: true).first?.slotLabel.contains("Zamanlı") == true)

        let approved = Self.makeContent(id: "c-app", status: .approved, version: 1, title: "Onaylı Post")
        let draft = Self.makeContent(id: "c-draft", status: .draft, version: 1, title: "Taslak Post")
        let vApp = ContentVersion(id: "va", contentId: "c-app", version: 1, contentHash: "h", createdAt: Self.t0, updatedAt: Self.t0, slides: version.slides)
        let vDraft = ContentVersion(id: "vd", contentId: "c-draft", version: 1, contentHash: "h", createdAt: Self.t0, updatedAt: Self.t0, slides: version.slides)

        let ordered = SlotTarget.targets(in: [(approved, vApp), (draft, vDraft)])
        #expect(ordered.map(\.contentId) == ["c-draft", "c-app"])
        #expect(ordered[1].slotLabel.contains("Onaylı"))

        #expect(StudioLink(url: URL(string: "studio://approvals?brand=b1")!) == .approvals(brandId: "b1"))
        #expect(StudioLink(url: URL(string: "studio://approvals")!) == .approvals(brandId: nil))
        #expect(StudioLink(url: URL(string: "studio://open/approvals?brand=b1")!) == .approvals(brandId: "b1"))

        // WidgetSnapshotFetcher excludes draft posts whose loaded version has an empty slot.
        let (api, _) = makeClient { request, _ in
            let url = request.url!
            let query = url.query ?? ""
            switch url.path {
            case "/api/brands":
                return .init(status: 200, body: Self.json(#"{"items":[{"id":"b1","name":"Koç","slug":"koc","defaultLanguage":"tr","status":"active","createdAt":"2026-11-16T12:00:00Z","updatedAt":"2026-11-16T12:00:00Z"}],"nextCursor":null}"#))
            case "/api/contents" where query.contains("status=draft"):
                return .init(status: 200, body: Self.json(#"{"items":[{"id":"c-empty","brandId":"b1","type":"post","title":"Eksik","brief":"","status":"draft","targetPlatforms":["instagram"],"caption":"","currentVersion":{"id":"v1","version":1,"contentHash":"h"},"approval":null,"createdAt":"2026-11-16T12:00:00Z","updatedAt":"2026-11-16T12:00:00Z"},{"id":"c-ready","brandId":"b1","type":"post","title":"Hazır","brief":"","status":"draft","targetPlatforms":["instagram"],"caption":"","currentVersion":{"id":"v2","version":1,"contentHash":"h2"},"approval":null,"createdAt":"2026-11-16T12:00:00Z","updatedAt":"2026-11-16T12:00:00Z"}],"nextCursor":null}"#))
            case "/api/contents/c-empty/versions/1":
                return .init(status: 200, body: Self.json(#"{"id":"v1","contentId":"c-empty","version":1,"origin":"generated","contentHash":"h","slideCount":1,"createdAt":"2026-11-16T12:00:00Z","updatedAt":"2026-11-16T12:00:00Z","slides":[{"html":"<html data-studio-engine=\"svg\"><body><svg><rect data-slot=\"hero\"/></svg></body></html>","width":1080,"height":1350}]}"#))
            case "/api/contents/c-ready/versions/1":
                return .init(status: 200, body: Self.json(#"{"id":"v2","contentId":"c-ready","version":1,"origin":"generated","contentHash":"h2","slideCount":1,"createdAt":"2026-11-16T12:00:00Z","updatedAt":"2026-11-16T12:00:00Z","slides":[{"html":"<html><body><h1>Tamam</h1></body></html>","width":1080,"height":1350}]}"#))
            case "/api/contents", "/api/schedules":
                return .init(status: 200, body: Self.json(#"{"items":[],"nextCursor":null}"#))
            default:
                return .init(status: 404, body: Self.json(#"{"error":{"code":"not_found","message":"x"}}"#))
            }
        }
        let (snapshot, _) = try await WidgetSnapshotFetcher.fetch(client: api, macName: "Mac", now: Self.t0)
        #expect(snapshot.approvalCount == 1)
    }

    @Test func assetMimeLimitsReelRecipeForwardCompatibilityAndCheckCatalogSource() throws {
        #expect(AssetMimeRules.maxBytes(forMimeType: "image/svg+xml", isFont: false) == 2 * 1024 * 1024)
        #expect(AssetMimeRules.maxBytes(forMimeType: "font/woff2", isFont: true) == 5 * 1024 * 1024)
        #expect(AssetMimeRules.maxBytes(forMimeType: "image/png", isFont: false) == 20 * 1024 * 1024)

        let futureReel = try JSONDecoder().decode(ReelSpec.self, from: Self.json(#"""
        {"recipe":"kinetic_3d_future","hook":"Merhaba","cta":"Tıkla","durationMs":12000}
        """#))
        #expect(futureReel.recipe == .unknown)
        #expect(futureReel.recipe.label == "Reels")
        #expect(ReelDraft(futureReel).totalMs == 12_000)

        let claimsCheck = try #require(CheckCatalog.all.first { $0.id == "accuracy.claims" })
        #expect(claimsCheck.source == "both")
        #expect(claimsCheck.sourceLabel == "Kural + AI")
    }
}
