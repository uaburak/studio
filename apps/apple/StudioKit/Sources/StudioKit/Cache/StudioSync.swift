import Foundation

/// One list the phone keeps on disk and brings up to date with deltas.
public struct SyncSpec<Item: Codable & Sendable & Identifiable>: Sendable where Item.ID == EntityID {
    /// The file it is stored under (`contents.<brand>`).
    public var key: String
    public var path: String
    /// Scoping filters that never change for a row (brand, kind). Value filters (status, trash)
    /// are `keep`: a delta sends rows that left them so they can be dropped here.
    public var query: [String: String?]
    /// Whether a row belongs in the list (not trashed, still active …).
    public var keep: @Sendable (Item) -> Bool
    /// The list's order (the server's, recreated after a merge).
    public var order: @Sendable (Item, Item) -> Bool

    public init(
        key: String, path: String, query: [String: String?] = [:],
        keep: @escaping @Sendable (Item) -> Bool = { _ in true },
        order: @escaping @Sendable (Item, Item) -> Bool
    ) {
        self.key = key
        self.path = path
        self.query = query
        self.keep = keep
        self.order = order
    }
}

/// Keeps lists and versions on disk (`LocalStore`) and asks the server only for what changed
/// (`updatedSince`). The first round of a list is full and stores the server's token; later
/// rounds send it and merge: changed rows replace theirs by id, `deleted` ids and rows that left
/// the list (`keep`) go. A server without delta sync answers every round in full (and the disk
/// copy still opens screens at once). Versions are kept by id and fetched again only when their
/// `updatedAt` moved (renders arrive later), many at a time.
public actor StudioSync {
    public nonisolated let store: LocalStore
    public let client: APIClient
    private var running: [String: Task<[any Sendable], any Error>] = [:]
    /// The batch version endpoint answered 404 (an older server): one request per version.
    private var noBatchVersions = false
    /// Requests sent (tests count them).
    public private(set) var requestLog: [String] = []
    /// Lists whose next round asks for everything (pull to refresh); `allFull`: every list.
    private var allFullSince: Date?
    private var fullDone: Set<String> = []

    public init(client: APIClient, store: LocalStore) {
        self.client = client
        self.store = store
    }

    // MARK: Lists

    /// What the disk holds for the list (nil: never stored).
    public func cached<Item>(_ spec: SyncSpec<Item>) async -> [Item]? {
        guard let snapshot = await store.snapshot(spec.key, as: Item.self) else { return nil }
        return snapshot.items.filter(spec.keep).sorted(by: spec.order)
    }

    /// Bring the list up to date and return it. `full`: ask for everything (pull to refresh:
    /// reconciles rows removed in ways the delta cannot tell, e.g. a cascade).
    public func sync<Item>(_ spec: SyncSpec<Item>, full: Bool = false) async throws -> [Item] {
        let runKey = "\(spec.key)|\(full)"
        if let task = running[runKey] {
            return try await task.value.compactMap { $0 as? Item }
        }
        let task = Task<[any Sendable], any Error> { try await self.round(spec, full: full) }
        running[runKey] = task
        defer { running[runKey] = nil }
        return try await task.value.compactMap { $0 as? Item }
    }

    /// The next round of every list asks for everything (pull to refresh: catches rows removed
    /// in ways a delta cannot tell, e.g. a cascade).
    public func requestFullRound() {
        allFullSince = Date()
        fullDone = []
    }

    private func takeFullRequest(_ key: String) -> Bool {
        guard allFullSince != nil, !fullDone.contains(key) else { return false }
        fullDone.insert(key)
        return true
    }

    private func round<Item>(_ spec: SyncSpec<Item>, full: Bool) async throws -> [any Sendable] {
        let full = full || takeFullRequest(spec.key)
        let stored = full ? nil : await store.snapshot(spec.key, as: Item.self)
        requestLog.append(spec.path)
        let answer = try await client.syncAll(Item.self, spec.path, query: spec.query, token: stored?.syncToken)
        var rows: [EntityID: Item] = [:]
        if !answer.isFull, let stored {
            for item in stored.items { rows[item.id] = item }
        }
        for item in answer.items { rows[item.id] = item }
        for id in answer.deleted { rows[id] = nil }
        let list = rows.values.filter(spec.keep).sorted(by: spec.order)
        await store.save(LocalStore.Snapshot(items: list, syncToken: answer.syncToken), spec.key)
        return list
    }

    /// A write the phone made succeeded: the stored list follows (no stale rows on screen).
    public func upsert<Item>(_ items: [Item], in spec: SyncSpec<Item>) async {
        await store.upsert(items, into: spec.key)
    }

    public func remove<Item>(_ ids: Set<EntityID>, in spec: SyncSpec<Item>) async {
        await store.remove(ids, from: spec.key, as: Item.self)
    }

    /// A post moved to the trash here: it leaves every kept post list.
    public func forgetContent(_ id: EntityID) async {
        for key in await store.keys(prefix: "contents.") {
            await store.remove([id], from: key, as: Content.self)
        }
    }

    // MARK: Versions

    private static func versionKey(_ id: EntityID) -> String { "version.\(id)" }

    /// A version on disk that is still the one `ref` names (nil: missing or older renders).
    public func cachedVersion(for ref: ContentVersionRef) async -> ContentVersion? {
        guard let version = await store.record(Self.versionKey(ref.id), as: ContentVersion.self) else { return nil }
        return Self.isFresh(version, for: ref) ? version : nil
    }

    /// Is the kept copy the one the list names? With `updatedAt` (new servers) exactly; without
    /// it, as before: a copy still waiting for a render is fetched again.
    static func isFresh(_ version: ContentVersion, for ref: ContentVersionRef) -> Bool {
        guard version.id == ref.id else { return false }
        if let updatedAt = ref.updatedAt { return version.updatedAt >= updatedAt }
        return version.slides.allSatisfy { $0.renderedAssetId != nil }
    }

    /// The current versions of `contents`, from disk when fresh, the rest in batches of 50 (one
    /// request per version only against a server without the batch endpoint).
    public func currentVersions(of contents: [Content]) async -> (versions: [EntityID: ContentVersion], failed: [EntityID: String]) {
        var versions: [EntityID: ContentVersion] = [:]
        var missing: [(content: EntityID, ref: ContentVersionRef)] = []
        for content in contents {
            guard let ref = content.currentVersion else { continue }
            if let kept = await cachedVersion(for: ref) {
                versions[content.id] = kept
            } else {
                missing.append((content.id, ref))
            }
        }
        guard !missing.isEmpty else { return (versions, [:]) }
        var failed: [EntityID: String] = [:]
        if !noBatchVersions {
            do {
                requestLog.append("/api/content-versions")
                let fetched = try await client.contentVersions(ids: missing.map(\.ref.id))
                let byId = Dictionary(fetched.map { ($0.id, $0) }, uniquingKeysWith: { a, _ in a })
                for (contentId, ref) in missing {
                    if let version = byId[ref.id] {
                        versions[contentId] = version
                        await store.saveRecord(version, Self.versionKey(version.id))
                    } else {
                        failed[contentId] = "Sürüm bulunamadı."
                    }
                }
                return (versions, failed)
            } catch where error.isMissingRoute {
                noBatchVersions = true
            } catch {
                for (contentId, _) in missing { failed[contentId] = String(describing: error) }
                return (versions, failed)
            }
        }
        // An older server: one request per version, still kept on disk afterwards.
        await withTaskGroup(of: (EntityID, Result<ContentVersion, any Error>).self) { group in
            for (contentId, ref) in missing {
                let client = self.client
                group.addTask {
                    do { return (contentId, .success(try await client.contentVersion(contentId: contentId, version: ref.version))) } catch {
                        return (contentId, .failure(error))
                    }
                }
            }
            for await (contentId, result) in group {
                requestLog.append("/api/contents/\(contentId)/versions")
                switch result {
                case .success(let version):
                    versions[contentId] = version
                    await store.saveRecord(version, Self.versionKey(version.id))
                case .failure(let error):
                    failed[contentId] = String(describing: error)
                }
            }
        }
        return (versions, failed)
    }

    /// A version the phone loaded or changed elsewhere (post screen, a new render).
    public func keep(_ version: ContentVersion) async {
        await store.saveRecord(version, Self.versionKey(version.id))
    }

    // MARK: Chats

    // An opened chat is kept whole (`ConversationState`: messages, plans, aliases, the running
    // turn, and the `seq` of the last event applied). The next open shows it at once, also
    // offline, and its stream resumes with `?after=<seq>`: the server replays only the events
    // stored since (new messages *and* changes to earlier ones: streamed text, answered cards,
    // finished turns), or sends a fresh snapshot when the copy is too far behind.

    /// Chats kept on disk (the most recently written win).
    public static let keptConversationLimit = 30
    /// Messages kept per chat (the newest; a snapshot carries 50).
    public static let keptMessageLimit = 300

    private static func chatKey(_ id: EntityID) -> String { "chat.\(id)" }

    /// The newest state per chat not written yet (streamed text changes it many times a second).
    private var pendingChats: [EntityID: ConversationState] = [:]
    private var chatFlush: Task<Void, Never>?
    /// How long writes of a streaming chat are gathered into one.
    public var chatWriteDelay: Duration = .seconds(1)

    public func setChatWriteDelay(_ delay: Duration) { chatWriteDelay = delay }

    /// The kept copy of a chat (nil: never opened on this phone, or dropped).
    public func cachedConversation(_ id: EntityID) async -> ConversationState? {
        if let pending = pendingChats[id] { return pending }
        guard let state = await store.record(Self.chatKey(id), as: ConversationState.self), state.conversation.id == id else { return nil }
        return state
    }

    /// The chat changed (a stream frame): written within `chatWriteDelay`, many changes at once.
    public func keepConversation(_ state: ConversationState) {
        pendingChats[state.conversation.id] = state
        guard chatFlush == nil else { return }
        let delay = chatWriteDelay
        chatFlush = Task { [weak self] in
            try? await Task.sleep(for: delay)
            await self?.flushConversations()
        }
    }

    /// Write the gathered chat states now (a stream ended, tests).
    public func flushConversations() async {
        chatFlush?.cancel()
        chatFlush = nil
        let states = pendingChats
        pendingChats = [:]
        guard !states.isEmpty else { return }
        for state in states.values {
            await store.saveRecord(Self.trimmed(state), Self.chatKey(state.conversation.id))
            // The kept conversation list follows the live title / activity / running turn.
            let conversation = state.conversation
            if conversation.status == .active {
                await store.upsert([conversation], into: SyncSpecs.conversations().key)
            } else {
                await store.remove([conversation.id], from: SyncSpecs.conversations().key, as: Conversation.self)
            }
        }
        for key in await store.keysByRecency(prefix: "chat.").dropFirst(Self.keptConversationLimit) {
            await store.forget(key)
        }
    }

    /// What is written: the newest messages, no presence (the Mac's state comes from the live
    /// stream, never from an old copy), not stale.
    static func trimmed(_ state: ConversationState) -> ConversationState {
        var kept = state
        if kept.messages.count > keptMessageLimit {
            kept.messages = Array(kept.messages.suffix(keptMessageLimit))
            kept.hasMoreMessages = true
        }
        kept.presence = nil
        kept.stale = false
        return kept
    }

    /// An archived chat leaves the phone.
    public func forgetConversation(_ id: EntityID) async {
        pendingChats[id] = nil
        await store.forget(Self.chatKey(id))
        await store.remove([id], from: SyncSpecs.conversations().key, as: Conversation.self)
    }

    /// Delete everything kept (sign out, "Önbelleği temizle"); chat writes not made yet are dropped.
    public func clear() async {
        chatFlush?.cancel()
        chatFlush = nil
        pendingChats = [:]
        await store.removeAll()
    }
}

