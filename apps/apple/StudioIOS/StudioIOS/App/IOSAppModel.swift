import Foundation
import Network
import Observation
import StudioKit
import UIKit

/// Settings kept on the phone (UserDefaults + the paired device token in the Keychain).
///
/// What the share extension and the widget also read (the token, the extra remote address, the
/// last brand) lives in the App Group's defaults and the shared Keychain item when the build has
/// them (`StudioSharedContainer`); values saved before move there on first launch.
@MainActor
@Observable
final class IOSAppSettings {
    nonisolated static let appearanceKey = "studio.ios.appearance"
    nonisolated static let remoteEnabledKey = SharedSettingsKeys.remoteEnabled
    nonisolated static let remoteURLKey = SharedSettingsKeys.remoteURL
    nonisolated static let sampleKey = "StudioSampleData"
    nonisolated static let brandKey = SharedSettingsKeys.lastBrand
    nonisolated static let noticePrefix = "studio.ios.notices."
    nonisolated static let lastBackgroundKey = "studio.ios.notices.lastCheck"
    /// When the background pass last read the social accounts' tokens (Y13).
    nonisolated static let lastTokenCheckKey = "studio.ios.notices.lastTokenCheck"
    nonisolated static let ownerNameKey = "studio.ios.ownerName"
    /// Size limit of the media cache in bytes (Ayarlar → Depolama).
    nonisolated static let mediaCacheLimitKey = "studio.ios.mediaCacheLimit"
    /// "Seni bekliyor" notices already shown (by the app or the background check), newest last.
    nonisolated static let announcedKey = "studio.ios.notices.announced"
    /// A placeholder only: there is no default address, the owner types the Mac's tunnel address.
    nonisolated static let remoteURLExample = "https://studio.ornek.com"
    /// The cloud server typed on the sign-in screen last time (no secret; the session is in the Keychain).
    nonisolated static let cloudServerKey = "studio.ios.cloudServer"
    /// The e-mail of the last sign-in, offered again (never the password).
    nonisolated static let cloudEmailKey = "studio.ios.cloudEmail"

    @ObservationIgnored let defaults: UserDefaults
    /// The App Group's defaults (or `defaults` without it): what the extensions read too.
    @ObservationIgnored let sharedDefaults: UserDefaults
    @ObservationIgnored let tokenStore: any DeviceTokenStore
    /// The cloud account session (shared Keychain item; the widget and the share sheet read it too).
    @ObservationIgnored let accountStore: any AccountSessionStore
    /// The Google account directory session (`sds_…`, the app's own Keychain item): lists this
    /// account's computers and asks for pairing tickets. Never the Google password or tokens.
    @ObservationIgnored let directoryStore: any DirectorySessionStore
    let useSampleData: Bool
    @ObservationIgnored let agentStore: AgentSelectionStore

    var appearance: IOSAppearancePreference {
        didSet { defaults.set(appearance.rawValue, forKey: Self.appearanceKey) }
    }

    /// Gelişmiş → "Ek uzak adres": also try `remoteURLString` when looking for the Mac (after
    /// the addresses the Mac itself sent, which include its tunnel when it has one).
    var useRemoteControlURL: Bool {
        didSet { sharedDefaults.set(useRemoteControlURL, forKey: Self.remoteEnabledKey) }
    }

    var remoteURLString: String {
        didSet { sharedDefaults.set(remoteURLString, forKey: Self.remoteURLKey) }
    }

    /// The owner's first name for the home greeting ("" = guess from the paired Mac's name).
    var ownerName: String {
        didSet { defaults.set(ownerName, forKey: Self.ownerNameKey) }
    }

    /// Bumped when the Keychain credential changes (pairing, forgetting), so views refresh.
    private(set) var credentialRevision = 0

    /// Notification switches per category (all on by default).
    private(set) var noticeCategories: [ActivityNotice.Category: Bool] = [:]

    /// `sharedDefaults` nil: the App Group's defaults for the real app (old values moved there
    /// once), `defaults` itself in tests. The default token store is the shared Keychain item
    /// (moved from the app's own item on first read).
    init(
        defaults: UserDefaults = .standard,
        sharedDefaults: UserDefaults? = nil,
        tokenStore: (any DeviceTokenStore)? = nil,
        accountStore: (any AccountSessionStore)? = nil,
        directoryStore: (any DirectorySessionStore)? = nil,
        useSampleData: Bool? = nil
    ) {
        self.defaults = defaults
        let shared = sharedDefaults ?? (defaults === UserDefaults.standard ? SharedDefaults.store(fallback: defaults) : defaults)
        self.sharedDefaults = shared
        self.tokenStore = tokenStore ?? SharedDeviceTokenStore.standard()
        self.accountStore = accountStore ?? SharedAccountSessionStore.standard()
        // Tests that bring their own stores get an in-memory one (never the real Keychain).
        self.directoryStore = directoryStore
            ?? (tokenStore == nil ? KeychainDirectorySessionStore() : InMemoryDirectorySessionStore())
        self.agentStore = AgentSelectionStore(defaults: defaults, prefix: "studio.ios.agent")
        self.appearance = IOSAppearancePreference(rawValue: defaults.string(forKey: Self.appearanceKey) ?? "") ?? .system
        self.useRemoteControlURL = shared.bool(forKey: Self.remoteEnabledKey)
        self.remoteURLString = shared.string(forKey: Self.remoteURLKey) ?? ""
        self.ownerName = defaults.string(forKey: Self.ownerNameKey) ?? ""
        let launchSample = ProcessInfo.processInfo.arguments.drop { $0 != "-StudioSampleData" }.dropFirst().first?.uppercased() == "YES"
        #if DEBUG
        // `-StudioSamplePictures <folder>`: the sample posts show these pictures (simulator only).
        if let folder = ProcessInfo.processInfo.arguments.drop(while: { $0 != "-StudioSamplePictures" }).dropFirst().first {
            let url = URL(fileURLWithPath: folder)
            let files = (try? FileManager.default.contentsOfDirectory(at: url, includingPropertiesForKeys: nil)) ?? []
            SampleImages.realPictures = files
                .filter { ["jpg", "jpeg", "png"].contains($0.pathExtension.lowercased()) }
                .sorted { $0.lastPathComponent < $1.lastPathComponent }
                .compactMap { try? Data(contentsOf: $0) }
        }
        #endif
        self.useSampleData = useSampleData ?? (launchSample || defaults.bool(forKey: Self.sampleKey))
        for category in ActivityNotice.Category.allCases {
            noticeCategories[category] = defaults.object(forKey: Self.noticePrefix + category.rawValue) as? Bool ?? true
        }
    }

    var pairingClient: PairingClient { PairingClient(store: tokenStore) }

    var savedCredential: DeviceCredential? {
        _ = credentialRevision
        return pairingClient.credential()
    }

    /// The cloud account this phone is signed in to (nil: signed out).
    var accountSession: AccountSession? {
        _ = credentialRevision
        return try? accountStore.load()
    }

    /// Which ways this phone may use (`StudioPathPlan`): the owner with an account and a
    /// pairing tries the Mac first and uses the cloud when the Mac does not answer; a customer
    /// or an Admin is cloud only; a phone that is only paired uses the Mac.
    var pathPlan: StudioPathPlan {
        StudioPathPlan.make(account: accountSession, hasPairing: savedCredential != nil)
    }

    /// The way the owner's phone switched to (`macThenCloud` only; nil: the Mac first). Not
    /// kept across launches: every launch tries the Mac first.
    var activeMode: ConnectionMode?

    /// The way in use: the Mac or the cloud for the owner with both (`activeMode`), the cloud
    /// for an account alone, the Mac when only paired, and cloud (sign in) when neither.
    var connectionMode: ConnectionMode {
        pathPlan.mode(active: activeMode)
    }

    /// Signed in (cloud) or paired (Mac), for the current mode.
    var hasConnectionRecord: Bool {
        connectionMode == .cloud ? accountSession != nil : savedCredential != nil
    }

    /// Signed in, paired, or on sample data: the app can talk to Studio.
    var isConnectedSetup: Bool { useSampleData || accountSession != nil || savedCredential != nil }

    /// The sign-in screen's server field (the last one used, else the default).
    var cloudServerText: String {
        get { defaults.string(forKey: Self.cloudServerKey) ?? CloudServer.defaultURL.absoluteString }
        set { defaults.set(newValue, forKey: Self.cloudServerKey) }
    }

    var lastCloudEmail: String {
        get { defaults.string(forKey: Self.cloudEmailKey) ?? "" }
        set { defaults.set(newValue, forKey: Self.cloudEmailKey) }
    }

    var remoteURL: URL? {
        let trimmed = remoteURLString.trimmingCharacters(in: .whitespacesAndNewlines)
        guard let url = URL(string: trimmed), url.scheme == "http" || url.scheme == "https", url.host != nil else { return nil }
        return url
    }

    /// The extra address to try (Gelişmiş), when switched on and valid.
    var manualRemoteURL: URL? { useRemoteControlURL ? remoteURL : nil }

    /// Where requests start out: the address that answered last time. The connection manager
    /// moves the client when the Mac answers somewhere else.
    var activeBaseURL: URL? {
        savedCredential?.serverURL ?? manualRemoteURL
    }

    /// The client for the current mode: the cloud address with the account's bearer, or the
    /// Mac's last answering address with the device key.
    func makeClient() -> APIClient {
        if connectionMode == .cloud, let account = accountSession {
            return APIClient(baseURL: account.serverURL, auth: AccountSessionAuth(store: accountStore))
        }
        return APIClient(baseURL: activeBaseURL ?? APIClient.localDefaultURL, auth: DeviceTokenAuth(store: tokenStore))
    }

    /// Streams against the cloud poll over HTTP at most every 30 s while their socket is down.
    var streamDependencies: StreamDependencies {
        connectionMode == .cloud ? .cloud() : StreamDependencies()
    }

    func credentialChanged() { credentialRevision += 1 }

    /// A successful sign-in: keep only the session (never the password). The owner keeps the
    /// Mac pairing (the Mac first, the cloud when it is off); any other account forgets it on
    /// this phone (it stays revocable on the Mac).
    func saveAccountSession(_ session: AccountSession) throws {
        try accountStore.save(session)
        if !RoleSurface(access: session.effectiveAccess).isOwner { try? pairingClient.forget() }
        activeMode = nil
        lastCloudEmail = session.email
        cloudServerText = session.serverURL.absoluteString
        credentialChanged()
    }

    /// Sign out on this phone (the Keychain item goes, and with it the widget's last snapshot and
    /// the share sheet's brand list: nothing another account saw stays behind).
    func forgetAccountSession() {
        try? accountStore.delete()
        activeMode = nil
        clearSharedScope()
        credentialChanged()
    }

    /// What the extensions keep for the account (the share sheet's brand list and last brand, the
    /// widget's snapshot): gone on sign-out and when the role or brands change under a session.
    func clearSharedScope() {
        lastBrandId = nil
        SharedBrand.save([], to: sharedDefaults)
        if !useSampleData { WidgetSnapshotCache.standard().clear() }
    }

    func forgetPairing() {
        try? pairingClient.forget()
        activeMode = nil
        credentialChanged()
    }

    // MARK: Disk cache

    /// The cache folder name of this server + account (the Mac: its id); nil when there is
    /// nothing to keep (signed out, sample data).
    var cacheScope: String? {
        if useSampleData { return nil }
        // The paired Mac (the owner's data): its own folder, read only while connected to it.
        if connectionMode == .mac, let credential = savedCredential {
            return StudioCacheScope.name(server: URL(string: "studio-mac://local")!, account: credential.macId ?? "mac")
        }
        // The account, its role and (Admin, customer) its brands: another role or brand set
        // starts from an empty folder and the old one is deleted (`makeCaches`).
        if let account = accountSession {
            // The owner on the cloud keeps nothing: the cloud's copy is old, the two cloud
            // surfaces read live.
            if RoleSurface(access: account.effectiveAccess).isOwner { return nil }
            return StudioCacheScope.name(server: account.serverURL, account: account.cacheAccount)
        }
        return nil
    }

