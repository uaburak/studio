import Foundation
import Testing
@testable import StudioKit

// Accounts with a username (2026-12-04, contract auth.ts "USERNAMES"): the sign-in body, a user
// without an e-mail, the username rules, the owner's account calls and the brand tab's new shapes.

private let tokenValue = "sus_" + String(repeating: "b", count: 43)

private func decode<T: Decodable>(_ type: T.Type, _ json: String) throws -> T {
    try StudioJSON.decoder().decode(T.self, from: Data(json.utf8))
}

private func body(_ data: Data) throws -> [String: String] {
    try JSONDecoder().decode([String: String].self, from: data)
}

@Suite("Usernames: sign-in, accounts without e-mail, the owner's account calls")
struct UsernameAccountTests {
    @Test func aUsernameGoesAsIdentifierOnlyAndKeepsItsCase() throws {
        let request = LoginRequest(identifier: " Burak1 ", password: "1234567s", deviceName: "iPhone")
        let sent = try body(try JSONEncoder().encode(request))
        #expect(sent == ["identifier": "Burak1", "password": "1234567s", "deviceName": "iPhone", "platform": "ios"])
        // An older account's e-mail: lower case, and as the older `email` field too.
        let email = try body(try JSONEncoder().encode(LoginRequest(identifier: "Deniz@Ornek.com", password: "x", deviceName: "i")))
        #expect(email["identifier"] == "deniz@ornek.com")
        #expect(email["email"] == "deniz@ornek.com")
        #expect(LoginRequest(email: "a@b.co", password: "x", deviceName: "i").identifier == "a@b.co")
    }

