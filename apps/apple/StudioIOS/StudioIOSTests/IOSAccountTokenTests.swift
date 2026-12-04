import Foundation
import StudioKit
import Testing
import UIKit
@testable import StudioIOS

/// Counts the background pass's reads from its closures.
private final class Reads: @unchecked Sendable {
    private let lock = NSLock()
    private var counts: [String: Int] = [:]
    func add(_ key: String) { lock.withLock { counts[key, default: 0] += 1 } }
    func count(_ key: String) -> Int { lock.withLock { counts[key] ?? 0 } }
}

private let ownerAccess = AccessInfo.fallback(role: .owner)
private let now = Date(timeIntervalSince1970: 1_796_000_000)

private func account(_ id: String, expiresIn days: Double? = nil, status: SocialAccountStatus = .connected) -> SocialAccount {
    SocialAccount(id: id, brandId: "b1", platform: .instagram, handle: "@\(id)", status: status, createdAt: now, updatedAt: now,
                  hasToken: true, tokenExpiresAt: days.map { now.addingTimeInterval($0 * 86_400) }, tokenHealth: .valid)
}

private func schedule(account: String, inDays days: Double) -> Schedule {
    Schedule(id: "s-\(account)", contentId: "c", brandId: "b1", platform: .instagram, socialAccountId: account, versionId: "v",
             contentHash: "h", scheduledAt: now.addingTimeInterval(days * 86_400), status: .pending, createdAt: now, updatedAt: now)
}

/// The background pass runs off the main actor (a `BGAppRefreshTask`): so do these.
@Suite("Token notices in the background pass (Y13)")
struct IOSTokenBackgroundTests {
    private func freshDefaults() -> UserDefaults {
        let name = "token-tests-\(UUID().uuidString)"
        let defaults = UserDefaults(suiteName: name)!
        defaults.removePersistentDomain(forName: name)
        return defaults
    }

    @Test func theBackgroundPassReadsSchedulesOnlyForAccountsAtRisk() async {
        let defaults = freshDefaults()
        let reads = Reads()
        let fineAccounts = [account("a", expiresIn: 30)]
        let fine = await BackgroundJobCheck.tokenNotices(
            accounts: { reads.add("accounts"); return fineAccounts },
            pendingSchedules: { _ in reads.add("schedules"); return [] },
            defaults: defaults, now: now)
        #expect(fine.isEmpty)
        #expect(reads.count("accounts") == 1)
        #expect(reads.count("schedules") == 0, "nothing at risk: no schedule request")

        // Within the interval: no request at all.
        let again = await BackgroundJobCheck.tokenNotices(
            accounts: { reads.add("accounts"); return [] }, pendingSchedules: { _ in reads.add("schedules"); return [] },
            defaults: defaults, now: now.addingTimeInterval(3600))
        #expect(again.isEmpty)
        #expect(reads.count("accounts") == 1)

        // Hours later a token ends before a pending post: the urgent notice, schedules read once.
        let later = now.addingTimeInterval(NoticePlanner.tokenCheckInterval + 60)
        let risky = [account("a", expiresIn: 2)]
        let pending = [schedule(account: "a", inDays: 4)]
        let urgent = await BackgroundJobCheck.tokenNotices(
            accounts: { reads.add("accounts"); return risky },
            pendingSchedules: { from in
                reads.add(from == later ? "schedules" : "schedules-wrong-time")
                return pending
            },
            defaults: defaults, now: later)
        #expect(urgent.map(\.kind) == [.tokenBeforeSchedule])
        #expect(reads.count("schedules") == 1, "read once, from now on")
    }

    @Test func aFailedScheduleReadSaysNothingAndTriesAgain() async {
        struct Down: Error {}
        let defaults = freshDefaults()
        let dead = [account("a", status: .needsReauth)]
        let failed = await BackgroundJobCheck.tokenNotices(
            accounts: { dead }, pendingSchedules: { _ in throw Down() }, defaults: defaults, now: now)
        #expect(failed.isEmpty, "a plain notice now could hide the urgent one for the day")
        let retried = await BackgroundJobCheck.tokenNotices(
            accounts: { dead }, pendingSchedules: { _ in [] }, defaults: defaults, now: now.addingTimeInterval(60))
        #expect(retried.map(\.kind) == [.tokenInvalid], "not throttled after a failure")
    }

    @Test func aTokenNoticeIsUrgentAndOpensTheAccounts() throws {
        let planned = try #require(NoticePlanner.tokenNotices(
            accounts: [account("a", expiresIn: 2)], schedules: [schedule(account: "a", inDays: 3)], now: now).first)
        let notice = try #require(ActivityNotice(token: planned))
        let request = IOSNotifier.request(for: notice)
        #expect(request.identifier == notice.id)
        #expect(request.content.interruptionLevel == .timeSensitive)
        #expect(request.content.userInfo["route"] as? String == "accounts")
        #expect(IOSNotifier.route(from: request.content.userInfo) == .socialAccounts)

        let usual = try #require(ActivityNotice(token: NoticePlanner.tokenNotices(accounts: [account("b", expiresIn: 2)], now: now)[0]))
        let plain = IOSNotifier.request(for: usual)
        #expect(plain.content.interruptionLevel == .active)
        #expect(IOSNotifier.route(from: plain.content.userInfo) == .socialAccounts)
        // Other notices keep their routes and levels.
        let waiting = IOSNotifier.request(for: ActivityNotice(id: "consent:m:c", kind: .waitingOnYou, title: "t", body: "b", conversationId: "conv"))
        #expect(waiting.content.interruptionLevel == .timeSensitive)
        #expect(IOSNotifier.route(from: waiting.content.userInfo) == .conversation("conv"))
    }
}

