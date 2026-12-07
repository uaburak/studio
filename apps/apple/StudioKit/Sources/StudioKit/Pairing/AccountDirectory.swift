import Foundation
import Security
import Synchronization

// The account directory in the cloud (apps/api/src/routes/directory.ts): which computers a
// Google account signed in on, and where they can be reached. The phone signs in with its
// Google id_token, lists its own account's computers, and asks for a short-lived ticket signed
// for one of them; the computer checks that ticket offline (`POST /api/pairing/ticket`). No
// content ever goes through the directory, and one account never sees another's computers.

/// `DirectoryAccount`.
public struct DirectoryAccount: Codable, Sendable, Equatable {
    public var id: EntityID
    public var email: String
    public var name: String
    /// Google's profile picture (https), nil when the account has none.
    public var pictureUrl: String?

    public init(id: EntityID, email: String, name: String, pictureUrl: String? = nil) {
        self.id = id
        self.email = email
        self.name = name
        self.pictureUrl = pictureUrl
    }
}

/// `ComputerRoutes`: the subset of `MacRoutes` the directory keeps.
public struct DirectoryComputerRoutes: Codable, Sendable, Equatable, Hashable {
    public var lanAddresses: [String]
    public var lanPort: Int?
    public var bonjourName: String?
    public var tunnelUrl: URL?

    public init(lanAddresses: [String] = [], lanPort: Int? = nil, bonjourName: String? = nil, tunnelUrl: URL? = nil) {
        self.lanAddresses = lanAddresses
        self.lanPort = lanPort
        self.bonjourName = bonjourName
        self.tunnelUrl = tunnelUrl
    }
}

/// `DirectoryComputer`: one computer of the signed-in account.
public struct DirectoryComputer: Codable, Sendable, Equatable, Identifiable {
    public var id: EntityID
    public var name: String
    /// `macos`, `windows` or `linux`.
    public var platform: String
    /// The computer's host id (`HealthResponse.instance`).
    public var macId: String?
    public var routes: DirectoryComputerRoutes
    public var tunnelManaged: Bool
    public var lastSeenAt: Date?
    public var createdAt: Date

    public init(id: EntityID, name: String, platform: String, macId: String?, routes: DirectoryComputerRoutes,
                tunnelManaged: Bool = false, lastSeenAt: Date? = nil, createdAt: Date) {
        self.id = id
        self.name = name
        self.platform = platform
        self.macId = macId
        self.routes = routes
        self.tunnelManaged = tunnelManaged
        self.lastSeenAt = lastSeenAt
        self.createdAt = createdAt
    }

    /// The routes as the pairing code path knows them.
    public var macRoutes: MacRoutes {
        MacRoutes(macName: name, macId: macId, lanAddresses: routes.lanAddresses, lanPort: routes.lanPort,
                  bonjourName: routes.bonjourName, tunnelUrl: routes.tunnelUrl)
    }

    /// "Mac", "Windows" or "Linux" for the picker.
    public var platformTitle: String {
        switch platform {
        case "macos": "Mac"
        case "windows": "Windows"
        case "linux": "Linux"
        default: platform
        }
    }
}

struct DirectoryComputerList: Codable, Sendable {
    var items: [DirectoryComputer]
}

/// `DirectorySession`: the phone's directory session (`sds_…`, secret) and its account.
public struct DirectorySession: Codable, Sendable, Equatable {
    public var token: String
    public var expiresAt: Date
    public var account: DirectoryAccount

    public init(token: String, expiresAt: Date, account: DirectoryAccount) {
        self.token = token
        self.expiresAt = expiresAt
        self.account = account
    }

    public func isExpired(now: Date = .now) -> Bool { expiresAt <= now }
}

/// `PairTicketIssued`.
public struct PairTicketIssued: Codable, Sendable, Equatable {
    public var ticket: String
    public var expiresAt: Date
    public var computer: DirectoryComputer
}

/// `PairingTicketClaim`: what the phone sends to the computer.
public struct PairingTicketClaim: Codable, Sendable, Equatable {
    public var ticket: String
    public var deviceName: String
    public var platform: DevicePlatform
    public var replacesToken: String?

    public init(ticket: String, deviceName: String, platform: DevicePlatform = .current, replacesToken: String? = nil) {
        self.ticket = ticket
        self.deviceName = deviceName
        self.platform = platform
        self.replacesToken = replacesToken
    }
}

private struct PhoneSignInBody: Encodable, Sendable {
    var idToken: String
    var deviceName: String
}

private struct PairTicketRequestBody: Encodable, Sendable {
    var deviceName: String
    var platform: DevicePlatform
}

private struct OkBody: Decodable, Sendable {
    var ok: Bool
}

/// `Authorization: Bearer <directory session>`.
struct DirectoryTokenAuth: AuthProvider {
    var token: String
    func headers() async throws -> [String: String] { ["Authorization": "Bearer \(token)"] }
}

