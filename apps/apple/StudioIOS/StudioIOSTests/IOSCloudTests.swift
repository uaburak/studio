import Foundation
import StudioKit
import Synchronization
import Testing
import UIKit
@testable import StudioIOS

private let cloudToken = "sus_" + String(repeating: "b", count: 43)
private let cloudSession = AccountSession(
    token: cloudToken, serverURL: URL(string: "https://cloud.studio.test")!, userId: "user-owner", email: "sahip@ornek.com",
    name: "Deniz Kaya", role: .owner, expiresAt: Date().addingTimeInterval(30 * 86_400))

/// Records calls from @Sendable closures.
private final class Calls: @unchecked Sendable {
    private let lock = NSLock()
    private var counts: [String: Int] = [:]
    func add(_ key: String) { lock.withLock { counts[key, default: 0] += 1 } }
    func count(_ key: String) -> Int { lock.withLock { counts[key] ?? 0 } }
}

/// A URLProtocol answering one test's host (nothing leaves the simulator).
private final class CloudStub: URLProtocol, @unchecked Sendable {
    typealias Handler = @Sendable (URLRequest) -> (Int, String)
    private static let handlers = Mutex<[String: Handler]>([:])

    static func session(host: String, handler: @escaping Handler) -> URLSession {
        handlers.withLock { $0[host] = handler }
        let configuration = URLSessionConfiguration.ephemeral
        configuration.protocolClasses = [CloudStub.self]
        return URLSession(configuration: configuration)
    }

    override class func canInit(with request: URLRequest) -> Bool { true }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }

    override func startLoading() {
        guard let host = request.url?.host, let handler = Self.handlers.withLock({ $0[host] }) else {
            client?.urlProtocol(self, didFailWithError: URLError(.cannotFindHost))
            return
        }
        let (status, body) = handler(request)
        let response = HTTPURLResponse(url: request.url!, statusCode: status, httpVersion: "HTTP/1.1", headerFields: ["Content-Type": "application/json"])!
        client?.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
        client?.urlProtocol(self, didLoad: Data(body.utf8))
        client?.urlProtocolDidFinishLoading(self)
    }

    override func stopLoading() {}
}

private func apiError(_ code: String, _ message: String) -> String {
    #"{"error":{"code":"\#(code)","message":"\#(message)"}}"#
}

/// A signed-in (or not) phone over the in-memory sample services; the Mac search parts are
/// fakes that count their calls (they must not run in cloud mode).
@MainActor
private func makeCloudApp(session: AccountSession? = cloudSession, device: DeviceCredential? = nil)
    -> (IOSAppModel, InMemoryAccountSessionStore, SampleBackend, Calls) {
    let backend = SampleBackend(data: SampleData(now: .now), uploadDelay: .zero)
    let defaults = UserDefaults(suiteName: "studio.ios.cloud.\(UUID().uuidString)")!
    let accounts = InMemoryAccountSessionStore(session)
    let settings = IOSAppSettings(defaults: defaults, tokenStore: InMemoryDeviceTokenStore(device), accountStore: accounts, useSampleData: false)
    let app = IOSAppModel(settings: settings, conversationService: backend, dataService: backend,
                          notifier: IOSNotifier(delivering: .silent), treatAsRemote: true)
    app.autoRetry = false
    let calls = Calls()
    app.connector = MacConnector(probe: { _, _ in
        calls.add("probe")
        return .reachable(instance: nil)
    })
    app.locateOnNetwork = { _, _ in
        calls.add("bonjour")
        return []
    }
    app.fetchRoutes = { _ in
        calls.add("routes")
        return nil
    }
    app.changeCoalesceDelay = .milliseconds(5)
    return (app, accounts, backend, calls)
}

