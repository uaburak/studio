import Foundation
import Testing
@testable import StudioKit

// "Müşteriye gönder" on the phone (2026-11-29): the models read what the contract allows (and
// older / newer servers without crashing), the labels, warnings and menus follow the Mac's rules
// (apps/desktop/src/renderer/features/client-share/model.ts), and the owner's routes are called
// as apps/api/src/routes/client-shares.ts expects.

private let hash = String(repeating: "ab", count: 32)

private func contentJSON(_ share: String?) -> String {
    let base = #"{"id":"c1","brandId":"b1","type":"post","title":"Kasım","brief":"","status":"draft","targetPlatforms":["instagram"],"caption":"","currentVersion":{"id":"v1","version":1,"contentHash":"\#(hash)"},"approval":null,"createdAt":"2026-11-16T12:16:39.820Z","updatedAt":"2026-11-16T12:16:39.874Z""#
    guard let share else { return base + "}" }
    return base + #","clientShare":\#(share)}"#
}

private func decodeContent(_ share: String?) throws -> Content {
    try StudioJSON.decoder().decode(Content.self, from: Data(contentJSON(share).utf8))
}

private func content(_ share: ContentClientShare?, id: EntityID = "c1", title: String = "Kasım", version: Bool = true, deleted: Bool = false) -> Content {
    Content(id: id, brandId: "b1", type: .post, title: title, status: .draft, targetPlatforms: [.instagram], caption: "",
            currentVersion: version ? ContentVersionRef(id: "v-\(id)", version: 1, contentHash: hash) : nil,
            createdAt: Date(), updatedAt: Date(), deletedAt: deleted ? Date() : nil, clientShare: share)
}

private func share(_ mode: ClientShareMode = .approval, _ state: ClientShareState = .pending, stale: Bool = false,
                   source: ClientDecisionSource? = nil, automatic: Bool = false, visible: Bool = true, notes: Int = 0) -> ContentClientShare {
    ContentClientShare(mode: mode, state: state, stale: stale, sharedAt: Date(), decisionSource: source,
                       automatic: automatic, visible: visible, unansweredNotes: notes)
}

@Suite("Müşteriye gönder: models, rules and calls")
struct ClientShareTests {
    // MARK: Decoding

    @Test func aPostWithoutTheFieldHasNoShare() throws {
        #expect(try decodeContent(nil).clientShare == nil)
        #expect(try decodeContent("null").clientShare == nil)
    }

    @Test func theListSummaryDecodes() throws {
        let share = try #require(try decodeContent(#"{"mode":"approval","state":"changes_requested","stale":true,"sharedAt":"2026-11-20T10:00:00.000Z","decidedAt":"2026-11-21T10:00:00.000Z","decisionSource":"client","automatic":false,"visible":true,"unansweredNotes":2}"#).clientShare)
        #expect(share.mode == .approval)
        #expect(share.state == .changesRequested)
        #expect(share.stale && share.visible && !share.automatic)
        #expect(share.decisionSource == .client)
        #expect(share.unansweredNotes == 2)
        #expect(share.decidedAt != nil)
    }

    @Test func unknownValuesAndMissingFieldsDoNotBreakTheList() throws {
        let share = try #require(try decodeContent(#"{"mode":"preview","state":"maybe","decisionSource":"robot","extra":1}"#).clientShare)
        #expect(share.mode == .unknown)
        #expect(share.state == .unknown)
        #expect(share.decisionSource == .unknown)
        #expect(share.stale == false && share.automatic == false && share.visible == true && share.unansweredNotes == 0)
        // Wrong types fall back too (never the whole post list).
        let odd = try #require(try decodeContent(#"{"mode":"info","state":"pending","stale":"yes","unansweredNotes":-3}"#).clientShare)
        #expect(odd.mode == .info && odd.stale == false && odd.unansweredNotes == 0)
        // A list of posts with one strange share still decodes.
        let list = "[\(contentJSON(nil)),\(contentJSON(#"{"mode":"x"}"#))]"
        let contents = try StudioJSON.decoder().decode([Content].self, from: Data(list.utf8))
        #expect(contents.count == 2)
    }

