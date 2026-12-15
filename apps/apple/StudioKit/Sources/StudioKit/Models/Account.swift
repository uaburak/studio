import Foundation

// auth.ts (accounts, paket 1.1 + cloud mode step-up). The phone signs in to the cloud API with a
// username (or, for an older account, its e-mail) and a password and keeps only the session token
// it gets back (`sus_…`); the password is never stored. Since 2026-12-04 the owner opens accounts
// with a username and a password (`UserCreate`); such an account has no e-mail (`email` is nil).


/// `UserRole`: owner sees every brand; member and client only the brands they are given.
public enum UserRole: String, OpenEnum {
    case owner, member, client
    case unknown

    public var label: String {
        switch self {
        case .owner: "Süper admin"
        case .member: "Admin"
        case .client: "Müşteri"
        case .unknown: "Hesap"
        }
    }
}

/// `UserStatus`: invited (no password yet), active, disabled.
public enum UserStatus: String, OpenEnum {
    case invited, active, disabled
    case unknown
}

/// `SessionPlatform`.
public enum SessionPlatform: String, OpenEnum {
    case ios, ipados, macos, web, android, other
    case unknown

    public var label: String {
        switch self {
        case .ios: "iPhone"
        case .ipados: "iPad"
        case .macos: "Mac"
        case .web: "Web"
        case .android: "Android"
        case .other, .unknown: "Diğer"
        }
    }
}

/// `User`: an account (never its password).
public struct AccountUser: Codable, Sendable, Equatable, Identifiable {
    public var id: EntityID
    public var tenantId: EntityID
    /// nil: an account opened with a username only.
    public var email: String?
    /// Shown as typed; sign-in compares it in lower case. nil: e-mail only (or an older server).
    public var username: String?
    public var name: String
    public var role: UserRole
    public var status: UserStatus
    public var brandIds: [EntityID]
    public var createdAt: Date
    public var updatedAt: Date

    public init(
        id: EntityID, tenantId: EntityID, email: String?, username: String? = nil, name: String, role: UserRole,
        status: UserStatus = .active, brandIds: [EntityID] = [], createdAt: Date, updatedAt: Date
    ) {
        self.id = id
        self.tenantId = tenantId
        self.email = email
        self.username = username
        self.name = name
        self.role = role
        self.status = status
        self.brandIds = brandIds
        self.createdAt = createdAt
        self.updatedAt = updatedAt
    }

    /// What the account signs in with: its username, else its e-mail.
    public var signInName: String { username ?? email ?? "" }

    /// "Burak1 · burak@ornek.com" (both when there are both).
    public var accountLine: String { [username, email].compactMap { $0 }.joined(separator: " · ") }
}

/// `SessionIssued`: `POST /api/auth/login` (and invite accept).
public struct SessionIssued: Codable, Sendable, Equatable {
    public var token: String
    public var expiresAt: Date
    public var user: AccountUser

    public init(token: String, expiresAt: Date, user: AccountUser) {
        self.token = token
        self.expiresAt = expiresAt
        self.user = user
    }
}

/// `AuthSession`: one of the account's live sessions.
public struct AccountSessionInfo: Codable, Sendable, Equatable, Identifiable {
    public var id: EntityID
    public var deviceName: String
    public var platform: SessionPlatform
    public var createdAt: Date
    public var lastSeenAt: Date
    public var expiresAt: Date
    /// The session making the request (this phone).
    public var current: Bool

    public init(id: EntityID, deviceName: String, platform: SessionPlatform, createdAt: Date, lastSeenAt: Date, expiresAt: Date, current: Bool) {
        self.id = id
        self.deviceName = deviceName
        self.platform = platform
        self.createdAt = createdAt
        self.lastSeenAt = lastSeenAt
        self.expiresAt = expiresAt
        self.current = current
    }
}

/// `AuthSessionList`: newest first.
public struct AccountSessionList: Codable, Sendable, Equatable {
    public var items: [AccountSessionInfo]

    public init(items: [AccountSessionInfo]) {
        self.items = items
    }
}

/// `AuthMe`.
/// `access` is absent from servers older than the role model (2026-11-27); the role decides then.
public struct AccountMe: Codable, Sendable, Equatable {
    public var user: AccountUser
    public var session: AccountSessionInfo
    public var access: AccessInfo?

