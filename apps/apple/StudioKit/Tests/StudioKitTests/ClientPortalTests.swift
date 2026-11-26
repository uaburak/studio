import Foundation
import Testing
@testable import StudioKit

// Examples shaped exactly like the zod schemas in packages/contract/src/client-portal.ts (every
// key present, nullable ones as null), so a drift on either side fails here.

private let hash = String(repeating: "ab", count: 32)
private let sessionToken = "sus_" + String(repeating: "c", count: 43)
private let inviteToken = "sui_" + String(repeating: "Z", count: 40) + "a-_"

private let summaryJSON = #"""
{"id":"c1","brandId":"b1","type":"carousel","title":"Kasım kampanyası","caption":"Yeni sezon\nhemen keşfet","state":"awaiting_approval","mode":"approval","version":3,"contentHash":"\#(hash)","slideCount":2,"coverAssetId":"a1","sharedAt":"2026-11-24T09:00:00.000Z","decidedAt":null,"scheduledAt":null,"publishedAt":null}
"""#

private let contentJSON = #"""
{"id":"c1","brandId":"b1","type":"carousel","title":"Kasım kampanyası","caption":"Yeni sezon","state":"awaiting_approval","mode":"approval","version":3,"contentHash":"\#(hash)","slideCount":2,"coverAssetId":"a1","sharedAt":"2026-11-24T09:00:00.000Z","decidedAt":null,"scheduledAt":"2026-11-28T08:30:00.000Z","publishedAt":null,"message":"Renkleri kontrol eder misiniz?","slides":[{"index":0,"width":1080,"height":1350,"imageAssetId":"a1","videoAssetId":null},{"index":1,"width":1080,"height":1350,"imageAssetId":null,"videoAssetId":null}],"schedules":[{"platform":"instagram","scheduledAt":"2026-11-28T08:30:00.000Z","status":"scheduled","publishedAt":null,"permalink":null}]}
"""#

private let approvedJSON = contentJSON.replacingOccurrences(of: #""state":"awaiting_approval""#, with: #""state":"approved""#)
    .replacingOccurrences(of: #""decidedAt":null"#, with: #""decidedAt":"2026-11-25T10:00:00.000Z""#)

private let feedbackJSON = #"""
{"items":[{"id":"f1","contentId":"c1","version":3,"author":{"kind":"client","name":"Ayşe"},"kind":"changes_requested","body":"Logo biraz büyük","slideIndex":0,"x":0.25,"y":0.75,"mine":true,"createdAt":"2026-11-24T10:00:00.000Z"},{"id":"f2","contentId":"c1","version":null,"author":{"kind":"agency","name":"Studio"},"kind":"comment","body":"Düzelttik","slideIndex":null,"x":null,"y":null,"mine":false,"createdAt":"2026-11-24T11:00:00.000Z"}]}
"""#

private let calendarJSON = #"""
{"from":"2026-10-26T00:00:00.000Z","to":"2026-01-24T00:00:00.000Z","items":[{"contentId":"c1","brandId":"b1","type":"reel","title":null,"platform":"instagram","scheduledAt":"2026-11-28T08:30:00.000Z","status":"scheduled","coverAssetId":null}]}
"""#

private let performanceJSON = #"""
{"from":"2026-10-27T00:00:00.000Z","to":"2026-11-26T00:00:00.000Z","posts":4,"totals":{"reach":1200,"views":null,"likes":80,"comments":12,"saves":5,"shares":3},"top":[{"contentId":"c1","type":"post","title":"En iyi","platform":"instagram","publishedAt":"2026-11-20T12:00:00.000Z","permalink":"https://instagram.com/p/x","coverAssetId":"a1","metrics":{"reach":900,"views":null,"likes":60,"comments":10,"saves":4,"shares":2}}]}
"""#

private let uploadJSON = #"""
{"id":"u9","brandId":"b1","kind":"image","mimeType":"image/jpeg","bytes":2048,"originalFilename":"vitrin.jpg","note":"Mağaza vitrini","mine":true,"createdAt":"2026-11-25T08:00:00.000Z"}
"""#

private let userJSON = #"{"id":"u1","tenantId":"00000000-0000-7000-8000-000000000001","email":"ayse@musteri.com","name":"Ayşe","role":"client","status":"active","brandIds":["b1"],"createdAt":"2026-11-20T10:00:00.000Z","updatedAt":"2026-11-20T10:00:00.000Z"}"#

private func ok(_ json: String, status: Int = 200) -> StubURLProtocol.Response { .init(status: status, body: Data(json.utf8)) }

private func errorBody(_ status: Int, _ code: String, _ message: String) -> StubURLProtocol.Response {
    .init(status: status, body: Data(#"{"error":{"code":"\#(code)","message":"\#(message)"}}"#.utf8))
}

private func temporaryFolder() -> URL {
    FileManager.default.temporaryDirectory.appendingPathComponent("client-tests-\(UUID().uuidString)", isDirectory: true)
}

private func service(host: String, handler: @escaping StubURLProtocol.Handler) -> (ClientService, URL) {
    let stub = StubURLProtocol.session(host: host, handler: handler)
    let auth = AccountSessionAuth(store: InMemoryAccountSessionStore(AccountSession(
        token: sessionToken, serverURL: URL(string: "https://\(host)")!, userId: "u1", email: "ayse@musteri.com",
        name: "Ayşe", role: .client, expiresAt: Date().addingTimeInterval(86_400))))
    let client = APIClient(baseURL: URL(string: "https://\(host)")!, auth: auth, session: stub)
    let folder = temporaryFolder()
    let service = ClientService(
        client: client,
        media: MediaDiskCache(directory: folder.appendingPathComponent("media")),
        store: LocalStore(directory: folder.appendingPathComponent("data")))
    return (service, folder)
}

@Suite("Customer app: client-portal models, ClientService, invites")
struct ClientPortalTests {
    // MARK: Decoding

    @Test func decodesEveryShape() throws {
        let decoder = StudioJSON.decoder()
        let summary = try decoder.decode(ClientContentSummary.self, from: Data(summaryJSON.utf8))
        #expect(summary.state == .awaitingApproval)
        #expect(summary.isDecidable)
        #expect(summary.displayTitle == "Kasım kampanyası")
        #expect(summary.contentHash == hash)

        let content = try decoder.decode(ClientContent.self, from: Data(contentJSON.utf8))
        #expect(content.slides.count == 2)
        #expect(content.slides[1].imageAssetId == nil)
        #expect(content.slides[0].aspect == 0.8)
        #expect(content.schedules.first?.platform == .instagram)
        #expect(content.schedules.first?.status == .scheduled)
        #expect(content.message == "Renkleri kontrol eder misiniz?")
        #expect(content.summary.id == "c1")

        let feedback = try decoder.decode(ClientFeedbackList.self, from: Data(feedbackJSON.utf8)).items
        #expect(feedback[0].pin == ClientPin(slideIndex: 0, x: 0.25, y: 0.75))
        #expect(feedback[0].kind == .changesRequested)
        #expect(feedback[1].pin == nil)
        #expect(feedback[1].author.kind == .agency)
        #expect(feedback[1].version == nil)

        let calendar = try decoder.decode(ClientCalendar.self, from: Data(calendarJSON.utf8))
        #expect(calendar.items.first?.type == .reel)
        #expect(calendar.items.first?.title == nil)

        let performance = try decoder.decode(ClientPerformance.self, from: Data(performanceJSON.utf8))
        #expect(performance.posts == 4)
        #expect(performance.totals.views == nil)
        #expect(performance.totals.interactions == 100)
        #expect(performance.top.first?.metrics.reach == 900)

        let upload = try decoder.decode(ClientUpload.self, from: Data(uploadJSON.utf8))
        #expect(upload.kind == .image)
        #expect(upload.mine)

        let brands = try decoder.decode(ClientBrandList.self, from: Data(#"{"items":[{"id":"b1","name":"Gituar","logoAssetId":null}]}"#.utf8))
        #expect(brands.items == [ClientBrand(id: "b1", name: "Gituar")])

        let invite = try decoder.decode(InviteInspection.self, from: Data(#"{"valid":true,"name":"Ayşe","email":"a***@musteri.com","expiresAt":"2026-11-28T10:00:00.000Z"}"#.utf8))
        #expect(invite.valid && invite.email == "a***@musteri.com")
        let invalid = try decoder.decode(InviteInspection.self, from: Data(#"{"valid":false,"name":null,"email":null,"expiresAt":null}"#.utf8))
        #expect(!invalid.valid)
    }

    @Test func unknownValuesFromANewerServerDoNotBreakDecoding() throws {
        let newer = summaryJSON.replacingOccurrences(of: "awaiting_approval", with: "archived")
            .replacingOccurrences(of: #""type":"carousel""#, with: #""type":"thread""#)
        let summary = try StudioJSON.decoder().decode(ClientContentSummary.self, from: Data(newer.utf8))
        #expect(summary.state == .unknown)
        #expect(summary.type == .unknown)
        #expect(!summary.isDecidable)
    }

    @Test func requestBodiesMatchTheStrictSchemas() throws {
        let encoder = StudioJSON.encoder()
        // A pin sends all three; no pin sends none; an empty approval comment is left out (.strict()).
        let pinned = try encoder.encode(ClientFeedbackCreate(body: "Logo", pin: ClientPin(slideIndex: 1, x: 1.4, y: -0.2)))
        #expect(String(decoding: pinned, as: UTF8.self) == #"{"body":"Logo","slideIndex":1,"x":1,"y":0}"#)
        let plain = try encoder.encode(ClientFeedbackCreate(body: "Genel not"))
        #expect(String(decoding: plain, as: UTF8.self) == #"{"body":"Genel not"}"#)
        let approve = try encoder.encode(ClientApprove(contentHash: hash, comment: "   "))
        #expect(String(decoding: approve, as: UTF8.self) == #"{"contentHash":"\#(hash)"}"#)
    }

    @Test func displayTitleFallsBackToCaptionThenKind() {
        var summary = ClientContentSummary(
            id: "c", brandId: "b", type: .reel, title: "  ", caption: "İlk satır\nikinci", state: .shared, mode: .info,
            version: 1, contentHash: hash, slideCount: 1, coverAssetId: nil, sharedAt: Date())
        #expect(summary.displayTitle == "İlk satır")
        #expect(!summary.isDecidable)
        summary.caption = ""
        #expect(summary.displayTitle == "Reels")
    }

    // MARK: Invites and server address

    @Test func findsTheInviteCodeInTextAndLinks() {
        #expect(ClientInvite.token(from: inviteToken) == inviteToken)
        #expect(ClientInvite.token(from: "  \(inviteToken)\n") == inviteToken)
        #expect(ClientInvite.token(from: "studio://invite?token=\(inviteToken)&x=1") == inviteToken)
        #expect(ClientInvite.token(from: "https://social.burakkoc.net/davet#\(inviteToken)") == inviteToken)
        #expect(ClientInvite.token(from: "Davet kodun: \(inviteToken). Görüşmek üzere") == inviteToken)
        #expect(ClientInvite.token(from: "sui_kisa") == nil)
        #expect(ClientInvite.token(from: inviteToken + "fazla") == nil)
        #expect(ClientInvite.token(from: "hiçbir şey") == nil)
    }

    @Test func serverOverrideAllowsHttpOnlyWhenAsked() throws {
        #expect(throws: StudioAPIError.self) { try ClientServer.normalize("http://127.0.0.1:8790", allowInsecure: false) }
        #expect(try ClientServer.normalize("http://127.0.0.1:8790/api/", allowInsecure: true).absoluteString == "http://127.0.0.1:8790")
        #expect(try ClientServer.normalize("Studio-API.example.com/x", allowInsecure: false).absoluteString == "https://studio-api.example.com")

        let fromArgument = ClientServer.resolve(arguments: ["app", "-StudioAPIBaseURL", "http://127.0.0.1:8790"], environment: [:])
        #expect(fromArgument.url.absoluteString == "http://127.0.0.1:8790" && fromArgument.isOverride)
        let fromEnvironment = ClientServer.resolve(arguments: ["app"], environment: ["StudioAPIBaseURL": "https://staging.example.com"])
        #expect(fromEnvironment.url.absoluteString == "https://staging.example.com")
        let fallback = ClientServer.resolve(arguments: ["app", "-StudioAPIBaseURL"], environment: ["StudioAPIBaseURL": "ftp://x"])
        #expect(fallback.url == CloudServer.defaultURL && !fallback.isOverride)
    }

    @Test func acceptingAnInviteSendsThePasswordOnceAndKeepsTheSession() async throws {
        let host = uniqueHost()
        let issued = #"{"token":"\#(sessionToken)","expiresAt":"2026-12-26T10:00:00.000Z","user":\#(userJSON)}"#
        let stub = StubURLProtocol.session(host: host) { request, _ in
            request.url?.path == "/api/auth/invites/inspect"
                ? ok(#"{"valid":true,"name":"Ayşe","email":"a***@musteri.com","expiresAt":"2026-11-28T10:00:00.000Z"}"#)
                : ok(issued)
        }
        let server = URL(string: "https://\(host)")!
        let seen = try await ClientSignIn.inspect(server: server, token: inviteToken, session: stub)
        #expect(seen.name == "Ayşe")
        await #expect(throws: StudioAPIError.self) {
            _ = try await ClientSignIn.accept(server: server, token: inviteToken, password: "kisa", deviceName: "iPhone", session: stub)
        }
        let account = try await ClientSignIn.accept(server: server, token: inviteToken, password: "uzun-bir-parola", deviceName: "  ", session: stub)
        #expect(account.role == .client)
        #expect(account.token == sessionToken)
        let recorded = StubURLProtocol.recorded(host: host)
        #expect(recorded.count == 2, "the short password never left the phone")
        let body = try JSONDecoder().decode([String: String].self, from: recorded[1].1)
        #expect(recorded[1].0.url?.path == "/api/auth/invites/accept")
        #expect(body["token"] == inviteToken && body["password"] == "uzun-bir-parola")
        #expect(body["deviceName"] == "iPhone" && body["platform"] == "ios")
        #expect(recorded[1].0.value(forHTTPHeaderField: "Authorization") == nil)
    }

    // MARK: Service

    @Test func readsAreKeptForOfflineAndActionsUpdateTheLists() async throws {
        let host = uniqueHost()
        let offline = Counter()
        let (service, folder) = service(host: host) { request, body in
            if offline.isOn { throw URLError(.notConnectedToInternet) }
            switch (request.httpMethod ?? "", request.url?.path ?? "") {
            case ("GET", "/api/client/brands"): return ok(#"{"items":[{"id":"b1","name":"Gituar","logoAssetId":"logo"}]}"#)
            case ("GET", "/api/client/contents"):
                #expect(request.url?.query?.contains("brandId=b1") == true)
                return ok(#"{"items":[\#(summaryJSON)],"nextCursor":null}"#)
            case ("GET", "/api/client/contents/c1"): return ok(contentJSON)
            case ("POST", "/api/client/contents/c1/approve"):
                let sent = try JSONDecoder().decode([String: String].self, from: body)
                #expect(sent == ["contentHash": hash, "comment": "Harika"])
                #expect(request.value(forHTTPHeaderField: "Authorization") == "Bearer \(sessionToken)")
                return ok(approvedJSON)
            default: return errorBody(404, "not_found", "yok")
            }
        }
        defer { try? FileManager.default.removeItem(at: folder) }

        #expect(await service.cachedBrands() == nil)
        #expect(try await service.brands().first?.logoAssetId == "logo")
        let listed = try await service.contents(brandId: "b1")
        #expect(listed.count == 1)
        _ = try await service.content("c1")

        // Offline: the last copies answer, an action fails with the connectivity error.
        offline.isOn = true
        #expect(await service.cachedBrands()?.first?.name == "Gituar")
        #expect(await service.cachedContents(brandId: "b1")?.first?.state == .awaitingApproval)
        #expect(await service.cachedContent("c1")?.slides.count == 2)
        await #expect(throws: StudioAPIError.offline) { _ = try await service.approve(listed[0], comment: "Harika") }

        offline.isOn = false
        let approved = try await service.approve(listed[0], comment: "Harika")
        #expect(approved.state == .approved)
        // The list and the record follow the answer without another request.
        #expect(await service.cachedContents(brandId: "b1")?.first?.state == .approved)
        #expect(await service.cachedContent("c1")?.decidedAt != nil)
    }

    @Test func hashMismatchIsReportedAsSuch() async throws {
        let host = uniqueHost()
        let (service, folder) = service(host: host) { _, _ in
            errorBody(409, "hash_mismatch", "Post bu arada değişti; yeni hâlini açıp yeniden deneyin.")
        }
        defer { try? FileManager.default.removeItem(at: folder) }
        let summary = try StudioJSON.decoder().decode(ClientContentSummary.self, from: Data(summaryJSON.utf8))
        do {
            _ = try await service.approve(summary, comment: nil)
            Issue.record("expected hash_mismatch")
        } catch let error as StudioAPIError {
            #expect(error.code == .hashMismatch)
        }
    }

    @Test func requestChangesAndCommentsSendThePin() async throws {
        let host = uniqueHost()
        let (service, folder) = service(host: host) { request, body in
            if request.url?.path == "/api/client/contents/c1/feedback" { return ok(feedbackJSON) }
            let sent = try JSONSerialization.jsonObject(with: body) as? [String: Any]
            if request.url?.path == "/api/client/contents/c1/request-changes" {
                #expect(sent?["body"] as? String == "Logo büyük")
                #expect(sent?["slideIndex"] as? Int == 0)
                #expect(sent?["x"] as? Double == 0.5)
                return ok(contentJSON.replacingOccurrences(of: "awaiting_approval", with: "changes_requested"))
            }
            #expect(request.url?.path == "/api/client/contents/c1/comments")
            #expect(sent?.keys.sorted() == ["body"])
            return ok(#"{"id":"f3","contentId":"c1","version":3,"author":{"kind":"client","name":"Ayşe"},"kind":"comment","body":"Teşekkürler","slideIndex":null,"x":null,"y":null,"mine":true,"createdAt":"2026-11-25T12:00:00.000Z"}"#, status: 201)
        }
        defer { try? FileManager.default.removeItem(at: folder) }
        let changed = try await service.requestChanges(contentId: "c1", ClientFeedbackCreate(body: "Logo büyük", pin: ClientPin(slideIndex: 0, x: 0.5, y: 0.5)))
        #expect(changed.state == .changesRequested)
        #expect(try await service.feedback(contentId: "c1").count == 2)
        _ = try await service.comment(contentId: "c1", ClientFeedbackCreate(body: "Teşekkürler"))
        #expect(await service.cachedFeedback(contentId: "c1")?.last?.id == "f3")
    }

    @Test func picturesComeFromDiskOnceSeen() async throws {
        let host = uniqueHost()
        let png = try #require(Data(base64Encoded: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=="))
        let calls = Counter()
        let (service, folder) = service(host: host) { request, _ in
            calls.add(request.url?.path ?? "")
            #expect(request.url?.path == "/api/client/media/a1/thumbnail")
            #expect(request.url?.query == "w=480")
            return .init(status: 200, body: png, headers: ["Content-Type": "image/webp"])
        }
        defer { try? FileManager.default.removeItem(at: folder) }
        _ = try await service.thumbnailData(assetId: "a1", width: 400)
        _ = try await service.thumbnailData(assetId: "a1", width: 480)
        #expect(calls.count("/api/client/media/a1/thumbnail") == 1, "immutable assets are never fetched twice")
    }

    @Test func uploadsGoAsMultipartAndJoinTheList() async throws {
        let host = uniqueHost()
        let (service, folder) = service(host: host) { request, body in
            #expect(request.url?.path == "/api/client/uploads")
            #expect(request.value(forHTTPHeaderField: "Content-Type")?.hasPrefix("multipart/form-data; boundary=") == true)
            let text = String(decoding: body, as: UTF8.self)
            #expect(text.contains("name=\"brandId\"\r\n\r\nb1"))
            #expect(text.contains("name=\"note\"\r\n\r\nMağaza vitrini"))
            #expect(text.contains("filename=\"vitrin.jpg\""))
            return ok(uploadJSON, status: 201)
        }
        defer { try? FileManager.default.removeItem(at: folder) }
        let file = UploadFile(filename: "vitrin.jpg", mimeType: "image/jpeg", data: Data([0xFF, 0xD8, 0xFF]))
        let upload = try await service.upload(file, brandId: "b1", note: "  Mağaza vitrini ", progress: nil)
        #expect(upload.id == "u9")
        #expect(await service.cachedUploads(brandId: "b1")?.map(\.id) == ["u9"])
    }

    @Test func accountDeletionPostsThePassword() async throws {
        let host = uniqueHost()
        let (service, folder) = service(host: host) { request, body in
            #expect(request.url?.path == "/api/auth/account/delete")
            let sent = try JSONDecoder().decode([String: String].self, from: body)
            #expect(sent == ["password": "uzun-bir-parola"])
            return .init(status: 204, body: Data())
        }
        defer { try? FileManager.default.removeItem(at: folder) }
        try await service.deleteAccount(password: "uzun-bir-parola")
        await service.clearLocalData()
        #expect(await service.cachedBrands() == nil)
    }
}

/// A switch and call counts shared with @Sendable stub handlers.
private final class Counter: @unchecked Sendable {
    private let lock = NSLock()
    private var counts: [String: Int] = [:]
    private var on = false
    var isOn: Bool {
        get { lock.withLock { on } }
        set { lock.withLock { on = newValue } }
    }
    func add(_ key: String) { lock.withLock { counts[key, default: 0] += 1 } }
    func count(_ key: String) -> Int { lock.withLock { counts[key] ?? 0 } }
}
