import Foundation

// The data source behind the posts profile (Profil): the same grid cells, state labels, feed,
// Reels and story pages, zoom transition and performance work for every role. What feeds them is
// a `PostGallerySource`: the owner's and the Admin's posts come from the studio surface
// (`/api/contents`, versions, plans, schedules, jobs), the customer's from `/api/client/*`
// (`ClientPostGallery`), both as `PostCard`s. What a page may do with a card follows the
// source's `PostGalleryPermissions`.

/// What the profile's pages offer for a source's cards.
public struct PostGalleryPermissions: OptionSet, Sendable, Hashable {
    public let rawValue: Int
    public init(rawValue: Int) { self.rawValue = rawValue }

    /// "Düzenle" (the editor), caption edits.
    public static let edit = PostGalleryPermissions(rawValue: 1 << 0)
    public static let delete = PostGalleryPermissions(rawValue: 1 << 1)
    public static let duplicate = PostGalleryPermissions(rawValue: 1 << 2)
    public static let schedule = PostGalleryPermissions(rawValue: 1 << 3)
    /// Filling a post's image slot from the grid.
    public static let fillSlots = PostGalleryPermissions(rawValue: 1 << 4)
    /// "Sohbette üret", new posts.
    public static let create = PostGalleryPermissions(rawValue: 1 << 5)
    /// The owner's approval (checks, hash) and taking it back.
    public static let approveAsOwner = PostGalleryPermissions(rawValue: 1 << 6)
    /// The customer's decision: "Onayla", "Revize iste" (a note pinned on a slide), notes.
    public static let clientDecision = PostGalleryPermissions(rawValue: 1 << 7)

    /// The owner and the brand's Admins.
    public static let studio: PostGalleryPermissions = [.edit, .delete, .duplicate, .schedule, .fillSlots, .create, .approveAsOwner]
    /// The customer: no edits, deletes or schedules.
    public static let client: PostGalleryPermissions = [.clientDecision]

    /// The owner on the cloud while the Mac is off: no new posts, copies or slot fills (they
    /// produce); schedules (move, cancel) and approvals stay.
    public static let macOff: PostGalleryPermissions = studio.subtracting([.create, .duplicate, .fillSlots])

    public static func `for`(_ surface: RoleSurface) -> PostGalleryPermissions {
        if surface.isClient { return .client }
        return surface.isMacOff ? .macOff : .studio
    }
}

/// Where the profile's cards come from.
public protocol PostGallerySource: Sendable {
    var permissions: PostGalleryPermissions { get }
    /// The brand's cards from the copies on disk (no request); nil when nothing is kept.
    func cachedCards(brandId: EntityID) async -> [PostCard]?
    /// The brand's cards from the server (kept for the next launch).
    func cards(brandId: EntityID) async throws -> [PostCard]
    func thumbnailData(assetId: EntityID, width: Int) async throws -> Data
    func imageData(assetId: EntityID) async throws -> Data
}

/// The studio surface (owner, Admin): `PostBoard` from contents, current versions, plans,
/// schedules and jobs. The profile model keeps those pieces itself to update one post at a time
/// (`IOSPostsModel`); this is the same board in one call.
public struct StudioPostGallery: PostGallerySource {
    public let service: any StudioDataService

    public init(service: any StudioDataService) {
        self.service = service
    }

    public var permissions: PostGalleryPermissions { .studio }

    public func cachedCards(brandId: EntityID) async -> [PostCard]? { nil }

    public func cards(brandId: EntityID) async throws -> [PostCard] {
        async let contents = service.contents(brandId: brandId)
        async let plans = service.plans(brandId: brandId)
        async let schedules = service.schedules(brandId: brandId)
        async let jobs = service.jobs(brandId: brandId)
        let loaded = try await contents
        let versions = await service.currentVersions(of: loaded).versions
        return PostBoard(contents: loaded, versions: versions, plans: (try? await plans) ?? [], schedules: (try? await schedules) ?? [],
                         jobs: (try? await jobs) ?? []).cards
    }

