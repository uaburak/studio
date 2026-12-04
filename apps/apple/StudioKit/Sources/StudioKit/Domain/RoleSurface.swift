import Foundation

/// Which interface the signed-in account gets (one app for everyone, 2026-11-27):
/// - `owner` ("Süper admin"): everything.
/// - `admin` ("Admin", stored `member`): the owner's surface for its brands only; no owner
///   settings, no new brands, no Admins, no social account OAuth (for now).
/// - `client` ("Müşteri"): the customer surface (`/api/client/*`).
public enum AppSurface: String, Sendable, Equatable {
    case owner, admin, client
}

/// A page the drawer lists.
public enum SurfaceSection: String, Sendable, CaseIterable {
    /// "Profil": the brand's posts as a profile grid (the same screen for every role).
    case profile
    case calendar
    case media
    case products
    case brands
    /// "Mac durumu" (workers, queue: the owner's infrastructure).
    case macStatus
    /// The customer's "Onay bekleyenler".
    case approvals
    /// The customer's "Sonuçlar".
    case results
    /// The customer's "Malzeme gönder".
    case uploads
    /// "Yayın takvimi": the cloud's scheduled publishes, read live (the owner, Mac kapalı).
    case cloudSchedule
    /// "Bulut sohbeti": the one "Mac kapalı" chat with the cloud's Gemini (the owner, Mac kapalı).
    case cloudChat
}

/// A row group of Ayarlar.
public enum SettingsArea: String, Sendable, CaseIterable {
    case account, macStatus, ai, usage, appearance, notifications, brands, socialAccounts, publishing
    case devices, advanced, tools, storage, about
}

/// What one account's interface shows, from `AuthMe.access` (the server enforces every rule on
/// its own; this decides what is offered).
public struct RoleSurface: Sendable, Equatable {
    public var access: AccessInfo
    /// The owner works through the cloud: the Mac did not answer, or the phone is not paired yet
    /// ("Mac kapalı"). Studio's data lives on the Mac; the cloud copy is not shown. Two cloud
    /// surfaces stay: the publish calendar (move a date, cancel) and one chat with the cloud's
    /// Gemini. Nothing is produced. Ignored for a customer and an Admin (cloud only, unchanged).
    public var macOff: Bool

    public init(access: AccessInfo, macOff: Bool = false) {
        self.access = access
        self.macOff = macOff
    }

    /// The same account on the "Mac kapalı" surface (or back).
    public func withMacOff(_ off: Bool) -> RoleSurface {
        RoleSurface(access: access, macOff: off)
    }

    /// The "Mac kapalı" surface is in force (the owner only; never a customer or an Admin).
    public var isMacOff: Bool { macOff && kind == .owner }

    /// The Mac pairing, sample data and every owner session.
    public static let owner = RoleSurface(access: .fallback(role: .owner))

    public var kind: AppSurface {
        if access.role == .client || (access.has(.client) && !access.has(.studio)) { return .client }
        if access.role == .owner || access.has(.ownerSettings) { return .owner }
        // A role a newer server added and this app does not know: the studio only when the server
        // says so (`studio`), else the most restricted surface (never the agency's screens).
        if access.role == .unknown && !access.has(.studio) { return .client }
        return .admin
    }

    public var isOwner: Bool { kind == .owner }
    public var isAdmin: Bool { kind == .admin }
    public var isClient: Bool { kind == .client }

    /// "Süper admin" / "Admin" / "Müşteri".
    public var roleLabel: String { access.roleLabel.isEmpty ? access.role.label : access.roleLabel }

    // MARK: Pages

    public var drawerSections: [SurfaceSection] {
        // Mac kapalı: the two cloud surfaces only (nothing of the Mac's data, not even a copy).
        if isMacOff { return [.cloudSchedule, .cloudChat] }
        switch kind {
        case .owner: return [.profile, .calendar, .media, .products, .brands, .macStatus]
        case .admin: return [.profile, .calendar, .media, .products, .brands]
        case .client: return [.profile, .approvals, .calendar, .results, .uploads]
        }
    }

    /// The agent chat (the owner's home screen) and production.
    public var hasAgentChat: Bool { kind != .client }

    /// The customer's restricted chat with the agency.
    public var hasClientChat: Bool { kind == .client }

