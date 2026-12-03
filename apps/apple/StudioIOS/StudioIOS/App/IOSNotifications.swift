import BackgroundTasks
import Foundation
import Observation
import StudioKit
import UIKit
import UserNotifications

/// Local notifications for work the Mac finished and for the agent waiting on the user.
///
/// While the app runs (foreground, or the ~30 s iOS keeps it alive after backgrounding)
/// the app model feeds `ActivityNotice`s from the live job stream and the open
/// conversations. In the background, a `BGAppRefreshTask` polls `GET /api/jobs` when iOS
/// grants time and announces jobs that finished since the app was last active.
@MainActor
@Observable
final class IOSNotifier {
    enum Delivery { case system, silent }

    /// Listed in Info.plist as `$(PRODUCT_BUNDLE_IDENTIFIER).refresh`.
    nonisolated static let refreshTaskId = "\(Bundle.main.bundleIdentifier ?? "studio.ios").refresh"

    let delivery: Delivery
    /// Everything handed to `post` (tests read it; the silent mode only records).
    private(set) var posted: [ActivityNotice] = []
    private(set) var authorization: UNAuthorizationStatus = .notDetermined
    @ObservationIgnored private var askedThisLaunch = false

    init(delivering delivery: Delivery) {
        self.delivery = delivery
        if delivery == .system { Task { await refreshAuthorization() } }
    }

    var isAuthorized: Bool { authorization == .authorized || authorization == .provisional || authorization == .ephemeral }

    func refreshAuthorization() async {
        guard delivery == .system else { return }
        authorization = await UNUserNotificationCenter.current().notificationSettings().authorizationStatus
    }

    /// Ask once, the first time the app connected to a Mac.
    func requestAuthorizationIfNeeded() {
        guard delivery == .system, !askedThisLaunch else { return }
        askedThisLaunch = true
        Task {
            await refreshAuthorization()
            if authorization == .notDetermined { _ = await requestAuthorization() }
        }
    }

    @discardableResult
    func requestAuthorization() async -> Bool {
        guard delivery == .system else { return false }
        let granted = (try? await UNUserNotificationCenter.current().requestAuthorization(options: [.alert, .sound, .badge])) ?? false
        await refreshAuthorization()
        return granted
    }

    func post(_ notice: ActivityNotice) {
        posted.append(notice)
        guard delivery == .system else { return }
        UNUserNotificationCenter.current().add(Self.request(for: notice))
    }

    /// The user came back: tidy delivered banners and the badge.
    func clearDelivered() {
        guard delivery == .system else { return }
        UNUserNotificationCenter.current().setBadgeCount(0)
    }

    nonisolated static func request(for notice: ActivityNotice) -> UNNotificationRequest {
        let content = UNMutableNotificationContent()
        content.title = notice.title
        content.body = notice.body
        content.sound = .default
        content.threadIdentifier = notice.conversationId ?? notice.contentId ?? notice.kind.rawValue
        // The agent waiting, or a scheduled post that will fail (a token ending before it).
        content.interruptionLevel = notice.kind.isUrgent ? .timeSensitive : .active
        var info: [String: String] = ["kind": notice.kind.rawValue]
        if let id = notice.conversationId { info["conversationId"] = id }
        if let id = notice.contentId { info["contentId"] = id }
        if let id = notice.brandId { info["brandId"] = id }
        if let id = notice.messageId { info["messageId"] = id }
        if notice.id.hasPrefix(ActivityNoticeTracker.claudeLimitPrefix) { info["route"] = "usage" }
        if notice.kind.isAccountToken { info["route"] = "accounts" }
        content.userInfo = info
        return UNNotificationRequest(identifier: notice.id, content: content, trigger: nil)
    }