    @Test func decodesAUserWithANullEmailAndAnOlderOneWithoutAUsername() throws {
        let json = #"{"id":"u1","tenantId":"t","email":null,"username":"Burak1","name":"Burak","role":"member","status":"active","brandIds":["b1"],"createdAt":"2026-12-04T10:00:00.000Z","updatedAt":"2026-12-04T10:00:00.000Z"}"#
        let user = try decode(AccountUser.self, json)
        #expect(user.email == nil)
        #expect(user.username == "Burak1")
        #expect(user.signInName == "Burak1")
        #expect(user.accountLine == "Burak1")
        let older = #"{"id":"u2","tenantId":"t","email":"eski@ornek.com","name":"Eski","role":"client","status":"active","brandIds":[],"createdAt":"2026-12-04T10:00:00.000Z","updatedAt":"2026-12-04T10:00:00.000Z","roleLabel":"Admin"}"#
        let old = try decode(AccountUser.self, older)
        #expect(old.username == nil)
        #expect(old.signInName == "eski@ornek.com")

        let issued = #"{"token":"\#(tokenValue)","expiresAt":"2026-12-26T10:00:00.000Z","user":\#(json)}"#
        let session = AccountSession(issued: try decode(SessionIssued.self, issued), serverURL: URL(string: "https://studio.test")!)
        #expect(session.email == "Burak1", "the sign-in name: the username of an account without e-mail")

        let brandUser = #"{"id":"u3","tenantId":"t","email":null,"username":"Musteri1","name":"Can","role":"client","status":"active","brandIds":["b1"],"createdAt":"2026-12-04T10:00:00.000Z","updatedAt":"2026-12-04T10:00:00.000Z","roleLabel":"Müşteri"}"#
        let created = try decode(BrandUserCreated.self, #"{"user":\#(brandUser),"invite":null}"#)
        #expect(created.invite == nil)
        #expect(created.withInvite == nil)
        #expect(created.user.signInName == "Musteri1")
    }

    @Test func usernameAndPasswordRules() {
        #expect(AccountRules.passwordMin == 8)
        #expect(AccountRules.passwordProblem("1234567s") == nil)
        #expect(AccountRules.passwordProblem("1234567") != nil)
        #expect(AccountRules.usernameProblem("Burak1") == nil)
        #expect(AccountRules.usernameProblem("burak.koc_1-x") == nil)
        #expect(AccountRules.usernameProblem("ab") != nil)
        #expect(AccountRules.usernameProblem(String(repeating: "x", count: 41)) != nil)
        #expect(AccountRules.usernameProblem("a@b") != nil)
        #expect(AccountRules.usernameProblem("boş luk")?.contains("Türkçe") == true)
        #expect(AccountRules.usernameProblem("Işık")?.contains("Türkçe") == true)
        #expect(AccountRules.usernameProblem("a+b")?.contains("İngilizce") == true)
        #expect(UserCreate.problem(name: "Burak", username: "Burak1", password: "1234567s", role: .client, brandIds: []) != nil)
        #expect(UserCreate.problem(name: "Burak", username: "Burak1", password: "1234567s", role: .client, brandIds: ["b1"]) == nil)
        #expect(BrandUserCreate.problem(name: "Can", username: "Can1", password: "kisa") != nil)
        #expect(BrandUserCreate.problem(name: "Can", username: "Can1", password: "1234567s") == nil)
    }

    @Test func createBodiesCarryOnlyWhatWasChosen() throws {
        let byName = try body(try JSONEncoder().encode(BrandUserCreate(name: "Can", username: "Can1", password: "1234567s", role: .client)))
        #expect(byName == ["name": "Can", "username": "Can1", "password": "1234567s", "role": "client"])
        let byMail = try body(try JSONEncoder().encode(BrandUserCreate(name: "Can", email: "can@ornek.com", role: .client)))
        #expect(byMail == ["name": "Can", "email": "can@ornek.com", "role": "client"])
        let owner = UserCreate(name: "Burak", username: "Burak1", password: "1234567s", role: .owner, brandIds: ["b1"])
        #expect(owner.brandIds.isEmpty)
        let update = String(decoding: try JSONEncoder().encode(UserUpdate(username: "Yeni1")), as: UTF8.self)
        #expect(update == #"{"username":"Yeni1"}"#)
    }

    @Test func theOwnersAccountCallsHitTheirRoutes() async throws {
        let host = uniqueHost()
        let user = #"{"id":"u1","tenantId":"t","email":null,"username":"Burak1","name":"Burak","role":"member","status":"active","brandIds":[],"createdAt":"2026-12-04T10:00:00.000Z","updatedAt":"2026-12-04T10:00:00.000Z","roleLabel":"Admin"}"#
        let stub = StubURLProtocol.session(host: host) { request, _ in
            switch (request.httpMethod ?? "", request.url?.path ?? "") {
            case ("GET", "/api/users"): .init(status: 200, body: Data(#"{"items":[\#(user)]}"#.utf8))
            case ("POST", "/api/users"): .init(status: 201, body: Data(#"{"user":\#(user),"invite":null}"#.utf8))
            default: .init(status: 200, body: Data(user.utf8))
            }
        }
        let client = APIClient(baseURL: URL(string: "https://\(host)")!, auth: NoAuth(), session: stub)
        #expect(try await client.users().map(\.signInName) == ["Burak1"])
        let created = try await client.createUser(UserCreate(name: "Burak", username: "Burak1", password: "1234567s", role: .member))
        #expect(created.invite == nil)
        _ = try await client.updateUser(id: "u1", UserUpdate(disabled: true))
        _ = try await client.setUserPassword(id: "u1", password: "yeni-parola")
        _ = try await client.setBrandUserPassword(brandId: "b1", userId: "u1", password: "yeni-parola")
        let recorded = StubURLProtocol.recorded(host: host)
        #expect(recorded.map { "\($0.0.httpMethod ?? "") \($0.0.url?.path ?? "")" } == [
            "GET /api/users",
            "POST /api/users",
            "PATCH /api/users/u1",
            "POST /api/users/u1/password",
            "POST /api/brands/b1/users/u1/password",
        ])
        #expect(try body(recorded[3].1) == ["password": "yeni-parola"])
    }
}
