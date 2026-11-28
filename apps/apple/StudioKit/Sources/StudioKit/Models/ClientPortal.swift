import Foundation

// client-portal.ts (Aşama 5): what a `client` account (the agency's customer, the separate
// customer iPhone app) sees and does under `/api/client/*`. These shapes are deliberately not the
// owner's `Content` / `Asset`: the server sends only what the customer may see (the version that
// was sent, the title given to the customer, never drafts, prompts, checks or cost).

/// `ClientShareMode`: sent for the customer's approval, or only so they see it.
public enum ClientShareMode: String, OpenEnum {
    case approval, info
    case unknown
}

/// `ClientContentState`: what the customer app shows for a post. `scheduled` / `published` win
/// over the decision once the post is on its way out.
public enum ClientContentState: String, OpenEnum {
    case awaitingApproval = "awaiting_approval"
    case changesRequested = "changes_requested"
    case approved, shared, scheduled, published
    case unknown

    /// Turkish label for chips and lists.
    public var label: String {
        switch self {
        case .awaitingApproval: "Onayını bekliyor"
        case .changesRequested: "Revize istendi"
        case .approved: "Onaylandı"
        case .shared: "Bilgine"
        case .scheduled: "Zamanlandı"
        case .published: "Yayımlandı"
        case .unknown: "Durum bilinmiyor"
        }
    }

    /// Waiting on the customer (the inbox, the orange dot).
    public var needsDecision: Bool { self == .awaitingApproval }
}

/// `ClientFeedbackAuthor`.
public enum ClientFeedbackAuthor: String, OpenEnum {
    case client, agency
    case unknown
}

/// `ClientFeedbackKind`.
public enum ClientFeedbackKind: String, OpenEnum {
    case comment
    case changesRequested = "changes_requested"
    case approved
    case unknown
}

/// `ClientBrand`.
public struct ClientBrand: Codable, Sendable, Equatable, Identifiable, Hashable {
    public var id: EntityID
    public var name: String
    /// The brand kit's primary logo (`GET /api/client/media/{id}`); nil: none.
    public var logoAssetId: EntityID?

    public init(id: EntityID, name: String, logoAssetId: EntityID? = nil) {
        self.id = id
        self.name = name
        self.logoAssetId = logoAssetId
    }
}

/// `ClientBrandList`.
public struct ClientBrandList: Codable, Sendable, Equatable {
    public var items: [ClientBrand]
}

/// `ClientSlide`.
public struct ClientSlide: Codable, Sendable, Equatable, Hashable {
    /// 0-based.
    public var index: Int
    public var width: Int
    public var height: Int
    /// The rendered picture of the slide (nil: not rendered yet).
    public var imageAssetId: EntityID?
    /// A reel's video (nil for pictures).
    public var videoAssetId: EntityID?

    public init(index: Int, width: Int, height: Int, imageAssetId: EntityID?, videoAssetId: EntityID? = nil) {
        self.index = index
        self.width = width
        self.height = height
        self.imageAssetId = imageAssetId
        self.videoAssetId = videoAssetId
    }

    /// Width ÷ height (4:5 when unknown).
    public var aspect: Double {
        width > 0 && height > 0 ? Double(width) / Double(height) : 0.8
    }
}

/// `ClientSchedule`.
public struct ClientSchedule: Codable, Sendable, Equatable, Hashable {
    public enum Status: String, OpenEnum {
        case scheduled, published
        case unknown
    }

    public var platform: Platform
    public var scheduledAt: Date
    public var status: Status
    public var publishedAt: Date?
    /// The published post's address on the platform.
    public var permalink: String?

    public init(platform: Platform, scheduledAt: Date, status: Status, publishedAt: Date? = nil, permalink: String? = nil) {
        self.platform = platform
        self.scheduledAt = scheduledAt
        self.status = status
        self.publishedAt = publishedAt
        self.permalink = permalink
    }
}

