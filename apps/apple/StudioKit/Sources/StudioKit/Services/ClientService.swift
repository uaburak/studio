import Foundation

/// What the customer app reads and does (client-portal.ts), behind one protocol so screens and
/// tests can use a stand-in. Every `cached…` read answers from disk only (no request); the plain
/// reads ask the server and keep the answer for the next launch and for offline use.
public protocol ClientBackend: Sendable {
    // Account
    func me() async throws -> AccountMe
    func sessions() async throws -> [AccountSessionInfo]
    func endSession(_ id: EntityID) async throws
    func changePassword(current: String, new: String) async throws
    func logout() async throws
    func deleteAccount(password: String) async throws

    // Reads (server) and their last copies (disk)
    func brands() async throws -> [ClientBrand]
    func cachedBrands() async -> [ClientBrand]?
    func contents(brandId: EntityID) async throws -> [ClientContentSummary]
    func cachedContents(brandId: EntityID) async -> [ClientContentSummary]?
    func content(_ id: EntityID) async throws -> ClientContent
    func cachedContent(_ id: EntityID) async -> ClientContent?
    func feedback(contentId: EntityID) async throws -> [ClientFeedback]
    func cachedFeedback(contentId: EntityID) async -> [ClientFeedback]?
    func calendar(brandId: EntityID, from: Date, to: Date) async throws -> ClientCalendar
    func cachedCalendar(brandId: EntityID) async -> ClientCalendar?
    func performance(brandId: EntityID, days: Int) async throws -> ClientPerformance
    func cachedPerformance(brandId: EntityID, days: Int) async -> ClientPerformance?
    func uploads(brandId: EntityID) async throws -> [ClientUpload]
    func cachedUploads(brandId: EntityID) async -> [ClientUpload]?

    // Actions (network only)
    func approve(_ content: ClientContentSummary, comment: String?) async throws -> ClientContent
    func requestChanges(contentId: EntityID, _ input: ClientFeedbackCreate) async throws -> ClientContent
    func comment(contentId: EntityID, _ input: ClientFeedbackCreate) async throws -> ClientFeedback
    func upload(_ file: UploadFile, brandId: EntityID, note: String, progress: (@Sendable (Double) -> Void)?) async throws -> ClientUpload

    // Media (disk first: assets never change)
    func thumbnailData(assetId: EntityID, width: Int) async throws -> Data
    func mediaData(assetId: EntityID) async throws -> Data
    /// The whole file on disk (a video plays from there), downloaded once; nil when it failed.
    func mediaFile(assetId: EntityID) async -> URL?

    /// Forget everything kept on disk for this account (sign out, account deleted).
    func clearLocalData() async

    // Conversations with the agency (client-chat.ts)
    func conversations(brandId: EntityID?) async throws -> [ClientConversation]
    func createConversation(brandId: EntityID) async throws -> ClientConversation
    func send(conversationId: EntityID, text: String, attachmentAssetIds: [EntityID]) async throws -> ClientMessageResult
    /// The live conversation (snapshot, then every event; reconnects and resumes on its own).
    func chatEvents(conversationId: EntityID, from state: ClientChatState?) -> AsyncStream<ClientChatFeedEvent>
}

extension ClientBackend {
    // Stand-ins without the chat (tests of other screens) answer nothing.
    public func conversations(brandId: EntityID?) async throws -> [ClientConversation] { [] }
    public func createConversation(brandId: EntityID) async throws -> ClientConversation {
        throw StudioAPIError.invalidConfiguration("Sohbet bu sürümde açılamıyor.")
    }
    public func send(conversationId: EntityID, text: String, attachmentAssetIds: [EntityID]) async throws -> ClientMessageResult {
        throw StudioAPIError.invalidConfiguration("Sohbet bu sürümde açılamıyor.")
    }
    public func chatEvents(conversationId: EntityID, from state: ClientChatState?) -> AsyncStream<ClientChatFeedEvent> {
        AsyncStream { $0.finish() }
    }
}

/// The real `ClientBackend`: the API, the disk media cache (`Caches/StudioMedia`, LRU) and the
/// JSON snapshot store (`Application Support/StudioData`), both scoped to server + account.
public final class ClientService: ClientBackend {
    public let client: APIClient
    public let media: MediaDiskCache?
    public let store: LocalStore?

    public init(client: APIClient, media: MediaDiskCache? = nil, store: LocalStore? = nil) {
        self.client = client
        self.media = media
        self.store = store
    }