/// An Admin on the cloud (the cloud is its only way; its data shows as before). The owner on
/// the cloud sees none of the cloud's old copy (the Mac gate).
@MainActor
private func makeAdminCloudApp() async -> (IOSAppModel, InMemoryAccountSessionStore, SampleBackend, Calls) {
    let brands = SampleData().brands.map { AccessBrand(id: $0.id, name: $0.name) }
    let access = AccessInfo(role: .member, roleLabel: "Admin", allBrands: false, brands: brands, capabilities: [.studio, .brandSpendRead])
    let session = AccountSession(
        token: cloudToken, serverURL: cloudSession.serverURL, userId: "user-admin", email: "admin@ornek.com",
        name: "Ece Demir", role: .member, expiresAt: cloudSession.expiresAt, access: access)
    let made = makeCloudApp(session: session)
    await made.2.setSampleAccount(ClientTestKit.user(role: .member, id: "user-admin", brands: brands.map(\.id)), access: access)
    return made
}

/// Scripted answers to the password prompt.
@MainActor
private final class PromptScript {
    private var answers: [String]
    private(set) var asked: [String] = []
    init(answers: [String]) { self.answers = answers }
    func answer(_ message: String) -> String? {
        asked.append(message)
        return answers.isEmpty ? nil : answers.removeFirst()
    }
}

@Suite("Cloud sign-in on the phone")
@MainActor
struct IOSCloudTests {
    @Test func nothingSavedMeansTheCloudSignIn() async {
        let (app, _, _, calls) = makeCloudApp(session: nil)
        await app.load()
        #expect(app.needsSignIn)
        #expect(app.connectionMode == .cloud)
        #expect(app.connection == .notPaired)
        #expect(app.connectionTitle == "Giriş yapılmadı")
        #expect(app.connectionAction == .signIn)
        app.perform(.signIn)
        #expect(app.pendingRoute == .signIn)
        #expect(calls.count("probe") + calls.count("bonjour") == 0)
    }

    @Test func signedInConnectsToTheCloudWithoutSearchingForTheMac() async {
        let (app, _, _, calls) = makeCloudApp()
        await app.load()
        #expect(app.isCloud)
        #expect(app.connection == .connected)
        #expect(app.connectionTitle == "Buluta bağlı")
        #expect(app.client.baseURL == cloudSession.serverURL)
        // The owner on the cloud: nothing of the cloud's old copy (the Mac gate).
        #expect(app.brands.isEmpty)
        #expect(app.macGate?.offersCloud == true)
        let (admin, _, _, _) = await makeAdminCloudApp()
        await admin.load()
        #expect(admin.brands.count == 4, "an Admin's data loaded")
        // No route planner, no health probes, no Bonjour (no local network permission).
        #expect(calls.count("probe") == 0)
        #expect(calls.count("bonjour") == 0)
        #expect(calls.count("routes") == 0)
        await app.connectToMac(userInitiated: true)
        #expect(calls.count("probe") + calls.count("bonjour") == 0, "the Mac search does nothing in cloud mode")
        #expect(!app.needsSignIn)
        // The greeting uses the account's first name.
        #expect(app.settings.greetingName == "Deniz")
    }

    @Test func theMacWorkerIsShownApartFromTheConnection() async {
        let (app, _, _, _) = await makeAdminCloudApp()
        await app.load()
        for _ in 0..<100 where app.presence == nil { try? await Task.sleep(for: .milliseconds(10)) }
        let line = app.macWorkerLine
        #expect(line == "Mac açık: üretim Mac'te" || line == "Mac kapalı: Wecra işleri Mac açılınca")
        #expect(!app.isMacIdle, "a closed Mac does not make the cloud look idle")
    }

    @Test func aRejectedSessionIsForgottenAndTheSignInComesBack() async throws {
        let (app, accounts, _, _) = makeCloudApp()
        await app.load()
        await app.sessionRejected()
        #expect(try accounts.load() == nil)
        #expect(app.sessionNotice == "Oturumun sona erdi. Yeniden giriş yap.")
        #expect(app.pendingRoute == .signIn)
        #expect(app.needsSignIn)
        #expect(app.connectionTitle == "Giriş yapılmadı")
    }

