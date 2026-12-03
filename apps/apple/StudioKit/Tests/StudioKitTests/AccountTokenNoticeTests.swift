import Foundation
import Testing
@testable import StudioKit

/// Y13: social account token notices for the phone's background pass (expiring, dead, ending
/// before a pending schedule), at most one per account per day, the owner's only.
@Suite("Token notices: before a schedule, once a day, the owner's")
struct TokenNoticeTests {
    private let now = Date(timeIntervalSince1970: 1_796_000_000)
    private let istanbul = TimeZone(identifier: "Europe/Istanbul")!

    private func account(
        _ id: String, status: SocialAccountStatus = .connected, expiresIn days: Double? = nil, health: TokenHealthStatus? = .valid
    ) -> SocialAccount {
        SocialAccount(id: id, brandId: "b1", platform: .instagram, handle: "@\(id)", status: status, createdAt: now, updatedAt: now,
                      hasToken: true, tokenExpiresAt: days.map { now.addingTimeInterval($0 * 86_400) }, tokenHealth: health)
    }

    private func schedule(_ id: String, account: String, inDays days: Double, status: ScheduleStatus = .pending) -> Schedule {
        Schedule(id: id, contentId: "c-\(id)", brandId: "b1", platform: .instagram, socialAccountId: account, versionId: "v",
                 contentHash: "h", scheduledAt: now.addingTimeInterval(days * 86_400), status: status, createdAt: now, updatedAt: now)
    }

    @Test func tokenRiskFollowsTheServersSevenDays() {
        #expect(NoticePlanner.tokenRisk(account("a", expiresIn: 30), now: now) == nil)
        #expect(NoticePlanner.tokenRisk(account("a", expiresIn: 3), now: now) == .expiring(at: now.addingTimeInterval(3 * 86_400)))
        #expect(NoticePlanner.tokenRisk(account("a", expiresIn: -1), now: now) == .invalid(expired: true), "past its end: dead")
        #expect(NoticePlanner.tokenRisk(account("a", status: .needsReauth), now: now) == .invalid(expired: false))
        #expect(NoticePlanner.tokenRisk(account("a", health: .invalid), now: now) == .invalid(expired: false))
        #expect(NoticePlanner.tokenRisk(account("a", health: .expiringSoon), now: now) == .expiring(at: nil))
        #expect(NoticePlanner.tokenRisk(account("a", status: .disabled, expiresIn: 1), now: now) == nil, "a disabled account stays quiet")
        #expect(NoticePlanner.tokenRisk(account("a", health: nil), now: now) == nil, "no token data: nothing to say")
    }

    @Test func aTokenEndingBeforeAPendingScheduleIsTheUrgentNotice() throws {
        let soon = account("soon", expiresIn: 3)
        let schedules = [
            schedule("before", account: "soon", inDays: 1),
            schedule("after", account: "soon", inDays: 5),
            schedule("later", account: "soon", inDays: 6),
            schedule("cancelled", account: "soon", inDays: 4, status: .cancelled),
        ]
        let notices = NoticePlanner.tokenNotices(accounts: [soon], schedules: schedules, now: now, timeZone: istanbul)
        let notice = try #require(notices.first)
        #expect(notices.count == 1)
        #expect(notice.kind == .tokenBeforeSchedule)
        #expect(notice.title == "Zamanlanmış post yayınlanamayacak")
        #expect(notice.body.hasPrefix("Instagram · @soon: bağlantı, bekleyen 2 zamanlamadan önce doluyor"), "only the two at or after the end count")
        let end = TurkishFormat.dayAndTime(now.addingTimeInterval(3 * 86_400), timeZone: istanbul)
        let first = TurkishFormat.dayAndTime(now.addingTimeInterval(5 * 86_400), timeZone: istanbul)
        #expect(notice.body.contains("bitiş \(end) · ilk yayın \(first)"))
        #expect(notice.body.contains("Ayarlar → Hesaplar"))
        #expect(notice.contentId == "c-after")
        #expect(notice.brandId == "b1")
    }

    @Test func oneBlockedScheduleIsNamedInTheSingular() throws {
        let notices = NoticePlanner.tokenNotices(
            accounts: [account("a", expiresIn: 2)], schedules: [schedule("s", account: "a", inDays: 4)], now: now, timeZone: istanbul)
        let body = try #require(notices.first?.body)
        #expect(body.contains("bağlantı, bekleyen zamanlamadan önce doluyor"))
        #expect(body.contains("· yayın "))
        #expect(body.hasSuffix("yoksa post yayınlanamaz."))
    }