// MARK: - The lists the phone keeps

public enum SyncSpecs {
    private static func newestFirst<T: Identifiable>(_ a: T, _ b: T) -> Bool where T.ID == EntityID { a.id > b.id }

    public static func brands() -> SyncSpec<Brand> {
        SyncSpec(key: "brands", path: "/api/brands", query: ["status": BrandStatus.active.rawValue],
                 keep: { $0.status == .active }, order: newestFirst)
    }

    public static func contents(brandId: EntityID) -> SyncSpec<Content> {
        SyncSpec(key: "contents.\(brandId)", path: "/api/contents", query: ["brandId": brandId],
                 keep: { $0.deletedAt == nil && $0.brandId == brandId }, order: newestFirst)
    }

    public static func schedules(brandId: EntityID) -> SyncSpec<Schedule> {
        SyncSpec(key: "schedules.\(brandId)", path: "/api/schedules", query: ["brandId": brandId],
                 keep: { $0.brandId == brandId },
                 order: { $0.scheduledAt != $1.scheduledAt ? $0.scheduledAt < $1.scheduledAt : $0.id < $1.id })
    }

    public static func plans(brandId: EntityID) -> SyncSpec<Plan> {
        SyncSpec(key: "plans.\(brandId)", path: "/api/plans", query: ["brandId": brandId],
                 keep: { $0.brandId == brandId }, order: newestFirst)
    }

