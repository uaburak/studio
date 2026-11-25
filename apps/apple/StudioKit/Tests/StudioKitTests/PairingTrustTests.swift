import Foundation
import Testing
@testable import StudioKit

@Suite("Pairing trust (G-01)")
struct PairingTrustTests {
    private static let lan = URL(string: "http://192.168.1.20:8791")!
    private static let tunnel = URL(string: "https://studio.example.net")!
    private static let stranger = URL(string: "https://evil.example.com")!

    private static func credential(macId: String? = "mac-1") -> DeviceCredential {
        DeviceCredential(
            token: "live-token", deviceId: "d1", serverURL: lan, serverName: "Deniz's Mac", macId: macId,
            routes: MacRoutes(macName: "Deniz's Mac", macId: macId, lanAddresses: ["192.168.1.20", "10.0.0.5"], lanPort: 8791, tunnelUrl: tunnel))
    }

    private static func invite(macId: String? = "mac-1", tunnel: URL? = nil) -> PairingInvite {
        PairingInvite(
            macName: "Deniz's Mac", secret: String(repeating: "x", count: 43), expiresAt: .now.addingTimeInterval(600),
            macId: macId, lanAddresses: ["192.168.1.20"], lanPort: 8791, tunnelURL: tunnel)
    }

    // MARK: replacesToken

    @Test func sameMacAtASavedAddressGetsTheOldToken() {
        for url in [Self.lan, URL(string: "http://10.0.0.5:8791")!, Self.tunnel, URL(string: "https://STUDIO.example.net/")!] {
            #expect(PairingTrust.replacesToken(credential: Self.credential(), targetURL: url, targetMacId: "mac-1", requiresMacId: true) == "live-token")
        }
    }

    @Test func anotherMacNeverGetsIt() {
        #expect(PairingTrust.replacesToken(credential: Self.credential(), targetURL: Self.lan, targetMacId: "mac-2", requiresMacId: true) == nil)
        #expect(PairingTrust.replacesToken(credential: Self.credential(), targetURL: Self.lan, targetMacId: "mac-2", requiresMacId: false) == nil)
    }

    @Test func theSameIdAtAnUnknownAddressDoesNotGetIt() {
        // The id is no secret (health answers with it): the address must be the Mac's own too.
        #expect(PairingTrust.replacesToken(credential: Self.credential(), targetURL: Self.stranger, targetMacId: "mac-1", requiresMacId: true) == nil)
        #expect(PairingTrust.replacesToken(credential: Self.credential(), targetURL: URL(string: "http://192.168.1.20:9999")!, targetMacId: "mac-1", requiresMacId: true) == nil)
    }

    @Test func withoutASavedMacIdNothingIsSent() {
        for saved in [nil, "", "  "] as [String?] {
            #expect(PairingTrust.replacesToken(credential: Self.credential(macId: saved), targetURL: Self.lan, targetMacId: "mac-1", requiresMacId: true) == nil)
            #expect(PairingTrust.replacesToken(credential: Self.credential(macId: saved), targetURL: Self.lan, targetMacId: nil, requiresMacId: false) == nil)
        }
    }

    @Test func withoutAPairingThereIsNothingToSend() {
        #expect(PairingTrust.replacesToken(credential: nil, targetURL: Self.lan, targetMacId: "mac-1", requiresMacId: true) == nil)
        #expect(PairingTrust.replacesToken(credential: nil, targetURL: Self.lan, targetMacId: nil, requiresMacId: false) == nil)
    }

    @Test func theInvitePathNeedsTheTargetsMacId() {
        #expect(PairingTrust.replacesToken(credential: Self.credential(), targetURL: Self.lan, targetMacId: nil, requiresMacId: true) == nil)
    }

    @Test func aTypedCodeSendsItOnlyToASavedAddress() {
        #expect(PairingTrust.replacesToken(credential: Self.credential(), targetURL: Self.lan, targetMacId: nil, requiresMacId: false) == "live-token")
        #expect(PairingTrust.replacesToken(credential: Self.credential(), targetURL: Self.tunnel, targetMacId: nil, requiresMacId: false) == "live-token")
        #expect(PairingTrust.replacesToken(credential: Self.credential(), targetURL: URL(string: "http://deniz-mac.local:8791")!, targetMacId: nil, requiresMacId: false) == nil)
        #expect(PairingTrust.replacesToken(credential: Self.credential(), targetURL: Self.stranger, targetMacId: nil, requiresMacId: false) == nil)
    }

    // MARK: needsConfirmation

    @Test func aLinkAlwaysAsks() {
        #expect(PairingTrust.needsConfirmation(invite: Self.invite(), credential: nil, source: .link))
        #expect(PairingTrust.needsConfirmation(invite: Self.invite(), credential: Self.credential(), source: .link))
        #expect(PairingTrust.needsConfirmation(invite: Self.invite(macId: "mac-2"), credential: Self.credential(), source: .link))
    }

    @Test func aScannedCodeAsksOnlyWhenItSwitchesMacs() {
        #expect(!PairingTrust.needsConfirmation(invite: Self.invite(), credential: nil, source: .scanned))
        #expect(!PairingTrust.needsConfirmation(invite: Self.invite(), credential: Self.credential(), source: .scanned))
        #expect(!PairingTrust.needsConfirmation(invite: Self.invite(macId: "mac-2"), credential: Self.credential(macId: nil), source: .scanned))
        #expect(PairingTrust.needsConfirmation(invite: Self.invite(macId: "mac-2"), credential: Self.credential(), source: .scanned))
        #expect(PairingTrust.needsConfirmation(invite: Self.invite(macId: nil), credential: Self.credential(), source: .scanned))
    }

    @Test func showsEveryAddressTheInvitePointsAt() {
        #expect(PairingTrust.displayAddresses(of: Self.invite(tunnel: Self.stranger)) == ["192.168.1.20:8791", "evil.example.com"])
        #expect(PairingTrust.displayAddresses(of: Self.invite()) == ["192.168.1.20:8791"])
    }
}