    @Test func theShareSurvivesTheDiskCopy() throws {
        var copy = share(.info, .approved, stale: true, source: .agency, visible: false, notes: 3)
        copy.sharedAt = Date(timeIntervalSince1970: 1_800_000_000)
        let original = content(copy)
        let data = try StudioJSON.encoder().encode(original)
        let back = try StudioJSON.decoder().decode(Content.self, from: data)
        #expect(back.clientShare == original.clientShare)
    }

    @Test func theStatusOfAnOlderServerDecodes() throws {
        let old = #"{"contentId":"c1","brandId":"b1","versionId":"v1","version":2,"contentHash":"\#(hash)","mode":"approval","state":"pending","title":null,"message":null,"sharedAt":"2026-11-20T10:00:00.000Z","sharedBy":"Deniz","decidedAt":null,"decidedBy":null,"stale":false}"#
        let status = try StudioJSON.decoder().decode(ClientShareStatus.self, from: Data(old.utf8))
        #expect(status.decisionSource == nil && status.decisionNote == nil && status.visible)
        let new = old.replacingOccurrences(of: #""stale":false}"#, with: #""stale":false,"decisionSource":"agency","decisionNote":"telefonda","visible":false}"#)
        let verbal = try StudioJSON.decoder().decode(ClientShareStatus.self, from: Data(new.utf8))
        #expect(verbal.decisionSource == .agency && verbal.decisionNote == "telefonda" && !verbal.visible)
        let summary = ContentClientShare(status: verbal, unansweredNotes: 4)
        #expect(summary.decisionSource == .agency && !summary.visible && summary.unansweredNotes == 4 && !summary.automatic)
    }

    @Test func theCustomerSummaryCarriesWhoDecided() throws {
        let base = #"{"id":"c1","brandId":"b1","type":"post","title":null,"caption":"","state":"approved","mode":"approval","version":1,"contentHash":"\#(hash)","slideCount":1,"coverAssetId":null,"sharedAt":"2026-11-24T09:00:00.000Z","decidedAt":"2026-11-25T09:00:00.000Z","scheduledAt":null,"publishedAt":null"#
        let older = try StudioJSON.decoder().decode(ClientContentSummary.self, from: Data((base + "}").utf8))
        #expect(older.decisionSource == nil && older.stateLabel == "Onaylandı")
        let verbal = try StudioJSON.decoder().decode(ClientContentSummary.self, from: Data((base + #","decisionSource":"agency"}"#).utf8))
        #expect(verbal.decisionSource == .agency && verbal.isVerbalApproval)
        #expect(verbal.stateLabel == "Onaylandı (sözlü)")
        let strange = try StudioJSON.decoder().decode(ClientContentSummary.self, from: Data((base + #","decisionSource":"robot"}"#).utf8))
        #expect(strange.stateLabel == "Onaylandı")
        // The card the profile draws says so too.
        #expect(ClientPostMapping.card(verbal).statusLabel == "Onaylandı (sözlü)")
        #expect(ClientPostMapping.card(older).statusLabel == "Onaylandı")
    }

    // MARK: The customer's "Onay bekleyenler"

    @Test func onlyPostsSentForApprovalWaitForTheCustomer() {
        func item(_ id: String, _ state: ClientContentState, _ mode: ClientShareMode) -> ClientContentSummary {
            ClientContentSummary(id: id, brandId: "b1", type: .post, title: id, caption: "", state: state, mode: mode, version: 1,
                                 contentHash: hash, slideCount: 1, coverAssetId: nil, sharedAt: Date())
        }
        let items = [
            item("wait", .awaitingApproval, .approval), item("info", .awaitingApproval, .info), item("shared", .shared, .info),
            item("changes", .changesRequested, .approval), item("infoChanges", .changesRequested, .info), item("ok", .approved, .approval),
        ]
        #expect(ClientApprovals.awaiting(items).map(\.id) == ["wait"])
        #expect(ClientApprovals.changesRequested(items).map(\.id) == ["changes"])
    }

    @Test func aVerbalApprovalInTheThreadIsTheAgencys() {
        func note(_ author: ClientFeedbackAuthor, _ kind: ClientFeedbackKind) -> ClientFeedback {
            ClientFeedback(id: "f", contentId: "c1", version: 1, author: .init(kind: author, name: "X"), kind: kind, body: "", mine: false, createdAt: Date())
        }
        #expect(note(.agency, .approved).kindText == "Ajans, sözlü onayı kaydetti")
        #expect(note(.client, .approved).kindText == "Onayladı")
        #expect(note(.client, .changesRequested).kindText == "Revize istedi")
        #expect(note(.agency, .comment).kindText == nil)
    }

    // MARK: Labels

    @Test func labelsFollowTheMac() {
        #expect(ClientShareRules.label(nil) == nil)
        #expect(ClientShareRules.label(share()) == ClientShareLabel("Müşteri onayı bekliyor", .accent))
        #expect(ClientShareRules.label(share(.approval, .approved, source: .client)) == ClientShareLabel("Müşteri onayladı", .success))
        #expect(ClientShareRules.label(share(.approval, .approved, source: .agency)) == ClientShareLabel("Müşteri onayladı (sözlü)", .success))
        #expect(ClientShareRules.label(share(.approval, .changesRequested)) == ClientShareLabel("Müşteri revize istedi", .danger))
        #expect(ClientShareRules.label(share(.info)) == ClientShareLabel("Müşteriye bilgi için gönderildi", .neutral))
        #expect(ClientShareRules.label(share(.info, automatic: true)) == ClientShareLabel("Müşteri görüyor (otomatik)", .neutral))
        // A verbal approval on a post never sent still shows on the agency's card.
        #expect(ClientShareRules.label(share(.approval, .approved, source: .agency, visible: false))?.text == "Müşteri onayladı (sözlü)")
    }

    @Test func tilesShowNothingForAutomaticShares() {
        #expect(ClientShareRules.tileLabel(share(.info, automatic: true)) == nil)
        #expect(ClientShareRules.tileText(share(.info, automatic: true)) == nil)
        #expect(ClientShareRules.tileText(share(notes: 2))?.text == "Müşteri onayı bekliyor · 2 not")
        #expect(ClientShareRules.tileText(share(.info, automatic: true, notes: 1))?.text == "1 not")
        #expect(ClientShareRules.tileText(nil) == nil)
    }

    @Test func staleOnlyForWhatTheCustomersSaw() {
        #expect(ClientShareRules.staleLabel(share(stale: true)) == ClientShareLabel("Yeni sürüm müşteriye gitmedi", .warning))
        #expect(ClientShareRules.staleLabel(share(stale: true, visible: false)) == nil)
        #expect(ClientShareRules.staleLabel(share(.info, stale: true, automatic: true)) == nil)
        #expect(ClientShareRules.staleLabel(share()) == nil)
        #expect(ClientShareRules.notesBadge(share(notes: 0)) == nil)
        #expect(ClientShareRules.notesBadge(share(notes: 3)) == "3 not")
    }

    // MARK: Sending, verbal approval, menus

    @Test func whyAPostCannotBeSent() {
        #expect(ClientShareRules.sendBlocker(content(nil)) == nil)
        #expect(ClientShareRules.sendBlocker(content(nil, version: false)) == "Postun henüz bir sürümü yok; önce üret.")
        #expect(ClientShareRules.sendBlocker(content(nil), generating: true) == "Post üretiliyor; bitince gönderebilirsin.")
        #expect(ClientShareRules.sendBlocker(content(nil, deleted: true)) == "Post silinmiş; önce geri al.")
    }

    @Test func verbalApprovalOnlyWhileNotApproved() {
        #expect(ClientShareRules.verbalApprovalAllowed(content(nil)))
        #expect(ClientShareRules.verbalApprovalAllowed(content(share())))
        #expect(ClientShareRules.verbalApprovalAllowed(content(share(.approval, .changesRequested))))
        #expect(!ClientShareRules.verbalApprovalAllowed(content(share(.approval, .approved, source: .client))))
        #expect(!ClientShareRules.verbalApprovalAllowed(content(share(.approval, .approved, source: .agency))))
        // A newer version than the approved one: may be approved verbally again.
        #expect(ClientShareRules.verbalApprovalAllowed(content(share(.approval, .approved, stale: true, source: .client))))
        #expect(!ClientShareRules.verbalApprovalAllowed(content(nil, version: false)))
    }

    @Test func menuEntries() {
        let never = ClientShareRules.menuEntries(for: content(nil))
        #expect(never.map(\.title) == ["Müşteriye gönder…", "Sözlü onay kaydet…"])
        #expect(never.first?.disabled == false)

        let sent = ClientShareRules.menuEntries(for: content(share(notes: 2)))
        #expect(sent.map(\.title) == ["Müşteriye tekrar gönder…", "Sözlü onay kaydet…", "Müşteri notları (2)", "Müşteriden geri çek…"])
        #expect(sent[2].detail == "2 not bekliyor")
        #expect(sent[3].destructive)

        let verbalUnsent = ClientShareRules.menuEntries(for: content(share(.approval, .approved, source: .agency, visible: false)))
        #expect(verbalUnsent.map(\.title) == ["Müşteriye gönder…", "Müşteri notları", "Sözlü onay kaydını kaldır…"])

        let automatic = ClientShareRules.menuEntries(for: content(share(.info, automatic: true)))
        #expect(automatic.map(\.action) == [.send, .verbal, .notes], "an automatic share cannot be withdrawn")

        let draft = ClientShareRules.menuEntries(for: content(nil, version: false))
        #expect(draft.map(\.action) == [.send])
        #expect(draft[0].disabled && draft[0].detail == "Postun henüz bir sürümü yok; önce üret.")
        #expect(ClientShareRules.menuEntries(for: content(nil), generating: true)[0].disabled)
    }

    @Test func bulkSendTakesWhatCanGoAndSaysWhyNot() {
        let cards = [
            PostCard(content: content(nil, id: "a", title: "A")),
            PostCard(content: content(nil, id: "b", title: "B", version: false)),
            PostCard(content: content(nil, id: "c", title: "C")),
            PostCard(content: content(nil, id: "d", title: "D", deleted: true)),
        ]
        let (take, skip) = ClientShareRules.bulkSendable(cards) { $0.id == "c" }
        #expect(take.map(\.id) == ["a"])
        #expect(skip.map(\.id) == ["b", "c", "d"])
        #expect(skip.map(\.reason) == ["Postun henüz bir sürümü yok; önce üret.", "Post üretiliyor; bitince gönderebilirsin.", "Post silinmiş; önce geri al."])
        let result = ClientBulkSendResult(mode: .info, sent: 1, skipped: skip)
        #expect(result.headline == "Müşteriye bilgi için gönderildi.")
        #expect(result.message.contains("Atlananlar (3):"))
        #expect(result.message.contains("• B: Postun henüz bir sürümü yok; önce üret."))
        #expect(ClientBulkSendResult(mode: .approval, sent: 0, skipped: skip).headline == "Hiçbir post gönderilmedi.")
        #expect(ClientShareRules.sentMessage(.approval, count: 3) == "3 post müşteriye onay için gönderildi.")
    }

    // MARK: The schedule warning (never a gate)

    @Test func scheduleWarningOnlyForUndecidedApprovals() {
        #expect(ClientShareRules.scheduleWarning([content(share())]) == "Müşteri henüz onaylamadı; yine de devam edebilirsin.")
        #expect(ClientShareRules.scheduleWarning([content(share(.approval, .changesRequested))]) == "Müşteri revize istedi; yine de devam edebilirsin.")
        // No warning: never sent, approved (in the app or verbally), info, a verbal record never sent.
        #expect(ClientShareRules.scheduleWarning([content(nil)]) == nil)
        #expect(ClientShareRules.scheduleWarning([content(share(.approval, .approved, source: .client))]) == nil)
        #expect(ClientShareRules.scheduleWarning([content(share(.approval, .approved, source: .agency))]) == nil)
        #expect(ClientShareRules.scheduleWarning([content(share(.info))]) == nil)
        #expect(ClientShareRules.scheduleWarning([content(share(visible: false))]) == nil)
        let many = ClientShareRules.scheduleWarning([
            content(share(), id: "a", title: "A"), content(share(.approval, .changesRequested), id: "b", title: "B"), content(nil, id: "c", title: "C"),
        ])
        #expect(many == "Müşteri henüz onaylamadı: A; müşteri revize istedi: B. Yine de devam edebilirsin.")
    }

    @Test func onlyStudioAccountsOnTheirBrandsShare() {
        let owner = RoleSurface.owner
        let admin = RoleSurface(access: AccessInfo(role: .member, roleLabel: "Admin", allBrands: false, brands: [AccessBrand(id: "b1", name: "G")], capabilities: [.studio]))
        let client = RoleSurface(access: AccessInfo(role: .client, roleLabel: "Müşteri", allBrands: false, brands: [AccessBrand(id: "b1", name: "G")], capabilities: [.client]))
        #expect(owner.canShareWithClients(brandId: "b9"))
        #expect(admin.canShareWithClients(brandId: "b1"))
        #expect(!admin.canShareWithClients(brandId: "b2"))
        #expect(!client.canShareWithClients(brandId: "b1"))
    }

    @Test func inputsDropBlankFields() {
        let create = ClientShareCreate(mode: .info, title: "   ", message: " Cuma ")
        #expect(create.title == nil && create.message == "Cuma" && create.mode == .info)
        #expect(ClientShareCreate(mode: .unknown).mode == .approval)
        #expect(ClientVerbalApproval(note: "  ").note == nil)
        #expect(ClientVerbalApproval(note: String(repeating: "a", count: 600)).note?.count == 500)
    }

    // MARK: Calls

    private func api(_ handler: @escaping StubURLProtocol.Handler) -> (APIClient, String) {
        let host = uniqueHost()
        return (APIClient(baseURL: URL(string: "https://\(host)")!, auth: NoAuth(), session: StubURLProtocol.session(host: host, handler: handler)), host)
    }

    private static let statusJSON = #"{"contentId":"c 1","brandId":"b1","versionId":"v1","version":2,"contentHash":"\#(hash)","mode":"info","state":"pending","title":"Kampanya","message":"Bakar mısın?","sharedAt":"2026-11-20T10:00:00.000Z","sharedBy":"Deniz","decidedAt":null,"decidedBy":null,"stale":false,"decisionSource":null,"decisionNote":null,"visible":true}"#

    @Test func sendPostsTheModeTitleAndNote() async throws {
        let (client, host) = api { _, _ in .init(status: 200, body: Data(Self.statusJSON.utf8)) }
        let status = try await client.sendClientShare(contentId: "c 1", ClientShareCreate(mode: .info, title: "Kampanya", message: "Bakar mısın?"))
        #expect(status.mode == .info && status.title == "Kampanya")
        let (request, body) = try #require(StubURLProtocol.recorded(host: host).first)
        #expect(request.httpMethod == "POST")
        #expect(request.url?.path == "/api/contents/c 1/client-share")
        let json = try #require(try JSONSerialization.jsonObject(with: body) as? [String: String])
        #expect(json == ["mode": "info", "title": "Kampanya", "message": "Bakar mısın?"])
    }

    @Test func sendWithoutTitleSendsOnlyTheMode() async throws {
        let (client, host) = api { _, _ in .init(status: 200, body: Data(Self.statusJSON.utf8)) }
        _ = try await client.sendClientShare(contentId: "c1", ClientShareCreate(mode: .approval, title: ""))
        let body = try #require(StubURLProtocol.recorded(host: host).first?.1)
        #expect(try JSONSerialization.jsonObject(with: body) as? [String: String] == ["mode": "approval"])
    }

    @Test func verbalApprovalPostsTheNote() async throws {
        let verbal = Self.statusJSON.replacingOccurrences(of: #""decisionSource":null"#, with: #""decisionSource":"agency""#)
            .replacingOccurrences(of: #""state":"pending""#, with: #""state":"approved""#)
        let (client, host) = api { _, _ in .init(status: 200, body: Data(verbal.utf8)) }
        let status = try await client.recordVerbalApproval(contentId: "c1", ClientVerbalApproval(note: " telefonda onayladı "))
        #expect(status.state == .approved && status.decisionSource == .agency)
        let (request, body) = try #require(StubURLProtocol.recorded(host: host).first)
        #expect(request.httpMethod == "POST")
        #expect(request.url?.path == "/api/contents/c1/client-share/verbal-approval")
        #expect(try JSONSerialization.jsonObject(with: body) as? [String: String] == ["note": "telefonda onayladı"])
        // Without a note: an empty object (the server's schema is strict).
        _ = try await client.recordVerbalApproval(contentId: "c1", ClientVerbalApproval())
        let second = try #require(StubURLProtocol.recorded(host: host).last?.1)
        #expect(try JSONSerialization.jsonObject(with: second) as? [String: String] == [:])
    }

    @Test func statusWithdrawRepliesAndNotes() async throws {
        let (client, host) = api { request, _ in
            switch (request.httpMethod, request.url?.path) {
            case ("GET", "/api/contents/never/client-share"?):
                return .init(status: 404, body: Data(#"{"error":{"code":"not_found","message":"client share never"}}"#.utf8))
            case ("DELETE", _): return .init(status: 204, body: Data())
            case ("GET", "/api/client-feedback"?):
                return .init(status: 200, body: Data(#"{"items":[{"id":"f2","contentId":"c1","version":1,"author":{"kind":"agency","name":"Deniz"},"kind":"approved","body":"","slideIndex":null,"x":null,"y":null,"mine":true,"createdAt":"2026-11-24T11:00:00.000Z"}],"nextCursor":null}"#.utf8))
            default:
                return .init(status: 201, body: Data(#"{"items":[]}"#.utf8))
            }
        }
        #expect(try await client.clientShare(contentId: "never") == nil)
        try await client.withdrawClientShare(contentId: "c1")
        let notes = try await client.agencyClientFeedback(contentId: "c1")
        #expect(notes.first?.kindText == "Ajans, sözlü onayı kaydetti")
        _ = try await client.replyToClient(contentId: "c1", body: "Düzelttik")
        let recorded = StubURLProtocol.recorded(host: host)
        #expect(recorded.map { "\($0.0.httpMethod ?? "") \($0.0.url?.path ?? "")" } == [
            "GET /api/contents/never/client-share", "DELETE /api/contents/c1/client-share", "GET /api/client-feedback", "POST /api/contents/c1/client-feedback",
        ])
        let query = URLComponents(url: recorded[2].0.url!, resolvingAgainstBaseURL: false)?.queryItems ?? []
        #expect(query.contains(URLQueryItem(name: "contentId", value: "c1")))
        #expect(try JSONSerialization.jsonObject(with: recorded[3].1) as? [String: String] == ["body": "Düzelttik"])
    }

    @Test func theChangeTopicIsKnown() {
        let change = StudioChange(topics: ["client-shares", "something-new"], brandId: "b1")
        #expect(change.topics == [.clientShares])
    }

    @Test func theSampleBackendKeepsTheShareOnThePost() async throws {
        let sample = SampleBackend(data: SampleData(now: .now), uploadDelay: .zero)
        let brand = try #require(try await sample.brands().first)
        let post = try #require(try await sample.contents(brandId: brand.id).first { $0.currentVersion != nil })
        _ = try await sample.sendToClient(contentId: post.id, ClientShareCreate(mode: .approval))
        #expect(try await sample.content(post.id).clientShare?.state == .pending)
        let verbal = try await sample.recordVerbalApproval(contentId: post.id, note: "telefonda")
        #expect(verbal.decisionSource == .agency && verbal.visible)
        #expect(try await sample.clientFeedback(contentId: post.id).last?.kindText == "Ajans, sözlü onayı kaydetti")
        try await sample.withdrawClientShare(contentId: post.id)
        #expect(try await sample.content(post.id).clientShare == nil)
        // Never sent: the verbal record stays hidden from the customers.
        let hidden = try await sample.recordVerbalApproval(contentId: post.id, note: nil)
        #expect(!hidden.visible)
        #expect(await sample.clientShareLog == ["send-\(post.id)-approval", "verbal-\(post.id)", "withdraw-\(post.id)", "verbal-\(post.id)"])
    }
}