    /// The standard folders for a signed-in account (`server` + `userId` scope).
    public static func standard(client: APIClient, server: URL, userId: EntityID, fileManager: FileManager = .default) -> ClientService {
        let scope = StudioCacheScope.name(server: server, account: "client-\(userId)")
        let caches = fileManager.urls(for: .cachesDirectory, in: .userDomainMask).first ?? fileManager.temporaryDirectory
        let support = fileManager.urls(for: .applicationSupportDirectory, in: .userDomainMask).first ?? fileManager.temporaryDirectory
        return ClientService(
            client: client,
            media: MediaDiskCache(directory: MediaDiskCache.directory(in: caches, scope: scope), limitBytes: 512 * 1024 * 1024),
            store: LocalStore(directory: LocalStore.directory(in: support, scope: scope)))
    }

    enum Key {
        static let brands = "client-brands"
        static func contents(_ brandId: EntityID) -> String { "client-contents-\(brandId)" }
        static func content(_ id: EntityID) -> String { "client-content-\(id)" }
        static func feedback(_ id: EntityID) -> String { "client-feedback-\(id)" }
        static func calendar(_ brandId: EntityID) -> String { "client-calendar-\(brandId)" }
        static func performance(_ brandId: EntityID, _ days: Int) -> String { "client-performance-\(brandId)-\(days)" }
        static func uploads(_ brandId: EntityID) -> String { "client-uploads-\(brandId)" }
    }

    private func list<Item: Codable & Sendable>(_ key: String, as type: Item.Type) async -> [Item]? {
        await store?.snapshot(key, as: Item.self)?.items
    }

    private func keep<Item: Codable & Sendable>(_ items: [Item], _ key: String) async {
        await store?.save(LocalStore.Snapshot(items: items, syncToken: nil), key)
    }

    private func record<Item: Codable & Sendable>(_ key: String, as type: Item.Type) async -> Item? {
        await store?.record(key, as: Item.self)
    }

    private func keepRecord<Item: Codable & Sendable>(_ item: Item, _ key: String) async {
        await store?.saveRecord(item, key)
    }

    // MARK: Account

    public func me() async throws -> AccountMe { try await client.accountMe() }
    public func sessions() async throws -> [AccountSessionInfo] { try await client.accountSessions() }
    public func endSession(_ id: EntityID) async throws { try await client.endAccountSession(id) }
    public func changePassword(current: String, new: String) async throws {
        try await client.changePassword(PasswordChange(currentPassword: current, newPassword: new))
    }
    public func logout() async throws { try await client.logout() }
    public func deleteAccount(password: String) async throws { try await client.deleteAccount(password: password) }

    // MARK: Reads

    public func brands() async throws -> [ClientBrand] {
        let items = try await client.clientBrands()
        await keep(items, Key.brands)
        return items
    }

    public func cachedBrands() async -> [ClientBrand]? { await list(Key.brands, as: ClientBrand.self) }

    /// Every state at once (one request of up to 100 posts): the inbox and the grid both read it.
    public func contents(brandId: EntityID) async throws -> [ClientContentSummary] {
        let items = try await client.allClientContents(brandId: brandId, maxPages: 5)
        await keep(items, Key.contents(brandId))
        return items
    }

    public func cachedContents(brandId: EntityID) async -> [ClientContentSummary]? {
        await list(Key.contents(brandId), as: ClientContentSummary.self)
    }

    public func content(_ id: EntityID) async throws -> ClientContent {
        let content = try await client.clientContent(id)
        await remember(content)
        return content
    }

    public func cachedContent(_ id: EntityID) async -> ClientContent? { await record(Key.content(id), as: ClientContent.self) }

    public func feedback(contentId: EntityID) async throws -> [ClientFeedback] {
        let items = try await client.clientFeedback(contentId: contentId)
        await keep(items, Key.feedback(contentId))
        return items
    }

    public func cachedFeedback(contentId: EntityID) async -> [ClientFeedback]? {
        await list(Key.feedback(contentId), as: ClientFeedback.self)
    }

    public func calendar(brandId: EntityID, from: Date, to: Date) async throws -> ClientCalendar {
        let calendar = try await client.clientCalendar(brandId: brandId, from: from, to: to)
        await keepRecord(calendar, Key.calendar(brandId))
        return calendar
    }

    public func cachedCalendar(brandId: EntityID) async -> ClientCalendar? { await record(Key.calendar(brandId), as: ClientCalendar.self) }

    public func performance(brandId: EntityID, days: Int) async throws -> ClientPerformance {
        let performance = try await client.clientPerformance(brandId: brandId, days: days)
        await keepRecord(performance, Key.performance(brandId, days))
        return performance
    }