    public static func assets(brandId: EntityID?, kind: AssetKind?) -> SyncSpec<Asset> {
        SyncSpec(key: "assets.\(brandId ?? "all").\(kind?.rawValue ?? "all")", path: "/api/assets",
                 query: ["brandId": brandId, "kind": kind?.sendable?.rawValue],
                 keep: { asset in asset.deletedAt == nil && (kind == nil || asset.kind == kind) },
                 order: newestFirst)
    }

    public static func products(brandId: EntityID) -> SyncSpec<BrandProduct> {
        SyncSpec(key: "products.\(brandId)", path: "/api/brands/\(APIClient.enc(brandId))/products",
                 order: { $0.id < $1.id })
    }

    /// Pending requests of a brand (or of every brand).
    public static func pendingApprovals(brandId: EntityID?) -> SyncSpec<ApprovalRequest> {
        SyncSpec(key: "approvals.\(brandId ?? "all")", path: "/api/approvals",
                 query: ["brandId": brandId, "status": ApprovalStatusFilter.pending.rawValue],
                 keep: { $0.status == .pending }, order: newestFirst)
    }

    public static func conversations() -> SyncSpec<Conversation> {
        SyncSpec(key: "conversations", path: "/api/conversations", query: ["status": ConversationStatus.active.rawValue],
                 keep: { $0.status == .active },
                 order: { $0.lastActivityAt != $1.lastActivityAt ? $0.lastActivityAt > $1.lastActivityAt : $0.id > $1.id })
    }
}

extension StudioAPIError {
    /// The route does not exist on this server (an older API): 404 without a known record.
    var isMissingRoute: Bool {
        switch self {
        case .server(let status, _, _, _), .http(let status): status == 404 || status == 405
        default: false
        }
    }
}
