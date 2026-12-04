import Foundation
import Security
import Synchronization

/// How the phone reaches Studio.
///
/// - `cloud`: the API in the cloud (`studio-api.burakkoc.net` by default), signed in with an
///   account (`Authorization: Bearer sus_…`). One fixed https address: no Bonjour, no LAN, no
///   tunnel, no route search. The primary way since the API moved to the cloud.
/// - `mac`: the older pairing with the Mac's own server (QR / 6-digit code, `sdt_` device key,
///   LAN then tunnel). Kept, no longer the default.
public enum ConnectionMode: String, Sendable, Codable, Equatable {
    case cloud, mac
}

/// What a signed-in phone remembers about its cloud account: the session token (secret) plus
/// where and who. One Keychain item; the password is never part of it.
public struct AccountSession: Codable, Sendable, Equatable {
    public var token: String
    /// The API's https address (`https://studio-api.burakkoc.net`).
    public var serverURL: URL
    public var userId: EntityID
    /// What the account signs in with: its username, else its e-mail (the field keeps its name
    /// so records kept before usernames still read).
    public var email: String
    public var name: String
    public var role: UserRole
    public var expiresAt: Date
    /// What the account may do and which brands it sees (`GET /api/auth/me` → `access`). Absent
    /// from records kept before the role model; `effectiveAccess` falls back to the role then.
    public var access: AccessInfo?

    public init(token: String, serverURL: URL, userId: EntityID, email: String, name: String, role: UserRole, expiresAt: Date, access: AccessInfo? = nil) {
        self.token = token
        self.serverURL = serverURL
        self.userId = userId
        self.email = email
        self.name = name
        self.role = role
        self.expiresAt = expiresAt
        self.access = access
    }

    /// The record for a fresh sign-in (the brand names follow with `GET /api/auth/me`).
    public init(issued: SessionIssued, serverURL: URL) {
        self.init(
            token: issued.token, serverURL: serverURL, userId: issued.user.id, email: issued.user.signInName,
            name: issued.user.name, role: issued.user.role, expiresAt: issued.expiresAt,
            access: .fallback(role: issued.user.role, brands: issued.user.brandIds.map { AccessBrand(id: $0, name: "") }))
    }

    /// The account's latest name / e-mail / role (`GET /api/auth/me`), same token.
    public func updated(with user: AccountUser, expiresAt: Date? = nil) -> AccountSession {
        var copy = self
        copy.email = user.signInName.isEmpty ? email : user.signInName
        copy.name = user.name
        copy.role = user.role
        if let expiresAt { copy.expiresAt = expiresAt }
        if copy.access?.role != user.role { copy.access = .fallback(role: user.role, brands: user.brandIds.map { AccessBrand(id: $0, name: "") }) }
        return copy
    }

    /// Everything `GET /api/auth/me` says (who, role, brands, capabilities), same token.
    public func updated(with me: AccountMe) -> AccountSession {
        var copy = updated(with: me.user, expiresAt: me.session.expiresAt)
        copy.access = me.access ?? .fallback(role: me.user.role, brands: me.user.brandIds.map { AccessBrand(id: $0, name: "") })
        return copy
    }

    /// The server's access, else what the role allows.
    public var effectiveAccess: AccessInfo { access ?? .fallback(role: role) }

    /// Whether a fresh `/api/auth/me` changes what the app shows: another role, other brands
    /// or other capabilities (the screens and the disk copies start over then).
    public func changesSurface(comparedTo other: AccountSession) -> Bool {
        guard role == other.role, userId == other.userId else { return true }
        let mine = effectiveAccess
        let theirs = other.effectiveAccess
        return mine.brandIds != theirs.brandIds || Set(mine.capabilities) != Set(theirs.capabilities)
    }

    /// The disk cache scope's account part: the user, its role and (for a limited account) the
    /// brands it sees. Another role or another brand set gets a folder of its own, so copies kept
    /// for one never show for the other (the old folder is deleted when the new one opens).
    public var cacheAccount: String {
        let access = effectiveAccess
        var parts = [userId, role.rawValue]
        if let ids = access.brandIds { parts.append(ids.sorted().joined(separator: ",")) }
        return parts.joined(separator: "|")
    }

    public func isExpired(now: Date = Date()) -> Bool { expiresAt <= now }
}

/// Where the account session lives.
public protocol AccountSessionStore: Sendable {
    func load() throws -> AccountSession?
    func save(_ session: AccountSession) throws
    func delete() throws
}

