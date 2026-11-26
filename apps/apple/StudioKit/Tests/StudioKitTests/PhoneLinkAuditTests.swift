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
}