    /// Where a tapped notification leads.
    nonisolated static func route(from userInfo: [AnyHashable: Any]) -> IOSRoute? {
        if userInfo["route"] as? String == "usage" { return .usage }
        // A social account's token (Y13): Ayarlar → Hesaplar, where it is connected again.
        if userInfo["route"] as? String == "accounts" { return .socialAccounts }
        // A new approval request: its chat card, else "Onay bekleyenler".
        if userInfo["kind"] as? String == ActivityNotice.Kind.approvalPending.rawValue {
            guard let id = userInfo["conversationId"] as? String else { return .approvals(contentId: nil) }
            if let messageId = userInfo["messageId"] as? String { return .conversationMessage(id, messageId: messageId) }
            return .conversation(id)
        }
        // A finished share (N20) links where it went.
        if let raw = userInfo["link"] as? String, let url = URL(string: raw), let link = StudioLink(url: url) {
            switch link {
            case .conversation(let id): return .conversation(id)
            case .post(let id): return .post(id)
            case .media: return .media
            case .products: return .products
            case .calendar: return .calendar
            case .approvals: return .postsFiltered(.ready)
            case .failures: return .postsFiltered(.failed)
            }
        }
        if let id = userInfo["conversationId"] as? String { return .conversation(id) }
        if let id = userInfo["contentId"] as? String { return .post(id) }
        if let kind = userInfo["kind"] as? String {
            if kind == ActivityNotice.Kind.published.rawValue || kind == ActivityNotice.Kind.publishFailed.rawValue { return .calendar }
            if kind == ActivityNotice.Kind.brandProfileReady.rawValue, let id = userInfo["brandId"] as? String { return .brand(id) }
        }
        return nil
    }

    // MARK: Background refresh

    func scheduleBackgroundRefresh() {
        guard delivery == .system else { return }
        Self.submitRefreshRequest()
    }

    nonisolated static func submitRefreshRequest() {
        let request = BGAppRefreshTaskRequest(identifier: refreshTaskId)
        request.earliestBeginDate = Date(timeIntervalSinceNow: 15 * 60)
        try? BGTaskScheduler.shared.submit(request)
    }

    /// Called once at launch (AppDelegate), before the app finishes launching.
    nonisolated static func registerBackgroundRefresh() {
        BGTaskScheduler.shared.register(forTaskWithIdentifier: refreshTaskId, using: nil) { task in
            let box = BackgroundTaskBox(task)
            let work = Task.detached { await BackgroundJobCheck.run() }
            task.expirationHandler = { work.cancel() }
            Task.detached {
                let ok = await work.value
                box.complete(ok)
                submitRefreshRequest()
            }
        }
    }
}

/// `BGTask` is not Sendable; it is only completed once, from one place.
private final class BackgroundTaskBox: @unchecked Sendable {
    private let task: BGTask
    init(_ task: BGTask) { self.task = task }
    func complete(_ success: Bool) { task.setTaskCompleted(success: success) }
}

