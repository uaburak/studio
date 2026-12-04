import Foundation

// The owner's data lives on the Mac (Mac-first plan, 2026-12-04). When the phone is not talking
// to the Mac it shows none of it: no lists, no posts, no brands, nothing from the disk cache and
// nothing from the cloud's old copy. It says so calmly instead ("Mac'e bağlı değil"), with
// "Tekrar dene" and how to pair. On the cloud two surfaces stay: the publish calendar and one
// "Mac kapalı" chat, both read live.

/// What covers the owner's screens while the Mac is not connected (nil: the Mac is connected,
/// or the account is a customer's or an Admin's, which stay cloud only and unchanged).
public enum MacGate: Sendable, Equatable {
    /// Looking for the Mac (the app just opened, or "Tekrar dene"): nothing is shown meanwhile,
    /// not even what the disk kept from last time.
    case connecting
    /// The Mac is not connected. `cloud`: the account's two cloud surfaces are offered.
    /// `refused`: the Mac answered but no longer takes this phone's key.
    case offline(cloud: Bool, refused: Bool)

    /// - `isOwnerOnCloud`: the owner works through the cloud (`RoleSurface.isMacOff`).
    /// - `mode`, `phase`: the connection in use and what it is doing.
    /// - `macWasConnected`: the Mac answered since the last start over; a quiet new search (the
    ///   Mac moved to another address) then keeps the screens.
    /// - `retrying`: the search failed before and runs again by itself (the screen stays
    ///   "Mac'e bağlı değil" instead of flipping to "bağlanıyor" with every retry).
    public static func make(
        isOwnerOnCloud: Bool, mode: ConnectionMode, phase: MacLinkPhase, macWasConnected: Bool, retrying: Bool
    ) -> MacGate? {
        switch mode {
        case .cloud:
            return isOwnerOnCloud ? .offline(cloud: true, refused: false) : nil
        case .mac:
            switch phase {
            case .connected: return nil
            case .failed(.notRecognized): return .offline(cloud: false, refused: true)
            case .failed: return .offline(cloud: false, refused: false)
            case .idle, .searching:
                if macWasConnected { return nil }
                return retrying ? .offline(cloud: false, refused: false) : .connecting
            }
        }
    }

    /// The two cloud surfaces (Yayın takvimi, Bulut sohbeti) are offered.
    public var offersCloud: Bool {
        if case .offline(true, _) = self { return true }
        return false
    }

    public var isConnecting: Bool { self == .connecting }

    /// A short key for "the screens must be rebuilt" (the cloud surfaces come or go).
    public var screenKey: String {
        switch self {
        case .connecting, .offline(false, _): "gate-mac"
        case .offline(true, _): "gate-cloud"
        }
    }

    public var title: String {
        switch self {
        case .connecting: "Mac'e bağlanıyor…"
        case .offline: "Mac'e bağlı değil"
        }
    }

    public var message: String {
        switch self {
        case .connecting:
            "Aynı Wi-Fi'de birkaç saniye, uzaktan biraz daha sürebilir."
        case .offline(_, true):
            "Mac bu iPhone'u artık tanımıyor. Telefonu yeniden eşle."
        case .offline(true, false):
            "Studio'nun verisi Mac'te. Mac kapalı ya da bu iPhone ona ulaşamıyor. Bu sırada yayın takvimini ve bulut sohbetini kullanabilirsin."
        case .offline(false, false):
            "Studio'nun verisi Mac'te. Mac uykuda, Studio kapalı ya da iPhone başka bir ağda olabilir."
        }
    }

    /// How to pair (or let the phone reach the Mac again).
    public static let pairingSteps = "Mac'te sağ paneldeki “Aynı Wi-Fi” ya da “Uzaktan erişim”i açıp “Telefon eşle” ile QR'ı okut."

    public static let retryTitle = "Tekrar dene"
    public static let pairTitle = "QR'ı okut"
    public static let scheduleTitle = "Yayın takvimi"
    public static let chatTitle = "Bulut sohbeti"
}

// MARK: - Bulut sohbeti

/// The one "Mac kapalı" chat on the cloud. The cloud's old conversation list is never shown;
/// this chat is found again by the id the phone kept (or its title), else made.
public enum MacOffConversation {
    public static let title = "Mac kapalı"

    /// Where the phone keeps the chat's id, per server and account.
    public static func defaultsKey(server: URL, userId: EntityID) -> String {
        "studio.ios.macOffConversation.\(CloudServer.display(server)).\(userId)"
    }