    public func thumbnailData(assetId: EntityID, width: Int) async throws -> Data { try await service.thumbnailData(assetId: assetId, width: width) }
    public func imageData(assetId: EntityID) async throws -> Data { try await service.imageData(assetId: assetId) }
}

/// A post sent to the customer, as its card carries it.
public struct ClientPostInfo: Sendable, Hashable {
    public var state: ClientContentState
    public var mode: ClientShareMode
    /// The version that was sent and its hash (approve sends it back).
    public var version: Int
    public var contentHash: String
    /// The agency's note when sending.
    public var message: String?
    public var sharedAt: Date
    public var decidedAt: Date?
    public var scheduledAt: Date?
    public var publishedAt: Date?
    /// The slides were read (`ClientContent`), not only the cover.
    public var hasSlides: Bool
    /// Who decided (`agency`: a verbal approval the agency recorded).
    public var decisionSource: ClientDecisionSource?

    public init(
        state: ClientContentState, mode: ClientShareMode, version: Int, contentHash: String, message: String? = nil,
        sharedAt: Date, decidedAt: Date? = nil, scheduledAt: Date? = nil, publishedAt: Date? = nil, hasSlides: Bool = false,
        decisionSource: ClientDecisionSource? = nil
    ) {
        self.decisionSource = decisionSource
        self.state = state
        self.mode = mode
        self.version = version
        self.contentHash = contentHash
        self.message = message
        self.sharedAt = sharedAt
        self.decidedAt = decidedAt
        self.scheduledAt = scheduledAt
        self.publishedAt = publishedAt
        self.hasSlides = hasSlides
    }

    /// The state in words ("Onaylandı (sözlü)" for an approval the agency recorded).
    public var stateLabel: String { ClientApprovals.stateLabel(state, decisionSource: decisionSource) }

    /// The day the card belongs to: published, scheduled, else sent.
    public var day: Date { publishedAt ?? scheduledAt ?? sharedAt }

    /// The customer may decide now ("Onayla" / "Revize iste").
    public var canDecide: Bool { mode == .approval && state.needsDecision }

    /// Notes and change requests are open until the post is out.
    public var canRequestChanges: Bool { mode == .approval && state != .scheduled && state != .published && state != .unknown }
}

extension ClientContentState {
    /// The profile's state for the same grid dot and labels.
    public var postState: PostState {
        switch self {
        case .awaitingApproval: .ready
        case .changesRequested: .draft
        case .approved, .shared: .approved
        case .scheduled: .scheduled
        case .published: .published
        case .unknown: .draft
        }
    }
}

/// Client models → the owner's card model (`Content`, `ContentVersion`), so the profile's views
/// draw them unchanged. Slide pictures go in as rendered assets; a slide's video as the Reels
/// marker (`data-video-asset-id`) the players read.
public enum ClientPostMapping {
    public static func status(_ state: ClientContentState) -> ContentStatus {
        switch state {
        case .awaitingApproval: .inReview
        case .changesRequested: .draft
        case .approved, .shared: .approved
        case .scheduled: .scheduled
        case .published: .published
        case .unknown: .draft
        }
    }

