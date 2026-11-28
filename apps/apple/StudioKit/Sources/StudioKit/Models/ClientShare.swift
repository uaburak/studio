import Foundation

// content.ts (`ContentClientShare`) and client-portal.ts, owner side: what a post's customers
// were sent and what they decided, from the agency's point of view (2026-11-29, "Müşteriye
// gönder"). The customer's approval is never required to schedule or publish: these only record
// it (customers approve by phone too: "Sözlü onay kaydet").
//
//   Content.clientShare (the post list, no request per card)
//   POST   /api/contents/{id}/client-share                  { mode, title?, message? }
//   GET    /api/contents/{id}/client-share                  (404: never sent)
//   DELETE /api/contents/{id}/client-share
//   POST   /api/contents/{id}/client-share/verbal-approval  { note? }
//   POST   /api/contents/{id}/client-feedback               { body } (the agency's reply)
//   GET    /api/client-feedback?contentId&limit&cursor

/// `ClientShareState`: the customer's decision on the version they were sent.
public enum ClientShareState: String, OpenEnum {
    case pending, approved
    case changesRequested = "changes_requested"
    case unknown
}

/// `ClientDecisionSource`: who recorded the decision: the customer in their app, or the agency
/// (a verbal approval: "Müşteri onayladı (sözlü)", never shown as the customer's own).
public enum ClientDecisionSource: String, OpenEnum {
    case client, agency
    case unknown
}

/// `ContentClientShare`: the post's customer share as the owner's lists carry it. Every field is
/// read tolerantly (an older or newer server never makes the whole post list fail): a missing
/// flag takes the harmless default.
public struct ContentClientShare: Codable, Sendable, Hashable {
    public var mode: ClientShareMode
    public var state: ClientShareState
    /// The post has a newer version than the one sent ("Yeni sürüm müşteriye gitmedi").
    public var stale: Bool
    public var sharedAt: Date?
    public var decidedAt: Date?
    public var decisionSource: ClientDecisionSource?
    /// Shown to the customers automatically (the agency settled the post; nobody sent it).
    public var automatic: Bool
    /// false: only a verbal approval was recorded on a post never sent (the customers do not see it).
    public var visible: Bool
    /// Customer notes after the agency's last note on the post.
    public var unansweredNotes: Int

    public init(
        mode: ClientShareMode, state: ClientShareState, stale: Bool = false, sharedAt: Date? = nil, decidedAt: Date? = nil,
        decisionSource: ClientDecisionSource? = nil, automatic: Bool = false, visible: Bool = true, unansweredNotes: Int = 0
    ) {
        self.mode = mode
        self.state = state
        self.stale = stale
        self.sharedAt = sharedAt
        self.decidedAt = decidedAt
        self.decisionSource = decisionSource
        self.automatic = automatic
        self.visible = visible
        self.unansweredNotes = max(0, unansweredNotes)
    }

    private enum CodingKeys: String, CodingKey {
        case mode, state, stale, sharedAt, decidedAt, decisionSource, automatic, visible, unansweredNotes
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        mode = (try? c.decodeIfPresent(ClientShareMode.self, forKey: .mode)) ?? .unknown
        state = (try? c.decodeIfPresent(ClientShareState.self, forKey: .state)) ?? .unknown
        stale = (try? c.decodeIfPresent(Bool.self, forKey: .stale)) ?? false
        sharedAt = (try? c.decodeIfPresent(Date.self, forKey: .sharedAt)) ?? nil
        decidedAt = (try? c.decodeIfPresent(Date.self, forKey: .decidedAt)) ?? nil
        decisionSource = (try? c.decodeIfPresent(ClientDecisionSource.self, forKey: .decisionSource)) ?? nil
        automatic = (try? c.decodeIfPresent(Bool.self, forKey: .automatic)) ?? false
        visible = (try? c.decodeIfPresent(Bool.self, forKey: .visible)) ?? true
        unansweredNotes = max(0, (try? c.decodeIfPresent(Int.self, forKey: .unansweredNotes)) ?? 0)
    }

    public func encode(to encoder: any Encoder) throws {
        var c = encoder.container(keyedBy: CodingKeys.self)
        try c.encode(mode, forKey: .mode)
        try c.encode(state, forKey: .state)
        try c.encode(stale, forKey: .stale)
        try c.encodeIfPresent(sharedAt, forKey: .sharedAt)
        try c.encodeIfPresent(decidedAt, forKey: .decidedAt)
        try c.encodeIfPresent(decisionSource, forKey: .decisionSource)
        try c.encode(automatic, forKey: .automatic)
        try c.encode(visible, forKey: .visible)
        try c.encode(unansweredNotes, forKey: .unansweredNotes)
    }

    /// The list summary of a share the phone just wrote (send, verbal approval): the card
    /// changes at once, before the list is read again. The note count stays what it was.
    public init(status: ClientShareStatus, unansweredNotes: Int = 0) {
        self.init(
            mode: status.mode, state: status.state, stale: status.stale, sharedAt: status.sharedAt, decidedAt: status.decidedAt,
            decisionSource: status.decisionSource, automatic: false, visible: status.visible, unansweredNotes: unansweredNotes)
    }
}