    public init(user: AccountUser, session: AccountSessionInfo, access: AccessInfo? = nil) {
        self.user = user
        self.session = session
        self.access = access
    }

    /// What the account may do: the server's answer, else what its role allows.
    public var effectiveAccess: AccessInfo { access ?? .fallback(role: user.role) }
}

/// `AccessCapability`: what the signed-in account may do, for showing or hiding whole sections.
/// The server enforces every one of them on its own; this is only a hint.
public enum AccessCapability: String, OpenEnum {
    /// Every brand, the owner's settings, accounts, worker tokens, devices, audit log.
    case ownerSettings = "owner.settings"
    case brandsCreate = "brands.create"
    /// The owner's surface (contents, chat, plans, media, publishing…) for `access.brands`.
    case studio
    case usersManage = "users.manage"
    case brandClientsManage = "brand.clients.manage"
    case brandAdminsManage = "brand.admins.manage"
    case brandSpendRead = "brand.spend.read"
    case brandSpendCap = "brand.spend.cap"
    /// The customer surface (`/api/client/*`).
    case client
    case unknown
}

/// `AccessBrand`.
public struct AccessBrand: Codable, Sendable, Hashable, Identifiable {
    public var id: EntityID
    public var name: String

    public init(id: EntityID, name: String) {
        self.id = id
        self.name = name
    }
}

/// `AccessInfo` (`GET /api/auth/me` → `access`).
public struct AccessInfo: Codable, Sendable, Hashable {
    public var role: UserRole
    /// "Süper admin" | "Admin" | "Müşteri".
    public var roleLabel: String
    /// True for `owner`: every brand (then `brands` is empty).
    public var allBrands: Bool
    /// The brands the account is limited to, oldest first.
    public var brands: [AccessBrand]
    public var capabilities: [AccessCapability]

    public init(role: UserRole, roleLabel: String? = nil, allBrands: Bool, brands: [AccessBrand] = [], capabilities: [AccessCapability]) {
        self.role = role
        self.roleLabel = roleLabel ?? role.label
        self.allBrands = allBrands
        self.brands = brands
        self.capabilities = capabilities
    }

    public func has(_ capability: AccessCapability) -> Bool { capabilities.contains(capability) }

    /// The brand ids the account is limited to (nil: every brand).
    public var brandIds: Set<EntityID>? { allBrands ? nil : Set(brands.map(\.id)) }

    /// What a role may do when the server does not say (older servers).
    public static func fallback(role: UserRole, brands: [AccessBrand] = []) -> AccessInfo {
        switch role {
        case .owner:
            AccessInfo(role: .owner, allBrands: true, capabilities: [
                .ownerSettings, .brandsCreate, .studio, .usersManage, .brandClientsManage, .brandAdminsManage,
                .brandSpendRead, .brandSpendCap,
            ])
        case .member:
            AccessInfo(role: .member, allBrands: false, brands: brands, capabilities: [.studio, .brandClientsManage, .brandSpendRead])
        case .client:
            AccessInfo(role: .client, allBrands: false, brands: brands, capabilities: [.client])
        case .unknown:
            AccessInfo(role: .unknown, allBrands: false, brands: brands, capabilities: [])
        }
    }
}

/// `ReauthResult`: sensitive actions are open to this session until `validUntil`.
public struct ReauthResult: Codable, Sendable, Equatable {
    public var reauthenticatedAt: Date
    public var validUntil: Date

    public init(reauthenticatedAt: Date, validUntil: Date) {
        self.reauthenticatedAt = reauthenticatedAt
        self.validUntil = validUntil
    }
}

/// `LoginRequest`: `identifier` is a username or, with `@`, an e-mail. An e-mail also goes as the
/// older `email` field, so a server from before usernames still signs e-mail accounts in.
public struct LoginRequest: Codable, Sendable, Equatable {
    public var identifier: String
    /// Only for an e-mail (absent from the body otherwise).
    public var email: String?
    public var password: String
    public var deviceName: String
    public var platform: SessionPlatform

