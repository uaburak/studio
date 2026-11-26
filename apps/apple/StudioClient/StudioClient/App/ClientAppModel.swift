import Foundation
import Observation
import StudioKit
import StudioUI
import UIKit

/// The customer app's state: who is signed in, their brands, the posts sent to them, and the
/// services the screens read through. One per app; screens observe it.
///
/// Requests are kept few (the owner pays per Cloudflare request): screens open from the copy on
/// disk at once, the server is asked when that copy is older than `staleAfter` (or on a pull to
/// refresh), and the app refreshes when it comes back to the foreground. There is no push or
/// change stream for customers.
@MainActor
@Observable
final class ClientAppModel {
    /// The API the app talks to (the cloud unless `-StudioAPIBaseURL` says otherwise).
    let server: URL
    /// The server came from a launch argument / environment variable (local testing).
    let serverIsOverride: Bool

    private(set) var session: AccountSession?
    @ObservationIgnored private(set) var backend: (any ClientBackend)?

    private(set) var brands: [ClientBrand] = []
    private(set) var selectedBrandId: EntityID?
    /// Posts sent to the customer, per brand (every state; the inbox filters).
    private(set) var contentsByBrand: [EntityID: [ClientContentSummary]] = [:]
    private(set) var isRefreshing = false
    /// The last refresh could not reach the server (the screens show what is on disk).
    private(set) var isOffline = false
    /// A refresh error worth showing (not connectivity).
    private(set) var refreshError: String?

    let images = StudioImageStore()

    /// Bumped whenever a post changes here (an approval, a revision request), so open screens
    /// that hold their own copy reload it from disk.
    private(set) var contentRevision = 0

    @ObservationIgnored private let sessionStore: any AccountSessionStore
    @ObservationIgnored private let defaults: UserDefaults
    @ObservationIgnored private let makeBackend: @MainActor (AccountSession, ClientAppModel) -> any ClientBackend
    @ObservationIgnored private var lastFetched: [String: Date] = [:]
    /// Requests on their way: a second caller (a screen appearing, the foreground) waits for
    /// nothing and asks nothing.
    @ObservationIgnored private var inFlight: Set<String> = []

    /// How old a copy may be before opening a screen asks the server again.
    static let staleAfter: TimeInterval = 120
    static let brandKey = "client.selectedBrandId"

    init(
        server: URL, serverIsOverride: Bool = false, sessionStore: any AccountSessionStore, defaults: UserDefaults = .standard,
        makeBackend: @escaping @MainActor (AccountSession, ClientAppModel) -> any ClientBackend
    ) {
        self.server = server
        self.serverIsOverride = serverIsOverride
        self.sessionStore = sessionStore
        self.defaults = defaults
        self.makeBackend = makeBackend
        StudioAPIError.wording = .cloud
        selectedBrandId = defaults.string(forKey: Self.brandKey)
        images.thumbnailLoader = { [weak self] assetId, width in
            guard let backend = self?.backend else { throw StudioAPIError.cancelled }
            return try await backend.thumbnailData(assetId: assetId, width: width)
        }
        images.fullLoader = { [weak self] assetId in
            guard let backend = self?.backend else { throw StudioAPIError.cancelled }
            return try await backend.mediaData(assetId: assetId)
        }
        images.owner = self
        if let stored = try? sessionStore.load() {
            // A session of another server (the app was pointed elsewhere) is not sent there.
            if stored.serverURL == server, !stored.isExpired() {
                adopt(stored)
            } else {
                try? sessionStore.delete()
            }
        }
    }

    /// The real app: Keychain session, the API with its session hooks, disk caches.
    static func live() -> ClientAppModel {
        var resolved = ClientServer.resolve()
        #if DEBUG
        if let debug = debugLaunchRequest { resolved = (debug.server, true) }
        #endif
        let store = KeychainAccountSessionStore(service: Bundle.main.bundleIdentifier ?? "net.burakkoc.studio.client", account: "client-session")
        return ClientAppModel(server: resolved.url, serverIsOverride: resolved.isOverride, sessionStore: store) { session, model in
            let client = APIClient(baseURL: session.serverURL, auth: AccountSessionAuth(store: store))
            client.setSessionHooks(AccountSessionHooks(
                reauthenticate: { _ in false },
                sessionRejected: { [weak model] in await model?.sessionEnded() }))
            return ClientService.standard(client: client, server: session.serverURL, userId: session.userId)
        }
    }

    var isSignedIn: Bool { session != nil }

    private func adopt(_ session: AccountSession) {
        self.session = session
        backend = makeBackend(session, self)
    }

    // MARK: Brands and posts

    var currentBrand: ClientBrand? {
        brands.first { $0.id == selectedBrandId } ?? brands.first
    }

    /// The current brand's posts (newest first, as the server sends them).
    var posts: [ClientContentSummary] {
        guard let id = currentBrand?.id else { return [] }
        return contentsByBrand[id] ?? []
    }

