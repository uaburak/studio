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
        useSampleData: Bool? = nil
    ) {
        self.defaults = defaults
        let shared = sharedDefaults ?? (defaults === UserDefaults.standard ? SharedDefaults.store(fallback: defaults) : defaults)
        self.sharedDefaults = shared
        self.tokenStore = tokenStore ?? SharedDeviceTokenStore.standard()
        self.accountStore = accountStore ?? SharedAccountSessionStore.standard()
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

    /// Cloud when signed in, the Mac when only paired, and cloud (sign in) when neither: the
    /// cloud is the primary way, the Mac pairing the alternative.
    var connectionMode: ConnectionMode {
        if accountSession != nil { return .cloud }
        return savedCredential != nil ? .mac : .cloud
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
        if let account = accountSession {
            return APIClient(baseURL: account.serverURL, auth: AccountSessionAuth(store: accountStore))
        }
        return APIClient(baseURL: activeBaseURL ?? APIClient.localDefaultURL, auth: DeviceTokenAuth(store: tokenStore))
    }

    /// Streams against the cloud poll over HTTP at most every 30 s while their socket is down.
    var streamDependencies: StreamDependencies {
        connectionMode == .cloud ? .cloud() : StreamDependencies()
    }

    func credentialChanged() { credentialRevision += 1 }

    /// A successful sign-in: keep only the session (never the password). The old Mac pairing is
    /// forgotten on this phone (the Mac no longer runs its own server); it stays revocable there.
    func saveAccountSession(_ session: AccountSession) throws {
        try accountStore.save(session)
        try? pairingClient.forget()
        lastCloudEmail = session.email
        cloudServerText = session.serverURL.absoluteString
        credentialChanged()
    }

    /// Sign out on this phone (the Keychain item goes).
    func forgetAccountSession() {
        try? accountStore.delete()
        credentialChanged()
    }

    func forgetPairing() {
        try? pairingClient.forget()
        credentialChanged()
    }

    // MARK: Disk cache

    /// The cache folder name of this server + account (the Mac: its id); nil when there is
    /// nothing to keep (signed out, sample data).
    var cacheScope: String? {
        if useSampleData { return nil }
        if let account = accountSession { return StudioCacheScope.name(server: account.serverURL, account: account.userId) }
        if let credential = savedCredential {
            return StudioCacheScope.name(server: URL(string: "studio-mac://local")!, account: credential.macId ?? "mac")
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
}

/// Full pages pushed over the chat from the drawer (each former tab and more).
enum IOSDestination: String, CaseIterable {
    case posts, calendar, media, products, brands, jobs, settings

    /// Rows of the drawer's top list (Ayarlar is the avatar at the bottom).
    static let drawerRows: [IOSDestination] = [.posts, .calendar, .media, .products, .brands, .jobs]

    var title: String {
        switch self {
        case .posts: "Profil"
        case .calendar: "Takvim"
        case .media: "Medya"
        case .products: "Ürünler"
        case .brands: "Markalar"
        case .jobs: "Mac durumu"
        case .settings: "Ayarlar"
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
        }
    }

    @MainActor
    func makeController(_ app: IOSAppModel) -> UIViewController {
        switch self {
        case .posts: IOSPostsViewController(app: app)
        case .calendar: IOSCalendarViewController(app: app)
        case .media: IOSMediaViewController(app: app)
        case .products: IOSProductsViewController(app: app)
        case .brands: BrandsViewController(app: app)
        case .jobs: JobsViewController(app: app)
        case .settings: IOSSettingsViewController(app: app)
        }
    }

    @MainActor
    func isShown(by controller: UIViewController) -> Bool {
        switch self {
        case .posts: controller is IOSPostsViewController
        case .calendar: controller is IOSCalendarViewController
        case .media: controller is IOSMediaViewController
        case .products: controller is IOSProductsViewController
        case .brands: controller is BrandsViewController
        case .jobs: controller is JobsViewController
        case .settings: controller is IOSSettingsViewController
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
    /// Tries addresses (tests inject a fake probe).
    @ObservationIgnored var connector = MacConnector()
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
        treatAsRemote: Bool = false
    ) {
        self.settings = settings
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
        images.thumbnailLoader = { [weak self] assetId, width in
            guard let self else { throw CancellationError() }
            return try await self.dataService.thumbnailData(assetId: assetId, width: width)
        }
        images.fullLoader = { [weak self] assetId in
            guard let self else { throw CancellationError() }
            return try await self.dataService.imageData(assetId: assetId)
        }
        posts.app = self
        calendar.app = self
        approvals.app = self
        settingsStore.app = self
        configureAccountHooks()
    }

    var presence: WorkerPresence? { jobBoard.presence }
    var isOnline: Bool { presence?.online == true }

    // MARK: Paid AI and the Claude limit (S7)

    /// Claude's window is used up and work waits (presence `claude.limit`).
    var claudeLimit: ClaudeLimitState? { presence?.claude?.limit }
    private(set) var aiSpend: AISpendSummary?
    private(set) var aiPreferences: AIPreferences?
    private(set) var aiSpendError: String?

    func loadAISpend() async {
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
        let caches = settings.makeCaches(client: client)
        localSync = caches.sync
        mediaCache = caches.media
        conversationService = RemoteConversationService(client: client, streamDependencies: settings.streamDependencies, sync: caches.sync)
        dataService = RemoteStudioDataService(client: client, streamDependencies: settings.streamDependencies, sync: caches.sync, media: caches.media)
        configureAccountHooks()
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
        // Screens open on what the phone kept (also offline); the server's changes follow.
        await fillFromDisk()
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
        let accessError = await checkAccess()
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
        let wasStopped = liveWorkStopped
        liveWorkStopped = false
        if hasLoaded, wasStopped { restartConversationStreams() }
        linkPhase = .connected(MacRoute(.manual, session.serverURL))
        linkFailures = 0
        await loadData()
        await refreshAccount()
    }

    /// The account's current name, e-mail and role (`GET /api/auth/me`), kept with the session.
    func refreshAccount() async {
        guard isCloud, let session = settings.accountSession, let me = try? await dataService.accountMe() else { return }
        let updated = session.updated(with: me.user, expiresAt: me.session.expiresAt)
        guard updated != session, settings.accountSession?.token == session.token else { return }
        try? settings.accountStore.save(updated)
        settings.credentialChanged()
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
        linkPhase = .failed(failure)
        if failure == .notRecognized {
            // Nothing more to try with this key: stop the feed and the chats (their reconnects
            // would only be refused again) until "Yeniden bağla" or a new pairing.
            stopLiveWork()
            return
        }
        guard autoRetry, isInForeground else { return }
        linkFailures += 1
        let delay = retryBackoff.delay(afterFailures: linkFailures, random: Double.random(in: 0...1))
        retryTask?.cancel()
        retryTask = Task { [weak self] in
            try? await Task.sleep(for: delay)
            guard let self, !Task.isCancelled else { return }
            await self.connect()
        }
    }

    /// "Tekrar dene": search now (resets the backoff).
    func retryConnection() {
        linkFailures = 0
        Task { await connect(userInitiated: true) }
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
        guard autoRetry, pathMonitor == nil, !isSample, !isCloud else { return }
        let monitor = NWPathMonitor()
        monitor.pathUpdateHandler = { [weak self] path in
            let satisfied = path.status == .satisfied
            Task { @MainActor [weak self] in self?.networkChanged(satisfied: satisfied) }
        }
        monitor.start(queue: .global(qos: .utility))
        pathMonitor = monitor
    }

    private func networkChanged(satisfied: Bool) {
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

    /// Brands, accounts and conversations, then the live job feed and the posts.
    private func loadData() async {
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
                currentBrandId = conversations.first?.brandId ?? brands.first?.id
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
        // Shares the share sheet left for the app (their uploads ended after it closed).
        if !isSample { await IOSShareInbox.deliverReady(app: self) }
    }

    /// The last brands, chats and posts from disk, before any request (first launch: nothing).
    func fillFromDisk() async {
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
        settings.credentialChanged()
        reconnect()
    }

    /// A `studio://pair` link: keep it for the scanner sheet, which asks before pairing with
    /// it (anyone can send such a link; nothing is sent to its addresses until "Bağlan"). A
    /// `studio://open/...` link (the widget, a finished share): go there.
    @discardableResult
    func openLink(_ url: URL) -> Bool {
        if let link = StudioLink(url: url) {
            follow(link)
            return true
        }
        guard PairingInvite.isPairingLink(url) else { return false }
        pendingInvite = try? PairingInvite.parse(url)
        open(.pair)
        return true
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
        if !isSample {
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
    /// the session token is kept. Then the app connects and loads as usual.
    func signIn(server: String, email: String, password: String, session: URLSession = .shared) async throws(StudioAPIError) {
        let url = try CloudServer.normalize(server)
        let account = try await AccountSignIn.signIn(
            server: url, email: email, password: password, deviceName: UIDevice.current.name, platform: .ios, session: session)
        do {
            try settings.saveAccountSession(account)
        } catch {
            throw .invalidConfiguration("Oturum Anahtar Zinciri'ne yazılamadı: \(error.localizedDescription)")
        }
        sessionNotice = nil
        reconnect()
    }

    /// "Çıkış yap": end the session on the server (`POST /api/auth/logout`), then forget it here
    /// whatever the server said. Returns a note when the server could not be told.
    @discardableResult
    func signOut(timeout: Duration = .seconds(8)) async -> String? {
        var failure: StudioAPIError?
        if !isSample, isCloud {
            let service = dataService
            client.setSessionHooks(nil)
            failure = await withTaskGroup(of: StudioAPIError?.self) { group in
                group.addTask {
                    do {
                        try await service.signOut()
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
        let stream = dataService.jobFeed()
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
        await load()
        await calendar.load()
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
