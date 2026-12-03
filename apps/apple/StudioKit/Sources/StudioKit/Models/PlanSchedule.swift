import Foundation

// plan-schedule.ts: "Onaylananları plana göre zamanla". `POST /api/plans/{id}/schedule` puts the
// APPROVED posts of an accepted plan on the plan's dates at the brand's best times; `dryRun` is
// the preflight (nothing written). Unapproved posts are never scheduled: they are counted.
// The owner, and an Admin on its own brands; customers never.

/// `PlanScheduleInput`.
public struct PlanScheduleInput: Encodable, Sendable, Hashable {
    /// Accounts to publish on (nil: every connected account of the plan's brand).
    public var socialAccountIds: [EntityID]?
    /// Only these items (nil: every accepted item).
    public var itemIds: [EntityID]?
    public var dryRun: Bool
    /// Minutes between two posts of the same day (nil: the server's 120).
    public var gapMinutes: Int?

    public init(socialAccountIds: [EntityID]? = nil, itemIds: [EntityID]? = nil, dryRun: Bool = false, gapMinutes: Int? = nil) {
        self.socialAccountIds = socialAccountIds
        self.itemIds = itemIds
        self.dryRun = dryRun
        self.gapMinutes = gapMinutes
    }
}

/// Why an item of the plan is not scheduled (`PlanScheduleSkipReason`).
public enum PlanScheduleSkipReason: String, OpenEnum {
    case notApproved = "not_approved"
    case noContent = "no_content"
    case noDate = "no_date"
    case past, published
    case alreadyScheduled = "already_scheduled"
    case noAccount = "no_account"
    case noTime = "no_time"
    case unknown

    /// `PLAN_SCHEDULE_SKIP_TEXT`.
    public var label: String {
        switch self {
        case .notApproved: "Onaylanmamış"
        case .noContent: "Postu yok"
        case .noDate: "Tarihi yok"
        case .past: "Tarihi geçmiş"
        case .published: "Yayınlandı ya da yayınlanıyor"
        case .alreadyScheduled: "Zaten zamanlanmış"
        case .noAccount: "Platformunda seçili hesap yok"
        case .noTime: "O gün dolu"
        case .unknown: "Atlandı"
        }
    }
}

/// One account of one item (`PlanScheduleTarget`).
public struct PlanScheduleTarget: Codable, Sendable, Hashable {
    /// `ready` (dry run), `scheduled` (created now), `already` (a pending schedule exists),
    /// `blocked` (a check said no), `failed` (writing it failed).
    public enum Status: String, OpenEnum {
        case ready, scheduled, already, blocked, failed
        case unknown

        public var isProblem: Bool { self == .blocked || self == .failed }
    }

    public var socialAccountId: EntityID
    public var platform: Platform
    public var handle: String
    public var status: Status
    public var scheduleId: EntityID?
    /// Turkish, from the checks.
    public var errors: [String]

    public init(socialAccountId: EntityID, platform: Platform, handle: String, status: Status, scheduleId: EntityID? = nil, errors: [String] = []) {
        self.socialAccountId = socialAccountId
        self.platform = platform
        self.handle = handle
        self.status = status
        self.scheduleId = scheduleId
        self.errors = errors
    }

    enum CodingKeys: String, CodingKey { case socialAccountId, platform, handle, status, scheduleId, errors }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        socialAccountId = try c.decode(EntityID.self, forKey: .socialAccountId)
        platform = try c.decode(Platform.self, forKey: .platform)
        handle = try c.decodeIfPresent(String.self, forKey: .handle) ?? ""
        status = try c.decode(Status.self, forKey: .status)
        scheduleId = try c.decodeIfPresent(EntityID.self, forKey: .scheduleId)
        errors = try c.decodeIfPresent([String].self, forKey: .errors) ?? []
    }
}

/// One item of the plan (`PlanScheduleEntry`).
public struct PlanScheduleEntry: Codable, Sendable, Hashable, Identifiable {
    public var itemId: EntityID
    public var contentId: EntityID?
    public var title: String
    public var date: CalendarDay?
    /// The publish time chosen; nil when the item is skipped.
    public var scheduledAt: Date?
    public var targets: [PlanScheduleTarget]
    public var skipped: PlanScheduleSkipReason?
    /// Turkish note (the skip reason, or the first check that failed).
    public var note: String?

    public var id: EntityID { itemId }

    public init(
        itemId: EntityID, contentId: EntityID? = nil, title: String, date: CalendarDay? = nil, scheduledAt: Date? = nil,
        targets: [PlanScheduleTarget] = [], skipped: PlanScheduleSkipReason? = nil, note: String? = nil
    ) {
        self.itemId = itemId
        self.contentId = contentId
        self.title = title
        self.date = date
        self.scheduledAt = scheduledAt
        self.targets = targets
        self.skipped = skipped
        self.note = note
    }