    var mediaCacheLimit: Int {
        get {
            let stored = defaults.integer(forKey: Self.mediaCacheLimitKey)
            return stored > 0 ? stored : MediaDiskCache.defaultLimit
        }
        set { defaults.set(newValue, forKey: Self.mediaCacheLimitKey) }
    }

    /// The disk copies for this scope: lists and versions (Application Support) and media (Caches).
    func makeCaches(client: APIClient) -> (sync: StudioSync?, media: MediaDiskCache?) {
        guard let scope = cacheScope else { return (nil, nil) }
        let files = FileManager.default
        guard let support = files.urls(for: .applicationSupportDirectory, in: .userDomainMask).first,
              let caches = files.urls(for: .cachesDirectory, in: .userDomainMask).first else { return (nil, nil) }
        let store = LocalStore(directory: LocalStore.directory(in: support, scope: scope))
        let media = MediaDiskCache(directory: MediaDiskCache.directory(in: caches, scope: scope), limitBytes: mediaCacheLimit)
        // Another account's or server's copies never stay behind.
        let mediaParent = MediaDiskCache.directory(in: caches, scope: scope).deletingLastPathComponent()
        Task.detached(priority: .utility) {
            await store.removeOtherScopes()
            for name in (try? FileManager.default.contentsOfDirectory(atPath: mediaParent.path)) ?? [] where name != scope {
                try? FileManager.default.removeItem(at: mediaParent.appendingPathComponent(name))
            }
        }
        return (StudioSync(client: client, store: store), media)
    }

    func isNoticeEnabled(_ category: ActivityNotice.Category) -> Bool { noticeCategories[category] ?? true }

    func setNotice(_ category: ActivityNotice.Category, enabled: Bool) {
        noticeCategories[category] = enabled
        defaults.set(enabled, forKey: Self.noticePrefix + category.rawValue)
    }

    /// Name typed in Settings, else a guess from the paired Mac's name (the model prefers the
    /// Claude account's name over the guess: `IOSAppModel.greetingName`).
    var greetingName: String? {
        let typed = ownerName.trimmingCharacters(in: .whitespacesAndNewlines)
        if !typed.isEmpty { return typed }
        if let account = accountSession {
            let first = account.name.split(separator: " ").first.map(String.init) ?? ""
            return first.isEmpty ? nil : first
        }
        return savedCredential.flatMap { StudioGreeting.ownerName(fromMacName: $0.serverName) }
    }

    var lastBrandId: EntityID? {
        get { sharedDefaults.string(forKey: Self.brandKey) }
        set { sharedDefaults.set(newValue, forKey: Self.brandKey) }
    }

    /// The brands the share sheet lists before the Mac answers.
    func shareBrands(_ brands: [Brand]) {
        SharedBrand.save(brands.map { SharedBrand(id: $0.id, name: $0.name) }, to: sharedDefaults)
    }

    /// Where the token lives (Gelişmiş shows whether the share sheet and widget can use it).
    var tokenLocation: SharedDeviceTokenStore.Location? {
        _ = credentialRevision
        if connectionMode == .cloud { return (accountStore as? SharedAccountSessionStore)?.location }
        return (tokenStore as? SharedDeviceTokenStore)?.location
    }
}

/// Where a notification, a link or the drawer asks the app to go.
enum IOSRoute: Equatable {
    case conversation(EntityID)
    /// The home screen: an empty new chat.
    case newConversation
    case post(EntityID)
    case posts
    /// The posts screen with a filter (the widget's "onay bekliyor" / "başarısız").
    case postsFiltered(PostListFilter)
    case calendar
    case brands
    case brand(EntityID)
    case jobs
    case settings
    /// Ayarlar → Hesaplar: a social account to connect again (a token notice, Y13).
    case socialAccounts
    /// The brand's media (N21).
    case media
    /// The brand's products (N23).
    case products
    /// The usage sheet (Claude limit decision, paid AI spend).
    case usage
    /// "iPhone'u bağla" / "Yeniden bağla": the QR scanner (with `IOSAppModel.pendingInvite`
    /// when a `studio://pair` link was opened).
    case pair
    /// "Giriş yap": the cloud sign-in screen.
    case signIn
    /// "Onay bekleyenler" (the ⋯ menu), optionally one post's.
    case approvals(contentId: EntityID?)
    /// A conversation scrolled to one of its messages (an approval request's card).
    case conversationMessage(EntityID, messageId: EntityID)
    /// A customer's conversation with the agency (nil: a new one).
    case clientConversation(EntityID?)
    /// The customer's pages.
    case clientApprovals, clientResults, clientUploads
    /// The owner while the Mac is not connected: "Yayın takvimi" and "Bulut sohbeti".
    case cloudSchedule, macOffChat
}

/// Full pages pushed over the chat from the drawer (each former tab and more).
enum IOSDestination: String, CaseIterable {
    case posts, calendar, media, products, brands, jobs, settings
    /// The customer's "Onay bekleyenler", "Sonuçlar" and "Malzeme gönder".
    case clientApprovals, clientResults, clientUploads
    /// The owner while the Mac is not connected: the cloud's publish calendar and the one
    /// "Mac kapalı" chat (the root opens that chat itself).
    case cloudSchedule, cloudChat

    /// Rows of the drawer's top list for the owner (Ayarlar is the avatar at the bottom).
    static let drawerRows: [IOSDestination] = drawerRows(for: .owner)

    /// Rows of the drawer's top list for the signed-in account's role.
    static func drawerRows(for surface: RoleSurface) -> [IOSDestination] {
        surface.drawerSections.map(IOSDestination.init(section:))
    }

    init(section: SurfaceSection) {
        switch section {
        case .profile: self = .posts
        case .calendar: self = .calendar
        case .media: self = .media
        case .products: self = .products
        case .brands: self = .brands
        case .macStatus: self = .jobs
        case .approvals: self = .clientApprovals
        case .results: self = .clientResults
        case .uploads: self = .clientUploads
        case .cloudSchedule: self = .cloudSchedule
        case .cloudChat: self = .cloudChat
        }
    }

    var title: String {
        switch self {
        case .posts: "Profil"
        case .calendar: "Takvim"
        case .media: "Medya"
        case .products: "Ürünler"
        case .brands: "Markalar"
        case .jobs: "Mac durumu"
        case .settings: "Ayarlar"
        case .clientApprovals: "Onay bekleyenler"
        case .clientResults: "Sonuçlar"
        case .clientUploads: "Malzeme gönder"
        case .cloudSchedule: MacGate.scheduleTitle
        case .cloudChat: MacGate.chatTitle
        }
    }

    var symbol: String {
        switch self {
        case .posts: "person.crop.circle"
        case .calendar: "calendar"
        case .media: "photo.on.rectangle"
        case .products: "shippingbox"
        case .brands: "building.2"
        case .jobs: "laptopcomputer"
        case .settings: "gearshape"
        case .clientApprovals: "checkmark.seal"
        case .clientResults: "chart.bar"
        case .clientUploads: "tray.and.arrow.up"
        case .cloudSchedule: "calendar.badge.clock"
        case .cloudChat: "bubble.left.and.text.bubble.right"
        }
    }

    var route: IOSRoute {
        switch self {
        case .posts: .posts
        case .calendar: .calendar
        case .media: .media
        case .products: .products
        case .brands: .brands
        case .jobs: .jobs
        case .settings: .settings
        case .clientApprovals: .clientApprovals
        case .clientResults: .clientResults
        case .clientUploads: .clientUploads
        case .cloudSchedule: .cloudSchedule
        case .cloudChat: .macOffChat
        }
    }

    /// The page for the account's role: a customer's Takvim and Hesap are its own (its data is
    /// `/api/client/*`); Profil is the same screen for everyone.
    @MainActor
    func makeController(_ app: IOSAppModel) -> UIViewController {
        if let client = app.clientModel {
            switch self {
            case .calendar: return ClientCalendarViewController(app: client)
            case .settings: return ClientAccountViewController(app: client)
            case .clientApprovals: return ClientInboxViewController(app: client)
            case .clientResults: return ClientResultsViewController(app: client)
            case .clientUploads: return ClientUploadsViewController(app: client)
            case .posts: return IOSPostsViewController(app: app)
            case .media, .products, .brands, .jobs, .cloudSchedule, .cloudChat:
                // Not offered to a customer (the drawer does not list them).
                return IOSPostsViewController(app: app)
            }
        }
        switch self {
        case .posts: return IOSPostsViewController(app: app)
        case .calendar: return IOSCalendarViewController(app: app)
        case .media: return IOSMediaViewController(app: app)
        case .products: return IOSProductsViewController(app: app)
        case .brands: return BrandsViewController(app: app)
        case .jobs: return JobsViewController(app: app)
        case .settings: return IOSSettingsViewController(app: app)
        case .clientApprovals, .clientResults, .clientUploads:
            // Customer pages without a customer session: the profile.
            return IOSPostsViewController(app: app)
        case .cloudSchedule: return CloudScheduleViewController(app: app)
        case .cloudChat:
            // The root opens the chat itself (it is made or found first); the gate meanwhile.
            return MacGateViewController(app: app)
        }
    }

    @MainActor
    func isShown(by controller: UIViewController) -> Bool {
        switch self {
        case .posts: controller is IOSPostsViewController
        case .calendar: controller is IOSCalendarViewController || controller is ClientCalendarViewController
        case .media: controller is IOSMediaViewController
        case .products: controller is IOSProductsViewController
        case .brands: controller is BrandsViewController
        case .jobs: controller is JobsViewController
        case .settings: controller is IOSSettingsViewController || controller is ClientAccountViewController
        case .clientApprovals: controller is ClientInboxViewController
        case .clientResults: controller is ClientResultsViewController
        case .clientUploads: controller is ClientUploadsViewController
        case .cloudSchedule: controller is CloudScheduleViewController
        case .cloudChat: false
        }
    }
}

/// Root observable state of `StudioIOS`.
@MainActor
@Observable
final class IOSAppModel {
    let settings: IOSAppSettings
    private(set) var conversationService: any ConversationService
    private(set) var dataService: any StudioDataService
    private(set) var isSample: Bool

    var brands: [Brand] = []
    var accounts: [SocialAccount] = []
    var conversations: [Conversation] = []
    var currentBrandId: EntityID? {
        didSet { if currentBrandId != oldValue { settings.lastBrandId = currentBrandId } }
    }
    var jobBoard = JobBoard()
    var loadError: String?
    var isLoading = false
    private(set) var hasLoaded = false
    /// Set by notifications and cross-screen links; the root navigates and clears it.
    var pendingRoute: IOSRoute?
    /// Conversation the user is looking at (no "reply ready" notice for it; its stream stays open).
    var visibleConversationId: EntityID? {
        didSet { if visibleConversationId != oldValue { visibleConversationChanged() } }
    }
    private(set) var isInForeground = true

