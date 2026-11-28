import Foundation
import Observation
import StudioKit
import UIKit

/// The customer's data while a `client` account is signed in (the former customer app's model,
/// now part of the one Studio app): the brands, the posts sent to the customer, the actions on
/// them and the conversations with the agency, read through `/api/client/*` (`ClientBackend`).
/// The profile shows these posts with the owner's own grid and pages (`ClientPostGallery`).
///
/// Requests are kept few: screens open from the copy on disk at once, the server is asked when
/// that copy is older than `staleAfter` (or on a pull to refresh), and again when the app comes
/// back to the foreground. Customers get no change stream.
@MainActor
@Observable
final class IOSClientModel {
    weak var app: IOSAppModel?
    @ObservationIgnored let backend: any ClientBackend

    private(set) var brands: [ClientBrand] = []
    /// Posts sent to the customer, per brand (every state; the inbox filters).
    private(set) var contentsByBrand: [EntityID: [ClientContentSummary]] = [:]
    private(set) var isRefreshing = false
    /// The last refresh could not reach the server (the screens show what is on disk).
    private(set) var isOffline = false
    /// A refresh error worth showing (not connectivity).
    private(set) var refreshError: String?
    /// Conversations with the agency (current brand first, most recent first).
    private(set) var conversations: [ClientConversation] = []
    /// Bumped whenever a post changes here (an approval, a revision request), so open screens
    /// that hold their own copy reload it from disk.
    private(set) var contentRevision = 0

    @ObservationIgnored private var lastFetched: [String: Date] = [:]
    @ObservationIgnored private var inFlight: Set<String> = []

    /// How old a copy may be before opening a screen asks the server again.
    static let staleAfter: TimeInterval = 120

    init(app: IOSAppModel?, backend: any ClientBackend) {
        self.app = app
        self.backend = backend
    }

    /// The pictures and videos the screens load (the app's image store, fed by this backend).
    var images: IOSImageStore { app?.images ?? IOSImageStore() }

    /// The profile's data source (the owner's grid and pages, the customer's posts).
    var gallery: ClientPostGallery { ClientPostGallery(backend: backend) }

    // MARK: Brands and posts

    var currentBrand: ClientBrand? {
        brands.first { $0.id == app?.currentBrandId } ?? brands.first
    }

    /// The current brand's posts (newest first, as the server sends them).
    var posts: [ClientContentSummary] {
        guard let id = currentBrand?.id else { return [] }
        return contentsByBrand[id] ?? []
    }

    /// Waiting for the customer's decision: sent for approval and not decided yet (posts sent
    /// for information or shown automatically never land here).
    var awaiting: [ClientContentSummary] { ClientApprovals.awaiting(posts) }

    /// Sent back with a revision request (waiting for the agency): a section of its own.
    var changesRequested: [ClientContentSummary] { ClientApprovals.changesRequested(posts) }

    func post(_ id: EntityID) -> ClientContentSummary? {
        for list in contentsByBrand.values { if let hit = list.first(where: { $0.id == id }) { return hit } }
        return nil
    }

    func selectBrand(_ id: EntityID) {
        app?.selectBrand(id)
    }

    /// Whether `key` was fetched less than `staleAfter` ago (no request then).
    func isFresh(_ key: String, maxAge: TimeInterval = IOSClientModel.staleAfter) -> Bool {
        guard let at = lastFetched[key] else { return false }
        return Date().timeIntervalSince(at) < maxAge
    }

    func markFetched(_ key: String) { lastFetched[key] = Date() }

    /// Launch: the copies on disk first, then the server.
    func start() async {
        await fillFromDisk()
        await refresh(force: false)
    }

    /// The last brands and posts on disk (no request).
    func fillFromDisk() async {
        if brands.isEmpty, let cached = await backend.cachedBrands() { adoptBrands(cached) }
        await loadCachedContents()
    }

    private func loadCachedContents() async {
        guard let id = currentBrand?.id, contentsByBrand[id] == nil else { return }
        if let cached = await backend.cachedContents(brandId: id) { contentsByBrand[id] = cached }
    }