/// The background pass (M7): find the Mac where it is now (the last address, its LAN
/// addresses, then the Remote Control tunnel, as the app does), then announce jobs that finished
/// since the app was last active, conversations waiting on the user (consent / question), new
/// approval requests ("Onay bekleyen görsel"), a
/// Claude limit that waits for "Gemini ile devam et / Sınırı bekle", and (the owner's) social
/// account tokens that end soon, are dead or end before a pending schedule (Y13).
enum BackgroundJobCheck {
    static func run(defaults: UserDefaults = .standard) async -> Bool {
        let account = try? SharedAccountSessionStore.standard().load()
        // A customer's account: jobs, approvals, the agent's waiting cards and the Claude limit
        // are the agency's (403 for it). Nothing to check; done, without a retry.
        if !mayCheck(account: account) { return true }
        guard let client = await connect(defaults: defaults) else {
            // Nothing saved: nothing to check (true); saved but not reachable: try later (false).
            let saved = (try? SharedAccountSessionStore.standard().load()) != nil || PairingClient(store: SharedDeviceTokenStore.standard()).credential() != nil
            return !saved
        }
        let since = defaults.object(forKey: IOSAppSettings.lastBackgroundKey) as? Date ?? Date().addingTimeInterval(-3600)
        let enabled = { (notice: ActivityNotice) -> Bool in
            defaults.object(forKey: IOSAppSettings.noticePrefix + notice.kind.category.rawValue) as? Bool ?? true
        }
        do {
            let jobs = try await client.jobs(limit: 50)
            // Finished jobs the app already announced (live or from a snapshot) stay quiet.
            var notices = ActivityNoticeTracker.notices(for: jobs, finishedAfter: since)
                .filter { IOSAppModel.markAnnounced($0.id, defaults: defaults) }
            // Waiting on the user: never announced twice (the app shares the same list).
            var waiting = await waitingNotices(client)
            // New approval requests ("Onay bekleyen görsel") since the last check.
            waiting += await approvalNotices(client, since: since)
            if let presence = try? await client.presence(), let limit = ActivityNoticeTracker.claudeLimitNotice(presence.claude?.limit) {
                waiting.append(limit)
            }
            // Social account tokens: the owner's, read at most every few hours (no loop of its own),
            // and not at all while their switch ("Yayın sonuçları") is off.
            let tokenCategory = ActivityNotice.Kind.tokenBeforeSchedule.category
            if mayCheckTokens(account: account), defaults.object(forKey: IOSAppSettings.noticePrefix + tokenCategory.rawValue) as? Bool ?? true {
                waiting += await tokenNotices(
                    accounts: { try await client.socialAccounts() },
                    pendingSchedules: { try await client.schedules(status: .pending, from: $0) },
                    defaults: defaults)
            }
            notices += waiting.filter { IOSAppModel.markAnnounced($0.id, defaults: defaults) }
            for notice in notices where enabled(notice) {
                try? await UNUserNotificationCenter.current().add(IOSNotifier.request(for: notice))
            }
            defaults.set(Date(), forKey: IOSAppSettings.lastBackgroundKey)
            // The widget follows what the background pass saw (N22).
            if !notices.isEmpty { await MainActor.run { IOSWidgets.reload(force: true) } }
            return true
        } catch {
            return false
        }
    }

    /// Whether the background pass applies to this account: the Mac pairing (no account), the
    /// owner and Admins (their jobs and approvals, scoped to their brands by the server); never
    /// a customer.
    static func mayCheck(account: AccountSession?) -> Bool {
        guard let account else { return true }
        return !RoleSurface(access: account.effectiveAccess).isClient
    }

    /// Whether the pass reads the social accounts' tokens: the Mac pairing and the owner, who can
    /// connect an account again; never an Admin or a customer.
    static func mayCheckTokens(account: AccountSession?) -> Bool {
        guard let account else { return true }
        return RoleSurface(access: account.effectiveAccess).getsTokenNotices
    }

    /// Social account tokens (Y13): ending within 7 days, dead, or ending before a pending
    /// schedule of the account (the urgent one), at most one notice per account per day (its key;
    /// `markAnnounced` keeps it). The accounts are read at most every
    /// `NoticePlanner.tokenCheckInterval`, the pending schedules only when an account is at risk.
    /// A failed read says nothing and is tried again on a later pass.
    static func tokenNotices(
        accounts readAccounts: @Sendable () async throws -> [SocialAccount],
        pendingSchedules readSchedules: @Sendable (Date) async throws -> [Schedule],
        defaults: UserDefaults, now: Date = Date()
    ) async -> [ActivityNotice] {
        let last = defaults.object(forKey: IOSAppSettings.lastTokenCheckKey) as? Date
        guard NoticePlanner.isTokenCheckDue(last: last, now: now), let accounts = try? await readAccounts() else { return [] }
        var schedules: [Schedule] = []
        if NoticePlanner.tokenNoticesNeedSchedules(accounts, now: now) {
            // Without them the urgent notice could be lost for the day (one per account per day).
            guard let pending = try? await readSchedules(now) else { return [] }
            schedules = pending
        }
        defaults.set(now, forKey: IOSAppSettings.lastTokenCheckKey)
        return NoticePlanner.tokenNotices(accounts: accounts, schedules: schedules, now: now).compactMap(ActivityNotice.init(token:))
    }

