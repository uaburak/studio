import Foundation

// auth.ts (brand users, marka ayrıntısı → "Kullanıcılar") and ai.ts (BRAND CAP). The owner adds
// Admins and customers to a brand; an Admin of the brand adds, re-invites and removes customers
// only. Since 2026-12-04 an account is added with a username and a password (active at once) by
// default; the e-mail invite stays as the other way. Invite tokens (`sui_…`) and passwords come
// back in no answer but the invite's own and are never kept.

/// `BrandUserRole`: what a brand's users tab can add.
public enum BrandUserRole: String, OpenEnum {
    case member, client
    case unknown

    /// "Admin" / "Müşteri".
    public var label: String {
        switch self {
        case .member: UserRole.member.label
        case .client: UserRole.client.label
        case .unknown: "Hesap"
        }
    }
}

/// `BrandUser`: an account of the brand (never its password).
public struct BrandUser: Codable, Sendable, Hashable, Identifiable {
    public var id: EntityID
    public var tenantId: EntityID
    /// nil: an account opened with a username only.
    public var email: String?
    public var username: String?
    public var name: String
    public var role: UserRole
    public var status: UserStatus
    public var brandIds: [EntityID]
    public var roleLabel: String
    public var createdAt: Date
    public var updatedAt: Date

    public init(
        id: EntityID, tenantId: EntityID = "", email: String?, username: String? = nil, name: String, role: UserRole,
        status: UserStatus = .active, brandIds: [EntityID] = [], roleLabel: String? = nil, createdAt: Date = Date(),
        updatedAt: Date = Date()
    ) {
        self.id = id
        self.tenantId = tenantId
        self.email = email
        self.username = username
        self.name = name
        self.role = role
        self.status = status
        self.brandIds = brandIds
        self.roleLabel = roleLabel ?? role.label
        self.createdAt = createdAt
        self.updatedAt = updatedAt
    }

    /// What the account signs in with: its username, else its e-mail.
    public var signInName: String { username ?? email ?? "" }

    /// "Burak1 · burak@ornek.com" (both when there are both).
    public var accountLine: String { [username, email].compactMap { $0 }.joined(separator: " · ") }

    /// "Davet bekliyor" / "Etkin" / "Devre dışı".
    public var statusLabel: String {
        switch status {
        case .invited: "Davet bekliyor"
        case .active: "Etkin"
        case .disabled: "Devre dışı"
        case .unknown: "Durum bilinmiyor"
        }
    }
}

public struct BrandUserList: Codable, Sendable, Equatable {
    public var items: [BrandUser]

    public init(items: [BrandUser]) {
        self.items = items
    }
}

/// `BrandUserCreate`: a username and a password (active at once), or an e-mail (an invite).
public struct BrandUserCreate: Codable, Sendable, Equatable {
    public var name: String
    public var username: String?
    public var email: String?
    public var password: String?
    public var role: BrandUserRole

    /// The invite way: the account sets its password with the code.
    public init(name: String, email: String, role: BrandUserRole) {
        self.name = name
        self.username = nil
        self.email = email
        self.password = nil
        self.role = role
    }

    /// The default way: active at once, whoever knows the username and the password signs in.
    public init(name: String, username: String, password: String, role: BrandUserRole) {
        self.name = name
        self.username = username
        self.email = nil
        self.password = password
        self.role = role
    }

    /// Why the username form cannot be sent yet (nil: it can).
    public static func problem(name: String, username: String, password: String) -> String? {
        let trimmedName = name.trimmingCharacters(in: .whitespacesAndNewlines)
        if trimmedName.isEmpty { return "Adı yaz." }
        if trimmedName.count > 120 { return "Ad en çok 120 karakter olabilir." }
        return AccountRules.usernameProblem(username) ?? AccountRules.passwordProblem(password)
    }

    /// Why the form cannot be sent yet (nil: it can).
    public static func problem(name: String, email: String) -> String? {
        let trimmedName = name.trimmingCharacters(in: .whitespacesAndNewlines)
        let trimmedEmail = email.trimmingCharacters(in: .whitespacesAndNewlines)
        if trimmedName.isEmpty { return "Adı yaz." }
        if trimmedName.count > 120 { return "Ad en çok 120 karakter olabilir." }
        let parts = trimmedEmail.split(separator: "@")
        if parts.count != 2 || parts[0].isEmpty || !parts[1].contains(".") { return "Geçerli bir e-posta adresi yaz." }
        return nil
    }
}