    /// The brands as the app's brand list (the drawer's and the profile's brand picker).
    private func adoptBrands(_ list: [ClientBrand]) {
        brands = list
        guard let app else { return }
        app.brands = list.map { Brand(id: $0.id, name: $0.name, slug: "", createdAt: .distantPast, updatedAt: .distantPast) }
        if app.currentBrandId == nil || !list.contains(where: { $0.id == app.currentBrandId }) {
            app.currentBrandId = list.first?.id
        }
    }

    /// Brands, then the current brand's posts. `force`: a pull to refresh (always asks).
    func refresh(force: Bool) async {
        if force || !isFresh("brands") || brands.isEmpty, !inFlight.contains("brands") {
            inFlight.insert("brands")
            defer { inFlight.remove("brands") }
            do {
                adoptBrands(try await backend.brands())
                markFetched("brands")
                isOffline = false
                refreshError = nil
            } catch {
                note(error)
                if brands.isEmpty, let cached = await backend.cachedBrands() { adoptBrands(cached) }
            }
        }
        await refreshContents(force: force)
    }

    func refreshContents(force: Bool) async {
        guard let brandId = currentBrand?.id else { return }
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
        Task {
            await refresh(force: false)
            await app?.posts.load()
        }
    }

    private func note(_ error: any Error) {
        let api = StudioAPIError.from(error)
        if api.isConnectivity {
            isOffline = true
        } else if api != .cancelled {
            refreshError = ClientErrors.describe(error)
        }
    }

    /// A post's new copy (from an action's answer) goes into the lists and the profile at once.
    func apply(_ content: ClientContent) {
        var list = contentsByBrand[content.brandId] ?? []
        if let index = list.firstIndex(where: { $0.id == content.id }) {
            list[index] = content.summary
        } else {
            list.insert(content.summary, at: 0)
        }
        contentsByBrand[content.brandId] = list
        contentRevision += 1
        app?.posts.clientContentChanged(content)
    }

    // MARK: Actions (need the network)

    func approve(_ post: ClientContentSummary, comment: String?) async throws -> ClientContent {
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
        let fresh = try await backend.requestChanges(contentId: contentId, input)
        apply(fresh)
        return fresh
    }

    func comment(contentId: EntityID, _ input: ClientFeedbackCreate) async throws -> ClientFeedback {
        let note = try await backend.comment(contentId: contentId, input)
        contentRevision += 1
        return note
    }

    // MARK: Conversations with the agency

    func loadConversations() async {
        do {
            conversations = try await backend.conversations(brandId: nil)
                .filter { $0.status != .archived }
                .sorted { $0.lastActivityAt > $1.lastActivityAt }
        } catch {
            note(error)
        }
    }

    /// The current brand's conversations first.
    var visibleConversations: [ClientConversation] {
        let brandId = currentBrand?.id
        return conversations.filter { brandId == nil || $0.brandId == brandId }
    }

    func conversation(_ id: EntityID) -> ClientConversation? { conversations.first { $0.id == id } }

    func conversationChanged(_ conversation: ClientConversation) {
        if let index = conversations.firstIndex(where: { $0.id == conversation.id }) {
            conversations[index] = conversation
        } else {
            conversations.insert(conversation, at: 0)
        }
        conversations.sort { $0.lastActivityAt > $1.lastActivityAt }
    }

    func createConversation() async throws -> ClientConversation {
        guard let brandId = currentBrand?.id else { throw StudioAPIError.invalidConfiguration("Önce bir marka seç.") }
        let created = try await backend.createConversation(brandId: brandId)
        conversationChanged(created)
        return created
    }

    // MARK: Account

    /// Who is signed in (the app's account session).
    var session: AccountSession? { app?.settings.accountSession }

    /// "Çıkış yap": the app signs out (server and phone).
    func signOut() async {
        _ = await app?.signOut()
    }

    /// "Hesabımı sil": the account is deleted on the server, then everything here goes.
    func deleteAccount(password: String) async throws {
        try await backend.deleteAccount(password: password)
        await app?.accountDeleted()
    }

    /// Everything kept on disk for this account (sign-out, account deleted, role change).
    func clearLocalData() async {
        await backend.clearLocalData()
        brands = []
        contentsByBrand = [:]
        conversations = []
        lastFetched = [:]
    }
}

/// Turkish messages for what went wrong on the customer's screens.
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