    let images = IOSImageStore()
    let posts = IOSPostsModel()
    let calendar = IOSCalendarModel()
    /// Approval requests ("Onay bekleyenler").
    let approvals = IOSApprovalsModel()
    /// What the Ayarlar screens read and change (cached between visits).
    let settingsStore = IOSSettingsStore()
    /// The customer's data while a `client` account is signed in (nil for the owner and Admins).
    private(set) var clientModel: IOSClientModel?
    /// Test seam: the customer backend to use instead of the API.
    @ObservationIgnored private let injectedClientBackend: (any ClientBackend)?
    /// The agency's side of customer conversations (cloud owner and Admin; nil otherwise).
    @ObservationIgnored var agencyChat: (any AgencyClientChatService)?
    /// Customer conversations (the drawer's own group for the owner and Admins), newest first.
    private(set) var clientConversations: [Conversation] = []
    /// Customer conversations waiting for the agency's answer (the badge).
    private(set) var clientSummary: ClientConversationSummary = .empty
    /// Bumped whenever the connection or the signed-in account's role / brands change: the root
    /// rebuilds its home and drawer for the new surface.
    private(set) var surfaceRevision = 0
    /// Runs after every start over (`reconnect`: a sign-in, a sign-out, an ended session, another
    /// role or other brands), with the new client and surface in place: what depends on the
    /// account follows at once (the scene sets it: the phone's canvas worker).
    @ObservationIgnored var onConnectionReset: (@MainActor (IOSAppModel) -> Void)?
    /// An invite code opened from a link (`studio://invite`, `studio-client://invite`), waiting
    /// for the sign-in screen's "Davet kodum var".
    var pendingInviteToken: String?
    /// A short note for the screen on top (an invite link opened while signed in).
    var linkNotice: String?
    /// The current brand's products and posts the composer offers after `@`.
    private(set) var mentionCandidates: [EntityMentionCandidate] = []
    @ObservationIgnored private var mentionCandidatesBrandId: EntityID?
    let notifier: IOSNotifier
    private(set) var conversationModels: [EntityID: IOSConversationModel] = [:]
    @ObservationIgnored private var feedTask: Task<Void, Never>?
    @ObservationIgnored private var noticeTracker = ActivityNoticeTracker()
    /// When each opened chat was last used (`ConversationStreamPolicy` closes the oldest).
    @ObservationIgnored private var conversationUse: [EntityID: Int] = [:]
    @ObservationIgnored private var useClock = 0
    @ObservationIgnored private var trimTask: Task<Void, Never>?
    /// How long an off-screen chat keeps its stream before the trim (tests shorten it).
    @ObservationIgnored var streamTrimDelay: Duration = .seconds(5)
    /// The background grace period ended: no chat streams until the app is active again.
    @ObservationIgnored private var streamsParked = false
    @ObservationIgnored private var backgroundSince: Date?
    /// How long `SceneDelegate` keeps the streams after the app leaves the screen.
    static let backgroundGrace: TimeInterval = 25
    /// The Mac refused this phone's key: the feed and the chat streams stay stopped until a
    /// search succeeds again ("Yeniden bağla") or a new pairing.
    @ObservationIgnored private var liveWorkStopped = false

    /// Lists and versions kept on disk (nil: sample data, signed out).
    @ObservationIgnored private(set) var localSync: StudioSync?
    /// Pictures and videos kept on disk.
    @ObservationIgnored private(set) var mediaCache: MediaDiskCache?
    /// Bytes on disk (Ayarlar → Depolama), nil until measured.
    private(set) var cacheSizes: (media: Int, data: Int)?

    // Connection to the Mac (see `connectToMac`).
    /// The one client every remote service uses; its address follows the Mac.
    private(set) var client: APIClient
    /// What the connection manager is doing; `connection` turns it into the four plain states.
    private(set) var linkPhase: MacLinkPhase = .idle
    /// A `studio://pair` link waiting for the scanner sheet to confirm and pair with it.
    var pendingInvite: PairingInvite?
    /// Tries addresses (tests inject a fake probe): LAN / Bonjour ~2 s, the tunnel ~6 s.
    @ObservationIgnored var connector = StudioPathFinder.orderedConnector
    /// The Mac refused this phone's key while the owner also has the cloud: the cloud is used and
    /// the Mac is not looked for again until a new pairing.
    @ObservationIgnored private(set) var macRefused = false
    /// One look for the Mac from the cloud at a time.
    @ObservationIgnored private var macLookTask: Task<Bool, Never>?
    /// Test seam: keep the injected in-memory services when the connection starts over (a
    /// switch between the Mac and the cloud), so tests stay off the network.
    @ObservationIgnored var keepsServicesOnReconnect = false
    /// Looks for the Mac with Bonjour (tests inject a fake).
    @ObservationIgnored var locateOnNetwork: @Sendable (_ macId: String?, _ names: [String]) async -> [URL] = { macId, names in
        await StudioBrowser.locate(macId: macId, names: names)
    }
    /// Reads the Mac's current routes after a connect (tests inject a fake).
    @ObservationIgnored var fetchRoutes: @Sendable (APIClient) async -> MacRoutes? = { client in try? await client.macRoutes() }
    /// Waits between searches after a failure: 2 s, 4 s, 8 s … at most a minute.
    @ObservationIgnored var retryBackoff = Backoff(initial: .seconds(2), maximum: .seconds(60))
    /// Off in tests: no retries scheduled, no network monitor.
    @ObservationIgnored var autoRetry = true
    @ObservationIgnored private var linkTask: Task<Void, Never>?
    @ObservationIgnored private var retryTask: Task<Void, Never>?
    @ObservationIgnored private var linkFailures = 0
    @ObservationIgnored private var lastSearchAt: Date?
    @ObservationIgnored private var pathMonitor: NWPathMonitor?

    // Cloud account (see `connectToCloud`).
    /// Why the sign-in screen is shown again ("Oturumun sona erdi…"); cleared by a sign-in.
    var sessionNotice: String?
    /// Asks for the password (step-up). Tests inject an answer; nil = cancelled.
    @ObservationIgnored var passwordPrompt: @MainActor (_ message: String) async -> String? = { message in
        await IOSPasswordPrompt.ask(message: message)
    }
    /// One password prompt at a time, however many requests asked for it.
    @ObservationIgnored private var reauthTask: Task<Bool, Never>?
    /// Off in tests: the error texts follow the connection mode (process-wide wording).
    @ObservationIgnored var updatesErrorWording = !AppDelegate.isUnderTest
    /// `studio.changed` topics waiting for the short coalescing delay.
    @ObservationIgnored private var pendingChanges: Set<StudioChange.Topic> = []
    @ObservationIgnored private var pendingChangeBrands: Set<String> = []
    @ObservationIgnored private var changeTask: Task<Void, Never>?
    /// How long `studio.changed` frames are gathered before refetching (tests shorten it).
    @ObservationIgnored var changeCoalesceDelay: Duration = .milliseconds(400)
    /// Refetches `studio.changed` caused (tests read it).
    @ObservationIgnored private(set) var changeRefreshes: [StudioChange.Topic] = []
    /// The job feed stopped after the background grace period (no polling in the background).
    @ObservationIgnored private var feedParked = false

    init(
        settings: IOSAppSettings,
        conversationService: (any ConversationService)? = nil,
        dataService: (any StudioDataService)? = nil,
        notifier: IOSNotifier? = nil,
        treatAsRemote: Bool = false,
        clientBackend: (any ClientBackend)? = nil
    ) {
        self.settings = settings
        self.injectedClientBackend = clientBackend
        self.notifier = notifier ?? IOSNotifier(delivering: settings.useSampleData ? .silent : .system)
        let client = settings.makeClient()
        self.client = client
        if let conversationService, let dataService {
            self.conversationService = conversationService
            self.dataService = dataService
            // Tests may drive the connection manager over in-memory services.
            self.isSample = !treatAsRemote && conversationService is SampleBackend
        } else if settings.useSampleData {
            let sample = SampleBackend()
            self.conversationService = sample
            self.dataService = sample
            self.isSample = true
        } else {
            let caches = settings.makeCaches(client: client)
            self.localSync = caches.sync
            self.mediaCache = caches.media
            self.conversationService = RemoteConversationService(client: client, streamDependencies: settings.streamDependencies, sync: caches.sync)
            self.dataService = RemoteStudioDataService(client: client, streamDependencies: settings.streamDependencies, sync: caches.sync, media: caches.media)
            self.isSample = false
            IOSUploads.configure(client)
        }
        currentBrandId = settings.lastBrandId
        images.owner = self
        // A customer's pictures come from `/api/client/media`, everyone else's from the assets.
        images.thumbnailLoader = { [weak self] assetId, width in
            guard let self else { throw CancellationError() }
            if let client = self.clientModel { return try await client.backend.thumbnailData(assetId: assetId, width: width) }
            return try await self.dataService.thumbnailData(assetId: assetId, width: width)
        }
        images.fullLoader = { [weak self] assetId in
            guard let self else { throw CancellationError() }
            if let client = self.clientModel { return try await client.backend.mediaData(assetId: assetId) }
            return try await self.dataService.imageData(assetId: assetId)
        }
        posts.app = self
        calendar.app = self
        approvals.app = self
        settingsStore.app = self
        configureSurface()
        configureAccountHooks()
    }

    // MARK: Role (Süper admin, Admin, Müşteri)

    /// What the signed-in account's interface shows (`AuthMe.access`). The Mac pairing and sample
    /// data are the owner's.
    var surface: RoleSurface {
        guard !isSample, settings.connectionMode == .cloud, let session = settings.accountSession else { return .owner }
        // The owner on the cloud (the paired Mac did not answer, or the phone is not paired):
        // "Mac kapalı". A customer and an Admin are unchanged (`isMacOff` is the owner's only).
        return RoleSurface(access: session.effectiveAccess, macOff: true)
    }

    /// What covers the owner's screens while the Mac is not connected: "Mac'e bağlanıyor…" or
    /// "Mac'e bağlı değil" (with the two cloud surfaces on the cloud). nil: the screens show
    /// Studio (the Mac is connected; a customer, an Admin, sample data).
    var macGate: MacGate? {
        guard !isSample else { return nil }
        if connectionMode == .mac, settings.savedCredential == nil { return nil }
        return MacGate.make(
            isOwnerOnCloud: surface.isMacOff, mode: connectionMode, phase: linkPhase,
            macWasConnected: macWasConnected, retrying: macSearchRetrying)
    }

    /// The Mac answered since the last start over (a quiet new search keeps the screens).
    private(set) var macWasConnected = false
    /// The Mac search failed and runs again by itself ("Mac'e bağlı değil" stays meanwhile).
    private(set) var macSearchRetrying = false

    /// The screens to build: the gate's (and which), else the cache scope's (another account,
    /// role or brand set starts the navigation over).
    var screenKey: String {
        if let gate = macGate { return "\(gate.screenKey)|\(settings.accountSession?.userId ?? "")" }
        return "scope|\(settings.cacheScope ?? "")"
    }

    /// The small line at the top for the owner with a pairing: "Mac'e bağlı · Aynı Wi-Fi",
    /// "Mac'e bağlı · Uzaktan" or "Bulut · Mac kapalı" (nil while searching, for sample data and
    /// for everyone else).
    var pathBadge: StudioPathBadge? {
        guard !isSample else { return nil }
        return StudioPathBadge.make(plan: settings.pathPlan, mode: connectionMode, phase: linkPhase)
    }

    /// A customer is signed in: the customer surface (`/api/client/*`).
    var isClientSurface: Bool { clientModel != nil }

    /// Test seam for the brand users tab and the brand cap.
    @ObservationIgnored var brandUsersOverride: (any BrandUsersService)?

    /// Brand users and the brand cap (`/api/brands/{id}/users`, `/ai-spend`): the owner (on the
    /// Mac, or a cloud owner session) and Admins; not on the "Mac kapalı" surface.
    var brandUsersService: (any BrandUsersService)? {
        if let brandUsersOverride { return brandUsersOverride }
        guard !isSample, !surface.isClient, !surface.isMacOff, dataService is RemoteStudioDataService else { return nil }
        return client
    }

    /// Accounts are created (and their passwords set) only while the phone works with the Mac:
    /// they belong to the Mac, and one made in the cloud never comes back to it (Mac-first).
    var canCreateAccounts: Bool {
        if let canCreateAccountsOverride { return canCreateAccountsOverride }
        return !isSample && connectionMode == .mac && surface.isOwner
    }