/// `ClientContentSummary`: a post in lists and grids.
public struct ClientContentSummary: Codable, Sendable, Equatable, Identifiable, Hashable {
    public var id: EntityID
    public var brandId: EntityID
    public var type: ContentType
    /// The title the owner gave the customer (never the internal title).
    public var title: String?
    public var caption: String
    public var state: ClientContentState
    public var mode: ClientShareMode
    /// The version number that was sent.
    public var version: Int
    /// Its hash: sent back with `approve`.
    public var contentHash: String
    public var slideCount: Int
    /// First slide's picture (a reel's cover).
    public var coverAssetId: EntityID?
    public var sharedAt: Date
    public var decidedAt: Date?
    /// Who decided: the customer, or the agency (a verbal approval: "Onaylandı (sözlü)", never
    /// shown as the customer's own). nil: no decision, or an older server.
    public var decisionSource: ClientDecisionSource?
    public var scheduledAt: Date?
    public var publishedAt: Date?

    public init(
        id: EntityID, brandId: EntityID, type: ContentType, title: String?, caption: String, state: ClientContentState,
        mode: ClientShareMode, version: Int, contentHash: String, slideCount: Int, coverAssetId: EntityID?, sharedAt: Date,
        decidedAt: Date? = nil, scheduledAt: Date? = nil, publishedAt: Date? = nil, decisionSource: ClientDecisionSource? = nil
    ) {
        self.decisionSource = decisionSource
        self.id = id
        self.brandId = brandId
        self.type = type
        self.title = title
        self.caption = caption
        self.state = state
        self.mode = mode
        self.version = version
        self.contentHash = contentHash
        self.slideCount = slideCount
        self.coverAssetId = coverAssetId
        self.sharedAt = sharedAt
        self.decidedAt = decidedAt
        self.scheduledAt = scheduledAt
        self.publishedAt = publishedAt
    }

    /// The state's words; an approval the agency recorded verbally says so ("Onaylandı (sözlü)").
    public var stateLabel: String { ClientApprovals.stateLabel(state, decisionSource: decisionSource) }

    /// The approval was recorded by the agency (verbal), not given by the customer in the app.
    public var isVerbalApproval: Bool { state == .approved && decisionSource == .agency }

    /// The customer may approve or ask for changes (sent for approval, not yet on its way out).
    public var isDecidable: Bool {
        mode == .approval && state != .scheduled && state != .published && state != .unknown
    }

    /// The title, or the caption's first line, or a word for the post's kind.
    public var displayTitle: String {
        if let title = title?.trimmingCharacters(in: .whitespacesAndNewlines), !title.isEmpty { return title }
        let first = caption.split(whereSeparator: \.isNewline).first.map(String.init)?.trimmingCharacters(in: .whitespaces) ?? ""
        if !first.isEmpty { return first.count > 60 ? String(first.prefix(59)) + "…" : first }
        return ClientContentSummary.kindLabel(type)
    }

    public static func kindLabel(_ type: ContentType) -> String {
        switch type {
        case .post: "Gönderi"
        case .carousel: "Kaydırmalı gönderi"
        case .story: "Hikâye"
        case .reel: "Reels"
        case .unknown: "Post"
        }
    }
}

/// `ClientContent`: the post with its slides and publish times.
public struct ClientContent: Codable, Sendable, Equatable, Identifiable, Hashable {
    public var id: EntityID
    public var brandId: EntityID
    public var type: ContentType
    public var title: String?
    public var caption: String
    public var state: ClientContentState
    public var mode: ClientShareMode
    public var version: Int
    public var contentHash: String
    public var slideCount: Int
    public var coverAssetId: EntityID?
    public var sharedAt: Date
    public var decidedAt: Date?
    public var decisionSource: ClientDecisionSource?
    public var scheduledAt: Date?
    public var publishedAt: Date?
    /// The owner's note when sending.
    public var message: String?
    public var slides: [ClientSlide]
    public var schedules: [ClientSchedule]

    public init(summary: ClientContentSummary, message: String? = nil, slides: [ClientSlide], schedules: [ClientSchedule] = []) {
        id = summary.id
        brandId = summary.brandId
        type = summary.type
        title = summary.title
        caption = summary.caption
        state = summary.state
        mode = summary.mode
        version = summary.version
        contentHash = summary.contentHash
        slideCount = summary.slideCount
        coverAssetId = summary.coverAssetId
        sharedAt = summary.sharedAt
        decidedAt = summary.decidedAt
        decisionSource = summary.decisionSource
        scheduledAt = summary.scheduledAt
        publishedAt = summary.publishedAt
        self.message = message
        self.slides = slides
        self.schedules = schedules
    }