    public func cachedPerformance(brandId: EntityID, days: Int) async -> ClientPerformance? {
        await record(Key.performance(brandId, days), as: ClientPerformance.self)
    }

    public func uploads(brandId: EntityID) async throws -> [ClientUpload] {
        let items = try await client.clientUploads(brandId: brandId, limit: 100).items
        await keep(items, Key.uploads(brandId))
        return items
    }

    public func cachedUploads(brandId: EntityID) async -> [ClientUpload]? { await list(Key.uploads(brandId), as: ClientUpload.self) }

    // MARK: Actions

    public func approve(_ content: ClientContentSummary, comment: String?) async throws -> ClientContent {
        let fresh = try await client.clientApprove(contentId: content.id, ClientApprove(contentHash: content.contentHash, comment: comment))
        await remember(fresh)
        return fresh
    }

    public func requestChanges(contentId: EntityID, _ input: ClientFeedbackCreate) async throws -> ClientContent {
        let fresh = try await client.clientRequestChanges(contentId: contentId, input)
        await remember(fresh)
        return fresh
    }

    public func comment(contentId: EntityID, _ input: ClientFeedbackCreate) async throws -> ClientFeedback {
        let note = try await client.clientComment(contentId: contentId, input)
        if var stored = await list(Key.feedback(contentId), as: ClientFeedback.self) {
            stored.append(note)
            await keep(stored, Key.feedback(contentId))
        }
        return note
    }

    public func upload(_ file: UploadFile, brandId: EntityID, note: String, progress: (@Sendable (Double) -> Void)?) async throws -> ClientUpload {
        let upload = try await client.clientUpload(file, brandId: brandId, note: note, progress: progress)
        var stored = await list(Key.uploads(brandId), as: ClientUpload.self) ?? []
        stored.removeAll { $0.id == upload.id }
        stored.insert(upload, at: 0)
        await keep(stored, Key.uploads(brandId))
        return upload
    }

    /// A post's latest copy goes to its record and into its brand's list (no extra request).
    private func remember(_ content: ClientContent) async {
        await keepRecord(content, Key.content(content.id))
        if var stored = await list(Key.contents(content.brandId), as: ClientContentSummary.self) {
            if let index = stored.firstIndex(where: { $0.id == content.id }) {
                stored[index] = content.summary
            } else {
                stored.insert(content.summary, at: 0)
            }
            await keep(stored, Key.contents(content.brandId))
        }
    }

    // MARK: Media

    public func thumbnailData(assetId: EntityID, width: Int) async throws -> Data {
        let client = client
        let size = AssetThumbnail.width(for: Double(width))
        guard let media else { return try await client.clientThumbnail(assetId, width: size).data }
        return try await media.data(assetId, .thumbnail(size), validate: { ImageDownsampler.pixelSize(of: $0) != nil }) {
            let answer = try await client.clientThumbnail(assetId, width: size)
            guard answer.isOriginal else { return (answer.data, true) }
            if let small = ImageDownsampler.thumbnailData(answer.data, width: size) { return (small, true) }
            return (answer.data, false)
        }
    }

    public func mediaData(assetId: EntityID) async throws -> Data {
        let client = client
        guard let media else { return try await client.clientMediaData(assetId) }
        return try await media.data(assetId, .original) { (try await client.clientMediaData(assetId), true) }
    }

    public func mediaFile(assetId: EntityID) async -> URL? {
        guard let media else { return nil }
        if let local = await media.fileURL(assetId, .original) { return local }
        guard let url = try? client.clientMediaURL(assetId), let request = try? await client.authorizedRequest(url) else { return nil }
        return await media.cacheWholeFile(assetId, request: request, session: client.session)
    }

    public func clearLocalData() async {
        await media?.removeAll()
        await store?.removeAll()
    }

    // MARK: Conversations

    public func conversations(brandId: EntityID?) async throws -> [ClientConversation] {
        try await client.clientConversations(brandId: brandId)
    }

    public func createConversation(brandId: EntityID) async throws -> ClientConversation {
        try await client.createClientConversation(ClientConversationCreate(brandId: brandId))
    }

    public func send(conversationId: EntityID, text: String, attachmentAssetIds: [EntityID]) async throws -> ClientMessageResult {
        try await client.sendClientMessage(conversationId: conversationId, ClientMessageCreate(text: text, attachmentAssetIds: attachmentAssetIds))
    }

