import Foundation

// social-account.ts, "Cloud connect flow": in cloud mode Facebook Login and LinkedIn OAuth come
// back to the cloud API, not to the Mac. The owner starts a flow (step-up), opens its login page,
// follows the flow while the browser is open and, for Meta, sends the Page pick. No token ever
// reaches the phone.

/// `OAuthPlatform`: which login a flow runs.
public enum OAuthPlatform: String, OpenEnum {
    case meta, linkedin
    case unknown

    public var label: String {
        switch self {
        case .meta: "Instagram ve Facebook"
        case .linkedin: "LinkedIn"
        case .unknown: "Hesap"
        }
    }
}

/// `OAuthFlowStatus`.
public enum OAuthFlowStatus: String, OpenEnum {
    /// The login page is (to be) open; waiting for the redirect.
    case pending
    /// The redirect came; the code is being exchanged.
    case exchanging
    /// Meta: the Pages are listed; waiting for the owner's pick.
    case ready
    case connected, failed, cancelled, expired
    case unknown

    /// The login is still going on in the browser (the app follows it).
    public var isFollowing: Bool { self == .pending || self == .exchanging }

    /// Nothing more will happen to the flow.
    public var isFinished: Bool {
        switch self {
        case .connected, .failed, .cancelled, .expired, .unknown: true
        case .pending, .exchanging, .ready: false
        }
    }
}

/// `OAuthFlow`: where a connect flow stands.
public struct OAuthFlow: Codable, Sendable, Hashable, Identifiable {
    public var id: EntityID
    public var platform: OAuthPlatform
    public var brandId: EntityID
    public var status: OAuthFlowStatus
    public var expiresAt: Date
    /// Meta, `ready`: the Pages to pick from (never their tokens).
    public var pages: [MetaDiscoveredPage]
    /// Meta: requested permissions the user did not grant.
    public var missingScopes: [String]
    public var longLived: Bool
    /// `connected`: the accounts that were connected.
    public var connectedAccounts: [SocialAccount]
    /// `failed`: why (Turkish).
    public var error: String?

    public init(
        id: EntityID, platform: OAuthPlatform, brandId: EntityID, status: OAuthFlowStatus, expiresAt: Date,
        pages: [MetaDiscoveredPage] = [], missingScopes: [String] = [], longLived: Bool = false,
        connectedAccounts: [SocialAccount] = [], error: String? = nil
    ) {
        self.id = id
        self.platform = platform
        self.brandId = brandId
        self.status = status
        self.expiresAt = expiresAt
        self.pages = pages
        self.missingScopes = missingScopes
        self.longLived = longLived
        self.connectedAccounts = connectedAccounts
        self.error = error
    }

    enum CodingKeys: String, CodingKey {
        case id, platform, brandId, status, expiresAt, pages, missingScopes, longLived, connectedAccounts, error
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        id = try c.decode(EntityID.self, forKey: .id)
        platform = try c.decode(OAuthPlatform.self, forKey: .platform)
        brandId = try c.decode(EntityID.self, forKey: .brandId)
        status = try c.decode(OAuthFlowStatus.self, forKey: .status)
        expiresAt = try c.decode(Date.self, forKey: .expiresAt)
        pages = try c.decodeIfPresent([MetaDiscoveredPage].self, forKey: .pages) ?? []
        missingScopes = try c.decodeIfPresent([String].self, forKey: .missingScopes) ?? []
        longLived = try c.decodeIfPresent(Bool.self, forKey: .longLived) ?? false
        connectedAccounts = try c.decodeIfPresent([SocialAccount].self, forKey: .connectedAccounts) ?? []
        error = try c.decodeIfPresent(String.self, forKey: .error)
    }
}

/// `OAuthReturnTo`: where the browser goes when the redirect is done — never a free URL, one of
/// these fixed places, with only the flow's id and status (`?flow=…&status=…`).
public enum OAuthReturnTo: String, OpenEnum {
    /// `studio://oauth-done`: the app's own scheme, so `ASWebAuthenticationSession` closes by itself.
    case app
    /// The web app's page on the API's origin.
    case web
    case unknown
}

/// `POST /api/social-accounts/oauth/start` (owner, step-up).
public struct OAuthFlowStart: Encodable, Sendable, Hashable {
    public var platform: OAuthPlatform
    public var brandId: EntityID
    /// Meta App ID or LinkedIn Client ID.
    public var clientId: String
    /// App / Client Secret: sealed on the flow, used once at the redirect, then wiped. May be left
    /// out when the API has its own secret for the same ID (`OAuthAppConfig.secretConfigured`).
    public var clientSecret: String?
    /// After the redirect the browser comes back to the app (`studio://oauth-done`).
    public var returnTo: OAuthReturnTo?