    /// The chat to open from the cloud's live list: the kept id, else the newest active chat
    /// with the title; nil: make one.
    public static func pick(from conversations: [Conversation], keptId: EntityID?) -> Conversation? {
        let active = conversations.filter { $0.status != .archived && !$0.isClientConversation }
        if let keptId, let kept = active.first(where: { $0.id == keptId }) { return kept }
        return active
            .filter { $0.title.trimmingCharacters(in: .whitespacesAndNewlines) == title }
            .max { $0.lastActivityAt < $1.lastActivityAt }
    }
}

// MARK: - Yayın takvimi

/// One row of the cloud's publish calendar: a post at one time, on every platform it goes to.
public struct CloudScheduleRow: Sendable, Equatable, Identifiable {
    /// The first schedule's id.
    public var id: EntityID
    /// Every schedule of the row (one per platform); a date change or a cancel goes to each.
    public var scheduleIds: [EntityID]
    public var contentId: EntityID
    public var title: String
    public var brandId: EntityID
    public var brandName: String
    public var platforms: [Platform]
    public var scheduledAt: Date

    public init(
        id: EntityID, scheduleIds: [EntityID], contentId: EntityID, title: String, brandId: EntityID, brandName: String,
        platforms: [Platform], scheduledAt: Date
    ) {
        self.id = id
        self.scheduleIds = scheduleIds
        self.contentId = contentId
        self.title = title
        self.brandId = brandId
        self.brandName = brandName
        self.platforms = platforms
        self.scheduledAt = scheduledAt
    }
}

public enum CloudScheduleList {
    /// Pending publishes from now on, one row per post and time, soonest first (pure; tested).
    public static func build(schedules: [Schedule], titles: [EntityID: String], brandNames: [EntityID: String], now: Date) -> [CloudScheduleRow] {
        var rows: [String: CloudScheduleRow] = [:]
        for schedule in schedules.sorted(by: { ($0.scheduledAt, $0.id) < ($1.scheduledAt, $1.id) })
        where schedule.status == .pending && schedule.cancelledAt == nil && schedule.scheduledAt >= now.addingTimeInterval(-60) {
            let key = "\(schedule.contentId)|\(Int(schedule.scheduledAt.timeIntervalSince1970))"
            if var row = rows[key] {
                row.scheduleIds.append(schedule.id)
                if !row.platforms.contains(schedule.platform) { row.platforms.append(schedule.platform) }
                rows[key] = row
                continue
            }
            let title = titles[schedule.contentId]?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
            rows[key] = CloudScheduleRow(
                id: schedule.id, scheduleIds: [schedule.id], contentId: schedule.contentId,
                title: title.isEmpty ? "Adsız post" : title, brandId: schedule.brandId,
                brandName: brandNames[schedule.brandId] ?? "Marka", platforms: [schedule.platform], scheduledAt: schedule.scheduledAt)
        }
        return rows.values.sorted { ($0.scheduledAt, $0.id) < ($1.scheduledAt, $1.id) }
    }

    /// Read the cloud's calendar live through `service` (no disk copy is made or read): its
    /// brands, their pending schedules, and the titles of the posts they publish.
    public static func load(from service: any StudioDataService, now: Date = Date()) async throws -> [CloudScheduleRow] {
        let brands = try await service.brands()
        var schedules: [Schedule] = []
        try await withThrowingTaskGroup(of: [Schedule].self) { group in
            for brand in brands { group.addTask { try await service.schedules(brandId: brand.id) } }
            for try await list in group { schedules += list }
        }
        let upcoming = schedules.filter { $0.status == .pending && $0.scheduledAt >= now.addingTimeInterval(-60) }
        var titles: [EntityID: String] = [:]
        await withTaskGroup(of: (EntityID, String?).self) { group in
            for id in Set(upcoming.map(\.contentId)) {
                group.addTask { (id, try? await service.content(id).title) }
            }
            for await (id, title) in group { if let title { titles[id] = title } }
        }
        let names = Dictionary(brands.map { ($0.id, $0.name) }, uniquingKeysWith: { first, _ in first })
        return build(schedules: upcoming, titles: titles, brandNames: names, now: now)
    }

    /// A new publish time must be in the future (a minute ahead at least).
    public static func isValidNewDate(_ date: Date, now: Date = Date()) -> Bool {
        date > now.addingTimeInterval(60)
    }
}