    @Test func the401HookSignsOutAndWrongPasswordsDoNot() async throws {
        let (app, accounts, _, _) = makeCloudApp()
        await app.load()
        let host = "reject-\(UUID().uuidString.lowercased()).test"
        let stub = CloudStub.session(host: host) { request in
            (401, apiError("unauthorized", request.url?.path == "/api/auth/reauth" ? "Parola hatalı." : "unauthorized"))
        }
        let client = APIClient(baseURL: URL(string: "https://\(host)")!, auth: AccountSessionAuth(store: accounts), session: stub)
        client.setSessionHooks(app.makeAccountHooks())
        _ = try? await client.reauth(password: "yanlis")
        #expect(try accounts.load() != nil, "a wrong password keeps the session")
        _ = try? await client.brands()
        #expect(try accounts.load() == nil)
        #expect(app.pendingRoute == .signIn)
    }

    /// "Hesabımı sil" in Ayarlar → Hesap against the API: a wrong password and the last owner are
    /// refused in Turkish with the phone still signed in; a deletion signs out.
    @Test func deletingTheAccountFromSettings() async throws {
        let host = "delete-\(UUID().uuidString.lowercased()).test"
        let calls = Calls()
        let stub = CloudStub.session(host: host) { request in
            guard request.url?.path == "/api/auth/account/delete", request.httpMethod == "POST" else { return (404, apiError("not_found", "x")) }
            calls.add("delete")
            switch calls.count("delete") {
            case 1: return (401, apiError("unauthorized", "Parola hatalı."))
            case 2: return (409, apiError("conflict", "Son sahip hesabı kendini silemez; önce başka bir sahip hesabı ekleyin."))
            default: return (204, "")
            }
        }
        let accounts = InMemoryAccountSessionStore(cloudSession)
        let settings = IOSAppSettings(defaults: UserDefaults(suiteName: "studio.ios.delete.\(UUID().uuidString)")!,
                                      tokenStore: InMemoryDeviceTokenStore(nil), accountStore: accounts, useSampleData: false)
        let client = APIClient(baseURL: URL(string: "https://\(host)")!, auth: AccountSessionAuth(store: accounts), session: stub)
        let app = IOSAppModel(settings: settings, conversationService: SampleBackend(data: SampleData(now: .now), uploadDelay: .zero),
                              dataService: RemoteStudioDataService(client: client), notifier: IOSNotifier(delivering: .silent), treatAsRemote: true)
        app.autoRetry = false
        client.setSessionHooks(app.makeAccountHooks())

        do {
            try await app.deleteAccount(password: "yanlis")
            Issue.record("expected 401")
        } catch {
            #expect(AccountDeletion.failureMessage(for: error) == "Parola hatalı.")
        }
        #expect(try accounts.load() != nil, "a mistyped password does not sign the phone out")
        do {
            try await app.deleteAccount(password: "dogru-parola")
            Issue.record("expected 409")
        } catch {
            #expect(AccountDeletion.failureMessage(for: error)?.hasPrefix("Tek sahip hesabı silinemez") == true)
        }
        #expect(try accounts.load() != nil)
        #expect(app.pendingRoute != .signIn)

        try await app.deleteAccount(password: "dogru-parola")
        #expect(calls.count("delete") == 3)
        #expect(try accounts.load() == nil)
        #expect(app.pendingRoute == .signIn)
    }