    public init(identifier: String, password: String, deviceName: String, platform: SessionPlatform = .ios) {
        let trimmed = identifier.trimmingCharacters(in: .whitespacesAndNewlines)
        let isEmail = trimmed.contains("@")
        self.identifier = isEmail ? trimmed.lowercased() : trimmed
        self.email = isEmail ? trimmed.lowercased() : nil
        self.password = password
        self.deviceName = deviceName
        self.platform = platform
    }

    /// An older account's e-mail (the same body as `init(identifier:)` with an e-mail).
    public init(email: String, password: String, deviceName: String, platform: SessionPlatform = .ios) {
        self.init(identifier: email, password: password, deviceName: deviceName, platform: platform)
    }
}

/// `UserCreate` (the owner, on the Mac or a phone connected to it): with a username and a
/// password the account is active at once (no invite).
public struct UserCreate: Codable, Sendable, Equatable {
    public var name: String
    public var username: String?
    public var email: String?
    public var password: String?
    public var role: UserRole
    public var brandIds: [EntityID]

    public init(name: String, username: String, password: String, role: UserRole, brandIds: [EntityID] = []) {
        self.name = name
        self.username = username
        self.email = nil
        self.password = password
        self.role = role
        self.brandIds = role == .owner ? [] : brandIds
    }

    /// An account invited by e-mail: no password until the invite (shown once) is accepted.
    public init(name: String, email: String, role: UserRole, brandIds: [EntityID] = []) {
        self.name = name
        self.username = nil
        self.email = email.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        self.password = nil
        self.role = role
        self.brandIds = role == .owner ? [] : brandIds
    }

    /// Why the e-mail invite form cannot be sent yet (nil: it can).
    public static func problem(name: String, email: String, role: UserRole, brandIds: [EntityID]) -> String? {
        if let problem = BrandUserCreate.problem(name: name, email: email) { return problem }
        return UserAccess.brandsProblem(role: role, brandIds: brandIds)
    }

    /// Why the form cannot be sent yet (nil: it can).
    public static func problem(name: String, username: String, password: String, role: UserRole, brandIds: [EntityID]) -> String? {
        let trimmedName = name.trimmingCharacters(in: .whitespacesAndNewlines)
        if trimmedName.isEmpty { return "Adı yaz." }
        if trimmedName.count > 120 { return "Ad en çok 120 karakter olabilir." }
        if let problem = AccountRules.usernameProblem(username) { return problem }
        if let problem = AccountRules.passwordProblem(password) { return problem }
        if role == .client && brandIds.isEmpty { return "Müşteri hesabı en az bir markaya bağlı olmalı." }
        return nil
    }
}

/// `UserUpdate`: what the phone changes (the username, on / off). Absent fields stay.
public struct UserUpdate: Codable, Sendable, Equatable {
    public var username: String?
    public var disabled: Bool?
    /// The account's role (the same on every brand it has).
    public var role: UserRole?
    /// Replaces the account's brands (left out: unchanged).
    public var brandIds: [EntityID]?

    public init(username: String? = nil, disabled: Bool? = nil, role: UserRole? = nil, brandIds: [EntityID]? = nil) {
        self.username = username
        self.disabled = disabled
        self.role = role
        self.brandIds = brandIds
    }
}

/// `UserWithInvite`: a new invite of an account (also a password reset), shown once.
public struct UserWithInvite: Codable, Sendable, Equatable {
    public var user: AccountUser
    public var invite: InviteIssued

    public init(user: AccountUser, invite: InviteIssued) {
        self.user = user
        self.invite = invite
    }
}

/// Kullanıcılar ve roller (2026-12-14): an account's role and brands, given in one place by the
/// owner. One role per account; a customer belongs to at least one brand and may have several
/// (the client panel switches between them); a super admin has every brand.
public enum UserAccess {
    /// A customer never without a brand.
    public static func brandsProblem(role: UserRole, brandIds: [EntityID]) -> String? {
        role == .client && brandIds.isEmpty ? "Müşteri hesabı en az bir markaya bağlı olmalı." : nil
    }

    /// `brandIds` with `brandId` turned on or off (order kept, no duplicates).
    public static func toggled(_ brandIds: [EntityID], _ brandId: EntityID, on: Bool) -> [EntityID] {
        on ? (brandIds.contains(brandId) ? brandIds : brandIds + [brandId]) : brandIds.filter { $0 != brandId }
    }