/// Generic-password Keychain item (this device only, never synced; readable after the first
/// unlock so the widget and the background check can use it, the same class as the device key).
public struct KeychainAccountSessionStore: AccountSessionStore {
    public var service: String
    public var account: String
    /// The shared access group (app, widget, share extension); nil = the process's own group.
    public var accessGroup: String?

    public init(service: String = Bundle.main.bundleIdentifier ?? "studio", account: String = "account-session", accessGroup: String? = nil) {
        self.service = service
        self.account = account
        self.accessGroup = accessGroup
    }

    private var baseQuery: [String: Any] {
        var query: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: service,
            kSecAttrAccount as String: account,
        ]
        if let accessGroup { query[kSecAttrAccessGroup as String] = accessGroup }
        return query
    }

    public func load() throws -> AccountSession? {
        var query = baseQuery
        query[kSecReturnData as String] = true
        query[kSecMatchLimit as String] = kSecMatchLimitOne
        var result: CFTypeRef?
        let status = SecItemCopyMatching(query as CFDictionary, &result)
        if status == errSecItemNotFound { return nil }
        guard status == errSecSuccess, let data = result as? Data else { throw KeychainError(status: status) }
        return try? JSONDecoder().decode(AccountSession.self, from: data)
    }

    public func save(_ session: AccountSession) throws {
        let data = try JSONEncoder().encode(session)
        let update: [String: Any] = [
            kSecValueData as String: data,
            kSecAttrAccessible as String: kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly,
        ]
        var status = SecItemUpdate(baseQuery as CFDictionary, update as CFDictionary)
        if status == errSecItemNotFound {
            var add = baseQuery
            add.merge(update) { _, new in new }
            status = SecItemAdd(add as CFDictionary, nil)
        }
        guard status == errSecSuccess else { throw KeychainError(status: status) }
    }

    public func delete() throws {
        let status = SecItemDelete(baseQuery as CFDictionary)
        guard status == errSecSuccess || status == errSecItemNotFound else { throw KeychainError(status: status) }
    }
}

/// For tests and previews.
public final class InMemoryAccountSessionStore: AccountSessionStore {
    private let stored: Mutex<AccountSession?>

    public init(_ session: AccountSession? = nil) {
        stored = Mutex(session)
    }

    public func load() throws -> AccountSession? { stored.withLock { $0 } }
    public func save(_ session: AccountSession) throws { stored.withLock { $0 = session } }
    public func delete() throws { stored.withLock { $0 = nil } }
}

/// The account session where the app and its extensions both find it: one item in the shared
/// Keychain group (the same group and access class as the device key, `SharedDeviceTokenStore`).
/// A build without the shared group (no entitlement: unsigned, free team) keeps it in the app's
/// own item instead; the extensions then say "Studio'yu aç".
public final class SharedAccountSessionStore: AccountSessionStore {
    public static let sharedAccount = "shared-account-session"
    public static let appAccount = "account-session"

    private let shared: (any AccountSessionStore)?
    private let appOnly: any AccountSessionStore
    private let sharedUsable: Mutex<Bool>

    public init(shared: (any AccountSessionStore)?, appOnly: any AccountSessionStore) {
        self.shared = shared
        self.appOnly = appOnly
        sharedUsable = Mutex(shared != nil)
    }

    /// The store every target uses (service = the app's base bundle id).
    public static func standard(container: StudioSharedContainer = .current) -> SharedAccountSessionStore {
        let service = container.baseBundleId
        return SharedAccountSessionStore(
            shared: container.keychainGroup.map { KeychainAccountSessionStore(service: service, account: sharedAccount, accessGroup: $0) },
            appOnly: KeychainAccountSessionStore(service: service, account: appAccount))
    }

    private var usableShared: (any AccountSessionStore)? {
        sharedUsable.withLock { $0 } ? shared : nil
    }

    private func sharedFailed(_ error: any Error) -> Bool {
        guard SharedDeviceTokenStore.isMissingEntitlement(error) else { return false }
        sharedUsable.withLock { $0 = false }
        return true
    }

    public func load() throws -> AccountSession? {
        if let shared = usableShared {
            do {
                if let found = try shared.load() { return found }
            } catch {
                if !sharedFailed(error) { throw error }
            }
        }
        return try appOnly.load()
    }

    public func save(_ session: AccountSession) throws {
        if let shared = usableShared {
            do {
                try shared.save(session)
                try? appOnly.delete()
                return
            } catch {
                if !sharedFailed(error) { throw error }
            }
        }
        try appOnly.save(session)
    }

