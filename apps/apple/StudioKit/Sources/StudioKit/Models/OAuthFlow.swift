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

/// `POST /api/social-accounts/oauth/start` (owner, step-up).
public struct OAuthFlowStart: Encodable, Sendable, Hashable {
    public var platform: OAuthPlatform
    public var brandId: EntityID
    /// Meta App ID or LinkedIn Client ID.
    public var clientId: String
    /// App / Client Secret: sealed on the flow, used once at the redirect, then wiped. Meta may
    /// leave it out when the API has its own secret for the same App ID.
    public var clientSecret: String?

    public init(platform: OAuthPlatform, brandId: EntityID, clientId: String, clientSecret: String? = nil) {
        self.platform = platform
        self.brandId = brandId
        self.clientId = clientId.trimmingCharacters(in: .whitespacesAndNewlines)
        let secret = clientSecret?.trimmingCharacters(in: .whitespacesAndNewlines)
        self.clientSecret = secret?.isEmpty == false ? secret : nil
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