    enum CodingKeys: String, CodingKey { case itemId, contentId, title, date, scheduledAt, targets, skipped, note }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        itemId = try c.decode(EntityID.self, forKey: .itemId)
        contentId = try c.decodeIfPresent(EntityID.self, forKey: .contentId)
        title = try c.decodeIfPresent(String.self, forKey: .title) ?? ""
        date = try c.decodeIfPresent(CalendarDay.self, forKey: .date)
        scheduledAt = try c.decodeIfPresent(Date.self, forKey: .scheduledAt)
        targets = try c.decodeIfPresent([PlanScheduleTarget].self, forKey: .targets) ?? []
        skipped = try c.decodeIfPresent(PlanScheduleSkipReason.self, forKey: .skipped)
        note = try c.decodeIfPresent(String.self, forKey: .note)
    }

    /// A post that goes but has an account a check refused (or that failed to write).
    public var problem: String? {
        guard skipped == nil else { return nil }
        if let note, !note.isEmpty, targets.contains(where: \.status.isProblem) { return note }
        return targets.first(where: \.status.isProblem).flatMap { target in
            target.errors.first.map { "\(target.platform.displayName): \($0)" }
        }
    }
}

/// `PlanScheduleResult`: the preflight (dry run) or what was scheduled.
public struct PlanScheduleResult: Codable, Sendable, Hashable {
    /// Where the times come from: the brand's own best times or the general ones.
    public enum Basis: String, OpenEnum {
        case own, general
        case unknown
    }

    public struct Counts: Codable, Sendable, Hashable {
        /// Posts that go (dry run) / went out on at least one account.
        public var posts: Int
        /// Schedules ready (dry run) / created.
        public var schedules: Int
        /// Items left out because their post is not approved.
        public var notApproved: Int
        /// Items left out for any other reason.
        public var skipped: Int
        /// Posts with an account a check refused or that failed to write.
        public var problems: Int

        public init(posts: Int = 0, schedules: Int = 0, notApproved: Int = 0, skipped: Int = 0, problems: Int = 0) {
            self.posts = posts
            self.schedules = schedules
            self.notApproved = notApproved
            self.skipped = skipped
            self.problems = problems
        }
    }

    public var planId: EntityID
    public var dryRun: Bool
    public var basis: Basis
    /// Turkish note of the best times ("Son 180 günün 24 postuna göre …").
    public var basisNote: String
    public var entries: [PlanScheduleEntry]
    public var counts: Counts
    /// Turkish one-liner ("5 post zamanlanacak (7 hesap). 2 onaylanmamış post atlandı.").
    public var summary: String

    public init(planId: EntityID, dryRun: Bool, basis: Basis = .general, basisNote: String = "", entries: [PlanScheduleEntry] = [], counts: Counts, summary: String? = nil) {
        self.planId = planId
        self.dryRun = dryRun
        self.basis = basis
        self.basisNote = basisNote
        self.entries = entries
        self.counts = counts
        self.summary = summary ?? Self.summary(counts, dryRun: dryRun)
    }

    enum CodingKeys: String, CodingKey { case planId, dryRun, basis, basisNote, entries, counts, summary }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        planId = try c.decode(EntityID.self, forKey: .planId)
        dryRun = try c.decodeIfPresent(Bool.self, forKey: .dryRun) ?? false
        basis = try c.decodeIfPresent(Basis.self, forKey: .basis) ?? .unknown
        basisNote = try c.decodeIfPresent(String.self, forKey: .basisNote) ?? ""
        entries = try c.decodeIfPresent([PlanScheduleEntry].self, forKey: .entries) ?? []
        counts = try c.decode(Counts.self, forKey: .counts)
        let text = try c.decodeIfPresent(String.self, forKey: .summary) ?? ""
        summary = text.isEmpty ? Self.summary(counts, dryRun: dryRun) : text
    }

    /// `planScheduleSummary` (the server sends its own; this is for sample data).
    public static func summary(_ counts: Counts, dryRun: Bool) -> String {
        var parts: [String] = []
        if counts.posts == 0 {
            parts.append(dryRun ? "Zamanlanacak post yok." : "Hiçbir post zamanlanmadı.")
        } else {
            let accounts = counts.schedules != counts.posts ? " (\(counts.schedules) hesap)" : ""
            parts.append(dryRun ? "\(counts.posts) post zamanlanacak\(accounts)." : "\(counts.posts) post zamanlandı\(accounts).")
        }
        if counts.notApproved > 0 { parts.append("\(counts.notApproved) onaylanmamış post atlandı.") }
        if counts.skipped > 0 { parts.append("\(counts.skipped) post başka nedenle atlandı.") }
        if counts.problems > 0 { parts.append("\(counts.problems) postun ön kontrolünde sorun var.") }
        return parts.joined(separator: " ")
    }
}