/// `BrandUserUpdate` (owner only).
public struct BrandUserUpdate: Codable, Sendable, Equatable {
    public var role: BrandUserRole

    public init(role: BrandUserRole) {
        self.role = role
    }
}

/// `InviteIssued`: the single-use invite (72 hours). Shown once; the server keeps its hash.
public struct InviteIssued: Codable, Sendable, Hashable {
    public var token: String
    public var expiresAt: Date

    public init(token: String, expiresAt: Date) {
        self.token = token
        self.expiresAt = expiresAt
    }

    /// The link that opens the invite in the app (the customer's copy-paste or the URL scheme).
    public var link: URL {
        var components = URLComponents()
        components.scheme = "studio"
        components.host = "invite"
        components.queryItems = [URLQueryItem(name: "token", value: token)]
        return components.url!
    }

    /// What the owner sends (Messages, Mail…): the link and the code.
    public func shareText(name: String) -> String {
        """
        Merhaba \(name), seni Studio'ya davet ettim.
        Studio uygulamasında “Davet kodum var”a dokun ve bu kodu yapıştır:
        \(token)
        Ya da bağlantıyı aç: \(link.absoluteString)
        Davet 72 saat geçerli.
        """
    }
}

/// `BrandUserWithInvite`.
public struct BrandUserWithInvite: Codable, Sendable, Equatable {
    public var user: BrandUser
    public var invite: InviteIssued

    public init(user: BrandUser, invite: InviteIssued) {
        self.user = user
        self.invite = invite
    }
}

/// `BrandUserCreated`: the account, and its invite when it was opened without a password.
public struct BrandUserCreated: Codable, Sendable, Equatable {
    public var user: BrandUser
    public var invite: InviteIssued?

    public init(user: BrandUser, invite: InviteIssued? = nil) {
        self.user = user
        self.invite = invite
    }

    /// The invite to show once, when there is one.
    public var withInvite: BrandUserWithInvite? { invite.map { BrandUserWithInvite(user: user, invite: $0) } }
}

// MARK: - Brand AI cap (ai.ts)

/// `BrandAiCapPut` (owner only): nil removes the cap.
public struct BrandAiCapPut: Codable, Sendable, Equatable {
    public var monthlyUsd: Double?

    public init(monthlyUsd: Double?) {
        self.monthlyUsd = monthlyUsd
    }

    public func encode(to encoder: any Encoder) throws {
        var container = encoder.container(keyedBy: CodingKeys.self)
        // `null` is meaningful (no cap): always sent.
        try container.encode(monthlyUsd, forKey: .monthlyUsd)
    }
}

/// `BrandAiSpend`: the brand's spend this month and its cap.
public struct BrandAiSpend: Codable, Sendable, Equatable {
    public var brandId: EntityID
    public var currency: String
    public var today: AISpendTotals
    public var month: AISpendTotals
    /// nil: no cap.
    public var monthlyCapUsd: Double?
    public var remainingUsd: Double?
    public var usedPercent: Double?
    /// From 80 % of the cap on.
    public var warning: Bool
    /// The cap is reached: new paid work of the brand is refused.
    public var exhausted: Bool
    public var dayStart: Date
    public var monthStart: Date

    public init(
        brandId: EntityID, currency: String = "USD", today: AISpendTotals, month: AISpendTotals, monthlyCapUsd: Double?,
        remainingUsd: Double?, usedPercent: Double?, warning: Bool, exhausted: Bool, dayStart: Date, monthStart: Date
    ) {
        self.brandId = brandId
        self.currency = currency
        self.today = today
        self.month = month
        self.monthlyCapUsd = monthlyCapUsd
        self.remainingUsd = remainingUsd
        self.usedPercent = usedPercent
        self.warning = warning
        self.exhausted = exhausted
        self.dayStart = dayStart
        self.monthStart = monthStart
    }

    /// "$12,40 / $50,00 bu ay" or "$12,40 bu ay · tavan yok".
    public var summary: String {
        let spent = Self.usd(month.costUsd)
        guard let cap = monthlyCapUsd else { return "\(spent) bu ay · tavan yok" }
        return "\(spent) / \(Self.usd(cap)) bu ay"
    }

    /// The state in one line, for the row under the summary.
    public var stateLine: String? {
        if exhausted { return "Tavan doldu: markanın yeni ücretli üretimleri durdu." }
        if warning, let percent = usedPercent { return "Tavanın %\(Int(percent.rounded())) kullanıldı." }
        return nil
    }

