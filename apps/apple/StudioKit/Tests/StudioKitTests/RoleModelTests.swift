import Foundation
import Testing
@testable import StudioKit

// The role model (2026-11-27): `AuthMe.access`, the surface each role gets, brand users and the
// brand cap, customer conversations, the client data source of the profile, cache scopes.
// Shapes follow packages/contract/src/auth.ts, ai.ts and client-chat.ts.

private let hash = String(repeating: "ab", count: 32)
private let token = "sus_" + String(repeating: "c", count: 43)

private func meJSON(role: String, access: String?) -> String {
    let accessPart = access.map { #","access":\#($0)"# } ?? ""
    return #"""
    {"user":{"id":"u1","tenantId":"t","email":"a@b.com","name":"Ayşe","role":"\#(role)","status":"active","brandIds":["b1"],"createdAt":"2026-11-20T10:00:00.000Z","updatedAt":"2026-11-20T10:00:00.000Z"},"session":{"id":"s1","deviceName":"iPhone","platform":"ios","createdAt":"2026-11-20T10:00:00.000Z","lastSeenAt":"2026-11-20T10:00:00.000Z","expiresAt":"2026-12-20T10:00:00.000Z","current":true}\#(accessPart)}
    """#
}

private let adminAccess = #"{"role":"member","roleLabel":"Admin","allBrands":false,"brands":[{"id":"b1","name":"Gituar"}],"capabilities":["studio","brand.clients.manage","brand.spend.read","something.new"]}"#
private let ownerAccess = #"{"role":"owner","roleLabel":"Süper admin","allBrands":true,"brands":[],"capabilities":["owner.settings","brands.create","studio","users.manage","brand.clients.manage","brand.admins.manage","brand.spend.read","brand.spend.cap"]}"#
private let clientAccess = #"{"role":"client","roleLabel":"Müşteri","allBrands":false,"brands":[{"id":"b1","name":"Gituar"},{"id":"b2","name":"Kafe"}],"capabilities":["client"]}"#

private func decode<T: Decodable>(_ type: T.Type, _ json: String) throws -> T {
    try StudioJSON.decoder().decode(T.self, from: Data(json.utf8))
}

private func session(role: UserRole, access: AccessInfo?) -> AccountSession {
    AccountSession(token: token, serverURL: URL(string: "https://studio.example.com")!, userId: "u1", email: "a@b.com", name: "Ayşe",
                   role: role, expiresAt: Date().addingTimeInterval(86_400), access: access)
}

@Suite("Roles and access")
struct AccessTests {
    @Test func decodesAccessAndToleratesUnknownCapabilities() throws {
        let me = try decode(AccountMe.self, meJSON(role: "member", access: adminAccess))
        let access = try #require(me.access)
        #expect(access.role == .member)
        #expect(access.roleLabel == "Admin")
        #expect(access.brands == [AccessBrand(id: "b1", name: "Gituar")])
        #expect(access.capabilities.contains(.unknown))
        #expect(access.has(.brandClientsManage))
        #expect(!access.has(.ownerSettings))
    }

    @Test func olderServerWithoutAccessFallsBackToTheRole() throws {
        let me = try decode(AccountMe.self, meJSON(role: "owner", access: nil))
        #expect(me.access == nil)
        #expect(me.effectiveAccess.has(.ownerSettings))
        #expect(me.effectiveAccess.allBrands)
    }

    @Test func roleLabels() {
        #expect(UserRole.owner.label == "Süper admin")
        #expect(UserRole.member.label == "Admin")
        #expect(UserRole.client.label == "Müşteri")
    }

    @Test func storedSessionsFromBeforeTheRoleModelStillDecode() throws {
        let old = #"{"token":"\#(token)","serverURL":"https://studio.example.com","userId":"u1","email":"a@b.com","name":"Ayşe","role":"owner","expiresAt":800000000}"#
        let decoded = try JSONDecoder().decode(AccountSession.self, from: Data(old.utf8))
        #expect(decoded.access == nil)
        #expect(decoded.effectiveAccess.has(.ownerSettings))
    }

    @Test func sessionFollowsMeAndNoticesSurfaceChanges() throws {
        let start = session(role: .member, access: try decode(AccessInfo.self, adminAccess))
        let sameMe = try decode(AccountMe.self, meJSON(role: "member", access: adminAccess))
        #expect(!start.updated(with: sameMe).changesSurface(comparedTo: start))
        // The brand was taken away: another surface.
        let lost = adminAccess.replacingOccurrences(of: #"{"id":"b1","name":"Gituar"}"#, with: #"{"id":"b9","name":"Başka"}"#)
        let moved = start.updated(with: try decode(AccountMe.self, meJSON(role: "member", access: lost)))
        #expect(moved.changesSurface(comparedTo: start))
        // Made a customer.
        let demoted = start.updated(with: try decode(AccountMe.self, meJSON(role: "client", access: clientAccess)))
        #expect(demoted.role == .client)
        #expect(demoted.changesSurface(comparedTo: start))
    }

    @Test func cacheScopeSeparatesAccountsRolesAndBrandSets() throws {
        let server = URL(string: "https://studio.example.com")!
        let admin = session(role: .member, access: try decode(AccessInfo.self, adminAccess))
        let client = session(role: .client, access: try decode(AccessInfo.self, clientAccess))
        let owner = session(role: .owner, access: try decode(AccessInfo.self, ownerAccess))
        let scopes = Set([admin, client, owner].map { StudioCacheScope.name(server: server, account: $0.cacheAccount) })
        #expect(scopes.count == 3)
        var otherBrands = admin
        otherBrands.access?.brands = [AccessBrand(id: "b2", name: "Kafe")]
        #expect(StudioCacheScope.name(server: server, account: otherBrands.cacheAccount) != StudioCacheScope.name(server: server, account: admin.cacheAccount))
        var otherUser = owner
        otherUser.userId = "u2"
        #expect(otherUser.cacheAccount != owner.cacheAccount)
    }
}

@Suite("Role surface")
struct RoleSurfaceTests {
    @Test func ownerSeesEverything() throws {
        let surface = RoleSurface(access: try decode(AccessInfo.self, ownerAccess))
        #expect(surface.kind == .owner)
        #expect(surface.drawerSections.contains(.macStatus))
        #expect(surface.settingsAreas(cloud: true).contains(.ai))
        #expect(surface.settingsAreas(cloud: true).contains(.publishing))
        #expect(!surface.settingsAreas(cloud: true).contains(.devices))
        #expect(surface.settingsAreas(cloud: false).contains(.devices))
        #expect(surface.canCreateBrand)
        #expect(surface.canConnectSocialAccounts)
        #expect(surface.canSeeBrandUsers)
        #expect(surface.canSetBrandCap)
        #expect(surface.allows(brandId: "anything"))
    }

    @Test func adminIsLimitedToItsBrandsAndHasNoOwnerSettings() throws {
        let surface = RoleSurface(access: try decode(AccessInfo.self, adminAccess))
        #expect(surface.kind == .admin)
        #expect(surface.hasAgentChat)
        #expect(!surface.drawerSections.contains(.macStatus))
        #expect(surface.drawerSections.contains(.profile))
        let areas = surface.settingsAreas(cloud: true)
        for hidden: SettingsArea in [.ai, .usage, .publishing, .macStatus, .devices, .advanced, .tools] { #expect(!areas.contains(hidden)) }
        #expect(areas.contains(.account))
        #expect(areas.contains(.socialAccounts))
        #expect(!surface.canCreateBrand)
        #expect(!surface.canConnectSocialAccounts)
        #expect(!surface.canSeeBrandUsers, "accounts are the owner's alone (Kullanıcılar ve Yetkiler)")
        #expect(surface.canReadBrandSpend)
        #expect(!surface.canSetBrandCap)
        #expect(surface.allows(brandId: "b1"))
        #expect(!surface.allows(brandId: "b2"))
    }

    @Test func clientGetsTheCustomerMenu() throws {
        let surface = RoleSurface(access: try decode(AccessInfo.self, clientAccess))
        #expect(surface.kind == .client)
        #expect(!surface.hasAgentChat)
        #expect(surface.hasClientChat)
        #expect(surface.drawerSections == [.profile, .approvals, .calendar, .results, .uploads])
        #expect(!surface.canSeeBrandUsers)
        #expect(!surface.canReadBrandSpend)
        #expect(PostGalleryPermissions.for(surface) == .client)
        #expect(!PostGalleryPermissions.client.contains(.edit))
        #expect(!PostGalleryPermissions.client.contains(.delete))
        #expect(!PostGalleryPermissions.client.contains(.schedule))
    }
}

@Suite("Brand users and cap")
struct BrandUsersTests {
    @Test func decodesUsersAndInvites() throws {
        let json = #"{"user":{"id":"u2","tenantId":"t","email":"c@d.com","name":"Can","role":"client","status":"invited","brandIds":["b1"],"createdAt":"2026-11-27T10:00:00.000Z","updatedAt":"2026-11-27T10:00:00.000Z","roleLabel":"Müşteri"},"invite":{"token":"sui_\#(String(repeating: "x", count: 43))","expiresAt":"2026-11-30T10:00:00.000Z"}}"#
        let created = try decode(BrandUserWithInvite.self, json)
        #expect(created.user.roleLabel == "Müşteri")
        #expect(created.user.statusLabel == "Davet bekliyor")
        #expect(ClientInvite.token(from: created.invite.link.absoluteString) == created.invite.token)
        #expect(created.invite.shareText(name: "Can").contains(created.invite.token))
    }

    @Test func capEncodesNullAndParsesInput() throws {
        let none = String(decoding: try JSONEncoder().encode(BrandAiCapPut(monthlyUsd: nil)), as: UTF8.self)
        #expect(none == #"{"monthlyUsd":null}"#)
        #expect(BrandAiSpend.parseCap("") == .success(nil))
        #expect(BrandAiSpend.parseCap("50,5") == .success(50.5))
        #expect(BrandAiSpend.parseCap("$20") == .success(20))
        #expect(BrandAiSpend.parseCap("abc") == .failure(.notANumber))
        #expect(BrandAiSpend.parseCap("-3") == .failure(.outOfRange))
        #expect(BrandUserCreate.problem(name: "", email: "a@b.com") != nil)
        #expect(BrandUserCreate.problem(name: "Can", email: "olmaz") != nil)
        #expect(BrandUserCreate.problem(name: "Can", email: "can@ornek.com") == nil)
    }

    @Test func decodesSpend() throws {
        let json = #"{"brandId":"b1","currency":"USD","today":{"costUsd":1,"calls":2,"unpricedCalls":0,"inputTokens":1,"outputTokens":1,"thoughtsTokens":0},"month":{"costUsd":45,"calls":20,"unpricedCalls":0,"inputTokens":1,"outputTokens":1,"thoughtsTokens":0},"monthlyCapUsd":50,"remainingUsd":5,"usedPercent":90,"warning":true,"exhausted":false,"dayStart":"2026-11-27T00:00:00.000Z","monthStart":"2026-11-01T00:00:00.000Z"}"#
        let spend = try decode(BrandAiSpend.self, json)
        #expect(spend.summary.contains("/"))
        #expect(spend.stateLine == "Tavanın %90 kullanıldı.")
    }

    @Test func budgetErrorAndUnknownCodesReadInTurkish() throws {
        let budget = StudioAPIError.from(status: 409, body: Data(#"{"error":{"code":"brand_budget_exhausted","message":"Markanın aylık bütçesi doldu"}}"#.utf8))
        #expect(budget.isBrandBudgetExhausted)
        #expect(budget.errorDescription == StudioAPIError.brandBudgetMessage)
        let future = StudioAPIError.from(status: 409, body: Data(#"{"error":{"code":"some_new_code","message":"Yeni bir kural"}}"#.utf8))
        #expect(future.code == .unknown)
        #expect(future.errorDescription == "Yeni bir kural")
    }
}

@Suite("Customer conversations")
struct ClientChatTests {
    private let conversation = #"{"id":"cc1","brandId":"b1","title":"","status":"active","agentBusy":false,"lastSeq":2,"lastActivityAt":"2026-11-27T10:00:00.000Z","createdAt":"2026-11-27T09:00:00.000Z"}"#

    private func message(_ id: String, author: String, parts: String) -> String {
        #"{"id":"\#(id)","conversationId":"cc1","author":"\#(author)","status":"complete","parts":\#(parts),"createdAt":"2026-11-27T10:0\#(id.last!):00.000Z"}"#
    }

    @Test func snapshotDeltasAndHiddenEventsKeepTheSeq() throws {
        let snapshot = #"{"type":"conversation.snapshot","seq":2,"conversation":\#(conversation),"messages":[\#(message("m1", author: "client", parts: #"[{"type":"text","text":"Merhaba"}]"#))],"hasMoreMessages":false,"online":true}"#
        var state: ClientChatState?
        func apply(_ text: String) throws {
            switch ClientChatState.apply(state, try ClientConversationStreamMessage.decode(text)) {
            case .state(let next): state = next
            case .resync: state = nil
            }
        }
        try apply(snapshot)
        #expect(state?.messages.count == 1)
        try apply(#"{"type":"message.created","seq":3,"message":\#(message("m2", author: "assistant", parts: #"[{"type":"hidden"},{"type":"text","text":"Mer"}]"#))}"#)
        try apply(#"{"type":"text.delta","seq":4,"messageId":"m2","index":1,"text":"haba!"}"#)
        try apply(#"{"type":"event.hidden","seq":5}"#)
        try apply(#"{"type":"part.added","seq":6,"messageId":"m2","index":2,"part":{"type":"status","label":"Ajansa iletildi","state":"done","detail":"Logo büyüsün"}}"#)
        try apply(#"{"type":"something.future","seq":7}"#)
        #expect(state?.seq == 7)
        let reply = try #require(state?.messages.last)
        #expect(reply.plainText == "Merhaba!")
        #expect(reply.parts.first == .hidden)
        #expect(reply.parts.count == 3)
        // A replay of an old event changes nothing.
        try apply(#"{"type":"text.delta","seq":4,"messageId":"m2","index":1,"text":"haba!"}"#)
        #expect(state?.messages.last?.plainText == "Merhaba!")
        // A gap asks for a fresh snapshot.
        let gap = ClientChatState.apply(state, try ClientConversationStreamMessage.decode(#"{"type":"event.hidden","seq":12}"#))
        #expect(gap == .resync)
    }

    @Test func ownerSideShapes() throws {
        let conv = #"{"id":"c9","brandId":"b1","title":"","status":"active","activeRunId":null,"lastSeq":0,"agentSession":null,"audience":"client","clientWaitingSince":"2026-11-27T10:00:00.000Z","lastActivityAt":"2026-11-27T10:00:00.000Z","createdAt":"2026-11-27T10:00:00.000Z","updatedAt":"2026-11-27T10:00:00.000Z"}"#
        let decoded = try decode(Conversation.self, conv)
        #expect(decoded.isClientConversation)
        #expect(decoded.isWaitingForAgency)
        #expect(decoded.displayTitle == "Müşteri sohbeti")
        let msg = #"{"id":"m1","conversationId":"c9","role":"user","status":"complete","runId":null,"parts":[{"type":"text","text":"Selam"}],"authorKind":"client","createdAt":"2026-11-27T10:00:00.000Z","updatedAt":"2026-11-27T10:00:00.000Z"}"#
        #expect(try decode(Message.self, msg).authorKind == .client)
        let summary = try decode(ClientConversationSummary.self, #"{"waitingCount":1,"waiting":[{"conversationId":"c9","brandId":"b1","title":"","since":"2026-11-27T10:00:00.000Z"}]}"#)
        #expect(summary.isWaiting("c9"))
        let body = String(decoding: try JSONEncoder().encode(AgencyReplyCreate(text: "Hallettik", clientMessageId: nil)), as: UTF8.self)
        #expect(body == #"{"text":"Hallettik"}"#)
    }

    @Test func agencyRequestsGoToTheRightPaths() async throws {
        let host = "agency-chat.example.com"
        let session = StubURLProtocol.session(host: host) { request, _ in
            switch request.url?.path ?? "" {
            case "/api/conversations/c9/agency-reply":
                return .init(status: 201, body: Data(#"{"id":"m2","conversationId":"c9","role":"user","status":"complete","runId":null,"parts":[{"type":"text","text":"Hallettik"}],"authorKind":"agency","createdAt":"2026-11-27T10:00:00.000Z","updatedAt":"2026-11-27T10:00:00.000Z"}"#.utf8))
            case "/api/conversations/c9/client-read":
                return .init(status: 200, body: Data(#"{"id":"c9","brandId":"b1","title":"","status":"active","activeRunId":null,"lastSeq":0,"audience":"client","clientWaitingSince":null,"lastActivityAt":"2026-11-27T10:00:00.000Z","createdAt":"2026-11-27T10:00:00.000Z","updatedAt":"2026-11-27T10:00:00.000Z"}"#.utf8))
            default:
                return .init(status: 200, body: Data(#"{"items":[],"nextCursor":null}"#.utf8))
            }
        }
        let client = APIClient(baseURL: URL(string: "https://\(host)")!, session: session)
        let reply = try await client.agencyReply(conversationId: "c9", text: "Hallettik")
        #expect(reply.authorKind == .agency)
        let read = try await client.markClientConversationRead("c9")
        #expect(!read.isWaitingForAgency)
        _ = try await client.clientConversationList()
        let list = StubURLProtocol.recorded(host: host).last?.0.url
        #expect(list?.query?.contains("audience=client") == true)
    }
}

@Suite("Client profile source")
struct ClientGalleryTests {
    private func summary(_ id: String, state: ClientContentState = .awaitingApproval, type: ContentType = .post, slides: Int = 1) -> ClientContentSummary {
        ClientContentSummary(id: id, brandId: "b1", type: type, title: "Post \(id)", caption: "Açıklama", state: state, mode: .approval,
                             version: 3, contentHash: hash, slideCount: slides, coverAssetId: "cover-\(id)", sharedAt: Date(timeIntervalSince1970: 1_800_000_000))
    }

    @Test func mapsTheSameCardModelWithTheClientsState() {
        let card = ClientPostMapping.card(summary("p1"))
        #expect(card.renderedAssetIds == ["cover-p1"])
        #expect(card.state == .ready)
        #expect(card.statusLabel == "Onayını bekliyor")
        #expect(card.approvableHash == hash)
        #expect(!card.needsImage)
        #expect(card.version != nil)
        let changes = ClientPostMapping.card(summary("p2", state: .changesRequested))
        #expect(changes.statusLabel == "Revize istendi")
        #expect(changes.approvableHash == nil)
        #expect(ClientPostMapping.card(summary("p3", state: .published)).state == .published)
    }

    @Test func detailsBringEverySlideAndTheReelsVideo() {
        let reel = summary("r1", type: .reel)
        let detail = ClientContent(summary: reel, message: "Bakar mısın?", slides: [
            ClientSlide(index: 0, width: 1080, height: 1920, imageAssetId: "poster", videoAssetId: "video-1"),
        ])
        let card = ClientPostMapping.card(reel, detail: detail)
        #expect(card.renderedAssetIds == ["poster"])
        #expect(card.version?.slides.first?.html.contains("data-video-asset-id=\"video-1\"") == true)
        #expect(card.client?.message == "Bakar mısın?")
        // A detail of an older version is not used.
        var old = detail
        old.version = 2
        #expect(ClientPostMapping.card(reel, detail: old).client?.hasSlides == false)
    }
}

@Suite("Kullanıcılar ve Yetkiler: one role, many brands")
struct UserAccessTests {
    private func user(_ id: String, _ role: UserRole, _ brands: [EntityID]) -> AccountUser {
        AccountUser(id: id, tenantId: "t", email: nil, username: id, name: id, role: role, brandIds: brands, createdAt: .now, updatedAt: .now)
    }

    @Test func aCustomerOfTwoBrandsAndNeverOfNone() throws {
        let murat = user("murat", .client, ["mtm"])
        let both = UserAccess.toggled(murat.brandIds, "partner", on: true)
        #expect(both == ["mtm", "partner"])
        #expect(UserAccess.toggled(both, "partner", on: true) == both, "no duplicates")
        #expect(UserAccess.update(from: murat, role: .client, brandIds: both) == UserUpdate(brandIds: ["mtm", "partner"]))
        #expect(UserAccess.update(from: murat, role: .client, brandIds: ["mtm"]) == nil, "nothing changed")
        #expect(UserAccess.brandsProblem(role: .client, brandIds: []) != nil)
        #expect(UserAccess.brandsProblem(role: .member, brandIds: []) == nil)
        // Becoming an Admin of one brand; a super admin's brands are never sent.
        #expect(UserAccess.update(from: murat, role: .member, brandIds: ["mtm"]) == UserUpdate(role: .member, brandIds: ["mtm"]))
        #expect(UserAccess.update(from: murat, role: .owner, brandIds: ["mtm"]) == UserUpdate(role: .owner))
        let body = String(decoding: try JSONEncoder().encode(UserUpdate(brandIds: ["mtm"])), as: UTF8.self)
        #expect(body == #"{"brandIds":["mtm"]}"#, "only what changed goes")
    }

    @Test func filtersByBrandAndRoleWithTheSuperAdminInEveryBrand() {
        let all = [user("ece", .member, ["mtm"]), user("murat", .client, ["mtm", "partner"]), user("pelin", .client, ["partner"]), user("sahip", .owner, [])]
        #expect(UserAccess.filter(all, brandId: nil, role: nil).map(\.id) == ["ece", "murat", "pelin", "sahip"])
        #expect(UserAccess.filter(all, brandId: "partner", role: nil).map(\.id) == ["murat", "pelin", "sahip"])
        #expect(UserAccess.filter(all, brandId: "partner", role: .client).map(\.id) == ["murat", "pelin"])
    }

    @Test func permissionRowsTickAndClearEveryActionTheyCover() throws {
        let full: RolePermissions = [
            "posts": PermissionAction.allCases, "plans": PermissionAction.allCases,
        ]
        let publish = try #require(SimplePermission.all.first { $0.id == "posts.publish" })
        let brand = try #require(SimplePermission.all.first { $0.id == "brand" })
        #expect(Permissions.allowed(full, kind: .member, publish) == true)
        let off = Permissions.set(full, kind: .member, publish, on: false)
        #expect(off["posts"] == [.view, .create, .edit, .delete])
        #expect(Permissions.allowed(off, kind: .member, publish) == false)
        #expect(Permissions.allowed(off, kind: .client, brand) == nil, "a row the customer lacks")
        let back = Permissions.set(off, kind: .member, publish, on: true)
        #expect(Permissions.allowed(back, kind: .member, publish) == true)
        let body = String(decoding: try JSONEncoder().encode(RoleUpdate(permissions: ["posts": [.view]])), as: UTF8.self)
        #expect(body == #"{"permissions":{"posts":["view"]}}"#)
    }

    @Test func aRoleDecodesUnknownActionsAway() throws {
        let json = #"{"id":"role-client","name":"Müşteri","description":"","kind":"client","system":true,"permissions":{"posts":["view","future"]},"userCount":2,"createdAt":"2026-12-14T10:00:00.000Z","updatedAt":"2026-12-14T10:00:00.000Z"}"#
        let decoder = JSONDecoder()
        decoder.dateDecodingStrategy = .custom { d in
            let text = try d.singleValueContainer().decode(String.self)
            let f = ISO8601DateFormatter()
            f.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
            return f.date(from: text) ?? .now
        }
        let role = try decoder.decode(Role.self, from: Data(json.utf8))
        #expect(role.permissions["posts"] == [.view])
    }

    @Test func invitesByEmail() {
        let input = UserCreate(name: "Murat", email: " Murat@Ornek.com ", role: .client, brandIds: ["mtm", "partner"])
        #expect(input.email == "murat@ornek.com" && input.password == nil && input.username == nil)
        #expect(UserCreate.problem(name: "Murat", email: "murat@ornek.com", role: .client, brandIds: []) != nil)
        #expect(UserCreate.problem(name: "Murat", email: "murat@ornek.com", role: .client, brandIds: ["mtm"]) == nil)
    }
}