    public func delete() throws {
        if let shared = usableShared {
            do { try shared.delete() } catch { if !sharedFailed(error) { throw error } }
        }
        try appOnly.delete()
    }

    /// Where the session lives now (shared with the extensions or the app's own item).
    public var location: SharedDeviceTokenStore.Location {
        if let shared = usableShared, (try? shared.load()) != nil { return .shared }
        if (try? appOnly.load()) != nil { return .appOnly }
        return .none
    }
}

/// `Authorization: Bearer sus_…` while signed in; nothing otherwise.
public struct AccountSessionAuth: AuthProvider {
    public var store: any AccountSessionStore

    public init(store: any AccountSessionStore) {
        self.store = store
    }

    public func headers() async throws -> [String: String] {
        guard let session = try store.load() else { return [:] }
        return ["Authorization": "Bearer \(session.token)"]
    }
}

/// The cloud API's address: the default and how a typed one is checked (https only).
public enum CloudServer {
    public static let defaultURL = URL(string: "https://studio-api.burakkoc.net")!

    /// A typed address as the API's origin: `https://host[:port]` (a bare host gets https; any
    /// path, query or trailing slash is dropped). Anything not https is refused.
    public static func normalize(_ text: String) throws(StudioAPIError) -> URL {
        var trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { throw .invalidConfiguration("Sunucu adresini gir.") }
        if !trimmed.contains("://") { trimmed = "https://" + trimmed }
        guard let components = URLComponents(string: trimmed), let host = components.host, !host.isEmpty else {
            throw .invalidConfiguration("Sunucu adresi geçersiz.")
        }
        guard components.scheme?.lowercased() == "https" else {
            throw .invalidConfiguration("Sunucu adresi https:// ile başlamalı.")
        }
        var origin = URLComponents()
        origin.scheme = "https"
        origin.host = host.lowercased()
        origin.port = components.port
        guard let url = origin.url else { throw .invalidConfiguration("Sunucu adresi geçersiz.") }
        return url
    }

    /// The host (and port) for display.
    public static func display(_ url: URL) -> String {
        guard let host = url.host() else { return url.absoluteString }
        return url.port.map { "\(host):\($0)" } ?? host
    }
}

/// What an account client does when the API refuses a request (cloud mode, one place for the
/// whole app; `APIClient.setSessionHooks`).
public struct AccountSessionHooks: Sendable {
    /// `403 reauth_required`: ask for the password and `POST /api/auth/reauth`; true when it
    /// worked and the request should be sent again (once).
    public var reauthenticate: @Sendable (APIClient) async -> Bool
    /// `401` (the session ended, was revoked or expired): forget it and sign in again.
    public var sessionRejected: @Sendable () async -> Void

    public init(reauthenticate: @escaping @Sendable (APIClient) async -> Bool, sessionRejected: @escaping @Sendable () async -> Void) {
        self.reauthenticate = reauthenticate
        self.sessionRejected = sessionRejected
    }

    /// Paths whose 401 means a wrong password (or invite), not a dead session. "Hesabımı sil"
    /// (`/api/auth/account/delete`) is one: a mistyped password must not sign the phone out.
    public static func isCredentialCheck(_ path: String) -> Bool {
        path == "/api/auth/login" || path == "/api/auth/reauth" || path == "/api/auth/password"
            || path == "/api/auth/bootstrap" || path.hasPrefix("/api/auth/invites/")
            || path == "/api/auth/account/delete"
    }
}

/// Sign in to the cloud API (`POST /api/auth/login`) with a username (or an older account's
/// e-mail): the session record to keep. The password goes into this one request only.
public enum AccountSignIn {
    public static func signIn(
        server: URL, identifier: String, password: String, deviceName: String, platform: SessionPlatform = .ios,
        session: URLSession = .shared
    ) async throws(StudioAPIError) -> AccountSession {
        let normalized = try CloudServer.normalize(server.absoluteString)
        let trimmed = identifier.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { throw .invalidConfiguration("Kullanıcı adını gir.") }
        guard !password.isEmpty else { throw .invalidConfiguration("Parolanı gir.") }
        let name = String(deviceName.trimmingCharacters(in: .whitespacesAndNewlines).prefix(80))
        let client = APIClient(baseURL: normalized, auth: NoAuth(), session: session)
        let issued = try await client.login(LoginRequest(
            identifier: trimmed, password: password, deviceName: name.isEmpty ? "iPhone" : name, platform: platform))
        return AccountSession(issued: issued, serverURL: normalized)
    }
}