/// "Hesabımı sil" for every role (one shared flow); who hears about tokens and where the tap leads.
@Suite("Account deletion and token notices on the phone")
@MainActor
struct IOSAccountTokenTests {
    // MARK: Hesabımı sil

    @Test func theOwnersSettingsOfferTheSharedDeletionFlow() async {
        let (owner, _, _) = await ClientTestKit.app(
            session: ClientTestKit.account(role: .owner, access: ownerAccess, userId: "user-owner"),
            me: (ClientTestKit.user(role: .owner, id: "user-owner", brands: []), ownerAccess))
        let settings = IOSSettingsViewController(app: owner)
        settings.loadViewIfNeeded()
        let account = settings.sections.first
        #expect(account?.header == "Hesap")
        #expect(account?.rows.last?.title == "Hesabımı sil", "after Çıkış yap")
        #expect(account?.footer == AccountDeletion.footer(for: .owner))
        #expect(account?.footer?.contains("şimdilik") == false, "no more 'not possible from the app'")
        if case .action(let destructive, _)? = account?.rows.last?.kind { #expect(destructive) } else { Issue.record("not an action") }
    }

    @Test func anAdminDeletesItsAccountInSettingsToo() async {
        let (admin, _, _) = await ClientTestKit.app(
            session: ClientTestKit.account(role: .member, access: ClientTestKit.adminAccess),
            me: (ClientTestKit.user(role: .member, brands: ["b1"]), ClientTestKit.adminAccess))
        let sections = IOSSettingsViewController(app: admin).buildSections()
        #expect(sections.first?.rows.map(\.title).contains("Hesabımı sil") == true)
        #expect(sections.first?.footer == AccountDeletion.footer(for: .admin))
    }

    @Test func theCustomersScreenUsesTheSameFlowAndWords() async throws {
        let model = await ClientTestKit.model()
        let screen = ClientAccountViewController(app: model)
        screen.loadViewIfNeeded()
        let last = try #require(screen.sections.last)
        #expect(last.rows == [.delete])
        #expect(last.footer?.hasPrefix(AccountDeletion.footer(for: .client)) == true)
        let alert = AccountDeletionPrompt.makeAlert { _ in }
        #expect(alert.title == "Hesabın silinsin mi?")
        #expect(alert.message == "Bu geri alınamaz. Onaylamak için parolanı yaz.")
        #expect(alert.actions.map(\.title) == ["Vazgeç", "Hesabımı sil"])
        #expect(alert.actions.last?.style == .destructive)
        #expect(alert.textFields?.first?.isSecureTextEntry == true)
    }

    @Test func aServiceWithoutAccountsRefusesAndKeepsTheSession() async throws {
        let (app, _, accounts) = await ClientTestKit.app(
            session: ClientTestKit.account(role: .owner, access: ownerAccess, userId: "user-owner"),
            me: (ClientTestKit.user(role: .owner, id: "user-owner", brands: []), ownerAccess))
        // The sample services have no account: the refusal reaches the screen, the session stays.
        await #expect(throws: StudioAPIError.self) { try await app.deleteAccount(password: "x") }
        #expect(try accounts.load() != nil)
        #expect(app.pendingRoute != .signIn)
    }

    // MARK: Token notices (Y13)

    @Test func onlyTheOwnerHearsAboutTokens() {
        #expect(BackgroundJobCheck.mayCheckTokens(account: nil), "the Mac pairing is the owner's")
        #expect(BackgroundJobCheck.mayCheckTokens(account: ClientTestKit.account(role: .owner, access: ownerAccess)))
        #expect(!BackgroundJobCheck.mayCheckTokens(account: ClientTestKit.account(role: .member, access: ClientTestKit.adminAccess)))
        #expect(!BackgroundJobCheck.mayCheckTokens(account: ClientTestKit.account(role: .client)))
        #expect(!BackgroundJobCheck.mayCheckTokens(account: ClientTestKit.account(role: .member, access: nil)), "an old Admin record too")
    }

    @Test func theAccountsRouteOpensAyarlarHesaplar() async {
        // The owner on the Mac (sample data).
        let settings = IOSAppSettings(defaults: ClientTestKit.defaults(), tokenStore: InMemoryDeviceTokenStore(nil), useSampleData: true)
        let owner = IOSAppModel(settings: settings, notifier: IOSNotifier(delivering: .silent))
        ClientTestKit.retained.append(owner)
        let root = StudioRootViewController(app: owner)
        root.loadViewIfNeeded()
        root.follow(.socialAccounts)
        #expect(root.mainNav.viewControllers.first is IOSSettingsViewController)
        #expect(root.mainNav.topViewController is SettingsAccountsViewController)

        // The owner on the cloud: the Mac is not connected, the tap lands on the gate.
        let (cloudOwner, _, _) = await ClientTestKit.app(
            session: ClientTestKit.account(role: .owner, access: ownerAccess, userId: "user-owner"),
            me: (ClientTestKit.user(role: .owner, id: "user-owner", brands: []), ownerAccess))
        let cloudRoot = StudioRootViewController(app: cloudOwner)
        cloudRoot.loadViewIfNeeded()
        cloudRoot.follow(.socialAccounts)
        #expect(cloudRoot.mainNav.viewControllers.first is MacGateViewController)
    }
}