    /// Test seam for `canCreateAccounts` and Ayarlar → Kullanıcılar.
    @ObservationIgnored var canCreateAccountsOverride: Bool?
    @ObservationIgnored var usersOverride: (any UsersService)?

    /// Every account (Ayarlar → Kullanıcılar): the owner on the Mac only.
    var usersService: (any UsersService)? {
        if let usersOverride { return usersOverride }
        guard canCreateAccounts, dataService is RemoteStudioDataService else { return nil }
        return client
    }

    @ObservationIgnored var rolesOverride: (any RolesService)?

    /// Roles and permissions (Ayarlar → Roller ve yetkiler): the owner on the Mac only.
    var rolesService: (any RolesService)? {
        if let rolesOverride { return rolesOverride }
        guard canCreateAccounts, dataService is RemoteStudioDataService else { return nil }
        return client
    }

    /// Where a video streams from: the customer's media route, else the asset's content.
    func mediaContentURL(_ assetId: EntityID) throws(StudioAPIError) -> URL {
        clientModel != nil ? try client.clientMediaURL(assetId) : try client.assetContentURL(assetId)
    }

    /// The customer model for a `client` session, the agency's chat service for the owner and
    /// Admins in the cloud; nothing for the Mac pairing and sample data.
    private func configureSurface() {
        clientConversations = []
        clientSummary = .empty
        if let injectedClientBackend, surface.isClient {
            clientModel = IOSClientModel(app: self, backend: injectedClientBackend)
            agencyChat = nil
            return
        }
        // Only against the API itself (tests over in-memory services inject their stand-ins).
        guard !isSample, isCloud, dataService is RemoteStudioDataService else {
            clientModel = nil
            agencyChat = nil
            return
        }
        if surface.isClient {
            clientModel = IOSClientModel(app: self, backend: ClientService(client: client, media: mediaCache, store: localSync?.store))
            agencyChat = nil
        } else if surface.isMacOff {
            // The owner on the cloud: the customer conversations are the Mac's (mirrored there).
            clientModel = nil
            agencyChat = nil
        } else {
            clientModel = nil
            agencyChat = client
        }
    }

    /// `GET /api/auth/me` changed what the account is (another role, other brands or
    /// capabilities): keep it, and start over on a clean scope when the surface changed.
    /// Returns true when it started over.
    @discardableResult
    func applyMe(_ me: AccountMe, from session: AccountSession) -> Bool {
        guard settings.accountSession?.token == session.token else { return false }
        let updated = session.updated(with: me)
        if updated != session {
            try? settings.accountStore.save(updated)
            settings.credentialChanged()
        }
        guard updated.changesSurface(comparedTo: session) else { return false }
        surfaceChanged()
        return true
    }

    /// The role or the brands changed under a running app: what was kept for the old scope is
    /// deleted (disk lists, media, the widget's snapshot) and the app connects again, showing
    /// the new surface.
    func surfaceChanged() {
        let oldMedia = mediaCache
        let oldSync = localSync
        let oldClient = clientModel
        Task {
            await oldMedia?.removeAll()
            await oldSync?.clear()
            await oldClient?.clearLocalData()
        }
        // The widget's snapshot and the share sheet's brand list belonged to the old scope.
        settings.clearSharedScope()
        if let current = currentBrandId, !surface.allows(brandId: current) { currentBrandId = nil }
        settings.lastBrandId = currentBrandId
        reconnect()
    }

    var presence: WorkerPresence? { jobBoard.presence }
    var isOnline: Bool { presence?.online == true }

    // MARK: Paid AI and the Claude limit (S7)

    /// Claude's window is used up and work waits (presence `claude.limit`).
    var claudeLimit: ClaudeLimitState? { presence?.claude?.limit }
    private(set) var aiSpend: AISpendSummary?
    private(set) var aiPreferences: AIPreferences?
    private(set) var aiSpendError: String?
    /// An Admin's view of paid AI: its brand's spend this month against the brand cap.
    private(set) var brandSpend: BrandAiSpend?

    /// The brand whose spend an Admin sees: the current brand when it is one of theirs, else
    /// their first brand.
    var spendBrandId: EntityID? {
        if let currentBrandId, surface.allows(brandId: currentBrandId) { return currentBrandId }
        return surface.access.brands.first?.id
    }

    func loadAISpend() async {
        guard surface.isOwner else {
            // The global spend and the AI preferences are the owner's (403 for anyone else): an
            // Admin reads its brand's spend instead; a customer has nothing to show here.
            aiSpend = nil
            aiPreferences = nil
            guard surface.isAdmin, let service = brandUsersService, let brandId = spendBrandId else {
                brandSpend = nil
                aiSpendError = nil
                return
            }
            do {
                brandSpend = try await service.brandAiSpend(brandId: brandId)
                aiSpendError = nil
            } catch {
                aiSpendError = Self.describe(error)
            }
            return
        }
        brandSpend = nil
        async let spend = dataService.aiSpend()
        async let preferences = dataService.aiPreferences()
        do {
            aiSpend = try await spend
            aiSpendError = nil
        } catch {
            aiSpendError = Self.describe(error)
        }
        aiPreferences = (try? await preferences) ?? aiPreferences
    }

    /// "Gemini ile devam et" / "Sınırı bekle". Returns why it did not work (nil: saved).
    func decideClaudeLimit(_ choice: ClaudeLimitChoice) async -> String? {
        do {
            aiPreferences = try await dataService.decideClaudeLimit(choice)
            _ = try? await dataService.claudeRefresh()
            return nil
        } catch {
            return Self.claudeLimitRefusal(error) ?? Self.describe(error)
        }
    }

    /// The decision is taken from the phone; only a Mac that refuses it (403: an older Studio
    /// that takes it from the Mac itself) needs it given there.
    static func claudeLimitRefusal(_ error: any Error) -> String? {
        let apiError = StudioAPIError.from(error)
        switch apiError {
        case .server(let status, _, _, _), .unauthorized(let status), .http(let status):
            return status == 403 ? "Mac bu kararı telefondan almadı (Studio'yu güncellemek gerekebilir). Mac'te Ayarlar → Yapay zekâ'dan ya da sohbetteki karttan ver." : nil
        default:
            return nil
        }
    }

    /// Cloud (account) or Mac (pairing); sample data counts as the Mac.
    var connectionMode: ConnectionMode { isSample ? .mac : settings.connectionMode }

    var isCloud: Bool { connectionMode == .cloud }

    /// The connection in plain words: "Mac'e bağlı", "Mac'e bağlanıyor…", "Mac'e ulaşılamıyor"
    /// (with one reason and one action) or "Bağlı değil"; in cloud mode "Buluta bağlı",
    /// "Bağlantı yok", "Giriş yapılmadı" (`connectionTitle`).
    var connection: MacLinkState {
        if isSample { return .connected }
        return MacLinkState.make(isPaired: settings.hasConnectionRecord, phase: linkPhase, mode: connectionMode)
    }

    /// The state's title for the current mode.
    var connectionTitle: String { connection.title(in: connectionMode) }

    /// The single button next to the state for the current mode.
    var connectionAction: MacLinkAction? { connection.action(in: connectionMode) }

    /// Connected, but the Mac's worker is not taking jobs (messages wait until it is back).
    /// In cloud mode a cloud worker may take them: `macWorkerLine` says what the Mac does.
    var isMacIdle: Bool { !isCloud && connection == .connected && presence?.online == false }

    /// Cloud mode: the Mac's worker, separate from the connection (presence `online` counts only
    /// the Mac). nil before the first presence and in Mac mode.
    var macWorkerLine: String? {
        guard isCloud, let presence else { return nil }
        return presence.online ? "Mac açık: üretim Mac'te" : "Mac kapalı: Wecra işleri Mac açılınca"
    }

    /// Needs the cloud sign-in screen: neither signed in nor paired (nor sample data).
    var needsSignIn: Bool { !isSample && !settings.isConnectedSetup }

    /// What a connection button does (Tekrar dene, Yeniden bağla, iPhone'u bağla, Giriş yap).
    func perform(_ action: MacLinkAction) {
        switch action {
        case .retry: retryConnection()
        case .repair, .pair: open(.pair)
        case .signIn: open(.signIn)
        }
    }

    /// The greeting name: typed in Settings, else the name of the Claude account on the Mac,
    /// else a guess from the Mac's name.
    var greetingName: String? {
        let typed = settings.ownerName.trimmingCharacters(in: .whitespacesAndNewlines)
        if !typed.isEmpty { return typed }
        return presence?.claude?.greetingName ?? settings.greetingName
    }

    var currentBrand: Brand? { brands.first { $0.id == currentBrandId } }

    func brand(_ id: EntityID?) -> Brand? { brands.first { $0.id == id } }

    func accounts(of brandId: EntityID?) -> [SocialAccount] {
        accounts.filter { $0.brandId == brandId }
    }

    func selectBrand(_ brandId: EntityID) {
        guard currentBrandId != brandId else { return }
        currentBrandId = brandId
        if let clientModel {
            // The customer's posts of that brand (disk first, then the server when stale).
            Task {
                await clientModel.refreshContents(force: false)
                await posts.load()
            }
            return
        }
        // An Admin's job stream is opened for one brand at a time.
        if surface.isAdmin, feedTask != nil { startJobFeed() }
        Task {
            await posts.load()
            await calendar.load()
        }
        Task {
            await approvals.load()
            await loadMentionCandidates()
        }
    }

    /// Products and posts for `@` (once per brand unless `force`).
    func loadMentionCandidates(force: Bool = false) async {
        guard let brandId = currentBrandId else {
            mentionCandidates = []
            return
        }
        guard force || mentionCandidatesBrandId != brandId else { return }
        guard let list = try? await dataService.mentionCandidates(brandId: brandId), brandId == currentBrandId else { return }
        mentionCandidates = list
        mentionCandidatesBrandId = brandId
    }

    // MARK: Connection

    /// Start over after pairing changed (new Mac, forgotten pairing): drop what the old
    /// connection loaded and connect again.
    func reconnect() {
        guard !isSample else { return }
        let client = settings.makeClient()
        IOSUploads.configure(client)
        self.client = client
        if !keepsServicesOnReconnect {
            let caches = settings.makeCaches(client: client)
            localSync = caches.sync
            mediaCache = caches.media
            conversationService = RemoteConversationService(client: client, streamDependencies: settings.streamDependencies, sync: caches.sync)
            dataService = RemoteStudioDataService(client: client, streamDependencies: settings.streamDependencies, sync: caches.sync, media: caches.media)
        }
        configureSurface()
        configureAccountHooks()
        // The root rebuilds its home and drawer for the (maybe new) role.
        surfaceRevision += 1
        feedTask?.cancel()
        feedTask = nil
        feedParked = false
        settingsStore.reset()
        conversationModels.values.forEach { $0.stop() }
        conversationModels = [:]
        conversationUse = [:]
        trimTask?.cancel()
        trimTask = nil
        liveWorkStopped = false
        images.clear()
        jobBoard = JobBoard()
        brands = []
        conversations = []
        hasLoaded = false
        loadError = nil
        posts.reset()
        calendar.reset()
        approvals.reset()
        mentionCandidates = []
        mentionCandidatesBrandId = nil
        linkTask?.cancel()
        linkTask = nil
        retryTask?.cancel()
        retryTask = nil
        linkFailures = 0
        linkPhase = .idle
        macWasConnected = false
        macSearchRetrying = false
        onConnectionReset?(self)
        Task { await load() }
    }

    /// Load everything; connects first (the cloud, or finds the Mac) when not connected yet.
    func load() async {
        if isSample {
            await loadData()
            return
        }
        guard settings.hasConnectionRecord else {
            linkPhase = .idle
            hasLoaded = true
            return
        }
        // Screens open on what the phone kept (also offline); the server's changes follow. The
        // Mac's copy only while connected to the Mac: never "the last data" while looking for it.
        if mayShowKeptData { await fillFromDisk() }
        if case .connected = linkPhase {
            await loadData()
        } else {
            await connect()
        }
    }