/// Talks to the directory (the cloud API, not the computer).
public struct AccountDirectoryClient: Sendable {
    /// `DEFAULT_DIRECTORY_URL` in the contract.
    public static let defaultURL = URL(string: "https://studio-api.burakkoc.net")!

    public var baseURL: URL
    public var session: URLSession

    public init(baseURL: URL = AccountDirectoryClient.defaultURL, session: URLSession = .shared) {
        self.baseURL = baseURL
        self.session = session
    }

    private func api(token: String) -> APIClient {
        APIClient(baseURL: baseURL, auth: DirectoryTokenAuth(token: token), session: session)
    }

    /// `POST /auth/google/id-token`: the id_token of the iOS client for a directory session.
    public func signIn(idToken: String, deviceName: String) async throws(StudioAPIError) -> DirectorySession {
        let name = try PairingClient.cleanDeviceName(deviceName)
        let client = APIClient(baseURL: baseURL, auth: NoAuth(), session: session)
        do {
            return try await client.send(DirectorySession.self, .post, "/auth/google/id-token",
                                         body: PhoneSignInBody(idToken: idToken, deviceName: name))
        } catch {
            throw Self.directoryError(error)
        }
    }

    /// `GET /directory/computers`: this account's computers, most recently seen first.
    public func computers(token: String) async throws(StudioAPIError) -> [DirectoryComputer] {
        let client = api(token: token)
        do {
            return try await client.get(DirectoryComputerList.self, "/directory/computers").items
        } catch {
            throw Self.directoryError(error)
        }
    }

    /// `POST /directory/computers/{id}/pair-ticket`: a two-minute ticket for that computer.
    public func pairTicket(computerId: EntityID, deviceName: String, platform: DevicePlatform = .current,
                           token: String) async throws(StudioAPIError) -> PairTicketIssued {
        let name = try PairingClient.cleanDeviceName(deviceName)
        let client = api(token: token)
        let id = computerId.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed) ?? computerId
        do {
            return try await client.send(PairTicketIssued.self, .post, "/directory/computers/\(id)/pair-ticket",
                                         body: PairTicketRequestBody(deviceName: name, platform: platform))
        } catch {
            throw Self.directoryError(error)
        }
    }

    /// `POST /directory/sign-out`: ends this phone's directory session.
    public func signOut(token: String) async throws(StudioAPIError) {
        let client = api(token: token)
        do {
            _ = try await client.send(OkBody.self, .post, "/directory/sign-out")
        } catch {
            throw Self.directoryError(error)
        }
    }

    /// The directory's own Turkish messages instead of the Mac-centric generic ones.
    static func directoryError(_ error: StudioAPIError) -> StudioAPIError {
        switch error {
        case .server(401, _, _, _), .unauthorized(401):
            return .invalidConfiguration("Google oturumunun süresi doldu. Yeniden Google ile giriş yap.")
        case .server(let status, _, let message, _) where !message.isEmpty && (status < 500 || status == 503):
            // The directory answers in Turkish for people (allow-list, missing computer, keys).
            return .invalidConfiguration(message)
        case .offline, .timedOut, .transport:
            return .invalidConfiguration("Studio hesap sunucusuna ulaşılamadı. İnternet bağlantını kontrol et.")
        default:
            return error
        }
    }
}

// MARK: - Where the directory session lives

public protocol DirectorySessionStore: Sendable {
    func load() throws -> DirectorySession?
    func save(_ session: DirectorySession) throws
    func delete() throws
}

/// Generic-password Keychain item (this device only, never synced).
public struct KeychainDirectorySessionStore: DirectorySessionStore {
    public var service: String
    public var account: String
    public var accessGroup: String?

    public init(service: String = Bundle.main.bundleIdentifier ?? "studio", account: String = "directory-session", accessGroup: String? = nil) {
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

    public func load() throws -> DirectorySession? {
        var query = baseQuery
        query[kSecReturnData as String] = true
        query[kSecMatchLimit as String] = kSecMatchLimitOne
        var result: CFTypeRef?
        let status = SecItemCopyMatching(query as CFDictionary, &result)
        if status == errSecItemNotFound { return nil }
        guard status == errSecSuccess, let data = result as? Data else { throw KeychainError(status: status) }
        return try? JSONDecoder().decode(DirectorySession.self, from: data)
    }

    public func save(_ session: DirectorySession) throws {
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
public final class InMemoryDirectorySessionStore: DirectorySessionStore {
    private let stored: Mutex<DirectorySession?>

    public init(_ session: DirectorySession? = nil) {
        stored = Mutex(session)
    }

    public func load() throws -> DirectorySession? { stored.withLock { $0 } }
    public func save(_ session: DirectorySession) throws { stored.withLock { $0 = session } }
    public func delete() throws { stored.withLock { $0 = nil } }
}