    /// The change to send for a new role / brand set (nil: nothing changed). A super admin's
    /// brands are not sent (it has every brand).
    public static func update(from user: AccountUser, role: UserRole, brandIds: [EntityID]) -> UserUpdate? {
        let roleChanged = role != user.role
        let brandsChanged = role != .owner && Set(brandIds) != Set(user.brandIds)
        guard roleChanged || brandsChanged else { return nil }
        return UserUpdate(role: roleChanged ? role : nil, brandIds: role == .owner ? nil : brandIds)
    }

    /// The accounts shown for a brand filter (nil: all) and a role filter (nil: all); a super
    /// admin sees every brand, so it stays in every brand's list.
    public static func filter(_ users: [AccountUser], brandId: EntityID?, role: UserRole?) -> [AccountUser] {
        users.filter { user in
            if let role, user.role != role { return false }
            if let brandId, user.role != .owner, !user.brandIds.contains(brandId) { return false }
            return true
        }
    }
}

/// `UserPasswordSet`: a new password set by the owner (or a brand's Admin, for its customers).
public struct UserPasswordSet: Codable, Sendable, Equatable {
    public var password: String

    public init(password: String) {
        self.password = password
    }
}

/// `UserCreated`: the account, and its invite when it was opened without a password.
public struct UserCreated: Codable, Sendable, Equatable {
    public var user: AccountUser
    public var invite: InviteIssued?

    public init(user: AccountUser, invite: InviteIssued? = nil) {
        self.user = user
        self.invite = invite
    }
}

/// `UserList`.
public struct AccountUserList: Codable, Sendable, Equatable {
    public var items: [AccountUser]

    public init(items: [AccountUser]) {
        self.items = items
    }
}

/// `PasswordChange`.
public struct PasswordChange: Codable, Sendable, Equatable {
    public var currentPassword: String
    public var newPassword: String

    public init(currentPassword: String, newPassword: String) {
        self.currentPassword = currentPassword
        self.newPassword = newPassword
    }
}

/// Limits from auth.ts (`AUTH_PASSWORD_MIN`, `AUTH_PASSWORD_MAX`, `Username`).
public enum AccountRules {
    public static let passwordMin = 8
    public static let passwordMax = 128
    public static let usernameMin = 3
    public static let usernameMax = 40

    /// Why a typed username is refused (contract `Username`: ASCII letters, digits, `.`, `_`, `-`,
    /// 3–40), or nil. Turkish letters get their own message: lower-casing `İ` / `ı` is locale
    /// dependent, so only ASCII is allowed (and folded) in usernames.
    public static func usernameProblem(_ raw: String) -> String? {
        let value = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        if value.isEmpty { return "Kullanıcı adı yaz." }
        if value.count < usernameMin { return "Kullanıcı adı en az \(usernameMin) karakter olmalı." }
        if value.count > usernameMax { return "Kullanıcı adı en çok \(usernameMax) karakter olabilir." }
        let allowed = value.unicodeScalars.allSatisfy { scalar in
            scalar.isASCII && (CharacterSet.alphanumerics.contains(scalar) || "._-".unicodeScalars.contains(scalar))
        }
        if allowed { return nil }
        if value.contains(where: { "çÇğĞıİöÖşŞüÜ".contains($0) }) {
            return "Kullanıcı adında Türkçe karakter (ç, ğ, ı, İ, ö, ş, ü) kullanılamaz; örneğin ş yerine s yazın."
        }
        return "Kullanıcı adında yalnızca İngilizce harfler (a–z), rakamlar, nokta, alt çizgi ve tire olabilir."
    }

    /// Why a new password is refused, or nil.
    public static func passwordProblem(_ password: String) -> String? {
        if password.count < passwordMin { return "Parola en az \(passwordMin) karakter olmalı." }
        if password.count > passwordMax { return "Parola en çok \(passwordMax) karakter olabilir." }
        return nil
    }
    /// `AUTH_REAUTH_WINDOW_MS`.
    public static let reauthWindow: TimeInterval = 10 * 60
    public static let sessionTokenPrefix = "sus_"
}