    @Test func reauthRequiredAsksForThePasswordReauthsAndRetriesOnce() async throws {
        let (app, accounts, _, _) = makeCloudApp()
        await app.load()
        let calls = Calls()
        let host = "reauth-\(UUID().uuidString.lowercased()).test"
        let stub = CloudStub.session(host: host) { request in
            switch request.url?.path ?? "" {
            case "/api/brands":
                calls.add("brands")
                return calls.count("brands") == 1 ? (403, apiError("reauth_required", "reauth")) : (200, #"{"items":[],"nextCursor":null}"#)
            case "/api/auth/reauth":
                calls.add("reauth")
                // The first password is wrong, the second right.
                return calls.count("reauth") == 1
                    ? (401, apiError("unauthorized", "Parola hatalı."))
                    : (200, #"{"reauthenticatedAt":"2026-11-26T10:00:00.000Z","validUntil":"2026-11-26T10:10:00.000Z"}"#)
            default:
                return (404, apiError("not_found", "x"))
            }
        }
        let prompts = PromptScript(answers: ["yanlis-parola", "dogru-parola"])
        app.passwordPrompt = { message in prompts.answer(message) }
        let client = APIClient(baseURL: URL(string: "https://\(host)")!, auth: AccountSessionAuth(store: accounts), session: stub)
        client.setSessionHooks(app.makeAccountHooks())
        _ = try await client.brands()
        #expect(prompts.asked.count == 2, "asked again after the wrong password")
        #expect(prompts.asked.last?.contains("Parola hatalı.") == true)
        #expect(calls.count("reauth") == 2)
        #expect(calls.count("brands") == 2, "the request went again once")
        #expect(try accounts.load() != nil)
    }

    @Test func aCancelledPasswordPromptLeavesTheRefusal() async throws {
        let (app, accounts, _, _) = makeCloudApp()
        app.passwordPrompt = { _ in nil }
        let host = "cancel-\(UUID().uuidString.lowercased()).test"
        let stub = CloudStub.session(host: host) { _ in (403, apiError("reauth_required", "reauth")) }
        let client = APIClient(baseURL: URL(string: "https://\(host)")!, auth: AccountSessionAuth(store: accounts), session: stub)
        #expect(await app.reauthenticate(using: client) == false)
    }

    @Test func signOutForgetsTheSessionEvenWhenTheServerCannotBeTold() async throws {
        let (app, accounts, backend, _) = makeCloudApp()
        await app.load()
        await backend.setSignOutFails(true)
        let notice = await app.signOut(timeout: .seconds(2))
        #expect(notice?.contains("Sunucuya ulaşılamadı") == true)
        #expect(try accounts.load() == nil)
        #expect(app.needsSignIn)

        let (reachable, reachableAccounts, _, _) = makeCloudApp()
        await reachable.load()
        #expect(await reachable.signOut() == nil)
        #expect(try reachableAccounts.load() == nil)
    }

    @Test func studioChangedRefetchesTheListsInsteadOfPolling() async throws {
        let (app, _, backend, _) = await makeAdminCloudApp()
        await app.load()
        for _ in 0..<100 where app.jobBoard.state != .live { try? await Task.sleep(for: .milliseconds(10)) }
        let before = app.conversations.count
        _ = try await backend.createConversation(brandId: app.currentBrandId, title: "Buluttan yeni sohbet")
        #expect(app.conversations.count == before, "nothing polls for it")
        await backend.announceChange(StudioChange(topics: ["conversations", "schedules", "yeni-bir-konu"]))
        for _ in 0..<200 where app.conversations.count == before { try? await Task.sleep(for: .milliseconds(10)) }
        #expect(app.conversations.count == before + 1)
        for _ in 0..<100 where !app.changeRefreshes.contains(.schedules) { try? await Task.sleep(for: .milliseconds(10)) }
        #expect(app.changeRefreshes.contains(.conversations))
        #expect(app.changeRefreshes.contains(.schedules))
    }

    @Test func aBurstOfChangesRefetchesOncePerTopic() async {
        let (app, _, _, _) = makeCloudApp()
        await app.load()
        app.changeCoalesceDelay = .milliseconds(50)
        for _ in 0..<5 { app.studioChanged(StudioChange([.conversations])) }
        for _ in 0..<100 where app.changeRefreshes.isEmpty { try? await Task.sleep(for: .milliseconds(10)) }
        try? await Task.sleep(for: .milliseconds(100))
        #expect(app.changeRefreshes == [.conversations])
    }

    @Test func nothingPollsInTheBackground() async {
        let (app, _, _, _) = await makeAdminCloudApp()
        await app.load()
        app.sceneDidEnterBackground()
        app.backgroundGraceEnded(expired: true)
        #expect(app.isFeedParked)
        app.sceneDidBecomeActive()
        for _ in 0..<100 where app.isFeedParked { try? await Task.sleep(for: .milliseconds(10)) }
        #expect(!app.isFeedParked, "the feed starts again in the foreground")
    }

    @Test func settingsShowTheAccountAndHideTheMacOnlyScreens() async {
        let (app, _, _, _) = makeCloudApp()
        await app.load()
        let settings = IOSSettingsViewController(app: app)
        settings.loadViewIfNeeded()
        let titles = settings.rowTitles
        #expect(settings.accountRowTitles.first == "sahip@ornek.com")
        for expected in ["Parolayı değiştir", "Açık oturumlar", "Çıkış yap", "Sunucu", "iPhone'u Mac'e bağla"] {
            #expect(titles.contains(expected), "\(expected) missing")
        }
        // The owner on the cloud (the Mac not connected): nothing of the Mac's, not its jobs.
        #expect(!titles.contains("Mac durumu ve işler"))
        for hidden in ["Cihazlar", "Gelişmiş", "Araçlar", "Bağlantıyı kaldır", "Kodu elle gir", "iPhone'u bağla"] {
            #expect(!titles.contains(hidden), "\(hidden) shown in cloud mode")
        }

        let ai = SettingsAIViewController(app: app)
        ai.loadViewIfNeeded()
        #expect(!ai.rowTitles.isEmpty)
        let headers = (0..<ai.tableView.numberOfSections).compactMap { ai.tableView(ai.tableView, titleForHeaderInSection: $0) }
        #expect(!headers.contains("Mac'te yeni sohbetler"), "the Mac's own settings bridge is not in the cloud")
    }

    @Test func openSessionsListAndEnd() async throws {
        let (app, _, _, _) = makeCloudApp()
        await app.load()
        await app.settingsStore.loadAccountSessions()
        #expect(app.settingsStore.accountSessions?.count == 2)
        try await app.settingsStore.endAccountSession("sess-mac")
        #expect(app.settingsStore.accountSessions?.map(\.id) == ["sess-this"])
        let screen = SettingsAccountSessionsViewController(app: app)
        screen.loadViewIfNeeded()
        #expect(screen.rowTitles == ["Bu iPhone"])
    }

    @Test func passwordChangeChecksTheFormAndTheServer() async throws {
        #expect(SettingsPasswordChangeViewController.problem(current: "", new: "yeni-parola-1", again: "yeni-parola-1") != nil)
        #expect(SettingsPasswordChangeViewController.problem(current: "a", new: "kisa", again: "kisa") != nil)
        #expect(SettingsPasswordChangeViewController.problem(current: "a", new: "yeni-parola-1", again: "baska-parola-1") == "Yeni parolalar aynı değil.")
        #expect(SettingsPasswordChangeViewController.problem(current: "a", new: "yeni-parola-1", again: "yeni-parola-1") == nil)

        let (app, _, _, _) = makeCloudApp()
        await app.load()
        let screen = SettingsPasswordChangeViewController(app: app)
        screen.loadViewIfNeeded()
        screen.currentField.text = "yanlis-parola"
        screen.newField.text = "yeni-parola-123"
        screen.repeatField.text = "yeni-parola-123"
        await screen.commit()
        #expect(screen.errorLine == "Mevcut parola hatalı.")
        try await app.settingsStore.changePassword(current: "ornek-parola", new: "yeni-parola-123")
    }

    @Test func signInScreenSignsInAndKeepsNoPassword() async throws {
        let (app, accounts, _, _) = makeCloudApp(session: nil)
        let host = "signin-\(UUID().uuidString.lowercased()).test"
        let user = #"{"id":"u9","tenantId":"t","email":"sahip@ornek.com","name":"Deniz","role":"owner","status":"active","brandIds":[],"createdAt":"2026-11-20T10:00:00.000Z","updatedAt":"2026-11-20T10:00:00.000Z"}"#
        let stub = CloudStub.session(host: host) { request in
            guard request.url?.path == "/api/auth/login" else { return (404, apiError("not_found", "x")) }
            return (200, #"{"token":"\#(cloudToken)","expiresAt":"2026-12-26T10:00:00.000Z","user":\#(user)}"#)
        }
        let screen = SignInViewController(app: app)
        screen.urlSession = stub
        screen.loadViewIfNeeded()
        #expect(screen.serverField.text == CloudServer.defaultURL.absoluteString, "the cloud is the default")
        #expect(screen.passwordField.isSecureTextEntry)
        #expect(screen.passwordField.textContentType == .password)
        #expect(screen.identifierField.textContentType == .username)

        // Only https.
        screen.serverField.text = "http://\(host)"
        screen.identifierField.text = "sahip@ornek.com"
        screen.passwordField.text = "gizli-parola-123"
        await screen.performSignIn()
        #expect(screen.statusText == "Sunucu adresi https:// ile başlamalı.")
        #expect(try accounts.load() == nil)

        screen.serverField.text = "https://\(host)"
        screen.passwordField.text = "gizli-parola-123"
        await screen.performSignIn()
        let saved = try #require(try accounts.load())
        #expect(saved.token == cloudToken)
        #expect(saved.serverURL.absoluteString == "https://\(host)")
        #expect(screen.passwordField.text?.isEmpty == true)
        #expect(app.isCloud)
        // The password is nowhere: not in the session record, not in the defaults.
        let record = String(decoding: try JSONEncoder().encode(saved), as: UTF8.self)
        #expect(!record.contains("gizli-parola-123"))
        let defaults = app.settings.defaults.dictionaryRepresentation().values.map { "\($0)" }.joined(separator: " ")
        #expect(!defaults.contains("gizli-parola-123"))
    }

    @Test func signInShowsTheServersWordsForAWrongPassword() async throws {
        let (app, accounts, _, _) = makeCloudApp(session: nil)
        let host = "wrong-\(UUID().uuidString.lowercased()).test"
        let stub = CloudStub.session(host: host) { _ in (401, apiError("unauthorized", "E-posta ya da parola hatalı.")) }
        let screen = SignInViewController(app: app)
        screen.urlSession = stub
        screen.loadViewIfNeeded()
        screen.serverField.text = host
        screen.identifierField.text = "sahip@ornek.com"
        screen.passwordField.text = "yanlis"
        await screen.performSignIn()
        #expect(screen.statusText == "E-posta ya da parola hatalı.")
        #expect(try accounts.load() == nil)
        #expect(app.pendingRoute != .signIn, "a wrong password is not a dead session")
    }

    @Test func signingInKeepsTheOwnersMacPairingAndTheMacComesFirst() async throws {
        let device = DeviceCredential(token: "sdt_x", deviceId: "d", serverURL: URL(string: "http://192.168.1.20:8791")!, serverName: "Mac")
        let (app, _, _, _) = makeCloudApp(session: nil, device: device)
        #expect(app.connectionMode == .mac)
        // The owner (Mac-first plan, stage 7): the pairing stays; the Mac is tried first.
        try app.settings.saveAccountSession(cloudSession)
        #expect(app.settings.savedCredential != nil)
        #expect(app.settings.pathPlan == .macThenCloud)
        #expect(app.connectionMode == .mac)
    }
}