    /// Connect the current way: the cloud check, or the search for the Mac.
    func connect(userInitiated: Bool = false) async {
        if isCloud {
            await connectToCloud(userInitiated: userInitiated)
        } else {
            await connectToMac(userInitiated: userInitiated)
        }
    }

    /// Cloud mode: one fixed https address, no route search, no Bonjour, no local network. An
    /// authenticated request decides: it works (connected, data loads), the internet or the
    /// server is out of reach (backoff), or the session is gone (sign in again).
    func connectToCloud(userInitiated: Bool = false) async {
        guard !isSample, isCloud, let session = settings.accountSession else { return }
        if let running = linkTask {
            await running.value
            return
        }
        retryTask?.cancel()
        retryTask = nil
        if !connection.isConnected { linkPhase = .searching }
        let task = Task { await self.checkCloud(session) }
        linkTask = task
        await task.value
        if linkTask == task { linkTask = nil }
    }

    private func checkCloud(_ session: AccountSession) async {
        lastSearchAt = Date()
        if client.baseURL != session.serverURL { client.updateBaseURL(session.serverURL) }
        let accessError = await checkCloudAccess()
        if Task.isCancelled { return }
        if let accessError {
            // A 401 went through the session hooks already (signed out, sign-in shown).
            guard settings.accountSession != nil else { return }
            if let failure = MacLinkState.failure(for: accessError) {
                linkLost(failure)
                return
            }
            // Any other refusal (a role without access to this route…): the server answered.
        }
        // The account as the server sees it now: another role or other brands start over.
        if let me = cloudMe, applyMe(me, from: session) { return }
        let wasStopped = liveWorkStopped
        liveWorkStopped = false
        if hasLoaded, wasStopped { restartConversationStreams() }
        linkPhase = .connected(MacRoute(.manual, session.serverURL))
        linkFailures = 0
        await loadData()
    }

    /// `GET /api/auth/me` answered by the last cloud check (who, role, brands).
    @ObservationIgnored private var cloudMe: AccountMe?

    /// The cloud's access check: `GET /api/auth/me` works for every role (presence is the
    /// owner's infrastructure, refused to Admins and customers). nil when it worked.
    private func checkCloudAccess() async -> StudioAPIError? {
        do {
            cloudMe = try await dataService.accountMe()
            return nil
        } catch {
            cloudMe = nil
            return StudioAPIError.from(error)
        }
    }

    /// The account's current name, e-mail, role and brands (`GET /api/auth/me`), kept with the
    /// session; a changed role or brand set starts the app over on the new surface.
    func refreshAccount() async {
        guard isCloud, let session = settings.accountSession, let me = try? await dataService.accountMe() else { return }
        applyMe(me, from: session)
    }

    /// Find the paired Mac and connect: the Bonjour service, the last answering address, the
    /// LAN addresses, then the tunnel (`MacConnector`). On success the shared client moves to
    /// that address and data loads; on failure it tries again with backoff. One search at a time.
    /// A Mac that no longer knows this phone is searched for again only when the owner asks
    /// (`userInitiated`: "Tekrar dene") or after a new pairing (`reconnect()`).
    func connectToMac(userInitiated: Bool = false) async {
        guard !isSample, !isCloud, let credential = settings.savedCredential else { return }
        guard userInitiated || MacLinkPolicy.mayAutoSearch(phase: linkPhase) else { return }
        if let running = linkTask {
            await running.value
            return
        }
        retryTask?.cancel()
        retryTask = nil
        if !connection.isConnected { linkPhase = .searching }
        let task = Task { await self.search(credential) }
        linkTask = task
        await task.value
        // `reconnect()` may have replaced it meanwhile.
        if linkTask == task { linkTask = nil }
    }

    private func search(_ credential: DeviceCredential) async {
        lastSearchAt = Date()
        let candidates = MacRoutePlanner.candidates(
            lastKnown: credential.serverURL, routes: credential.routes, manual: settings.manualRemoteURL)
        let locate = locateOnNetwork
        let macId = credential.macId
        let names = [credential.bonjourName, credential.serverName]
        let found = await connector.firstReachable(candidates, macId: macId) {
            await locate(macId, names).map { MacRoute(.bonjour, $0) }
        }
        if Task.isCancelled { return }
        guard let found else {
            // The owner's Mac did not answer (asleep, Studio closed, both phone switches off: all
            // normal): on through the cloud, without a warning.
            if StudioPathPolicy.fallsBackToCloud(plan: settings.pathPlan, mode: connectionMode) {
                switchMode(.cloud)
                return
            }
            linkLost(.notFound)
            return
        }
        let moved = client.baseURL != found.url
        if moved { client.updateBaseURL(found.url) }
        // The health check is public: make sure the Mac still takes this phone's key before
        // saying "Mac'e bağlı" (a removed phone would flip between the two states otherwise).
        let accessError = await checkAccess()
        if Task.isCancelled { return }
        let phase = MacLinkPolicy.phase(afterReaching: found, accessError: accessError)
        if case .failed(let failure) = phase {
            linkLost(failure)
            return
        }
        if moved {
            try? settings.pairingClient.updateServerURL(found.url)
            settings.credentialChanged()
        }
        let wasStopped = liveWorkStopped
        liveWorkStopped = false
        if hasLoaded, moved || wasStopped {
            // Live streams reconnect to the new address now instead of after their backoff.
            restartConversationStreams()
        }
        linkPhase = phase
        linkFailures = 0
        macWasConnected = true
        macSearchRetrying = false
        await loadData()
        if case .connected = linkPhase, let routes = await fetchRoutes(client) {
            try? settings.pairingClient.updateRoutes(routes)
            settings.credentialChanged()
        }
    }

    /// A request showed the Mac is gone (`notFound`) or no longer knows this phone
    /// (`notRecognized`). The first searches again with backoff; the second waits for "Yeniden bağla".
    func linkLost(_ failure: MacLinkFailure) {
        guard !isSample else { return }
        if isCloud, failure == .notRecognized {
            // The session is not accepted any more: sign in again.
            Task { await sessionRejected() }
            return
        }
        // It was working a moment ago: the Mac probably moved. Look again right away, quietly.
        // (Cloud: one quick check; the address does not move.)
        if failure == .notFound, connection.isConnected, linkTask == nil, autoRetry {
            linkPhase = .searching
            Task { await connect() }
            return
        }
        // The owner has the cloud too: a lost Mac means the cloud ("Bulut · Mac kapalı"), and a
        // Mac that no longer takes this key is left alone until a new pairing.
        if StudioPathPolicy.fallsBackToCloud(plan: settings.pathPlan, mode: connectionMode) {
            if failure == .notRecognized { macRefused = true }
            switchMode(.cloud)
            return
        }
        linkPhase = .failed(failure)
        if failure == .notRecognized {
            // Nothing more to try with this key: stop the feed and the chats (their reconnects
            // would only be refused again) until "Yeniden bağla" or a new pairing.
            stopLiveWork()
            return
        }
        guard autoRetry, isInForeground else { return }
        linkFailures += 1
        macSearchRetrying = true
        let delay = retryBackoff.delay(afterFailures: linkFailures, random: Double.random(in: 0...1))
        retryTask?.cancel()
        retryTask = Task { [weak self] in
            try? await Task.sleep(for: delay)
            guard let self, !Task.isCancelled else { return }
            // The cloud is out of reach: the Mac on this Wi-Fi may still answer.
            if await self.lookForMac() { return }
            await self.connect()
        }
    }

    /// "Tekrar dene": search now (resets the backoff); on the cloud the owner's Mac first.
    func retryConnection() {
        linkFailures = 0
        macSearchRetrying = false
        Task {
            if await lookForMac() { return }
            await connect(userInitiated: true)
        }
    }

    // MARK: Mac first, then the cloud (owner with both)

    /// Go on the other way: the services, the streams and the screens start over on it.
    private func switchMode(_ mode: ConnectionMode) {
        guard !isSample, settings.pathPlan == .macThenCloud, connectionMode != mode else { return }
        settings.activeMode = mode
        reconnect()
    }

    /// On the cloud only because the Mac did not answer: look for it (Bonjour, the LAN, then the
    /// tunnel; health checks only, nothing to the cloud) and move to it when it answers. Returns
    /// true when it moved. Quiet: a Mac that is still off changes nothing on the screen.
    @discardableResult
    func lookForMac() async -> Bool {
        guard !isSample, StudioPathPolicy.shouldLookForMac(plan: settings.pathPlan, mode: connectionMode, macRefused: macRefused),
              let credential = settings.savedCredential else { return false }
        if let running = macLookTask { return await running.value }
        let task = Task { await self.runMacLook(credential) }
        macLookTask = task
        let moved = await task.value
        if macLookTask == task { macLookTask = nil }
        return moved
    }

    private func runMacLook(_ credential: DeviceCredential) async -> Bool {
        let candidates = MacRoutePlanner.candidates(
            lastKnown: credential.serverURL, routes: credential.routes, manual: settings.manualRemoteURL)
        let locate = locateOnNetwork
        let macId = credential.macId
        let names = [credential.bonjourName, credential.serverName]
        let found = await connector.firstReachable(candidates, macId: macId) {
            await locate(macId, names).map { MacRoute(.bonjour, $0) }
        }
        guard found != nil, !Task.isCancelled,
              StudioPathPolicy.shouldLookForMac(plan: settings.pathPlan, mode: connectionMode, macRefused: macRefused) else { return false }
        switchMode(.mac)
        return true
    }

    /// An authenticated request against the address that answered (tests use the in-memory
    /// services): nil when the Mac takes this phone's key.
    private func checkAccess() async -> StudioAPIError? {
        do {
            _ = try await dataService.presence()
            return nil
        } catch {
            return StudioAPIError.from(error)
        }
    }

    /// The job feed, pending retries and every chat stream stop (the Mac refused the key).
    private func stopLiveWork() {
        feedTask?.cancel()
        feedTask = nil
        retryTask?.cancel()
        retryTask = nil
        conversationModels.values.forEach { $0.stop() }
        liveWorkStopped = true
    }

    /// The job feed keeps failing: the Mac may have moved (new Wi-Fi address, left home).
    private func feedTrouble(_ state: LiveState) {
        guard !isSample, linkTask == nil, isInForeground, MacLinkPolicy.mayAutoSearch(phase: linkPhase) else { return }
        switch state {
        case .waiting(let failures, _) where failures >= 2: break
        case .polling: break
        default: return
        }
        // The cloud costs a request per check: at most one every 30 s.
        if let last = lastSearchAt, Date().timeIntervalSince(last) < (isCloud ? 30 : 10) { return }
        Task { await connect() }
    }

    /// Follow network changes (Wi-Fi on/off, another network): look for the Mac again. Mac mode
    /// only: the cloud has one address (its retries use the backoff and coming back to the app).
    func startNetworkMonitor() {
        guard autoRetry, pathMonitor == nil, !isSample, settings.pathPlan.triesMac else { return }
        let monitor = NWPathMonitor()
        monitor.pathUpdateHandler = { [weak self] path in
            let satisfied = path.status == .satisfied
            Task { @MainActor [weak self] in self?.networkChanged(satisfied: satisfied) }
        }
        monitor.start(queue: .global(qos: .utility))
        pathMonitor = monitor
    }

    private func networkChanged(satisfied: Bool) {
        // The owner on the cloud: another network may have the Mac (home Wi-Fi again).
        if satisfied, isInForeground, hasLoaded,
           StudioPathPolicy.shouldLookForMac(plan: settings.pathPlan, mode: connectionMode, macRefused: macRefused) {
            Task {
                try? await Task.sleep(for: .seconds(1))
                await lookForMac()
            }
            return
        }
        guard satisfied, isInForeground, !isCloud, settings.savedCredential != nil, hasLoaded,
              MacLinkPolicy.mayAutoSearch(phase: linkPhase) else { return }
        linkFailures = 0
        Task {
            // Addresses settle a moment after the change.
            try? await Task.sleep(for: .seconds(1))
            await connectToMac()
        }
    }