/// `ClientShareStatus`: what the customers were sent and what they decided (the owner's routes).
public struct ClientShareStatus: Codable, Sendable, Hashable {
    public var contentId: EntityID
    public var brandId: EntityID
    public var versionId: EntityID
    public var version: Int
    public var contentHash: String
    public var mode: ClientShareMode
    public var state: ClientShareState
    /// The title the customer sees (never the internal title).
    public var title: String?
    public var message: String?
    public var sharedAt: Date
    public var sharedBy: String?
    public var decidedAt: Date?
    public var decidedBy: String?
    public var stale: Bool
    /// `agency`: a verbal approval; `client`: the customer decided (nil from older servers).
    public var decisionSource: ClientDecisionSource?
    /// The agency's note with a verbal approval ("telefonda onayladı").
    public var decisionNote: String?
    /// false: a verbal approval on a post never sent (true from older servers).
    public var visible: Bool

    public init(
        contentId: EntityID, brandId: EntityID, versionId: EntityID, version: Int, contentHash: String, mode: ClientShareMode,
        state: ClientShareState, title: String? = nil, message: String? = nil, sharedAt: Date, sharedBy: String? = nil,
        decidedAt: Date? = nil, decidedBy: String? = nil, stale: Bool = false, decisionSource: ClientDecisionSource? = nil,
        decisionNote: String? = nil, visible: Bool = true
    ) {
        self.contentId = contentId
        self.brandId = brandId
        self.versionId = versionId
        self.version = version
        self.contentHash = contentHash
        self.mode = mode
        self.state = state
        self.title = title
        self.message = message
        self.sharedAt = sharedAt
        self.sharedBy = sharedBy
        self.decidedAt = decidedAt
        self.decidedBy = decidedBy
        self.stale = stale
        self.decisionSource = decisionSource
        self.decisionNote = decisionNote
        self.visible = visible
    }

    private enum CodingKeys: String, CodingKey {
        case contentId, brandId, versionId, version, contentHash, mode, state, title, message, sharedAt, sharedBy
        case decidedAt, decidedBy, stale, decisionSource, decisionNote, visible
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        contentId = try c.decode(EntityID.self, forKey: .contentId)
        brandId = try c.decode(EntityID.self, forKey: .brandId)
        versionId = (try? c.decodeIfPresent(EntityID.self, forKey: .versionId)) ?? ""
        version = (try? c.decodeIfPresent(Int.self, forKey: .version)) ?? 1
        contentHash = (try? c.decodeIfPresent(String.self, forKey: .contentHash)) ?? ""
        mode = (try? c.decodeIfPresent(ClientShareMode.self, forKey: .mode)) ?? .unknown
        state = (try? c.decodeIfPresent(ClientShareState.self, forKey: .state)) ?? .unknown
        title = (try? c.decodeIfPresent(String.self, forKey: .title)) ?? nil
        message = (try? c.decodeIfPresent(String.self, forKey: .message)) ?? nil
        sharedAt = (try? c.decodeIfPresent(Date.self, forKey: .sharedAt)) ?? .distantPast
        sharedBy = (try? c.decodeIfPresent(String.self, forKey: .sharedBy)) ?? nil
        decidedAt = (try? c.decodeIfPresent(Date.self, forKey: .decidedAt)) ?? nil
        decidedBy = (try? c.decodeIfPresent(String.self, forKey: .decidedBy)) ?? nil
        stale = (try? c.decodeIfPresent(Bool.self, forKey: .stale)) ?? false
        decisionSource = (try? c.decodeIfPresent(ClientDecisionSource.self, forKey: .decisionSource)) ?? nil
        decisionNote = (try? c.decodeIfPresent(String.self, forKey: .decisionNote)) ?? nil
        visible = (try? c.decodeIfPresent(Bool.self, forKey: .visible)) ?? true
    }
}

/// `ClientShareCreate`: `POST /api/contents/{id}/client-share`. An empty title is not sent (the
/// internal title never goes out).
public struct ClientShareCreate: Encodable, Sendable, Equatable {
    public var mode: ClientShareMode
    public var title: String?
    public var message: String?

    public init(mode: ClientShareMode, title: String? = nil, message: String? = nil) {
        self.mode = mode == .unknown ? .approval : mode
        let title = title?.trimmingCharacters(in: .whitespacesAndNewlines)
        self.title = (title?.isEmpty ?? true) ? nil : String(title!.prefix(ClientShareCreate.titleMax))
        let message = message?.trimmingCharacters(in: .whitespacesAndNewlines)
        self.message = (message?.isEmpty ?? true) ? nil : String(message!.prefix(ClientRules.feedbackMax))
    }

    /// The title's limit (`ClientShareCreate.title` max 200).
    public static let titleMax = 200
}

/// `ClientVerbalApproval`: `POST /api/contents/{id}/client-share/verbal-approval`.
public struct ClientVerbalApproval: Encodable, Sendable, Equatable {
    public var note: String?

    public init(note: String? = nil) {
        let trimmed = note?.trimmingCharacters(in: .whitespacesAndNewlines)
        self.note = (trimmed?.isEmpty ?? true) ? nil : String(trimmed!.prefix(ClientVerbalApproval.noteMax))
    }

    /// `CLIENT_VERBAL_NOTE_MAX`.
    public static let noteMax = 500
}
