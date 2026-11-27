import Foundation

// auth.ts (accounts, paket 1.1 + cloud mode step-up). The phone signs in to the cloud API with an
// e-mail and a password and keeps only the session token it gets back (`sus_…`); the password is
// never stored.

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
public struct AccountUser: Codable, Sendable, Equatable {
    public var id: EntityID
    public var tenantId: EntityID
    public var email: String
    public var name: String
    public var role: UserRole
    public var status: UserStatus
    public var brandIds: [EntityID]
    public var createdAt: Date
    public var updatedAt: Date

    public init(
        id: EntityID, tenantId: EntityID, email: String, name: String, role: UserRole, status: UserStatus = .active,
        brandIds: [EntityID] = [], createdAt: Date, updatedAt: Date
    ) {
        self.id = id
        self.tenantId = tenantId
        self.email = email
        self.name = name
        self.role = role
        self.status = status
        self.brandIds = brandIds
        self.createdAt = createdAt
        self.updatedAt = updatedAt
    }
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

/// `LoginRequest`.
public struct LoginRequest: Codable, Sendable, Equatable {
    public var email: String
    public var password: String
    public var deviceName: String
    public var platform: SessionPlatform

    public init(email: String, password: String, deviceName: String, platform: SessionPlatform = .ios) {
        self.email = email
        self.password = password
        self.deviceName = deviceName
        self.platform = platform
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

/// Limits from auth.ts (`AUTH_PASSWORD_MIN`, `AUTH_PASSWORD_MAX`).
public enum AccountRules {
    public static let passwordMin = 10
    public static let passwordMax = 128
    /// `AUTH_REAUTH_WINDOW_MS`.
    public static let reauthWindow: TimeInterval = 10 * 60
    public static let sessionTokenPrefix = "sus_"
}