    /// Map a failed request: connection problems go to the connection manager.
    private func handleLoadFailure(_ error: any Error) {
        guard !isSample, let failure = MacLinkState.failure(for: StudioAPIError.from(error)) else { return }
        linkLost(failure)
    }

    /// A customer: brands, the posts sent to it and its conversations (`/api/client/*`).
    private func loadClientData(_ clientModel: IOSClientModel) async {
        isLoading = true
        defer {
            isLoading = false
            hasLoaded = true
        }
        await clientModel.start()
        loadError = clientModel.refreshError
        await posts.load()
        await clientModel.loadConversations()
    }

    /// Brands, accounts and conversations, then the live job feed and the posts.
    private func loadData() async {
        if let clientModel {
            await loadClientData(clientModel)
            return
        }
        if surface.isMacOff {
            // The owner on the cloud: none of the cloud's old copy (brands, chats, posts, the job
            // feed). The calendar and the "Mac kapalı" chat read live on their own screens.
            loadError = nil
            hasLoaded = true
            return
        }
        isLoading = true
        defer {
            isLoading = false
            hasLoaded = true
        }
        do {
            async let loadedBrands = dataService.brands()
            async let loadedAccounts = dataService.socialAccounts(brandId: nil)
            async let loadedConvs = conversationService.conversations()
            brands = try await loadedBrands
            if !isSample { settings.shareBrands(brands) }
            accounts = (try? await loadedAccounts) ?? accounts
            conversations = try await loadedConvs
            if currentBrandId == nil || !brands.contains(where: { $0.id == currentBrandId }) {
                // The newest chat may belong to an archived brand (not in `brands`): skip it.
                let listed = Set(brands.map(\.id))
                currentBrandId = conversations.first(where: { $0.brandId.map(listed.contains) ?? false })?.brandId ?? brands.first?.id
            }
            loadError = nil
            if !isSample { notifier.requestAuthorizationIfNeeded() }
        } catch {
            loadError = Self.describe(error)
            handleLoadFailure(error)
            if case .failed = linkPhase { return }
        }
        startJobFeed()
        await posts.load()
        await approvals.load()
        await loadMentionCandidates(force: true)
        await refreshClientConversations()
        // Shares the share sheet left for the app (their uploads ended after it closed).
        if !isSample { await IOSShareInbox.deliverReady(app: self) }
    }

    /// Whether what the disk kept may be shown now: a customer's and an Admin's copies (cloud
    /// only, unchanged), the Mac's only while the Mac is connected. The owner on the cloud has
    /// no copy at all.
    var mayShowKeptData: Bool {
        if isSample { return true }
        if surface.isMacOff { return false }
        if connectionMode == .mac, case .connected = linkPhase { return true }
        return connectionMode == .cloud
    }

    /// The last brands, chats and posts from disk, before any request (first launch: nothing).
    func fillFromDisk() async {
        guard mayShowKeptData else { return }
        if let clientModel {
            await clientModel.fillFromDisk()
            await posts.fillFromDisk()
            return
        }
        guard brands.isEmpty, let sync = localSync else { return }
        if let kept = await sync.cached(SyncSpecs.brands()), !kept.isEmpty {
            brands = kept
            if currentBrandId == nil || !kept.contains(where: { $0.id == currentBrandId }) { currentBrandId = kept.first?.id }
        }
        if conversations.isEmpty, let kept = await sync.cached(SyncSpecs.conversations()) { conversations = kept }
        await posts.fillFromDisk()
    }

    // MARK: Disk cache (Ayarlar → Depolama)

    func refreshCacheSizes() async {
        let media = await mediaCache?.totalBytes ?? 0
        let data = await localSync?.store.totalBytes ?? 0
        cacheSizes = (media, data)
    }

    /// "Önbelleği temizle": pictures, videos and kept lists go; screens load from the server again.
    func clearCaches() async {
        await mediaCache?.removeAll()
        await localSync?.clear()
        images.clear()
        await refreshCacheSizes()
    }

    func setMediaCacheLimit(_ bytes: Int) async {
        settings.mediaCacheLimit = bytes
        await mediaCache?.setLimit(bytes)
        await refreshCacheSizes()
    }

    // MARK: Pairing

    /// Pair with the Mac whose QR code was scanned (or whose link was opened), then connect.
    func pair(with invite: PairingInvite) async throws(StudioAPIError) {
        _ = try await settings.pairingClient.pair(invite: invite, deviceName: UIDevice.current.name, connector: connector)
        macRefused = false
        settings.activeMode = nil
        settings.credentialChanged()
        reconnect()
    }

    // MARK: Google sign-in (account directory)

    /// The directory session from the phone's Google id_token; the account's computers.
    func signInWithGoogle(idToken: String, directory: AccountDirectoryClient = AccountDirectoryClient()) async throws(StudioAPIError) -> [DirectoryComputer] {
        let session = try await directory.signIn(idToken: idToken, deviceName: UIDevice.current.name)
        do {
            try settings.directoryStore.save(session)
        } catch {
            throw .invalidConfiguration("Oturum Anahtar Zinciri'ne yazılamadı: \(error.localizedDescription)")
        }
        return try await directory.computers(token: session.token)
    }

    /// Pair with one of the account's computers through a directory ticket (no code), then
    /// connect, exactly like a scanned QR code.
    func pair(with computer: DirectoryComputer, directory: AccountDirectoryClient = AccountDirectoryClient()) async throws(StudioAPIError) {
        guard let session = try? settings.directoryStore.load(), !session.isExpired() else {
            throw .invalidConfiguration("Google oturumunun süresi doldu. Yeniden Google ile giriş yap.")
        }
        let issued = try await directory.pairTicket(computerId: computer.id, deviceName: UIDevice.current.name, platform: .ios, token: session.token)
        _ = try await settings.pairingClient.pair(ticket: issued, deviceName: UIDevice.current.name, platform: .ios, connector: connector)
        macRefused = false
        settings.activeMode = nil
        settings.credentialChanged()
        reconnect()
    }

    /// A `studio://pair` link: keep it for the scanner sheet, which asks before pairing with
    /// it (anyone can send such a link; nothing is sent to its addresses until "Bağlan"). A
    /// `studio://open/...` link (the widget, a finished share): go there.
    @discardableResult
    func openLink(_ url: URL) -> Bool {
        // `studio://oauth-done?flow=…`: the connect flow's way back, taken only by the login page's
        // own session (WebAuthenticationBrowser) for the flow this app started. Opened from
        // anywhere else (anyone can send such a link) it does nothing.
        if OAuthAppReturn.isReturnLink(url) { return true }
        if let token = Self.inviteToken(in: url) {
            pendingInviteToken = token
            if settings.accountSession != nil || isSample {
                linkNotice = "Davet bağlantısı açıldı. Başka bir hesapla girmek için önce çıkış yap."
            } else {
                open(.signIn)
            }
            return true
        }
        if let link = StudioLink(url: url) {
            follow(link)
            return true
        }
        guard PairingInvite.isPairingLink(url) else { return false }
        pendingInvite = try? PairingInvite.parse(url)
        open(.pair)
        return true
    }

    /// The invite code in `studio://invite?token=sui_…` or `studio-client://invite?token=…` (the
    /// agency's link); nil for any other link.
    nonisolated static func inviteToken(in url: URL) -> String? {
        let scheme = url.scheme?.lowercased()
        guard scheme == "studio-client" || (scheme == "studio" && url.host()?.lowercased() == "invite") else { return nil }
        return ClientInvite.token(from: url.absoluteString.removingPercentEncoding ?? url.absoluteString)
    }

    // MARK: Customer conversations (the agency's side)

    /// The customer group of the drawer and its badge (`client-summary`), refreshed with the
    /// data and on `studio.changed` (`conversations`): no polling of its own.
    func refreshClientConversations() async {
        guard let agencyChat else { return }
        async let list = agencyChat.clientConversationList()
        async let summary = agencyChat.clientConversationSummary()
        if let loaded = try? await list {
            clientConversations = loaded.filter { $0.status != .archived }.sorted { $0.lastActivityAt > $1.lastActivityAt }
        }
        if let loaded = try? await summary { clientSummary = loaded }
    }

    /// Customer conversations waiting for the agency (the badge's number).
    var waitingClientCount: Int { clientSummary.waitingCount }

    func isClientWaiting(_ conversationId: EntityID) -> Bool {
        clientSummary.isWaiting(conversationId) || clientConversation(conversationId)?.isWaitingForAgency == true
    }

    func clientConversation(_ id: EntityID) -> Conversation? { clientConversations.first { $0.id == id } }

    /// Whether `id` is a customer's conversation (the composer answers as the agency then).
    func isClientConversation(_ id: EntityID?) -> Bool {
        guard let id else { return false }
        return clientConversation(id) != nil || conversations.first { $0.id == id }?.isClientConversation == true
    }

    /// "Müşteriye cevap": the agency's own answer (no agent run); the waiting mark goes.
    func agencyReply(conversationId: EntityID, text: String) async throws -> Message {
        guard let agencyChat else { throw StudioAPIError.invalidConfiguration("Müşteriye cevap bu bağlantıda yazılamıyor.") }
        let message = try await agencyChat.agencyReply(conversationId: conversationId, text: text)
        settleClientWaiting(conversationId)
        return message
    }

    /// Opened by the agency: marked read on the server (once, only while it waits).
    func markClientConversationRead(_ conversationId: EntityID) async {
        guard let agencyChat, isClientWaiting(conversationId) else { return }
        if let updated = try? await agencyChat.markClientConversationRead(conversationId) {
            if let index = clientConversations.firstIndex(where: { $0.id == updated.id }) { clientConversations[index] = updated }
        }
        settleClientWaiting(conversationId)
    }

    private func settleClientWaiting(_ conversationId: EntityID) {
        if let index = clientConversations.firstIndex(where: { $0.id == conversationId }) { clientConversations[index].clientWaitingSince = nil }
        var summary = clientSummary
        summary.waiting.removeAll { $0.conversationId == conversationId }
        summary.waitingCount = summary.waiting.count
        clientSummary = summary
    }

    /// The widget's links (N22): the brand it names, then the screen.
    func follow(_ link: StudioLink) {
        if let brandId = link.brandId, brandId != currentBrandId, brands.isEmpty || brands.contains(where: { $0.id == brandId }) {
            selectBrand(brandId)
        }
        switch link {
        case .approvals(let brandId):
            open(.postsFiltered(.ready))
            if brandId == nil { selectFirstBrandWithWaitingPostsIfNeeded() }
        case .failures(let brandId):
            open(.postsFiltered(.failed))
            if brandId == nil { selectFirstBrandWithFailedPostsIfNeeded() }
        case .post(let id): open(.post(id))
        case .calendar: open(.calendar)
        case .media: open(.media)
        case .products: open(.products)
        case .conversation(let id): open(.conversation(id))
        }
    }

    private func selectFirstBrandWithWaitingPostsIfNeeded() {
        guard !posts.board.cards.contains(where: { PostListFilter.ready.matches($0.state) }) else { return }
        Task { [weak self] in
            guard let self else { return }
            let brandList = self.brands.isEmpty ? ((try? await self.dataService.brands()) ?? []) : self.brands
            if let current = self.currentBrandId {
                let own = (try? await self.dataService.contents(brandId: current)) ?? []
                if own.contains(where: { $0.status.isApprovable && $0.currentVersion != nil && $0.deletedAt == nil }) {
                    return
                }
            }
            for brand in brandList where brand.id != self.currentBrandId {
                let items = (try? await self.dataService.contents(brandId: brand.id)) ?? []
                if items.contains(where: { $0.status.isApprovable && $0.currentVersion != nil && $0.deletedAt == nil }) {
                    self.selectBrand(brand.id)
                    await self.posts.load()
                    return
                }
            }
        }
    }