    public func chatEvents(conversationId: EntityID, from state: ClientChatState?) -> AsyncStream<ClientChatFeedEvent> {
        ClientConversationStream(client: client, conversationId: conversationId).events(startingFrom: state)
    }
}

// MARK: - Server address and signing in

/// The customer app's server: the cloud by default. `http` is accepted only when the build was
/// told so (a simulator against a local API, `-StudioAPIBaseURL http://127.0.0.1:8790`).
public enum ClientServer {
    /// Launch argument / environment variable / user default naming the API.
    public static let overrideKey = "StudioAPIBaseURL"

    /// The API's origin from `text`: `scheme://host[:port]` (path, query and trailing slash
    /// dropped; a bare host gets https). `http` only with `allowInsecure`.
    public static func normalize(_ text: String, allowInsecure: Bool) throws(StudioAPIError) -> URL {
        var trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { throw .invalidConfiguration("Sunucu adresini gir.") }
        if !trimmed.contains("://") { trimmed = "https://" + trimmed }
        guard let components = URLComponents(string: trimmed), let host = components.host, !host.isEmpty else {
            throw .invalidConfiguration("Sunucu adresi geçersiz.")
        }
        let scheme = components.scheme?.lowercased() ?? ""
        guard scheme == "https" || (scheme == "http" && allowInsecure) else {
            throw .invalidConfiguration("Sunucu adresi https:// ile başlamalı.")
        }
        var origin = URLComponents()
        origin.scheme = scheme
        origin.host = host.lowercased()
        origin.port = components.port
        guard let url = origin.url else { throw .invalidConfiguration("Sunucu adresi geçersiz.") }
        return url
    }

    /// Where the app talks to: `-StudioAPIBaseURL <url>` (launch argument), then the
    /// `StudioAPIBaseURL` environment variable, else the cloud. An override may be http (local
    /// testing); a malformed one is ignored.
    public static func resolve(arguments: [String] = ProcessInfo.processInfo.arguments,
                               environment: [String: String] = ProcessInfo.processInfo.environment,
                               defaults: UserDefaults? = nil) -> (url: URL, isOverride: Bool) {
        var candidates: [String] = []
        if let index = arguments.firstIndex(of: "-" + overrideKey), arguments.indices.contains(index + 1) {
            candidates.append(arguments[index + 1])
        }
        if let value = environment[overrideKey] { candidates.append(value) }
        if let value = defaults?.string(forKey: overrideKey) { candidates.append(value) }
        for candidate in candidates {
            if let url = try? normalize(candidate, allowInsecure: true) { return (url, true) }
        }
        return (CloudServer.defaultURL, false)
    }
}

/// Signing in and accepting an invite: the session record to keep. Passwords go into the one
/// request only and are never stored.
public enum ClientSignIn {
    static func deviceName(_ raw: String) -> String {
        let name = String(raw.trimmingCharacters(in: .whitespacesAndNewlines).prefix(80))
        return name.isEmpty ? "iPhone" : name
    }

    /// `identifier`: a username or, with `@`, an older account's e-mail.
    public static func signIn(server: URL, identifier: String, password: String, deviceName: String, session: URLSession = .shared) async throws(StudioAPIError) -> AccountSession {
        let trimmed = identifier.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { throw .invalidConfiguration("Kullanıcı adını gir.") }
        guard !password.isEmpty else { throw .invalidConfiguration("Parolanı gir.") }
        let client = APIClient(baseURL: server, auth: NoAuth(), session: session)
        let issued = try await client.login(LoginRequest(identifier: trimmed, password: password, deviceName: Self.deviceName(deviceName), platform: .ios))
        return AccountSession(issued: issued, serverURL: server)
    }

    public static func inspect(server: URL, token: String, session: URLSession = .shared) async throws(StudioAPIError) -> InviteInspection {
        try await APIClient(baseURL: server, auth: NoAuth(), session: session).inspectInvite(token: token)
    }

    public static func accept(server: URL, token: String, password: String, deviceName: String, session: URLSession = .shared) async throws(StudioAPIError) -> AccountSession {
        guard password.count >= AccountRules.passwordMin else {
            throw .invalidConfiguration("Parola en az \(AccountRules.passwordMin) karakter olmalı.")
        }
        let client = APIClient(baseURL: server, auth: NoAuth(), session: session)
        let issued = try await client.acceptInvite(InviteAcceptRequest(token: token, password: password, deviceName: Self.deviceName(deviceName)))
        return AccountSession(issued: issued, serverURL: server)
    }
}