    public init(platform: OAuthPlatform, brandId: EntityID, clientId: String, clientSecret: String? = nil, returnTo: OAuthReturnTo? = nil) {
        self.platform = platform
        self.brandId = brandId
        self.clientId = clientId.trimmingCharacters(in: .whitespacesAndNewlines)
        let secret = clientSecret?.trimmingCharacters(in: .whitespacesAndNewlines)
        self.clientSecret = secret?.isEmpty == false ? secret : nil
        self.returnTo = returnTo
    }
}

/// `GET /api/social-accounts/oauth/config` (cloud mode, the owner only): the Meta App ID and the
/// LinkedIn Client ID the cloud keeps, and whether it holds the matching secret. A secret's value
/// never leaves the server.
public struct OAuthAppConfig: Codable, Sendable, Hashable {
    public struct Meta: Codable, Sendable, Hashable {
        public var appId: String?
        public var secretConfigured: Bool

        public init(appId: String?, secretConfigured: Bool) {
            self.appId = appId
            self.secretConfigured = secretConfigured
        }
    }

    public struct LinkedIn: Codable, Sendable, Hashable {
        public var clientId: String?
        public var secretConfigured: Bool

        public init(clientId: String?, secretConfigured: Bool) {
            self.clientId = clientId
            self.secretConfigured = secretConfigured
        }
    }

    public var meta: Meta
    public var linkedin: LinkedIn

    public init(meta: Meta, linkedin: LinkedIn) {
        self.meta = meta
        self.linkedin = linkedin
    }

    /// The ID the cloud keeps for `platform` (nil: none).
    public func clientId(for platform: OAuthPlatform) -> String? {
        let raw: String? = switch platform {
        case .meta: meta.appId
        case .linkedin: linkedin.clientId
        case .unknown: nil
        }
        let id = raw?.trimmingCharacters(in: .whitespacesAndNewlines)
        return id?.isEmpty == false ? id : nil
    }

    /// The cloud holds the secret for exactly this ID: the start may leave `clientSecret` out
    /// (another ID needs its own).
    public func hasSecret(for platform: OAuthPlatform, clientId: String) -> Bool {
        let configured = switch platform {
        case .meta: meta.secretConfigured
        case .linkedin: linkedin.secretConfigured
        case .unknown: false
        }
        let typed = clientId.trimmingCharacters(in: .whitespacesAndNewlines)
        return configured && !typed.isEmpty && self.clientId(for: platform) == typed
    }
}

/// The redirect's way back to the app for a flow started with `returnTo: .app`:
/// `studio://oauth-done?flow=<id>&status=<ready|connected|failed>` — only the flow's id and its
/// status, never a code or a token. Anyone can open such a link, so the status is never trusted:
/// the app takes it only for the flow it started itself, and then reads the flow from the API.
public struct OAuthAppReturn: Sendable, Hashable {
    public static let scheme = "studio"
    public static let host = "oauth-done"

    public var flowId: EntityID
    /// As the link says it (only a hint: the API's answer decides).
    public var status: OAuthFlowStatus

    public init?(url: URL) {
        guard Self.isReturnLink(url),
              let items = URLComponents(url: url, resolvingAgainstBaseURL: false)?.queryItems,
              let flow = items.first(where: { $0.name == "flow" })?.value?.trimmingCharacters(in: .whitespacesAndNewlines),
              !flow.isEmpty else { return nil }
        flowId = flow
        status = items.first { $0.name == "status" }?.value.flatMap { OAuthFlowStatus(rawValue: $0) } ?? .unknown
    }

    /// `studio://oauth-done…`, valid or not (the app's link handling leaves it alone).
    public static func isReturnLink(_ url: URL) -> Bool {
        url.scheme?.lowercased() == scheme && url.host()?.lowercased() == host
    }
}

/// `OAuthFlowStarted`: the flow and the login page to open.
public struct OAuthFlowStarted: Codable, Sendable, Hashable {
    public var flow: OAuthFlow
    /// Open this in the browser.
    public var authorizeUrl: URL
    /// The redirect URI the Meta / LinkedIn app must list exactly.
    public var redirectUri: String

    public init(flow: OAuthFlow, authorizeUrl: URL, redirectUri: String) {
        self.flow = flow
        self.authorizeUrl = authorizeUrl
        self.redirectUri = redirectUri
    }
}

/// `POST /api/social-accounts/oauth/{id}/confirm` (Meta): the Pages / Instagram accounts to connect.
public struct OAuthFlowConfirm: Encodable, Sendable, Hashable {
    public var selections: [MetaPageSelection]

    public init(selections: [MetaPageSelection]) {
        self.selections = selections
    }
}