    private func selectFirstBrandWithFailedPostsIfNeeded() {
        guard !posts.board.cards.contains(where: { PostListFilter.failed.matches($0.state) }) else { return }
        Task { [weak self] in
            guard let self else { return }
            let brandList = self.brands.isEmpty ? ((try? await self.dataService.brands()) ?? []) : self.brands
            if let current = self.currentBrandId {
                let own = (try? await self.dataService.contents(brandId: current)) ?? []
                if own.contains(where: { $0.status == .failed && $0.deletedAt == nil }) {
                    return
                }
            }
            for brand in brandList where brand.id != self.currentBrandId {
                let items = (try? await self.dataService.contents(brandId: brand.id)) ?? []
                if items.contains(where: { $0.status == .failed && $0.deletedAt == nil }) {
                    self.selectBrand(brand.id)
                    await self.posts.load()
                    return
                }
            }
        }
    }

    /// "Bağlantıyı kaldır": first ask the Mac to revoke this phone's key, then forget the Mac
    /// here. Returns a note when the Mac could not be told (no answer within a few seconds, or
    /// an older Mac without the route): the phone forgets it anyway, the owner removes it there.
    @discardableResult
    func forgetMac(timeout: Duration = .seconds(8)) async -> String? {
        var failure: StudioAPIError?
        if !isSample, isCloud {
            // On the cloud the Mac cannot be told (the key is the Mac's): remove it there too.
            failure = .offline
        } else if !isSample {
            let service = dataService
            // Not connected right now: a short try only, the owner is waiting on the button.
            let wait = connection.isConnected ? timeout : min(timeout, .seconds(3))
            failure = await withTaskGroup(of: StudioAPIError?.self) { group in
                group.addTask {
                    do {
                        try await service.revokeThisDevice()
                        return nil
                    } catch {
                        return StudioAPIError.from(error)
                    }
                }
                group.addTask {
                    try? await Task.sleep(for: wait)
                    return .timedOut
                }
                let first: StudioAPIError? = await group.next() ?? Optional(StudioAPIError.timedOut)
                group.cancelAll()
                return first
            }
        }
        settings.forgetPairing()
        macRefused = false
        reconnect()
        return DeviceSelfRevoke.needsMacSideRemoval(after: failure) ? DeviceSelfRevoke.macSideNotice : nil
    }

    // MARK: Cloud account

    /// Cloud mode: the client asks for the password on `403 reauth_required` and signs out on a
    /// `401`, for every request in one place. Mac mode: refusals go to the callers as before.
    private func configureAccountHooks() {
        guard !isSample else { return }
        if updatesErrorWording { StudioAPIError.wording = connectionMode }
        guard isCloud else {
            client.setSessionHooks(nil)
            return
        }
        client.setSessionHooks(makeAccountHooks())
    }

    /// The model's answers to the account session's refusals (password prompt, sign-out).
    func makeAccountHooks() -> AccountSessionHooks {
        AccountSessionHooks(
            reauthenticate: { [weak self] client in
                guard let self else { return false }
                return await self.reauthenticate(using: client)
            },
            sessionRejected: { [weak self] in
                await self?.sessionRejected()
            })
    }

    /// Sign in to the cloud (the sign-in screen). The password goes into this one request; only
    /// the session token is kept. Then the app connects and loads as usual, with the interface of
    /// the account's role.
    /// `identifier`: a username or, with `@`, an older account's e-mail.
    func signIn(server: String, identifier: String, password: String, session: URLSession = .shared) async throws(StudioAPIError) {
        let url = try CloudServer.normalize(server)
        let account = try await AccountSignIn.signIn(
            server: url, identifier: identifier, password: password, deviceName: UIDevice.current.name, platform: .ios, session: session)
        try adoptSignedIn(account)
    }

    /// "Davet kodum var": who the invite is for (the name and a masked e-mail).
    func inspectInvite(server: String, token: String, session: URLSession = .shared) async throws(StudioAPIError) -> InviteInspection {
        let url = try CloudServer.normalize(server)
        return try await ClientSignIn.inspect(server: url, token: token, session: session)
    }

    /// The invite with a new password (at least 8 characters): the account's session.
    func acceptInvite(server: String, token: String, password: String, session: URLSession = .shared) async throws(StudioAPIError) {
        let url = try CloudServer.normalize(server)
        let account = try await ClientSignIn.accept(server: url, token: token, password: password, deviceName: UIDevice.current.name, session: session)
        pendingInviteToken = nil
        try adoptSignedIn(account)
    }

    private func adoptSignedIn(_ account: AccountSession) throws(StudioAPIError) {
        do {
            try settings.saveAccountSession(account)
        } catch {
            throw .invalidConfiguration("Oturum Anahtar Zinciri'ne yazılamadı: \(error.localizedDescription)")
        }
        sessionNotice = nil
        reconnect()
    }

    /// The account was deleted ("Hesabımı sil"): everything kept for it goes, the sign-in shows.
    func accountDeleted() async {
        client.setSessionHooks(nil)
        await mediaCache?.removeAll()
        await localSync?.clear()
        await clientModel?.clearLocalData()
        settings.forgetAccountSession()
        sessionNotice = nil
        reconnect()
        open(.signIn)
    }

    /// "Hesabımı sil" in Ayarlar → Hesap (the owner and Admins; a customer's goes through its own
    /// backend, `IOSClientModel.deleteAccount`): deleted on the server, then everything here.
    /// Throws the server's refusal (wrong password, the last owner) with the session kept.
    func deleteAccount(password: String) async throws {
        try await dataService.deleteAccount(password: password)
        await accountDeleted()
    }

    /// "Çıkış yap": end the session on the server (`POST /api/auth/logout`), then forget it here
    /// whatever the server said. Returns a note when the server could not be told.
    @discardableResult
    func signOut(timeout: Duration = .seconds(8)) async -> String? {
        var failure: StudioAPIError?
        // On the Mac (the owner who also has the account): the cloud is told with its own client.
        let macModeAccount = !isSample && !isCloud ? settings.accountSession : nil
        if !isSample, isCloud || macModeAccount != nil {
            let signOutHere: @Sendable () async throws -> Void
            if let macModeAccount {
                let cloudClient = APIClient(baseURL: macModeAccount.serverURL, auth: AccountSessionAuth(store: settings.accountStore))
                signOutHere = { try await cloudClient.logout() }
            } else {
                let service = dataService
                signOutHere = { try await service.signOut() }
                client.setSessionHooks(nil)
            }
            failure = await withTaskGroup(of: StudioAPIError?.self) { group in
                group.addTask {
                    do {
                        try await signOutHere()
                        return nil
                    } catch {
                        return StudioAPIError.from(error)
                    }
                }
                group.addTask {
                    try? await Task.sleep(for: timeout)
                    return .timedOut
                }
                let first: StudioAPIError? = await group.next() ?? Optional(StudioAPIError.timedOut)
                group.cancelAll()
                return first
            }
        }
        // This account's copies leave the phone with it.
        await mediaCache?.removeAll()
        await localSync?.clear()
        await clientModel?.clearLocalData()
        settings.forgetAccountSession()
        sessionNotice = nil
        reconnect()
        // A session the server had already ended (401) is signed out all the same.
        guard let failure, !failure.isSessionRejected else { return nil }
        return "Sunucuya ulaşılamadı; oturum bu iPhone'dan silindi. Sunucudaki oturumu başka bir cihazdan Ayarlar → Açık oturumlar'dan kapatabilirsin."
    }

    /// A `401`: the session ended, was revoked (another device, a password change) or expired.
    /// Forget it, say why, and show the sign-in screen.
    func sessionRejected() async {
        guard !isSample, isCloud, settings.accountSession != nil else { return }
        await mediaCache?.removeAll()
        await localSync?.clear()
        await clientModel?.clearLocalData()
        settings.forgetAccountSession()
        sessionNotice = "Oturumun sona erdi. Yeniden giriş yap."
        reconnect()
        open(.signIn)
    }

    /// `403 reauth_required`: ask for the password (once for every request waiting on it), check
    /// it with `POST /api/auth/reauth`, and say whether the request may be sent again.
    func reauthenticate(using client: APIClient) async -> Bool {
        if let running = reauthTask { return await running.value }
        let task = Task { await self.runReauth(client) }
        reauthTask = task
        let ok = await task.value
        reauthTask = nil
        return ok
    }

    private func runReauth(_ client: APIClient) async -> Bool {
        var message = "Bu işlem için parolanı yeniden gir."
        for _ in 0..<3 {
            guard let password = await passwordPrompt(message), !password.isEmpty else { return false }
            do throws(StudioAPIError) {
                _ = try await client.reauth(password: password)
                return true
            } catch {
                switch error {
                case .server(401, _, let text, _):
                    message = text.isEmpty ? "Parola hatalı. Yeniden dene." : "\(text) Yeniden dene."
                default:
                    // Too many tries, no connection, anything else: the request fails with its
                    // own "parolanı yeniden girmen gerekiyor" message.
                    return false
                }
            }
        }
        return false
    }

    private func startJobFeed() {
        feedParked = false
        feedTask?.cancel()
        // An Admin may open the job stream only for one of its brands (the current one).
        let stream: AsyncStream<JobFeedEvent>
        if surface.isAdmin {
            guard let brandId = currentBrandId else {
                feedTask = nil
                return
            }
            stream = dataService.jobFeed(brandId: brandId)
        } else {
            stream = dataService.jobFeed()
        }
        feedTask = Task { [weak self] in
            for await event in stream {
                guard let self else { return }
                self.handle(event)
            }
        }
    }

    private func handle(_ event: JobFeedEvent) {
        let previousJobs = jobBoard.jobs
        jobBoard.apply(event)
        for notice in noticeTracker.claudeLimitNotices(jobBoard.presence) { deliver(notice) }
        switch event {
        case .state(let state):
            feedTrouble(state)
        case .message(.snapshot(let jobs, _)):
            if !noticeTracker.hasBaseline {
                noticeTracker.baseline(jobs)
            } else {
                // A reconnect or a poll (the socket is down): what changed meanwhile counts
                // like live updates (the tracker announces each finished job once).
                jobsChanged(JobBoard.changes(from: previousJobs, to: jobs))
            }
        case .message(.jobUpdated(let job)):
            jobsChanged([job])
        case .message(.approvalUpdated(let approval)):
            approvals.apply(approval)
            let notices = noticeTracker.approvalNotices(for: approval, subject: approvals.subject(of: approval))
            for notice in notices { deliver(notice) }
            // The post turns "Onay bekliyor": the widget follows.
            if !notices.isEmpty, !isSample { IOSWidgets.reload() }
        case .message(.studioChanged(let change)):
            studioChanged(change)
        default:
            break
        }
    }

    // MARK: Change notices (`studio.changed`)

    /// The server says a list changed: refetch it (after a short pause that gathers a burst of
    /// frames into one refetch per topic) instead of polling for it.
    func studioChanged(_ change: StudioChange) {
        let topics = change.topics
        guard !topics.isEmpty else { return }
        pendingChanges.formUnion(topics)
        pendingChangeBrands.insert(change.brandId ?? "")
        guard changeTask == nil else { return }
        changeTask = Task { [weak self] in
            guard let self else { return }
            try? await Task.sleep(for: self.changeCoalesceDelay)
            let topics = self.pendingChanges
            let brands = self.pendingChangeBrands
            self.pendingChanges = []
            self.pendingChangeBrands = []
            self.changeTask = nil
            await self.refresh(topics, brands: brands)
        }
    }