    /// Waiting for the customer's decision.
    var awaiting: [ClientContentSummary] { posts.filter { $0.state.needsDecision } }

    /// Sent back with a revision request (waiting for the agency).
    var changesRequested: [ClientContentSummary] { posts.filter { $0.state == .changesRequested } }

    func post(_ id: EntityID) -> ClientContentSummary? {
        for list in contentsByBrand.values { if let hit = list.first(where: { $0.id == id }) { return hit } }
        return nil
    }

    func selectBrand(_ id: EntityID) {
        guard id != selectedBrandId || currentBrand?.id != id else { return }
        selectedBrandId = id
        defaults.set(id, forKey: Self.brandKey)
        Task { await refreshContents(force: false) }
    }

    /// Whether `key` was fetched less than `staleAfter` ago (no request then).
    func isFresh(_ key: String, maxAge: TimeInterval = ClientAppModel.staleAfter) -> Bool {
        guard let at = lastFetched[key] else { return false }
        return Date().timeIntervalSince(at) < maxAge
    }

    func markFetched(_ key: String) { lastFetched[key] = Date() }

    /// Launch: the copies on disk first, then the server.
    func start() async {
        guard let backend else { return }
        if brands.isEmpty, let cached = await backend.cachedBrands() { brands = cached }
        await loadCachedContents()
        await refresh(force: false)
    }

    private func loadCachedContents() async {
        guard let backend, let id = currentBrand?.id, contentsByBrand[id] == nil else { return }
        if let cached = await backend.cachedContents(brandId: id) { contentsByBrand[id] = cached }
    }

    /// Brands, then the current brand's posts. `force`: a pull to refresh (always asks).
    func refresh(force: Bool) async {
        guard let backend else { return }
        if (force || !isFresh("brands") || brands.isEmpty), !inFlight.contains("brands") {
            inFlight.insert("brands")
            defer { inFlight.remove("brands") }
            do {
                brands = try await backend.brands()
                markFetched("brands")
                isOffline = false
                refreshError = nil
            } catch {
                note(error)
                if brands.isEmpty, let cached = await backend.cachedBrands() { brands = cached }
            }
        }
        if let selectedBrandId, !brands.contains(where: { $0.id == selectedBrandId }), let first = brands.first {
            self.selectedBrandId = first.id
            defaults.set(first.id, forKey: Self.brandKey)
        }
        await refreshContents(force: force)
    }

    func refreshContents(force: Bool) async {
        guard let backend, let brandId = currentBrand?.id else { return }
        await loadCachedContents()
        let key = "contents-\(brandId)"
        guard force || !isFresh(key), !inFlight.contains(key) else { return }
        inFlight.insert(key)
        defer { inFlight.remove(key) }
        isRefreshing = true
        defer { isRefreshing = false }
        do {
            contentsByBrand[brandId] = try await backend.contents(brandId: brandId)
            markFetched(key)
            isOffline = false
            refreshError = nil
        } catch {
            note(error)
        }
    }

    /// Back in the foreground: what is older than `staleAfter` is asked again.
    func didBecomeActive() {
        guard isSignedIn else { return }
        Task { await refresh(force: false) }
    }

    private func note(_ error: any Error) {
        let api = StudioAPIError.from(error)
        if api.isConnectivity {
            isOffline = true
        } else if api != .cancelled {
            refreshError = ClientErrors.describe(error)
        }
    }

    /// A post's new copy (from an action's answer) goes into the lists at once.
    func apply(_ content: ClientContent) {
        var list = contentsByBrand[content.brandId] ?? []
        if let index = list.firstIndex(where: { $0.id == content.id }) {
            list[index] = content.summary
        } else {
            list.insert(content.summary, at: 0)
        }
        contentsByBrand[content.brandId] = list
        contentRevision += 1
    }

    // MARK: Actions (need the network)

    func approve(_ post: ClientContentSummary, comment: String?) async throws -> ClientContent {
        guard let backend else { throw StudioAPIError.invalidConfiguration("Önce giriş yap.") }
        do {
            let fresh = try await backend.approve(post, comment: comment)
            apply(fresh)
            return fresh
        } catch let error as StudioAPIError where error.code == .hashMismatch {
            // The agency sent a newer version meanwhile: bring it in so the screen shows it.
            if let fresh = try? await backend.content(post.id) { apply(fresh) }
            throw error
        }
    }

    func requestChanges(contentId: EntityID, _ input: ClientFeedbackCreate) async throws -> ClientContent {
        guard let backend else { throw StudioAPIError.invalidConfiguration("Önce giriş yap.") }
        let fresh = try await backend.requestChanges(contentId: contentId, input)
        apply(fresh)
        return fresh
    }