    /// The list row of this post (an action's answer updates the lists without a reload).
    public var summary: ClientContentSummary {
        ClientContentSummary(
            id: id, brandId: brandId, type: type, title: title, caption: caption, state: state, mode: mode, version: version,
            contentHash: contentHash, slideCount: slideCount, coverAssetId: coverAssetId, sharedAt: sharedAt,
            decidedAt: decidedAt, scheduledAt: scheduledAt, publishedAt: publishedAt, decisionSource: decisionSource)
    }
}

/// `ClientFeedback`: one note in a post's thread (the customer's or the agency's).
public struct ClientFeedback: Codable, Sendable, Equatable, Identifiable, Hashable {
    public struct Author: Codable, Sendable, Equatable, Hashable {
        public var kind: ClientFeedbackAuthor
        public var name: String

        public init(kind: ClientFeedbackAuthor, name: String) {
            self.kind = kind
            self.name = name
        }
    }

    public var id: EntityID
    public var contentId: EntityID
    /// The version the note was written on (nil: unknown / deleted).
    public var version: Int?
    public var author: Author
    public var kind: ClientFeedbackKind
    public var body: String
    public var slideIndex: Int?
    public var x: Double?
    public var y: Double?
    /// Written by the account asking.
    public var mine: Bool
    public var createdAt: Date

    public init(
        id: EntityID, contentId: EntityID, version: Int?, author: Author, kind: ClientFeedbackKind, body: String,
        slideIndex: Int? = nil, x: Double? = nil, y: Double? = nil, mine: Bool, createdAt: Date
    ) {
        self.id = id
        self.contentId = contentId
        self.version = version
        self.author = author
        self.kind = kind
        self.body = body
        self.slideIndex = slideIndex
        self.x = x
        self.y = y
        self.mine = mine
        self.createdAt = createdAt
    }

    /// The note's kind in words: an approval written by the agency is a verbal approval it
    /// recorded ("Ajans, sözlü onayı kaydetti"), never the customer's own; nil for a plain note.
    public var kindText: String? {
        switch kind {
        case .approved: author.kind == .agency ? "Ajans, sözlü onayı kaydetti" : "Onayladı"
        case .changesRequested: "Revize istedi"
        default: nil
        }
    }

    /// A note pinned on a point of a slide.
    public var pin: ClientPin? {
        guard let slideIndex, let x, let y else { return nil }
        return ClientPin(slideIndex: slideIndex, x: x, y: y)
    }
}

/// `ClientFeedbackList`.
public struct ClientFeedbackList: Codable, Sendable, Equatable {
    public var items: [ClientFeedback]
}

/// A point on a slide (`x`, `y`: fractions 0–1 of the slide).
public struct ClientPin: Codable, Sendable, Equatable, Hashable {
    public var slideIndex: Int
    public var x: Double
    public var y: Double

    public init(slideIndex: Int, x: Double, y: Double) {
        self.slideIndex = max(0, slideIndex)
        self.x = min(max(x, 0), 1)
        self.y = min(max(y, 0), 1)
    }
}

/// `ClientFeedbackCreate`: `request-changes` and `comments`. x and y go together, with slideIndex.
public struct ClientFeedbackCreate: Codable, Sendable, Equatable {
    public var body: String
    public var slideIndex: Int?
    public var x: Double?
    public var y: Double?

    public init(body: String, slideIndex: Int? = nil, pin: ClientPin? = nil) {
        self.body = body
        if let pin {
            self.slideIndex = pin.slideIndex
            self.x = pin.x
            self.y = pin.y
        } else {
            self.slideIndex = slideIndex
        }
    }
}

/// `ClientApprove`.
public struct ClientApprove: Codable, Sendable, Equatable {
    public var contentHash: String
    public var comment: String?