    @Test func schedulesBeforeTheEndOrOnOtherAccountsKeepTheUsualNotice() {
        let soon = account("soon", expiresIn: 3)
        let schedules = [
            schedule("before", account: "soon", inDays: 2),
            schedule("other", account: "else", inDays: 6),
            schedule("past", account: "soon", inDays: -1),
            schedule("publishing", account: "soon", inDays: 5, status: .publishing),
        ]
        let notices = NoticePlanner.tokenNotices(accounts: [soon], schedules: schedules, now: now)
        #expect(notices.map(\.kind) == [.tokenExpiring])
        #expect(notices.first?.body == "Instagram · @soon: 3 gün içinde yeniden bağlanmalı. Ayarlar → Hesaplar'dan yeniden bağla.")
    }

    @Test func aDeadTokenWithAPendingScheduleIsUrgentToo() throws {
        let dead = account("dead", status: .needsReauth)
        let expired = account("old", expiresIn: -2)
        let schedules = [schedule("s1", account: "dead", inDays: 10), schedule("s2", account: "dead", inDays: 12)]
        let notices = NoticePlanner.tokenNotices(accounts: [dead, expired], schedules: schedules, now: now, timeZone: istanbul)
        #expect(notices.map(\.kind) == [.tokenBeforeSchedule, .tokenInvalid])
        #expect(notices[0].body.contains("erişim anahtarı geçersiz; bekleyen 2 zamanlama yayınlanamaz (ilk yayın "))
        #expect(notices[1].title == "Hesap yeniden bağlanmalı")
        #expect(notices[1].body == "Instagram · @old: bağlantının süresi doldu. Ayarlar → Hesaplar'dan yeniden bağla.")
    }

    @Test func atMostOneNoticePerAccountPerDay() {
        let soon = account("a", expiresIn: 3)
        let morning = NoticePlanner.tokenNotices(accounts: [soon], now: now)
        // Later that day the token died and a schedule came: another state, the same key.
        let evening = NoticePlanner.tokenNotices(
            accounts: [account("a", status: .needsReauth)], schedules: [schedule("s", account: "a", inDays: 1)], now: now.addingTimeInterval(3600))
        #expect(morning.count == 1 && evening.count == 1)
        #expect(morning[0].id == evening[0].id, "the key is the account and the day, never the state")
        let tomorrow = NoticePlanner.tokenNotices(accounts: [soon], now: now.addingTimeInterval(86_400))
        #expect(tomorrow[0].id != morning[0].id)
        let other = NoticePlanner.tokenNotices(accounts: [account("b", expiresIn: 3)], now: now)
        #expect(other[0].id != morning[0].id)
    }

    @Test func schedulesAreReadOnlyWhenTheyCanMatter() {
        #expect(!NoticePlanner.tokenNoticesNeedSchedules([account("a", expiresIn: 30)], now: now))
        #expect(!NoticePlanner.tokenNoticesNeedSchedules([account("a", health: .expiringSoon)], now: now), "no end date to compare")
        #expect(NoticePlanner.tokenNoticesNeedSchedules([account("a", expiresIn: 30), account("b", expiresIn: 2)], now: now))
        #expect(NoticePlanner.tokenNoticesNeedSchedules([account("a", status: .needsReauth)], now: now))
        #expect(!NoticePlanner.tokenNoticesNeedSchedules([], now: now))
    }

    @Test func theCheckRunsAtMostEveryFewHours() {
        #expect(NoticePlanner.isTokenCheckDue(last: nil, now: now))
        #expect(!NoticePlanner.isTokenCheckDue(last: now.addingTimeInterval(-3600), now: now))
        #expect(NoticePlanner.isTokenCheckDue(last: now.addingTimeInterval(-NoticePlanner.tokenCheckInterval), now: now))
        #expect(NoticePlanner.isTokenCheckDue(last: now.addingTimeInterval(3600), now: now), "a clock set back")
    }

