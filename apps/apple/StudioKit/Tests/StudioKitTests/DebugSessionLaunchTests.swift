#if DEBUG
import Foundation
import Testing
@testable import StudioKit

private let token = "sus_" + String(repeating: "x", count: 40) + "a_-"

@Suite("Debug launch session (simulator testing, Debug builds only)")
struct DebugSessionLaunchTests {
    @Test func needsBothValuesWellFormed() {
        let both = DebugSessionLaunch.parse(arguments: ["app", "-StudioDebugServerURL", "http://127.0.0.1:8790/", "-StudioDebugSessionToken", token], environment: [:])
        #expect(both == DebugSessionLaunch.Request(server: URL(string: "http://127.0.0.1:8790")!, token: token))
        let fromEnvironment = DebugSessionLaunch.parse(arguments: ["app"], environment: [
            "STUDIO_DEBUG_SERVER_URL": "https://studio-api.example.com", "STUDIO_DEBUG_SESSION_TOKEN": " \(token)\n",
        ])
        #expect(fromEnvironment?.token == token)
        #expect(fromEnvironment?.server.absoluteString == "https://studio-api.example.com")
        // One of the two missing, a value with no argument after it, a malformed token or server: nothing.
        #expect(DebugSessionLaunch.parse(arguments: ["app", "-StudioDebugSessionToken", token], environment: [:]) == nil)
        #expect(DebugSessionLaunch.parse(arguments: ["app", "-StudioDebugServerURL", "http://127.0.0.1:8790"], environment: [:]) == nil)
        #expect(DebugSessionLaunch.parse(arguments: ["app", "-StudioDebugServerURL", "http://127.0.0.1:8790", "-StudioDebugSessionToken"], environment: [:]) == nil)
        #expect(DebugSessionLaunch.parse(arguments: ["app", "-StudioDebugServerURL", "http://h", "-StudioDebugSessionToken", "sus_short"], environment: [:]) == nil)
        #expect(DebugSessionLaunch.parse(arguments: ["app", "-StudioDebugServerURL", "http://h", "-StudioDebugSessionToken", "sui_" + String(repeating: "a", count: 43)], environment: [:]) == nil)
        #expect(DebugSessionLaunch.parse(arguments: ["app", "-StudioDebugServerURL", "ftp://h", "-StudioDebugSessionToken", token], environment: [:]) == nil)
        #expect(!DebugSessionLaunch.isSessionToken(token + "a"))
        #expect(!DebugSessionLaunch.isSessionToken("sus_" + String(repeating: "é", count: 43)))
    }

    @Test func fillsTheAccountFromMe() async throws {
        let host = uniqueHost()
        let me = #"{"user":{"id":"u7","tenantId":"t","email":"ayse@musteri.com","name":"Ayşe","role":"client","status":"active","brandIds":["b1"],"createdAt":"2026-11-20T10:00:00.000Z","updatedAt":"2026-11-20T10:00:00.000Z"},"session":{"id":"s1","deviceName":"iPhone","platform":"ios","createdAt":"2026-11-20T10:00:00.000Z","lastSeenAt":"2026-11-26T10:00:00.000Z","expiresAt":"2026-12-26T10:00:00.000Z","current":true}}"#
        let stub = StubURLProtocol.session(host: host) { request, _ in
            #expect(request.url?.path == "/api/auth/me")
            #expect(request.value(forHTTPHeaderField: "Authorization") == "Bearer \(token)")
            return .init(status: 200, body: Data(me.utf8))
        }
        let request = DebugSessionLaunch.Request(server: URL(string: "https://\(host)")!, token: token)
        let account = try await DebugSessionLaunch.session(for: request, urlSession: stub)
        #expect(account.userId == "u7" && account.role == .client && account.email == "ayse@musteri.com")
        #expect(account.token == token && account.serverURL == request.server)
        #expect(account.expiresAt == Timestamp.parse("2026-12-26T10:00:00.000Z"))

        let refused = StubURLProtocol.session(host: host + "x") { _, _ in
            .init(status: 401, body: Data(#"{"error":{"code":"unauthorized","message":"no"}}"#.utf8))
        }
        await #expect(throws: StudioAPIError.self) {
            _ = try await DebugSessionLaunch.session(for: DebugSessionLaunch.Request(server: URL(string: "https://\(host)x")!, token: token), urlSession: refused)
        }
    }
}
#endif