    public static func usd(_ value: Double) -> String {
        let formatter = NumberFormatter()
        formatter.locale = TurkishFormat.locale
        formatter.numberStyle = .decimal
        formatter.minimumFractionDigits = 2
        formatter.maximumFractionDigits = 2
        return "$" + (formatter.string(from: NSNumber(value: value)) ?? String(format: "%.2f", value))
    }

    /// A typed cap ("50", "50,5", "" = none): the value, or why it is not one.
    public static func parseCap(_ text: String) -> Result<Double?, BrandCapInputError> {
        let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines).replacingOccurrences(of: "$", with: "")
        if trimmed.isEmpty { return .success(nil) }
        guard let value = Double(trimmed.replacingOccurrences(of: ",", with: ".")), value.isFinite else { return .failure(.notANumber) }
        guard value >= 0, value <= 1_000_000 else { return .failure(.outOfRange) }
        return .success(value)
    }
}

public enum BrandCapInputError: Error, Equatable, Sendable {
    case notANumber, outOfRange

    public var message: String {
        switch self {
        case .notANumber: "Tavan bir sayı olmalı (ör. 50)."
        case .outOfRange: "Tavan 0 ile 1.000.000 dolar arasında olmalı."
        }
    }
}

// MARK: - API

/// What the brand users tab and the brand cap need (tests inject a stand-in).
public protocol BrandUsersService: Sendable {
    func brandUsers(brandId: EntityID) async throws -> [BrandUser]
    func addBrandUser(brandId: EntityID, _ input: BrandUserCreate) async throws -> BrandUserCreated
    func changeBrandUserRole(brandId: EntityID, userId: EntityID, role: BrandUserRole) async throws -> BrandUser
    func reinviteBrandUser(brandId: EntityID, userId: EntityID) async throws -> BrandUserWithInvite
    func removeBrandUser(brandId: EntityID, userId: EntityID) async throws
    /// A new password for the account (its sessions end). Mac-connected phones only.
    func setBrandUserPassword(brandId: EntityID, userId: EntityID, password: String) async throws -> BrandUser
    func brandAiSpend(brandId: EntityID) async throws -> BrandAiSpend
    func setBrandAiCap(brandId: EntityID, monthlyUsd: Double?) async throws -> BrandAiSpend
}

extension APIClient: BrandUsersService {
    public func brandUsers(brandId: EntityID) async throws -> [BrandUser] {
        try await get(BrandUserList.self, "/api/brands/\(Self.enc(brandId))/users").items
    }

    public func addBrandUser(brandId: EntityID, _ input: BrandUserCreate) async throws -> BrandUserCreated {
        try await send(BrandUserCreated.self, .post, "/api/brands/\(Self.enc(brandId))/users", body: input)
    }

    public func setBrandUserPassword(brandId: EntityID, userId: EntityID, password: String) async throws -> BrandUser {
        try await send(
            BrandUser.self, .post, "/api/brands/\(Self.enc(brandId))/users/\(Self.enc(userId))/password",
            body: UserPasswordSet(password: password))
    }

    public func changeBrandUserRole(brandId: EntityID, userId: EntityID, role: BrandUserRole) async throws -> BrandUser {
        try await send(BrandUser.self, .patch, "/api/brands/\(Self.enc(brandId))/users/\(Self.enc(userId))", body: BrandUserUpdate(role: role))
    }

    public func reinviteBrandUser(brandId: EntityID, userId: EntityID) async throws -> BrandUserWithInvite {
        try await send(BrandUserWithInvite.self, .post, "/api/brands/\(Self.enc(brandId))/users/\(Self.enc(userId))/invite")
    }

    public func removeBrandUser(brandId: EntityID, userId: EntityID) async throws {
        _ = try await data(for: try await makeRequest(.delete, "/api/brands/\(Self.enc(brandId))/users/\(Self.enc(userId))"))
    }

    public func brandAiSpend(brandId: EntityID) async throws -> BrandAiSpend {
        try await get(BrandAiSpend.self, "/api/brands/\(Self.enc(brandId))/ai-spend", query: ["tzOffset": String(Self.tzOffset(.current))])
    }

    public func setBrandAiCap(brandId: EntityID, monthlyUsd: Double?) async throws -> BrandAiSpend {
        try await send(BrandAiSpend.self, .put, "/api/brands/\(Self.enc(brandId))/ai-cap", body: BrandAiCapPut(monthlyUsd: monthlyUsd))
    }
}
