import Foundation
import Security
import Synchronization
import Testing
@testable import StudioKit

private let userJSON = #"{"id":"u1","tenantId":"00000000-0000-7000-8000-000000000001","email":"sahip@ornek.com","name":"Deniz Kaya","role":"owner","status":"active","brandIds":[],"createdAt":"2026-11-20T10:00:00.000Z","updatedAt":"2026-11-20T10:00:00.000Z"}"#
private let token = "sus_" + String(repeating: "a", count: 43)
private let issuedJSON = #"{"token":"\#(token)","expiresAt":"2026-12-26T10:00:00.000Z","user":\#(userJSON)}"#
private let brandsJSON = #"{"items":[],"nextCursor":null}"#

private func error(_ status: Int, _ code: String, _ message: String) -> StubURLProtocol.Response {
    .init(status: status, body: Data(#"{"error":{"code":"\#(code)","message":"\#(message)"}}"#.utf8))
}

private func session(for host: String) -> AccountSession {
    AccountSession(token: token, serverURL: URL(string: "https://\(host)")!, userId: "u1", email: "sahip@ornek.com",
                   name: "Deniz", role: .owner, expiresAt: Date().addingTimeInterval(86_400))
}

/// Counts calls from @Sendable closures.
private final class Counter: @unchecked Sendable {
    private let lock = NSLock()
    private var counts: [String: Int] = [:]
    func add(_ key: String) { lock.withLock { counts[key, default: 0] += 1 } }
    func count(_ key: String) -> Int { lock.withLock { counts[key] ?? 0 } }
}

/// A Keychain stand-in that refuses like a build without the shared group.
private struct NoEntitlementStore: AccountSessionStore {
    func load() throws -> AccountSession? { throw KeychainError(status: errSecMissingEntitlement) }
    func save(_ session: AccountSession) throws { throw KeychainError(status: errSecMissingEntitlement) }
    func delete() throws { throw KeychainError(status: errSecMissingEntitlement) }
}

@Suite("Cloud account: sign-in, session, step-up, change notices")
struct CloudAccountTests {
    // MARK: Sign-in

    @Test func signInKeepsOnlyTheSessionAndSendsNoBearer() async throws {
        let host = uniqueHost()
        let stub = StubURLProtocol.session(host: host) { _, _ in .init(status: 200, body: Data(issuedJSON.utf8)) }
        let account = try await AccountSignIn.signIn(
            server: URL(string: "https://\(host)/ignored/path")!, identifier: " Sahip@Ornek.com ", password: "gizli-parola-123",
            deviceName: "Deniz'in iPhone'u", session: stub)
        #expect(account.token == token)
        #expect(account.serverURL.absoluteString == "https://\(host)")
        #expect(account.role == .owner)
        #expect(account.email == "sahip@ornek.com")

        let (request, body) = try #require(StubURLProtocol.recorded(host: host).first)
        #expect(request.url?.path == "/api/auth/login")
        #expect(request.httpMethod == "POST")
        #expect(request.value(forHTTPHeaderField: "Authorization") == nil)
        let sent = try JSONDecoder().decode([String: String].self, from: body)
        #expect(sent["identifier"] == "sahip@ornek.com")
        #expect(sent["email"] == "sahip@ornek.com", "an e-mail also goes as the older field")
        #expect(sent["password"] == "gizli-parola-123")
        #expect(sent["deviceName"] == "Deniz'in iPhone'u")
        #expect(sent["platform"] == "ios")

        // What is kept never contains the password.
        let store = InMemoryAccountSessionStore()
        try store.save(account)
        let stored = String(decoding: try JSONEncoder().encode(try #require(try store.load())), as: UTF8.self)
        #expect(!stored.contains("gizli-parola-123"))
        #expect(!stored.lowercased().contains("password"))
    }

    @Test func wrongPasswordAndRateLimitCarryTheServersWords() async throws {
        let host = uniqueHost()
        let calls = Counter()
        let stub = StubURLProtocol.session(host: host) { _, _ in
            calls.add("login")
            return calls.count("login") == 1
                ? error(401, "unauthorized", "E-posta ya da parola hatalı.")
                : error(429, "rate_limited", "Çok fazla başarısız deneme. Biraz bekleyip yeniden deneyin.")
        }
        let server = URL(string: "https://\(host)")!
        do throws(StudioAPIError) {
            _ = try await AccountSignIn.signIn(server: server, identifier: "a@b.co", password: "x", deviceName: "iPhone", session: stub)
            Issue.record("expected 401")
        } catch {
            #expect(error == .server(status: 401, code: .unauthorized, message: "E-posta ya da parola hatalı.", issues: []))
            #expect(error.isSessionRejected, "a 401 by status; the hooks tell sign-in apart by path")
        }
        do throws(StudioAPIError) {
            _ = try await AccountSignIn.signIn(server: server, identifier: "a@b.co", password: "x", deviceName: "iPhone", session: stub)
            Issue.record("expected 429")
        } catch {
            #expect(error.code == .rateLimited)
        }
    }

    @Test func serverAddressMustBeHTTPS() throws {
        #expect(try CloudServer.normalize("studio-api.burakkoc.net").absoluteString == "https://studio-api.burakkoc.net")
        #expect(try CloudServer.normalize(" https://Studio.Example.com:8443/api/ ").absoluteString == "https://studio.example.com:8443")
        #expect(throws: StudioAPIError.self) { try CloudServer.normalize("http://studio.example.com") }
        #expect(throws: StudioAPIError.self) { try CloudServer.normalize("") }
        #expect(throws: StudioAPIError.self) { try CloudServer.normalize("ws://x") }
        #expect(CloudServer.defaultURL.absoluteString == "https://studio-api.burakkoc.net")
    }

    // MARK: The stored session

    @Test func sharedStoreFallsBackToTheAppsOwnItemWithoutTheGroup() throws {
        let appOnly = InMemoryAccountSessionStore()
        let store = SharedAccountSessionStore(shared: NoEntitlementStore(), appOnly: appOnly)
        let account = session(for: "a.test")
        try store.save(account)
        #expect(try appOnly.load() == account)
        #expect(try store.load() == account)
        #expect(store.location == .appOnly)
        try store.delete()
        #expect(try store.load() == nil)
    }

    @Test func sharedStoreWritesTheSharedItemForTheExtensions() throws {
        let shared = InMemoryAccountSessionStore()
        let appOnly = InMemoryAccountSessionStore(session(for: "old.test"))
        let store = SharedAccountSessionStore(shared: shared, appOnly: appOnly)
        let account = session(for: "a.test")
        try store.save(account)
        #expect(try shared.load() == account)
        #expect(try appOnly.load() == nil, "one record only")
        #expect(store.location == .shared)
    }

    @Test func meUpdatesNameAndRoleButKeepsTheToken() {
        let account = session(for: "a.test")
        let user = AccountUser(id: "u1", tenantId: "t", email: "yeni@ornek.com", name: "Yeni Ad", role: .member, createdAt: .now, updatedAt: .now)
        let updated = account.updated(with: user)
        #expect(updated.token == account.token)
        #expect(updated.name == "Yeni Ad")
        #expect(updated.role == .member)
    }

    @Test func unknownRoleAndPlatformDoNotCrash() throws {
        let json = userJSON.replacingOccurrences(of: #""role":"owner""#, with: #""role":"auditor""#)
        let user = try StudioJSON.decoder().decode(AccountUser.self, from: Data(json.utf8))
        #expect(user.role == .unknown)
        let sessionJSON = #"{"id":"s1","deviceName":"Saat","platform":"watchos","createdAt":"2026-11-20T10:00:00.000Z","lastSeenAt":"2026-11-20T10:00:00.000Z","expiresAt":"2026-12-20T10:00:00.000Z","current":false}"#
        let info = try StudioJSON.decoder().decode(AccountSessionInfo.self, from: Data(sessionJSON.utf8))
        #expect(info.platform == .unknown)
        #expect(APIErrorCode(rawValue: "reauth_required") == .reauthRequired)
    }

    // MARK: Bearer

    @Test func everyRequestAndTheWebSocketCarryTheBearer() async throws {
        let host = uniqueHost()
        let stub = StubURLProtocol.session(host: host) { _, _ in .init(status: 200, body: Data(brandsJSON.utf8)) }
        let store = InMemoryAccountSessionStore(session(for: host))
        let client = APIClient(baseURL: URL(string: "https://\(host)")!, auth: AccountSessionAuth(store: store), session: stub)
        _ = try await client.brands()
        let request = try #require(StubURLProtocol.recorded(host: host).first?.0)
        #expect(request.value(forHTTPHeaderField: "Authorization") == "Bearer \(token)")

        let connector = HeaderRecordingConnector()
        let stream = JobStream(client: client, deps: StreamDependencies(connector: connector, pingInterval: nil, sleep: { _ in try await Task.sleep(for: .seconds(60)) }))
        let task = Task { for await _ in stream.events() {} }
        for _ in 0..<100 where connector.headers.isEmpty { try await Task.sleep(for: .milliseconds(10)) }
        task.cancel()
        #expect(connector.urls.first?.scheme == "wss")
        #expect(connector.headers.first?["Authorization"] == "Bearer \(token)")
    }

    // MARK: Step-up and 401

    @Test func reauthRequiredAsksOnceReauthsAndRetriesOnce() async throws {
        let host = uniqueHost()
        let calls = Counter()
        let stub = StubURLProtocol.session(host: host) { request, body in
            switch request.url?.path {
            case "/api/workers/tokens":
                calls.add("tokens")
                return calls.count("tokens") == 1 ? error(403, "reauth_required", "reauth") : .init(status: 200, body: Data(brandsJSON.utf8))
            case "/api/auth/reauth":
                calls.add("reauth")
                #expect(String(decoding: body, as: UTF8.self).contains("dogru-parola"))
                return .init(status: 200, body: Data(#"{"reauthenticatedAt":"2026-11-26T10:00:00.000Z","validUntil":"2026-11-26T10:10:00.000Z"}"#.utf8))
            default:
                return error(404, "not_found", "x")
            }
        }
        let store = InMemoryAccountSessionStore(session(for: host))
        let client = APIClient(baseURL: URL(string: "https://\(host)")!, auth: AccountSessionAuth(store: store), session: stub)
        client.setSessionHooks(AccountSessionHooks(
            reauthenticate: { client in
                calls.add("prompt")
                return (try? await client.reauth(password: "dogru-parola")) != nil
            },
            sessionRejected: { calls.add("rejected") }))
        let request = try await client.makeRequest(.get, "/api/workers/tokens")
        _ = try await client.data(for: request)
        #expect(calls.count("prompt") == 1)
        #expect(calls.count("reauth") == 1)
        #expect(calls.count("tokens") == 2, "sent again once after the reauth")
        #expect(calls.count("rejected") == 0)
    }

    @Test func aSecondRefusalAfterReauthGoesToTheCaller() async throws {
        let host = uniqueHost()
        let calls = Counter()
        let stub = StubURLProtocol.session(host: host) { _, _ in
            calls.add("call")
            return error(403, "reauth_required", "reauth")
        }
        let client = APIClient(baseURL: URL(string: "https://\(host)")!, auth: AccountSessionAuth(store: InMemoryAccountSessionStore(session(for: host))), session: stub)
        client.setSessionHooks(AccountSessionHooks(
            reauthenticate: { _ in calls.add("prompt"); return true },
            sessionRejected: {}))
        do throws(StudioAPIError) {
            _ = try await client.data(for: try await client.makeRequest(.post, "/api/publishing/cloud", body: Data("{}".utf8)))
            Issue.record("expected the refusal")
        } catch {
            #expect(error.isReauthRequired)
        }
        #expect(calls.count("prompt") == 1)
        #expect(calls.count("call") == 2)
    }

    @Test func aCancelledPromptDoesNotRetry() async throws {
        let host = uniqueHost()
        let calls = Counter()
        let stub = StubURLProtocol.session(host: host) { _, _ in
            calls.add("call")
            return error(403, "reauth_required", "reauth")
        }
        let client = APIClient(baseURL: URL(string: "https://\(host)")!, auth: NoAuth(), session: stub)
        client.setSessionHooks(AccountSessionHooks(reauthenticate: { _ in false }, sessionRejected: {}))
        await #expect(throws: StudioAPIError.self) { _ = try await client.data(for: try await client.makeRequest(.get, "/api/x")) }
        #expect(calls.count("call") == 1)
    }

    @Test func a401EndsTheSessionButAWrongPasswordDoesNot() async throws {
        let host = uniqueHost()
        let calls = Counter()
        let stub = StubURLProtocol.session(host: host) { _, _ in error(401, "unauthorized", "Parola hatalı.") }
        let client = APIClient(baseURL: URL(string: "https://\(host)")!, auth: NoAuth(), session: stub)
        client.setSessionHooks(AccountSessionHooks(reauthenticate: { _ in true }, sessionRejected: { calls.add("rejected") }))
        await #expect(throws: StudioAPIError.self) { _ = try await client.reauth(password: "yanlis") }
        await #expect(throws: StudioAPIError.self) { try await client.changePassword(PasswordChange(currentPassword: "a", newPassword: "bbbbbbbbbbbb")) }
        await #expect(throws: StudioAPIError.self) { _ = try await client.login(LoginRequest(email: "a@b.co", password: "x", deviceName: "i")) }
        // "Hesabımı sil" with a mistyped password: the phone stays signed in.
        await #expect(throws: StudioAPIError.self) { try await client.deleteAccount(password: "yanlis") }
        #expect(calls.count("rejected") == 0, "wrong passwords are not a dead session")
        await #expect(throws: StudioAPIError.self) { _ = try await client.brands() }
        #expect(calls.count("rejected") == 1)
    }

    @Test func withoutHooksRefusalsReachTheCallerAsBefore() async throws {
        let host = uniqueHost()
        let stub = StubURLProtocol.session(host: host) { _, _ in error(403, "reauth_required", "reauth") }
        let client = APIClient(baseURL: URL(string: "https://\(host)")!, auth: NoAuth(), session: stub)
        await #expect(throws: StudioAPIError.self) { _ = try await client.brands() }
        #expect(StubURLProtocol.recorded(host: host).count == 1)
    }

    @Test func accountRoutes() async throws {
        let host = uniqueHost()
        let stub = StubURLProtocol.session(host: host) { request, _ in
            switch (request.httpMethod ?? "", request.url?.path ?? "") {
            case ("GET", "/api/auth/me"):
                return .init(status: 200, body: Data(#"{"user":\#(userJSON),"session":{"id":"s1","deviceName":"iPhone","platform":"ios","createdAt":"2026-11-20T10:00:00.000Z","lastSeenAt":"2026-11-20T10:00:00.000Z","expiresAt":"2026-12-20T10:00:00.000Z","current":true}}"#.utf8))
            case ("GET", "/api/auth/sessions"):
                return .init(status: 200, body: Data(#"{"items":[{"id":"s1","deviceName":"iPhone","platform":"ios","createdAt":"2026-11-20T10:00:00.000Z","lastSeenAt":"2026-11-20T10:00:00.000Z","expiresAt":"2026-12-20T10:00:00.000Z","current":true},{"id":"s2","deviceName":"Mac","platform":"macos","createdAt":"2026-11-19T10:00:00.000Z","lastSeenAt":"2026-11-19T10:00:00.000Z","expiresAt":"2026-12-19T10:00:00.000Z","current":false}]}"#.utf8))
            case ("DELETE", "/api/auth/sessions/s2"), ("POST", "/api/auth/logout"), ("POST", "/api/auth/password"):
                return .init(status: 204, body: Data())
            default:
                return error(404, "not_found", "x")
            }
        }
        let client = APIClient(baseURL: URL(string: "https://\(host)")!, auth: AccountSessionAuth(store: InMemoryAccountSessionStore(session(for: host))), session: stub)
        let me = try await client.accountMe()
        #expect(me.user.name == "Deniz Kaya")
        #expect(me.session.current)
        let sessions = try await client.accountSessions()
        #expect(sessions.map(\.id) == ["s1", "s2"])
        #expect(sessions[1].platform == .macos)
        try await client.endAccountSession("s2")
        try await client.changePassword(PasswordChange(currentPassword: "eski-parola", newPassword: "yeni-parola-123"))
        try await client.logout()
        let paths = StubURLProtocol.recorded(host: host).map { "\($0.0.httpMethod ?? "") \($0.0.url?.path ?? "")" }
        #expect(paths == ["GET /api/auth/me", "GET /api/auth/sessions", "DELETE /api/auth/sessions/s2", "POST /api/auth/password", "POST /api/auth/logout"])
    }

    // MARK: Change notices, keepalive, polling

    @Test func decodesStudioChangedAndIgnoresWhatItDoesNotKnow() throws {
        let frame = #"{"type":"studio.changed","topics":["conversations","schedules","reels"],"brandId":"b1"}"#
        guard case .studioChanged(let change) = try JobStreamMessage.decode(frame) else {
            Issue.record("not decoded")
            return
        }
        #expect(change.topics == [.conversations, .schedules])
        #expect(change.rawTopics.contains("reels"))
        #expect(change.brandId == "b1")
        #expect(change.contains(.schedules))

        let noBrand = try JobStreamMessage.decode(#"{"type":"studio.changed","topics":["host-settings"]}"#)
        #expect(noBrand == .studioChanged(StudioChange([.hostSettings])))
        // A malformed one and an unknown frame type do not throw.
        #expect(try JobStreamMessage.decode(#"{"type":"studio.changed"}"#) == .unknown(type: "studio.changed"))
        #expect(try JobStreamMessage.decode(#"{"type":"studio.somethingNew","x":1}"#) == .unknown(type: "studio.somethingNew"))
        var board = JobBoard()
        board.apply(.message(.studioChanged(change)))
        #expect(board.jobs.isEmpty)
    }

    @Test func theKeepaliveIsExactlyTheFrameTheServerAnswersByItself() async throws {
        #expect(keepalivePingFrame == #"{"type":"ping","ts":0}"#)
        let connector = FakeConnector([.framesThenHang([#"{"type":"pong","ts":0}"#])])
        let deps = StreamDependencies(connector: connector, pingInterval: .milliseconds(20), random: { 0.5 })
        let stream = JobStream(deps: deps, pollAfterFailures: 99, target: { (URL(string: "wss://x.test/api/jobs/stream")!, [:]) }, poll: nil)
        let task = Task { for await _ in stream.events() {} }
        for _ in 0..<200 where connector.sentFrames.isEmpty { try await Task.sleep(for: .milliseconds(5)) }
        task.cancel()
        #expect(connector.sentFrames.first == keepalivePingFrame)
        #expect(connector.sentFrames.allSatisfy { $0 == keepalivePingFrame })
    }

    @Test func cloudStreamsPollAtMostEveryThirtySeconds() {
        #expect(StreamDependencies.cloud().jobPollInterval == .seconds(30))
        #expect(StreamDependencies().jobPollInterval == .seconds(10))
        let stream = JobStream(deps: .cloud(), target: { (URL(string: "wss://x.test")!, [:]) }, poll: nil)
        #expect(stream.pollInterval == .seconds(30))
    }

    @Test func pollsDoNotRepeatFasterThanTheIntervalAcrossFailures() async throws {
        let connector = FakeConnector([.refuse, .refuse, .refuse, .refuse, .refuse, .framesThenHang([#"{"type":"pong","ts":0}"#])])
        let sleeper = SleepRecorder()
        let polls = Counter()
        let stream = JobStream(
            deps: StreamDependencies(connector: connector, pingInterval: nil, jobPollInterval: .seconds(30), sleep: sleeper.sleep, random: { 0.5 }),
            pollAfterFailures: 2, target: { (URL(string: "wss://x.test")!, [:]) },
            poll: { polls.add("poll"); return ([], WorkerPresence(online: false)) })
        _ = await collect(stream.events()) { event, _ in event == .state(.live) }
        // Failures 2…5 wait 2, 4, 8 and 16 s (no real time passes): a single poll, not one per failure.
        #expect(polls.count("poll") == 1)
    }

    // MARK: Wording and the extensions

    @Test func cloudStatesSpeakOfTheCloud() {
        let connected = MacLinkState.make(isPaired: true, phase: .connected(MacRoute(.manual, CloudServer.defaultURL)), mode: .cloud)
        #expect(connected.title(in: .cloud) == "Buluta bağlı")
        let offline = MacLinkState.make(isPaired: true, phase: .failed(.notFound), mode: .cloud)
        #expect(offline.title(in: .cloud) == "Bağlantı yok")
        #expect(offline.reason == "İnternete ya da sunucuya ulaşılamıyor.")
        #expect(offline.action(in: .cloud) == .retry)
        let expired = MacLinkState.make(isPaired: true, phase: .failed(.notRecognized), mode: .cloud)
        #expect(expired.title(in: .cloud) == "Oturum süresi doldu")
        #expect(expired.action(in: .cloud) == .signIn)
        let signedOut = MacLinkState.make(isPaired: false, phase: .idle, mode: .cloud)
        #expect(signedOut.title(in: .cloud) == "Giriş yapılmadı")
        #expect(signedOut.action(in: .cloud)?.title == "Giriş yap")
        // Mac mode keeps its words.
        #expect(MacLinkState.make(isPaired: false, phase: .idle, mode: .mac).title(in: .mac) == "Bağlı değil")
        for text in [connected.title(in: .cloud), offline.title(in: .cloud), offline.reason ?? ""] {
            #expect(!text.contains("Mac"))
        }
    }

    @Test func extensionsTryTheOwnersMacFirstThenTheAccount() async throws {
        let probes = Counter()
        let answers = Mutex(false)
        let connector = MacConnector(probe: { _, _ in
            probes.add("probe")
            return answers.withLock { $0 } ? .reachable(instance: nil) : .unreachable
        }, localTimeout: .milliseconds(50), remoteTimeout: .milliseconds(50), remoteHeadStart: .milliseconds(10))
        let accountStore = InMemoryAccountSessionStore(session(for: "cloud.test"))
        let deviceStore = InMemoryDeviceTokenStore(DeviceCredential(token: "sdt_x", deviceId: "d", serverURL: URL(string: "http://192.168.1.2:8791")!, serverName: "Mac"))

        // The owner's Mac does not answer: the account, quietly ("Bulut · Mac kapalı").
        let connection = try await StudioReach.connect(accountStore: accountStore, deviceStore: deviceStore, connector: connector)
        #expect(connection.mode == .cloud)
        #expect(connection.macOff)
        #expect(connection.client.baseURL.absoluteString == "https://cloud.test")
        #expect(try await connection.client.authHeaders()["Authorization"] == "Bearer \(token)")
        #expect(probes.count("probe") > 0, "the Mac was tried first")

        // The Mac answers: the Mac.
        answers.withLock { $0 = true }
        let mac = try await StudioReach.connect(accountStore: accountStore, deviceStore: deviceStore, connector: connector)
        #expect(mac.mode == .mac)

        // Without a pairing: the account, no search.
        let before = probes.count("probe")
        let only = try await StudioReach.connect(accountStore: accountStore, deviceStore: InMemoryDeviceTokenStore(), connector: connector)
        #expect(only.mode == .cloud)
        // The owner on the cloud is "Mac kapalı" also without a pairing: the extensions show
        // nothing of the cloud's old copy.
        #expect(only.macOff)
        #expect(!only.showsStudioData)
        #expect(probes.count("probe") == before, "no route search, no health probes")

        // Signed out: the paired Mac as before.
        let paired = try await StudioReach.connect(accountStore: InMemoryAccountSessionStore(), deviceStore: deviceStore, connector: connector)
        #expect(paired.mode == .mac)
    }
}

/// Records each connect's URL and headers; every socket then fails.
private final class HeaderRecordingConnector: WebSocketConnecting, @unchecked Sendable {
    private let lock = NSLock()
    private var recorded: [(URL, [String: String])] = []

    func connect(url: URL, headers: [String: String]) async throws -> any WebSocketConnection {
        lock.withLock { recorded.append((url, headers)) }
        throw URLError(.cannotConnectToHost)
    }

    var urls: [URL] { lock.withLock { recorded.map(\.0) } }
    var headers: [[String: String]] { lock.withLock { recorded.map(\.1) } }
}

extension FakeConnector {
    /// Frames the client sent (pings).
    var sentFrames: [String] { sent }
}