    func comment(contentId: EntityID, _ input: ClientFeedbackCreate) async throws -> ClientFeedback {
        guard let backend else { throw StudioAPIError.invalidConfiguration("Önce giriş yap.") }
        let note = try await backend.comment(contentId: contentId, input)
        contentRevision += 1
        return note
    }

    // MARK: Signing in and out

    func inspectInvite(_ token: String) async throws -> InviteInspection {
        try await ClientSignIn.inspect(server: server, token: token)
    }

    func signIn(email: String, password: String) async throws {
        let account = try await ClientSignIn.signIn(server: server, email: email, password: password, deviceName: UIDevice.current.name)
        try finishSignIn(account)
    }

    func acceptInvite(token: String, password: String) async throws {
        let account = try await ClientSignIn.accept(server: server, token: token, password: password, deviceName: UIDevice.current.name)
        try finishSignIn(account)
    }

    /// Owner and team accounts have their own app; this one is for customers.
    private func finishSignIn(_ account: AccountSession) throws {
        guard account.role == .client else {
            let token = account
            Task {
                let client = APIClient(baseURL: token.serverURL, auth: AccountSessionAuth(store: InMemoryAccountSessionStore(token)))
                try? await client.logout()
            }
            throw StudioAPIError.invalidConfiguration("Bu uygulama ajansın müşterileri içindir. Ajans hesabıyla Studio uygulamasını kullan.")
        }
        do {
            try sessionStore.save(account)
        } catch {
            throw StudioAPIError.invalidConfiguration("Oturum Anahtar Zinciri'ne kaydedilemedi.")
        }
        brands = []
        contentsByBrand = [:]
        lastFetched = [:]
        adopt(account)
        Task { await start() }
    }

    #if DEBUG
    /// `-StudioDebugServerURL` + `-StudioDebugSessionToken` (or `STUDIO_DEBUG_SERVER_URL` /
    /// `STUDIO_DEBUG_SESSION_TOKEN`): Debug builds only, for driving the simulator end to end.
    static var debugLaunchRequest: DebugSessionLaunch.Request? {
        DebugSessionLaunch.parse(arguments: ProcessInfo.processInfo.arguments, environment: ProcessInfo.processInfo.environment)
    }

    /// Signs in with the launch's session token as a normal sign-in would (the account from
    /// `GET /api/auth/me`), skipping the sign-in screen.
    func applyDebugLaunch(_ request: DebugSessionLaunch.Request, urlSession: URLSession = .shared) async throws {
        guard session?.token != request.token else { return await start() }
        let account = try await DebugSessionLaunch.session(for: request, urlSession: urlSession)
        try finishSignIn(account)
    }
    #endif

    /// "Çıkış yap": the session ends on the server too (when reachable), everything kept for this
    /// account on the phone is deleted.
    func signOut() async {
        if let backend { try? await backend.logout() }
        await forgetAccount()
    }

    /// The server refused the session (401): signed out here.
    func sessionEnded() async {
        guard session != nil else { return }
        await forgetAccount()
        sessionEndedNotice = "Oturumun sona erdi. Yeniden giriş yap."
    }

    /// Shown once on the sign-in screen after the server ended the session.
    var sessionEndedNotice: String?

    func deleteAccount(password: String) async throws {
        guard let backend else { return }
        try await backend.deleteAccount(password: password)
        await forgetAccount()
    }

    private func forgetAccount() async {
        await backend?.clearLocalData()
        try? sessionStore.delete()
        images.clear()
        session = nil
        backend = nil
        brands = []
        contentsByBrand = [:]
        lastFetched = [:]
        isOffline = false
        refreshError = nil
    }
}

/// Turkish messages for what went wrong.
enum ClientErrors {
    static func describe(_ error: any Error) -> String {
        let api = StudioAPIError.from(error)
        switch api {
        case .offline, .timedOut:
            return "İnternet bağlantısı yok ya da sunucuya ulaşılamıyor. Bu işlem için bağlantı gerekiyor."
        case .server(_, .hashMismatch, _, _):
            return "Ajans bu postun yeni bir sürümünü gönderdi. Güncel hâline bakıp yeniden karar ver."
        case .server(_, .conflict, let message, _):
            return message
        case .server(_, .rateLimited, _, _):
            return "Çok sık işlem yapıldı. Biraz bekleyip yeniden dene."
        case .server(_, .payloadTooLarge, _, _):
            return "Dosya çok büyük (fotoğraf en çok 20 MB, video en çok 50 MB)."
        case .server(_, .unsupportedMediaType, _, _):
            return "Bu dosya türü gönderilemiyor. Fotoğraf, video, ses ya da PDF seç."
        case .server(_, .notFound, _, _):
            return "Bu içerik artık görünmüyor; ajans geri çekmiş olabilir."
        case .server(_, .validationError, let message, _):
            return message
        default:
            return api.errorDescription ?? "Bir sorun oldu."
        }
    }
}