    /// Ayarlar's row groups (`cloud`: the API in the cloud; the Mac's own server has devices,
    /// advanced settings and tools).
    public func settingsAreas(cloud: Bool) -> [SettingsArea] {
        if isMacOff { return [.account, .appearance, .notifications, .storage, .about] }
        switch kind {
        case .owner:
            var areas: [SettingsArea] = [.account, .macStatus, .ai, .usage, .appearance, .notifications, .brands, .socialAccounts, .publishing]
            if !cloud { areas += [.devices, .advanced, .tools] }
            return areas + [.storage, .about]
        case .admin:
            return [.account, .appearance, .notifications, .brands, .socialAccounts, .storage, .about]
        case .client:
            return [.account, .appearance, .storage, .about]
        }
    }

    // MARK: Production (Mac kapalı)

    /// Producing anything (a post, "Sohbette üret", "Yeniden üret", Reels, product images,
    /// "Onayla ve üret"): only with the Mac. The cloud chats, it does not produce.
    public var canProduce: Bool { kind != .client && !isMacOff }

    /// The text of a production button shown passive while the Mac is off.
    public static let productionWaitsNote = "Mac açılınca yapılacak"

    /// What a production button says instead (nil: it works).
    public var productionNote: String? { isMacOff ? Self.productionWaitsNote : nil }

    /// Moving a scheduled post's publish date (`APIClient.reschedule`): the owner and Admins, also
    /// with the Mac off (the cloud publishes scheduled posts).
    public var canReschedule: Bool { kind != .client }

    /// Cancelling a scheduled publish: the same.
    public var canCancelPublish: Bool { kind != .client }

    // MARK: Actions

    public var canCreateBrand: Bool { kind == .owner && access.has(.brandsCreate) }

    /// Connecting a social account (Meta / LinkedIn OAuth, a token): the owner only, for now.
    public var canConnectSocialAccounts: Bool { kind == .owner }

    /// "Onaylananları plana göre zamanla" on `brandId`'s plan: the owner, an Admin on its own
    /// brands; a customer never.
    public func canSchedulePlan(brandId: EntityID) -> Bool { kind != .client && allows(brandId: brandId) }

    /// The note in place of the connect buttons.
    public static let socialAccountOwnerNote = "Bu bağlantıyı sahibin yapması gerekiyor."

    /// Notices about social account tokens (ending soon, dead, ending before a schedule): for
    /// whoever can connect the accounts again, the owner. Admins and customers get none.
    public var getsTokenNotices: Bool { canConnectSocialAccounts }

    /// Marka → "Kullanıcılar".
    public var canManageBrandUsers: Bool {
        kind != .client && (access.has(.brandClientsManage) || access.has(.brandAdminsManage) || access.has(.usersManage))
    }

    /// Roles the users tab can add: the owner Admin and Müşteri, an Admin customers only.
    public var addableBrandUserRoles: [BrandUserRole] {
        guard canManageBrandUsers else { return [] }
        if kind == .owner || access.has(.brandAdminsManage) { return [.member, .client] }
        return [.client]
    }

    /// Changing a brand user's role (Admin ↔ Müşteri): the owner only.
    public var canChangeBrandUserRole: Bool { kind == .owner || access.has(.brandAdminsManage) }

    /// Whether this account may re-invite or remove `user` on the users tab (an Admin: customers).
    public func canManage(_ user: BrandUser) -> Bool {
        guard canManageBrandUsers else { return false }
        if kind == .owner { return user.role != .owner }
        return user.role == .client
    }

    public var canReadBrandSpend: Bool { kind != .client && (access.has(.brandSpendRead) || kind == .owner) }
    public var canSetBrandCap: Bool { kind == .owner && (access.has(.brandSpendCap) || access.role == .owner) }

    /// The account's own brands (nil: every brand).
    public var brandIds: Set<EntityID>? { kind == .owner ? nil : access.brandIds }

    /// Whether `brandId` is one of the account's brands (always true for the owner).
    public func allows(brandId: EntityID?) -> Bool {
        guard let ids = brandIds, let brandId else { return true }
        // Brand ids not known yet (a session from before the role model): the server decides.
        return ids.isEmpty || ids.contains(brandId)
    }
}