    public init(contentHash: String, comment: String? = nil) {
        self.contentHash = contentHash
        let trimmed = comment?.trimmingCharacters(in: .whitespacesAndNewlines)
        self.comment = (trimmed?.isEmpty ?? true) ? nil : trimmed
    }
}

/// `ClientCalendarItem`.
public struct ClientCalendarItem: Codable, Sendable, Equatable, Hashable {
    public var contentId: EntityID
    public var brandId: EntityID
    public var type: ContentType
    public var title: String?
    public var platform: Platform
    public var scheduledAt: Date
    public var status: ClientSchedule.Status
    public var coverAssetId: EntityID?

    public init(
        contentId: EntityID, brandId: EntityID, type: ContentType, title: String?, platform: Platform, scheduledAt: Date,
        status: ClientSchedule.Status, coverAssetId: EntityID?
    ) {
        self.contentId = contentId
        self.brandId = brandId
        self.type = type
        self.title = title
        self.platform = platform
        self.scheduledAt = scheduledAt
        self.status = status
        self.coverAssetId = coverAssetId
    }
}

/// `ClientCalendar`.
public struct ClientCalendar: Codable, Sendable, Equatable {
    public var from: Date
    public var to: Date
    public var items: [ClientCalendarItem]

    public init(from: Date, to: Date, items: [ClientCalendarItem]) {
        self.from = from
        self.to = to
        self.items = items
    }

    /// `CLIENT_CALENDAR_MAX_DAYS`.
    public static let maxDays = 120
}

/// `ClientMetrics`: sums (nil: no post reported that number).
public struct ClientMetrics: Codable, Sendable, Equatable, Hashable {
    public var reach: Double?
    public var views: Double?
    public var likes: Double?
    public var comments: Double?
    public var saves: Double?
    public var shares: Double?

    public init(reach: Double? = nil, views: Double? = nil, likes: Double? = nil, comments: Double? = nil, saves: Double? = nil, shares: Double? = nil) {
        self.reach = reach
        self.views = views
        self.likes = likes
        self.comments = comments
        self.saves = saves
        self.shares = shares
    }

    /// Likes + comments + saves + shares (nil when none is known).
    public var interactions: Double? {
        let parts = [likes, comments, saves, shares].compactMap { $0 }
        return parts.isEmpty ? nil : parts.reduce(0, +)
    }
}

/// `ClientPerformance`.
public struct ClientPerformance: Codable, Sendable, Equatable {
    public struct TopPost: Codable, Sendable, Equatable, Hashable {
        public var contentId: EntityID
        public var type: ContentType
        public var title: String?
        public var platform: Platform
        public var publishedAt: Date?
        public var permalink: String?
        public var coverAssetId: EntityID?
        public var metrics: ClientMetrics

        public init(
            contentId: EntityID, type: ContentType, title: String?, platform: Platform, publishedAt: Date?, permalink: String?,
            coverAssetId: EntityID?, metrics: ClientMetrics
        ) {
            self.contentId = contentId
            self.type = type
            self.title = title
            self.platform = platform
            self.publishedAt = publishedAt
            self.permalink = permalink
            self.coverAssetId = coverAssetId
            self.metrics = metrics
        }
    }

    public var from: Date
    public var to: Date
    /// Published posts in the window.
    public var posts: Int
    public var totals: ClientMetrics
    /// Best posts by interactions (only posts sent to the customer).
    public var top: [TopPost]

    public init(from: Date, to: Date, posts: Int, totals: ClientMetrics, top: [TopPost]) {
        self.from = from
        self.to = to
        self.posts = posts
        self.totals = totals
        self.top = top
    }

    /// `ClientPerformanceQuery.days` bounds.
    public static let dayRange = 7...365
}

/// `ClientUpload`: a file a customer of the brand sent the agency.
public struct ClientUpload: Codable, Sendable, Equatable, Identifiable, Hashable {
    public enum Kind: String, OpenEnum {
        case image, video, audio, document
        case unknown
    }

    /// The asset id (`GET /api/client/media/{id}`).
    public var id: EntityID
    public var brandId: EntityID
    public var kind: Kind
    public var mimeType: String
    public var bytes: Int
    public var originalFilename: String?
    public var note: String
    /// Uploaded by the account asking.
    public var mine: Bool
    public var createdAt: Date