    /// `brands`: the brands the frames named ("" = no brand / all).
    private func refresh(_ topics: Set<StudioChange.Topic>, brands: Set<String>) async {
        let concernsCurrent = brands.contains("") || currentBrandId.map(brands.contains) == true
        for topic in StudioChange.Topic.allCases where topics.contains(topic) {
            changeRefreshes.append(topic)
            switch topic {
            case .conversations:
                if let list = try? await conversationService.conversations() { conversations = list }
                // A customer wrote: the customer group and its badge follow (no polling).
                await refreshClientConversations()
            case .schedules:
                if !isSample { IOSWidgets.reload() }
                if concernsCurrent {
                    await calendar.load()
                    await posts.load()
                }
            case .comments:
                // The phone shows no comment summary yet; nothing to refetch.
                break
            case .hostSettings:
                await settingsStore.hostChanged()
            case .publishing:
                await settingsStore.publishingChanged()
            case .clientShares:
                // Sent / withdrawn, a customer decided or wrote, a verbal approval: the brand's
                // cards (their customer labels) follow. Withdrawals delete the share row, which
                // a delta cannot tell: the list is read whole.
                if concernsCurrent { await posts.clientSharesChanged() }
            }
        }
    }

    /// Jobs that changed (a live update, or what a snapshot changed): the posts follow, finished
    /// ones refresh the calendar, the brand list and the widget once per batch, and notify.
    private func jobsChanged(_ jobs: [Job]) {
        guard !jobs.isEmpty else { return }
        var reloadCalendar = false
        var reloadBrands = false
        var reloadWidgets = false
        for job in jobs {
            posts.jobChanged(job)
            if job.status.isTerminal {
                if job.type == .schedulePublish || job.type == .contentGenerate { reloadCalendar = true }
                if job.type == .brandAnalyze { reloadBrands = true }
                // New versions, publishes and failures change what the widget shows.
                if [.schedulePublish, .contentGenerate, .contentRender].contains(job.type) { reloadWidgets = true }
            }
            let title = job.contentId.flatMap { posts.card($0)?.title }
            // Once across launches and the background check, which records the same keys.
            for notice in noticeTracker.notices(for: job, contentTitle: title)
            where Self.markAnnounced(notice.id, defaults: settings.defaults) {
                deliver(notice)
            }
        }
        if reloadCalendar { Task { await calendar.load() } }
        if reloadBrands { Task { await self.load() } }
        if reloadWidgets { IOSWidgets.reload() }
    }

    /// A conversation model saw new state: announce pending consents / questions.
    func conversationStateChanged(_ state: ConversationState) {
        let notices = noticeTracker.waitingNotices(in: state)
        for notice in notices { deliver(notice) }
        // A finished turn or an answered card may let an off-screen chat's stream close.
        if state.conversation.id != visibleConversationId { scheduleStreamTrim() }
    }

    /// Approval requests the app listed: not news when the feed updates them later.
    func approvalsListed(_ ids: [EntityID]) {
        noticeTracker.settleApprovals(ids)
        for id in ids { _ = Self.markAnnounced(ActivityNoticeTracker.approvalKey(id), defaults: settings.defaults) }
    }

    /// The user decides a request on this phone: a late "pending" event for it stays quiet.
    func approvalDecidedHere(_ id: EntityID) {
        noticeTracker.settleApprovals([id])
        _ = Self.markAnnounced(ActivityNoticeTracker.approvalKey(id), defaults: settings.defaults)
    }

    private func deliver(_ notice: ActivityNotice) {
        guard settings.isNoticeEnabled(notice.kind.category) else { return }
        if notice.kind == .approvalPending {
            // Once across launches and the background check; not while its chat is on screen.
            guard Self.markAnnounced(notice.id, defaults: settings.defaults) else { return }
            if isInForeground, let id = notice.conversationId, id == visibleConversationId { return }
            notifier.post(notice)
            return
        }
        if isInForeground, let id = notice.conversationId, id == visibleConversationId, notice.kind != .waitingOnYou { return }
        // "Seni bekliyor" once across launches and the background check (M7).
        if notice.kind == .waitingOnYou, !Self.markAnnounced(notice.id, defaults: settings.defaults) { return }
        notifier.post(notice)
    }

    /// Remember an announced "seni bekliyor" key; false when it was shown before.
    nonisolated static func markAnnounced(_ id: String, defaults: UserDefaults) -> Bool {
        var seen = defaults.stringArray(forKey: IOSAppSettings.announcedKey) ?? []
        guard !seen.contains(id) else { return false }
        seen.append(id)
        defaults.set(Array(seen.suffix(300)), forKey: IOSAppSettings.announcedKey)
        return true
    }

    // MARK: Lifecycle

    func sceneDidBecomeActive() {
        let wasBackground = !isInForeground
        isInForeground = true
        notifier.clearDelivered()
        startNetworkMonitor()
        if streamsParked {
            // Back from the background: the kept chats resume after their last event.
            streamsParked = false
            trimConversationStreams()
        }
        if wasBackground, hasLoaded {
            linkFailures = 0
            Task { await refreshAfterForeground() }
        }
    }

    func sceneDidEnterBackground() {
        isInForeground = false
        backgroundSince = Date()
        retryTask?.cancel()
        retryTask = nil
        settings.defaults.set(Date(), forKey: IOSAppSettings.lastBackgroundKey)
        notifier.scheduleBackgroundRefresh()
        if !isSample { IOSWidgets.reload(force: true) }
    }

    private func refreshAfterForeground() async {
        // The owner on the cloud: the Mac may be reachable again (home, the Mac woke up).
        if await lookForMac() { return }
        // Back in the foreground: the account may have another role or other brands now (the
        // owner took a brand away while the phone slept). A changed surface starts over itself.
        if isCloud, !isSample, case .connected = linkPhase {
            let revision = surfaceRevision
            await refreshAccount()
            if surfaceRevision != revision { return }
        }
        await load()
        // The customer's calendar is its own screen's (`/api/client/calendar`); nothing of the
        // owner's while the Mac is not connected.
        if clientModel == nil, macGate == nil { await calendar.load() }
    }

    /// Open a screen (notification tap, content link in chat, empty-state buttons).
    /// The root view controller follows the route and clears it.
    func open(_ route: IOSRoute) {
        pendingRoute = route
    }

    // MARK: Conversations

    func conversationModel(_ id: EntityID) -> IOSConversationModel {
        touchConversation(id)
        let model: IOSConversationModel
        if let existing = conversationModels[id] {
            model = existing
        } else {
            model = IOSConversationModel(id: id, app: self)
            conversationModels[id] = model
        }
        // Opened to be shown: (re)open its stream, resuming where it stopped.
        if !liveWorkStopped { model.start() }
        scheduleStreamTrim()
        return model
    }

    /// A new chat that becomes a conversation with its first message.
    func newConversationModel() -> IOSConversationModel {
        IOSConversationModel(id: nil, app: self)
    }

    func register(_ model: IOSConversationModel, as id: EntityID) {
        conversationModels[id] = model
        touchConversation(id)
    }

    private func touchConversation(_ id: EntityID) {
        useClock += 1
        conversationUse[id] = useClock
    }

    /// The chat on screen changed: open its stream now, close the others' a little later
    /// (going back and forth between a chat and a post does not drop and reopen sockets).
    private func visibleConversationChanged() {
        if let id = visibleConversationId {
            touchConversation(id)
            if !liveWorkStopped, !streamsParked { conversationModels[id]?.start() }
        }
        scheduleStreamTrim()
    }

    /// Trim the open chat streams soon (once per `streamTrimDelay`, however often it is asked:
    /// conversation updates ask on every frame).
    private func scheduleStreamTrim() {
        guard trimTask == nil else { return }
        trimTask = Task { [weak self] in
            guard let self else { return }
            try? await Task.sleep(for: self.streamTrimDelay)
            self.trimTask = nil
            self.trimConversationStreams()
        }
    }

    /// Open the streams `ConversationStreamPolicy` keeps (the visible chat, running turns,
    /// waiting cards; at most six) and close the rest.
    func trimConversationStreams() {
        let candidates = conversationModels.map { id, model in
            ConversationStreamPolicy.Candidate(
                id: id, lastUsed: conversationUse[id] ?? 0, isVisible: id == visibleConversationId,
                hasRunningTurn: model.activeRun != nil, isWaitingOnUser: model.isWaitingOnUser)
        }
        let keep = ConversationStreamPolicy.keepOpen(candidates, streamsAllowed: !streamsParked && !liveWorkStopped)
        for (id, model) in conversationModels {
            if keep.contains(id) { model.start() } else { model.stop() }
        }
    }

    /// Reopen the kept chat streams now (the Mac moved, or took the key again).
    private func restartConversationStreams() {
        conversationModels.values.forEach { $0.stop() }
        trimConversationStreams()
    }

    /// The background grace period is over (`SceneDelegate`, ~25 s after leaving): every chat
    /// stream closes until the app is back. `expired`: iOS ended the background time early.
    func backgroundGraceEnded(expired: Bool = false) {
        guard !isInForeground else { return }
        // Left, came back and left again: the newer grace period decides.
        if !expired, let since = backgroundSince, Date().timeIntervalSince(since) < Self.backgroundGrace - 1 { return }
        streamsParked = true
        trimTask?.cancel()
        trimTask = nil
        conversationModels.values.forEach { $0.stop() }
        // No polling in the background: the job feed (and its HTTP fallback) stops too and
        // starts again with the next load in the foreground.
        if feedTask != nil {
            feedTask?.cancel()
            feedTask = nil
            feedParked = true
        }
        retryTask?.cancel()
        retryTask = nil
    }

    /// The job feed is stopped for the background (tests).
    var isFeedParked: Bool { feedParked }

    func conversationUpdated(_ conv: Conversation) {
        // A customer's conversation stays in its own group (never in the agency's history).
        if conv.isClientConversation {
            if let index = clientConversations.firstIndex(where: { $0.id == conv.id }) {
                clientConversations[index] = conv
            } else if conv.status != .archived {
                clientConversations.insert(conv, at: 0)
            }
            clientConversations.sort { $0.lastActivityAt > $1.lastActivityAt }
            return
        }
        if conv.status == .archived {
            conversations.removeAll { $0.id == conv.id }
            return
        }
        if let idx = conversations.firstIndex(where: { $0.id == conv.id }) {
            conversations[idx] = conv
        } else {
            conversations.insert(conv, at: 0)
        }
        conversations.sort { $0.lastActivityAt > $1.lastActivityAt }
    }

    func createConversation(title: String? = nil) async throws -> Conversation {
        let conv = try await conversationService.createConversation(brandId: currentBrandId, title: title)
        conversationUpdated(conv)
        return conv
    }

    func renameConversation(_ id: EntityID, to title: String) async throws {
        let trimmed = title.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return }
        conversationUpdated(try await conversationService.renameConversation(id, title: String(trimmed.prefix(120))))
    }

    func archiveConversation(_ id: EntityID) async throws {
        _ = try await conversationService.archiveConversation(id)
        conversations.removeAll { $0.id == id }
        conversationModels[id]?.stop()
        conversationModels[id] = nil
        conversationUse[id] = nil
    }

    /// Conversations of the current brand (and the brandless ones), newest first.
    var visibleConversations: [Conversation] {
        conversations.filter { currentBrandId == nil || $0.brandId == currentBrandId || $0.brandId == nil }
    }

    /// A consent or question in an opened conversation waits on the user.
    func isWaitingOnUser(_ conversationId: EntityID) -> Bool {
        conversationModels[conversationId]?.isWaitingOnUser ?? false
    }

    func selection(for conversationId: EntityID?) -> AgentSelection {
        settings.agentStore.selection(for: conversationId)
    }

    func saveSelection(_ selection: AgentSelection, for conversationId: EntityID?) {
        settings.agentStore.save(selection, for: conversationId)
    }

    static func describe(_ error: any Error) -> String {
        PostEditSession.describe(error)
    }
}