    /// The cloud account when signed in (its one address, no search), else the paired Mac found
    /// where it is now (the last address, its LAN addresses, then the tunnel; no Bonjour).
    static func connect(defaults: UserDefaults) async -> APIClient? {
        let accountStore = SharedAccountSessionStore.standard()
        if let account = try? accountStore.load() {
            return APIClient(baseURL: account.serverURL, auth: AccountSessionAuth(store: accountStore))
        }
        let store = SharedDeviceTokenStore.standard()
        let pairing = PairingClient(store: store)
        guard let credential = pairing.credential() else { return nil }
        let shared = SharedDefaults.store(fallback: defaults)
        let manual = SharedSettingsKeys.manualRemoteURL(in: shared)
        let candidates = MacRoutePlanner.candidates(lastKnown: credential.serverURL, routes: credential.routes, manual: manual)
        guard let found = await MacConnector().firstReachable(candidates, macId: credential.macId) else { return nil }
        if found.url != credential.serverURL { try? pairing.updateServerURL(found.url) }
        return APIClient(baseURL: found.url, auth: DeviceTokenAuth(store: store))
    }

    /// Pending approval requests created after `since`, named after their post or product.
    static func approvalNotices(_ client: APIClient, since: Date) async -> [ActivityNotice] {
        guard let page = try? await client.approvalsPage(status: .pending, limit: 20) else { return [] }
        let fresh = page.items.filter { $0.isPending && $0.createdAt > since }
        guard !fresh.isEmpty else { return [] }
        var names: [EntityID: String] = [:]
        for contentId in Set(fresh.compactMap(\.contentId)).prefix(5) {
            if let content = try? await client.content(contentId) { names[contentId] = content.title }
        }
        let productBrands = Set(fresh.filter { $0.contentId == nil && $0.productId != nil }.map(\.brandId))
        for brandId in productBrands.prefix(3) {
            for product in (try? await client.products(brandId: brandId)) ?? [] { names[product.id] = product.name }
        }
        return ActivityNoticeTracker.approvalNotices(for: fresh, createdAfter: since) { approval in
            approval.contentId.flatMap { names[$0] } ?? approval.productId.flatMap { names[$0] }
        }
    }

    /// Pending consents and questions in conversations with a run going (a waiting run stays
    /// active), from each one's latest messages. At most a few conversations per pass.
    static func waitingNotices(_ client: APIClient) async -> [ActivityNotice] {
        guard let conversations = try? await client.conversations() else { return [] }
        var found: [ActivityNotice] = []
        for conversation in conversations.filter({ $0.activeRunId != nil }).prefix(5) {
            guard let page = try? await client.messages(conversationId: conversation.id, limit: 10) else { continue }
            found += ActivityNoticeTracker.waitingNotices(conversation: conversation, messages: page.items)
        }
        return found
    }
}

/// Seam for remote (APNs) pushes, so notifications arrive while the app is not running.
///
/// Not active: push needs an Apple Developer Program team with the Push Notifications
/// capability (the `aps-environment` entitlement), and this app is signed with a wildcard
/// development profile that cannot carry it. To turn it on:
/// 1. Add the capability, then set `studio.ios.push.enabled` (UserDefaults) to true.
/// 2. `AppDelegate` already forwards the device token to `didRegister(deviceToken:)`.
/// 3. Add `POST /api/devices/push-token` on the API (device-scoped) and send the token
///    there; the worker / cloud publisher then sends the same `ActivityNotice`
///    title/body/userInfo through APNs, and `IOSNotifier.route(from:)` handles the tap.
enum PushRegistration {
    static let enabledKey = "studio.ios.push.enabled"
    static let tokenKey = "studio.ios.push.token"

    static var isEnabled: Bool { UserDefaults.standard.bool(forKey: enabledKey) }

    @MainActor
    static func registerIfEnabled() {
        guard isEnabled else { return }
        UIApplication.shared.registerForRemoteNotifications()
    }

    static func didRegister(deviceToken: Data) {
        let hex = deviceToken.map { String(format: "%02x", $0) }.joined()
        UserDefaults.standard.set(hex, forKey: tokenKey)
        // Next step (needs the API route above): send `hex` with the paired device token.
    }
}