    @Test func thePhoneNoticeKeepsTheKeyAndIsAboutTheAccount() throws {
        let urgent = try #require(NoticePlanner.tokenNotices(
            accounts: [account("a", expiresIn: 2)], schedules: [schedule("s", account: "a", inDays: 3)], now: now).first)
        let phone = try #require(ActivityNotice(token: urgent))
        #expect(phone.id == urgent.id)
        #expect(phone.kind == .tokenBeforeSchedule)
        #expect(phone.kind.isUrgent)
        #expect(phone.kind.isAccountToken)
        #expect(phone.kind.category == .publishing)
        #expect(phone.contentId == nil, "the tap opens the accounts, not the post")
        #expect(phone.brandId == "b1")
        let usual = try #require(ActivityNotice(token: NoticePlanner.tokenNotices(accounts: [account("a", expiresIn: 2)], now: now)[0]))
        #expect(usual.kind == .tokenExpiring)
        #expect(!usual.kind.isUrgent)
        #expect(ActivityNotice.Kind.waitingOnYou.isUrgent)
        #expect(!ActivityNotice.Kind.approvalPending.isUrgent)
        #expect(!ActivityNotice.Kind.published.isAccountToken)
        #expect(ActivityNotice(token: StudioNotice(id: "x", kind: .published, title: "t", body: "b")) == nil)
    }

    @Test func onlyTheOwnerGetsThem() {
        #expect(RoleSurface.owner.getsTokenNotices)
        #expect(RoleSurface(access: .fallback(role: .owner)).getsTokenNotices)
        #expect(!RoleSurface(access: .fallback(role: .member)).getsTokenNotices, "an Admin cannot reconnect accounts")
        #expect(!RoleSurface(access: .fallback(role: .client)).getsTokenNotices)
    }
}

@Suite("Hesabımı sil: one flow for every role")
struct AccountDeletionTests {
    @Test func theServersRefusalsInTurkish() {
        #expect(AccountDeletion.failureMessage(for: StudioAPIError.server(status: 401, code: .unauthorized, message: "Parola hatalı.", issues: [])) == "Parola hatalı.")
        let lastOwner = AccountDeletion.failureMessage(for: StudioAPIError.server(
            status: 409, code: .conflict, message: "Son sahip hesabı kendini silemez; önce başka bir sahip hesabı ekleyin.", issues: []))
        #expect(lastOwner?.hasPrefix("Tek sahip hesabı silinemez") == true)
        #expect(lastOwner == AccountDeletion.lastOwner)
        #expect(AccountDeletion.failureMessage(for: StudioAPIError.server(status: 429, code: .rateLimited, message: "x", issues: [])) == AccountDeletion.tooManyTries)
        #expect(AccountDeletion.failureMessage(for: StudioAPIError.offline) == nil, "the screen's own words for the rest")
        #expect(AccountDeletion.failureMessage(for: URLError(.notConnectedToInternet)) == nil)
    }

    @Test func theFooterSaysWhatGoes() {
        #expect(AccountDeletion.footer(for: .owner).contains("tek sahibi"))
        #expect(AccountDeletion.footer(for: .client).contains("Bıraktığın notlar ve onaylar markanın kaydında kalır."))
        #expect(AccountDeletion.footer(for: .admin) == AccountDeletion.footer(for: .client))
    }

    @Test func theRemoteServicePostsThePassword() async throws {
        let host = uniqueHost()
        let stub = StubURLProtocol.session(host: host) { request, body in
            #expect(request.httpMethod == "POST")
            #expect(request.url?.path == "/api/auth/account/delete")
            let sent = try JSONDecoder().decode([String: String].self, from: body)
            #expect(sent == ["password": "uzun-bir-parola"])
            return .init(status: 204, body: Data())
        }
        let service = RemoteStudioDataService(client: APIClient(baseURL: URL(string: "https://\(host)")!, auth: NoAuth(), session: stub))
        try await service.deleteAccount(password: "uzun-bir-parola")
        #expect(StubURLProtocol.recorded(host: host).count == 1)
    }

    @Test func otherConnectionsHaveNoAccountToDelete() async {
        await #expect(throws: StudioAPIError.self) { try await SampleBackend().deleteAccount(password: "x") }
    }

    @Test func aWrongPasswordIsNotADeadSession() {
        #expect(AccountSessionHooks.isCredentialCheck("/api/auth/account/delete"))
        #expect(!AccountSessionHooks.isCredentialCheck("/api/auth/me"))
    }
}