    public init(
        id: EntityID, brandId: EntityID, kind: Kind, mimeType: String, bytes: Int, originalFilename: String?, note: String,
        mine: Bool, createdAt: Date
    ) {
        self.id = id
        self.brandId = brandId
        self.kind = kind
        self.mimeType = mimeType
        self.bytes = bytes
        self.originalFilename = originalFilename
        self.note = note
        self.mine = mine
        self.createdAt = createdAt
    }

    /// `CLIENT_UPLOAD_NOTE_MAX`.
    public static let noteMax = 1_000
}

/// The customer's "Onay bekleyenler" (2026-11-29, the same rules as the Mac): only posts sent
/// for approval that wait for the decision; the ones sent back for changes are a section of
/// their own; posts sent for information or shown automatically never land there.
public enum ClientApprovals {
    public static func awaiting(_ items: [ClientContentSummary]) -> [ClientContentSummary] {
        items.filter { $0.state == .awaitingApproval && $0.mode == .approval }
    }

    public static func changesRequested(_ items: [ClientContentSummary]) -> [ClientContentSummary] {
        items.filter { $0.state == .changesRequested && $0.mode == .approval }
    }

    /// "Onaylandı (sözlü)" for an approval the agency recorded, else the state's label.
    public static func stateLabel(_ state: ClientContentState, decisionSource: ClientDecisionSource?) -> String {
        state == .approved && decisionSource == .agency ? "Onaylandı (sözlü)" : state.label
    }
}

/// Limits from client-portal.ts.
public enum ClientRules {
    /// `CLIENT_FEEDBACK_MAX`.
    public static let feedbackMax = 2_000
    /// `SLIDE_LIMITS.carousel.max` (pins name a slide below it).
    public static let slideMax = 20
}

// MARK: - Invites (auth.ts)

/// `InviteInspection`: `POST /api/auth/invites/inspect`.
public struct InviteInspection: Codable, Sendable, Equatable {
    public var valid: Bool
    public var name: String?
    /// Masked ("d***@example.com").
    public var email: String?
    public var expiresAt: Date?

    public init(valid: Bool, name: String? = nil, email: String? = nil, expiresAt: Date? = nil) {
        self.valid = valid
        self.name = name
        self.email = email
        self.expiresAt = expiresAt
    }
}

/// `InviteAcceptRequest`.
public struct InviteAcceptRequest: Codable, Sendable, Equatable {
    public var token: String
    public var password: String
    public var deviceName: String
    public var platform: SessionPlatform

    public init(token: String, password: String, deviceName: String, platform: SessionPlatform = .ios) {
        self.token = token
        self.password = password
        self.deviceName = deviceName
        self.platform = platform
    }
}

/// Invite codes (`sui_` + 43 base64url characters), pasted as they are or inside a link.
public enum ClientInvite {
    public static let prefix = "sui_"
    static let bodyLength = 43

    /// The invite token in `text`: the bare code, or a link / message that contains it
    /// (`studio://invite?token=sui_…`, `https://…/davet#sui_…`). nil when there is none.
    public static func token(from text: String) -> String? {
        let allowed = CharacterSet(charactersIn: "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789_-")
        var search = text.startIndex
        while let range = text.range(of: prefix, range: search..<text.endIndex) {
            var end = range.upperBound
            var count = 0
            while end < text.endIndex, count < bodyLength,
                  let scalar = text[end].unicodeScalars.first, text[end].unicodeScalars.count == 1, allowed.contains(scalar) {
                end = text.index(after: end)
                count += 1
            }
            let followedByMore = end < text.endIndex && text[end].unicodeScalars.first.map { allowed.contains($0) } == true
            if count == bodyLength, !followedByMore { return String(text[range.lowerBound..<end]) }
            search = range.upperBound
        }
        return nil
    }
}

/// `AccountDeleteRequest`.
public struct AccountDeleteRequest: Codable, Sendable, Equatable {
    public var password: String

    public init(password: String) {
        self.password = password
    }
}