    public static func card(_ summary: ClientContentSummary, detail: ClientContent? = nil) -> PostCard {
        // A detail of an older version than the list's (the agency sent a newer one): not used.
        let usable = detail.flatMap { $0.version == summary.version ? $0 : nil }
        let versionId = "client-\(summary.id)-v\(summary.version)"
        let updated = summary.decidedAt ?? summary.sharedAt
        let content = Content(
            id: summary.id, brandId: summary.brandId, type: summary.type, title: summary.displayTitle,
            status: status(summary.state), targetPlatforms: [], caption: summary.caption,
            currentVersion: ContentVersionRef(id: versionId, version: summary.version, contentHash: summary.contentHash, updatedAt: updated),
            createdAt: summary.sharedAt, updatedAt: updated)
        let slides: [Slide]
        if let usable, !usable.slides.isEmpty {
            slides = usable.slides.sorted { $0.index < $1.index }.map(slide)
        } else if let cover = summary.coverAssetId {
            // The list carries only the cover: enough for the grid (its picture gives the shape).
            slides = [Slide(html: "", width: 0, height: 0, renderedAssetId: cover)]
        } else {
            slides = []
        }
        let version = ContentVersion(
            id: versionId, contentId: summary.id, version: summary.version, origin: .generated, contentHash: summary.contentHash,
            createdAt: summary.sharedAt, updatedAt: updated, slides: slides)
        let info = ClientPostInfo(
            state: summary.state, mode: summary.mode, version: summary.version, contentHash: summary.contentHash,
            message: usable?.message, sharedAt: summary.sharedAt, decidedAt: summary.decidedAt,
            scheduledAt: summary.scheduledAt, publishedAt: summary.publishedAt, hasSlides: usable != nil,
            decisionSource: summary.decisionSource)
        return PostCard(content: content, version: version, client: info)
    }

    static func slide(_ slide: ClientSlide) -> Slide {
        let html = slide.videoAssetId.map { "<div data-video-asset-id=\"\($0)\"></div>" } ?? ""
        // The picture (a Reel's poster); the video plays over it.
        return Slide(html: html, width: slide.width, height: slide.height, renderedAssetId: slide.imageAssetId)
    }

    /// Whether the list row alone does not show the whole post (several slides, or a video).
    public static func needsDetail(_ summary: ClientContentSummary) -> Bool {
        summary.slideCount > 1 || summary.type == .reel || summary.type == .story || summary.coverAssetId == nil
    }
}

/// The customer's posts as profile cards (`/api/client/contents`, disk first). A post whose list
/// row does not show all of it (a carousel, a Reel) gets its slides read once per version (kept
/// on disk; a new version reads again), a few at a time.
public struct ClientPostGallery: PostGallerySource {
    public let backend: any ClientBackend
    /// At most this many posts' slides are read at once.
    public var concurrency: Int

    public init(backend: any ClientBackend, concurrency: Int = 4) {
        self.backend = backend
        self.concurrency = max(1, concurrency)
    }

    public var permissions: PostGalleryPermissions { .client }

    public func cachedCards(brandId: EntityID) async -> [PostCard]? {
        guard let summaries = await backend.cachedContents(brandId: brandId) else { return nil }
        var cards: [PostCard] = []
        for summary in summaries {
            let detail = ClientPostMapping.needsDetail(summary) ? await backend.cachedContent(summary.id) : nil
            cards.append(ClientPostMapping.card(summary, detail: detail))
        }
        return cards
    }

    public func cards(brandId: EntityID) async throws -> [PostCard] {
        let summaries = try await backend.contents(brandId: brandId)
        return await cards(for: summaries)
    }

    /// Cards for `summaries`, reading the slides the disk does not have for their version.
    public func cards(for summaries: [ClientContentSummary]) async -> [PostCard] {
        var details: [EntityID: ClientContent] = [:]
        var missing: [ClientContentSummary] = []
        for summary in summaries where ClientPostMapping.needsDetail(summary) {
            if let kept = await backend.cachedContent(summary.id), kept.version == summary.version {
                details[summary.id] = kept
            } else {
                missing.append(summary)
            }
        }
        let backend = backend
        var index = 0
        while index < missing.count {
            let batch = missing[index..<min(index + concurrency, missing.count)]
            index += batch.count
            await withTaskGroup(of: (EntityID, ClientContent?).self) { group in
                for summary in batch {
                    group.addTask { (summary.id, try? await backend.content(summary.id)) }
                }
                for await (id, content) in group { if let content { details[id] = content } }
            }
        }
        return summaries.map { ClientPostMapping.card($0, detail: details[$0.id]) }
    }

    public func thumbnailData(assetId: EntityID, width: Int) async throws -> Data { try await backend.thumbnailData(assetId: assetId, width: width) }
    public func imageData(assetId: EntityID) async throws -> Data { try await backend.mediaData(assetId: assetId) }
}
