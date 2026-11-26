import Foundation
import Testing
@testable import StudioKit

/// Denetim düzeltmeleri: kendi anahtarını iptal (G-08), tanınmayan telefon (T-01), snapshot
/// farkı (T-02), sohbet akışlarının sınırı (T-03).
@Suite("Phone link audit fixes")
struct PhoneLinkAuditTests {
    private func client(_ handler: @escaping StubURLProtocol.Handler) -> (APIClient, String) {
        let host = uniqueHost()
        let session = StubURLProtocol.session(host: host, handler: handler)
        return (APIClient(baseURL: URL(string: "http://\(host):8791/")!, auth: NoAuth(), session: session), host)
    }

    // MARK: G-08

    @Test func revokesItsOwnKeyWithoutABody() async throws {
        let (api, host) = client { _, _ in .init(status: 200, body: Data(#"{"ok":true}"#.utf8)) }
        let result = try await api.revokeOwnDevice()
        #expect(result.ok)
        let (request, body) = try #require(StubURLProtocol.recorded(host: host).first)
        #expect(request.httpMethod == "POST")
        #expect(request.url?.path == "/api/devices/self/revoke")
        // Like every bodiless POST of the client: an empty JSON object, no fields.
        #expect(String(decoding: body, as: UTF8.self) == "{}")
    }

    @Test func anOlderMacWithoutTheRouteAsksForRemovalThere() async throws {
        let (api, _) = client { _, _ in .init(status: 404, body: Data(#"{"error":{"code":"not_found","message":"not found"}}"#.utf8)) }
        var failure: StudioAPIError?
        do { try await api.revokeOwnDevice() } catch { failure = error }
        #expect(failure != nil)
        #expect(DeviceSelfRevoke.needsMacSideRemoval(after: failure))
    }

    @Test func onlyAnUnansweredOrRefusedRevokeNeedsTheMac() {
        #expect(!DeviceSelfRevoke.needsMacSideRemoval(after: nil))
        // The key already does not work: nothing left to remove.
        #expect(!DeviceSelfRevoke.needsMacSideRemoval(after: .unauthorized(status: 401)))
        #expect(!DeviceSelfRevoke.needsMacSideRemoval(after: .server(status: 401, code: .unauthorized, message: "", issues: [])))
        #expect(DeviceSelfRevoke.needsMacSideRemoval(after: .offline))
        #expect(DeviceSelfRevoke.needsMacSideRemoval(after: .timedOut))
        #expect(DeviceSelfRevoke.needsMacSideRemoval(after: .transport("x")))
        #expect(DeviceSelfRevoke.needsMacSideRemoval(after: .http(status: 404)))
        #expect(DeviceSelfRevoke.needsMacSideRemoval(after: .server(status: 500, code: .internalError, message: "", issues: [])))
        #expect(DeviceSelfRevoke.macSideNotice.contains("Ayarlar → Cihazlar"))
    }

    @Test func sampleBackendRevokesTheAskingPhone() async throws {
        let backend = SampleBackend(data: SampleData(now: .now), uploadDelay: .zero)
        let own = try #require(try await backend.pairedDevices().currentDeviceId)
        try await backend.revokeThisDevice()
        let devices = try await backend.pairedDevices()
        #expect(devices.items.first { $0.id == own }?.isRevoked == true)
    }

    // MARK: T-01

    @Test func aRemovedPhoneIsNotSearchedForByItself() {
        #expect(MacLinkPolicy.mayAutoSearch(phase: .idle))
        #expect(MacLinkPolicy.mayAutoSearch(phase: .searching))
        #expect(MacLinkPolicy.mayAutoSearch(phase: .failed(.notFound)))
        #expect(MacLinkPolicy.mayAutoSearch(phase: .failed(.other("x"))))
        #expect(!MacLinkPolicy.mayAutoSearch(phase: .failed(.notRecognized)))
    }

    @Test func aSearchIsConnectedOnlyWhenTheKeyWorks() {
        let route = MacRoute(.lan, URL(string: "http://192.168.1.20:8791")!)
        #expect(MacLinkPolicy.phase(afterReaching: route, accessError: nil) == .connected(route))
        #expect(MacLinkPolicy.phase(afterReaching: route, accessError: .unauthorized(status: 401)) == .failed(.notRecognized))
        #expect(MacLinkPolicy.phase(afterReaching: route, accessError: .server(status: 401, code: .unauthorized, message: "", issues: [])) == .failed(.notRecognized))
        #expect(MacLinkPolicy.phase(afterReaching: route, accessError: .timedOut) == .failed(.notFound))
        // The Mac answered and took the key; a refusal of this one request is not a link problem.
        #expect(MacLinkPolicy.phase(afterReaching: route, accessError: .http(status: 500)) == .connected(route))
    }

    // MARK: T-02

    private let base = Date(timeIntervalSince1970: 1_800_000_000)

    private func job(_ id: String, _ status: JobStatus, minute: Int) -> Job {
        let at = base.addingTimeInterval(Double(minute) * 60)
        return Job(id: id, type: .contentGenerate, status: status, createdAt: at, updatedAt: at)
    }

    @Test func aSnapshotReportsWhatChangedSinceTheLastList() {
        let before = [job("a", .running, minute: 10), job("b", .queued, minute: 5), job("c", .succeeded, minute: 1)]
        let after = [
            job("new", .succeeded, minute: 12), // finished while the socket was down
            job("a", .succeeded, minute: 10),
            job("b", .queued, minute: 5), // unchanged
            job("c", .succeeded, minute: 1), // unchanged
            job("old", .failed, minute: 0), // older than anything listed: not news
        ]
        #expect(JobBoard.changes(from: before, to: after).map(\.id) == ["a", "new"])
    }

    @Test func theFirstSnapshotIsTheBaseline() {
        #expect(JobBoard.changes(from: [], to: [job("a", .succeeded, minute: 1)]).isEmpty)
        let same = [job("a", .succeeded, minute: 1)]
        #expect(JobBoard.changes(from: same, to: same).isEmpty)
    }

    @Test func aJobFinishedInASnapshotIsAnnouncedOnce() {
        var tracker = ActivityNoticeTracker()
        let before = [job("a", .running, minute: 10)]
        tracker.baseline(before)
        let after = [job("a", .succeeded, minute: 10)]
        let first = JobBoard.changes(from: before, to: after).flatMap { tracker.notices(for: $0) }
        #expect(first.map(\.id) == ["job:a:succeeded"])
        // The live frame for the same job, then the next poll: nothing new.
        #expect(tracker.notices(for: after[0]).isEmpty)
        #expect(JobBoard.changes(from: after, to: after).flatMap { tracker.notices(for: $0) }.isEmpty)
    }

    // MARK: T-03

    private func chat(_ id: String, used: Int, visible: Bool = false, running: Bool = false, waiting: Bool = false) -> ConversationStreamPolicy.Candidate {
        .init(id: id, lastUsed: used, isVisible: visible, hasRunningTurn: running, isWaitingOnUser: waiting)
    }

    @Test func onlyTheVisibleBusyAndWaitingChatsKeepTheirStreams() {
        let chats = [
            chat("seen", used: 9, visible: true),
            chat("idle", used: 8),
            chat("running", used: 2, running: true),
            chat("asking", used: 1, waiting: true),
        ]
        #expect(ConversationStreamPolicy.keepOpen(chats, streamsAllowed: true) == ["seen", "running", "asking"])
    }

    @Test func atMostSixStayOpenAndTheOldestClose() {
        var chats = (1...8).map { chat("c\($0)", used: $0, running: true) }
        chats.append(chat("seen", used: 0, visible: true))
        let open = ConversationStreamPolicy.keepOpen(chats, streamsAllowed: true)
        #expect(open.count == 6)
        #expect(open.contains("seen"), "the chat on screen always stays")
        #expect(open == ["seen", "c8", "c7", "c6", "c5", "c4"])
    }

    @Test func nothingStaysOpenAfterTheBackgroundGrace() {
        let chats = [chat("seen", used: 1, visible: true), chat("running", used: 2, running: true)]
        #expect(ConversationStreamPolicy.keepOpen(chats, streamsAllowed: false).isEmpty)
    }
}
