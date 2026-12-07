import Foundation
import Testing
@testable import StudioKit

@Suite("Google sign-in, account directory and ticket pairing")
struct GoogleDirectoryTests {
    // MARK: PKCE and the authorization URL

    @Test func pkceMatchesTheRFC7636Example() {
        // RFC 7636, Appendix B.
        #expect(GoogleSignIn.challenge(for: "dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk")
                == "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM")
    }

    @Test func randomValuesAreURLSafeAndLongEnough() {
        let verifier = GoogleSignIn.randomURLSafe(bytes: 48)
        #expect(verifier.count == 64)
        #expect(verifier.allSatisfy { $0.isLetter || $0.isNumber || $0 == "-" || $0 == "_" })
        #expect(GoogleSignIn.randomURLSafe(bytes: 48) != verifier)
    }

    @Test func buildsTheAuthorizationURLOfTheIOSClient() throws {
        let request = GoogleSignIn.makeRequest(verifier: "v".padding(toLength: 64, withPad: "v", startingAt: 0), state: "state-1", nonce: "nonce-1")
        let components = try #require(URLComponents(url: request.url, resolvingAgainstBaseURL: false))
        #expect(components.host == "accounts.google.com")
        #expect(components.path == "/o/oauth2/v2/auth")
        let items = Dictionary(uniqueKeysWithValues: (components.queryItems ?? []).map { ($0.name, $0.value ?? "") })
        #expect(items["client_id"] == "235195246557-g9bqgs5s4fectpn3pdjuq71dkhvkgfkf.apps.googleusercontent.com")
        #expect(items["redirect_uri"] == "com.googleusercontent.apps.235195246557-g9bqgs5s4fectpn3pdjuq71dkhvkgfkf:/oauth2redirect")
        #expect(items["response_type"] == "code")
        #expect(items["scope"] == "openid email profile")
        #expect(items["state"] == "state-1")
        #expect(items["nonce"] == "nonce-1")
        #expect(items["code_challenge"] == GoogleSignIn.challenge(for: request.verifier))
        #expect(items["code_challenge_method"] == "S256")
        #expect(items["client_secret"] == nil)
    }

    // MARK: The callback

    @Test func readsTheCodeOnlyWithTheRightState() throws {
        let ok = URL(string: "\(GoogleSignIn.redirectScheme):/oauth2redirect?state=s1&code=4/abc&scope=email")!
        #expect(try GoogleSignIn.authorizationCode(from: ok, expecting: "s1") == "4/abc")

        #expect(throws: GoogleSignInError.stateMismatch) {
            try GoogleSignIn.authorizationCode(from: ok, expecting: "other")
        }
        let denied = URL(string: "\(GoogleSignIn.redirectScheme):/oauth2redirect?state=s1&error=access_denied")!
        #expect(throws: GoogleSignInError.cancelled) {
            try GoogleSignIn.authorizationCode(from: denied, expecting: "s1")
        }
        let foreign = URL(string: "https://evil.test/oauth2redirect?state=s1&code=x")!
        #expect(throws: GoogleSignInError.invalidCallback) {
            try GoogleSignIn.authorizationCode(from: foreign, expecting: "s1")
        }
        let noCode = URL(string: "\(GoogleSignIn.redirectScheme):/oauth2redirect?state=s1")!
        #expect(throws: GoogleSignInError.invalidCallback) {
            try GoogleSignIn.authorizationCode(from: noCode, expecting: "s1")
        }
    }

    @Test func exchangesTheCodeWithTheVerifierAndNoSecret() async throws {
        let request = GoogleSignIn.makeRequest()
        let token = GoogleSignIn.tokenRequest(code: "4/a+b", verifier: request.verifier)
        #expect(token.url == GoogleSignIn.tokenEndpoint)
        #expect(token.httpMethod == "POST")
        let form = String(decoding: try #require(token.httpBody), as: UTF8.self)
        let fields = Dictionary(uniqueKeysWithValues: form.split(separator: "&").map { pair -> (String, String) in
            let parts = pair.split(separator: "=", maxSplits: 1).map(String.init)
            return (parts[0], parts[1].removingPercentEncoding ?? parts[1])
        })
        #expect(fields["grant_type"] == "authorization_code")
        #expect(fields["code"] == "4/a+b")
        #expect(fields["code_verifier"] == request.verifier)
        #expect(fields["client_id"] == GoogleSignIn.iosClientID)
        #expect(fields["redirect_uri"] == GoogleSignIn.redirectURI)
        #expect(fields["client_secret"] == nil)
        #expect(form.contains("4%2Fa%2Bb"))
    }

    // MARK: The directory client

    private static let computerJSON = #"{"id":"c1","name":"Ayşe'nin Mac'i","platform":"macos","macId":"mac-1","routes":{"lanAddresses":["192.0.2.1"],"lanPort":8791,"bonjourName":null,"tunnelUrl":"https://studio-abc.burakkoc.net"},"tunnelManaged":true,"lastSeenAt":"2026-12-07T10:00:00.000Z","createdAt":"2026-12-01T10:00:00.000Z"}"#

    @Test func signsInListsComputersAndAsksForATicket() async throws {
        let host = uniqueHost()
        let session = StubURLProtocol.session(host: host) { request, _ in
            switch (request.httpMethod, request.url?.path) {
            case ("POST", "/auth/google/id-token"):
                return .init(status: 201, body: Data(#"{"token":"sds_\#(String(repeating: "a", count: 43))","expiresAt":"2027-06-01T10:00:00.000Z","account":{"id":"acct-1","email":"ayse@studio.test","name":"Ayşe","pictureUrl":null}}"#.utf8))
            case ("GET", "/directory/computers"):
                return .init(status: 200, body: Data(#"{"items":[\#(Self.computerJSON)]}"#.utf8))
            case ("POST", "/directory/computers/c1/pair-ticket"):
                return .init(status: 201, body: Data(#"{"ticket":"\#(String(repeating: "t", count: 40))","expiresAt":"2027-06-01T10:02:00.000Z","computer":\#(Self.computerJSON)}"#.utf8))
            case ("POST", "/directory/sign-out"):
                return .init(status: 200, body: Data(#"{"ok":true}"#.utf8))
            default:
                return .init(status: 404, body: Data(#"{"error":{"code":"not_found","message":"no"}}"#.utf8))
            }
        }
        let client = AccountDirectoryClient(baseURL: URL(string: "https://\(host)")!, session: session)
        let signedIn = try await client.signIn(idToken: "eyJ.id.token", deviceName: " Ayşe'nin iPhone'u ")
        #expect(signedIn.account.email == "ayse@studio.test")
        #expect(signedIn.token.hasPrefix("sds_"))
        #expect(!signedIn.isExpired(now: signedIn.expiresAt.addingTimeInterval(-1)))
        #expect(signedIn.isExpired(now: signedIn.expiresAt))

        let computers = try await client.computers(token: signedIn.token)
        #expect(computers.map(\.id) == ["c1"])
        let mac = try #require(computers.first)
        #expect(mac.platformTitle == "Mac")
        #expect(mac.macRoutes.lanURLs.map(\.absoluteString) == ["http://192.0.2.1:8791"])
        #expect(mac.macRoutes.tunnelUrl?.absoluteString == "https://studio-abc.burakkoc.net")

        let ticket = try await client.pairTicket(computerId: "c1", deviceName: "Ayşe'nin iPhone'u", platform: .ios, token: signedIn.token)
        #expect(ticket.computer.id == "c1")
        try await client.signOut(token: signedIn.token)

        let recorded = StubURLProtocol.recorded(host: host)
        let signInBody = try #require(try JSONSerialization.jsonObject(with: recorded[0].1) as? [String: String])
        #expect(signInBody == ["idToken": "eyJ.id.token", "deviceName": "Ayşe'nin iPhone'u"])
        #expect(recorded[0].0.value(forHTTPHeaderField: "Authorization") == nil)
        for (request, _) in recorded.dropFirst() {
            #expect(request.value(forHTTPHeaderField: "Authorization") == "Bearer \(signedIn.token)")
        }
        let ticketBody = try #require(try JSONSerialization.jsonObject(with: recorded[2].1) as? [String: String])
        #expect(ticketBody == ["deviceName": "Ayşe'nin iPhone'u", "platform": "ios"])
    }

    @Test func showsTheDirectorysOwnRefusal() async throws {
        let host = uniqueHost()
        let session = StubURLProtocol.session(host: host) { _, _ in
            .init(status: 403, body: Data(#"{"error":{"code":"forbidden","message":"Bu Google hesabı Studio'yu kullanamaz."}}"#.utf8))
        }
        let client = AccountDirectoryClient(baseURL: URL(string: "https://\(host)")!, session: session)
        await #expect(throws: StudioAPIError.invalidConfiguration("Bu Google hesabı Studio'yu kullanamaz.")) {
            _ = try await client.signIn(idToken: "x", deviceName: "iPhone")
        }
        let expired = StubURLProtocol.session(host: host) { _, _ in
            .init(status: 401, body: Data(#"{"error":{"code":"unauthorized","message":"session"}}"#.utf8))
        }
        let again = AccountDirectoryClient(baseURL: URL(string: "https://\(host)")!, session: expired)
        await #expect(throws: StudioAPIError.invalidConfiguration("Google oturumunun süresi doldu. Yeniden Google ile giriş yap.")) {
            _ = try await again.computers(token: "sds_x")
        }
    }

    @Test func keepsTheSessionInItsStore() throws {
        let store = InMemoryDirectorySessionStore()
        let session = DirectorySession(token: "sds_t", expiresAt: .now.addingTimeInterval(60), account: DirectoryAccount(id: "a", email: "a@b.test", name: "A"))
        try store.save(session)
        #expect(try store.load() == session)
        try store.delete()
        #expect(try store.load() == nil)
    }

    // MARK: Pairing with a ticket

    private static let device = #"{"id":"d9","name":"Ayşe'nin iPhone'u","platform":"ios","createdAt":"2026-12-07T10:00:00.000Z","lastSeenAt":null,"revokedAt":null}"#

    private static func issued(host: String, macId: String = "mac-1", expiresIn: TimeInterval = 120) -> PairTicketIssued {
        PairTicketIssued(
            ticket: String(repeating: "t", count: 40),
            expiresAt: .now.addingTimeInterval(expiresIn),
            computer: DirectoryComputer(
                id: "c1", name: "Ayşe'nin Mac'i", platform: "macos", macId: macId,
                routes: DirectoryComputerRoutes(lanAddresses: ["192.0.2.1"], lanPort: 8791, tunnelUrl: URL(string: "https://\(host)")),
                createdAt: .now))
    }

    @Test func pairsWithATicketThroughTheTunnelWhenTheLANIsSilent() async throws {
        let host = uniqueHost()
        let token = "sdt_" + String(repeating: "d", count: 43)
        let session = StubURLProtocol.session(host: host) { request, _ in
            #expect(request.url?.path == "/api/pairing/ticket")
            return .init(status: 201, body: Data(#"{"device":\#(Self.device),"token":"\#(token)"}"#.utf8))
        }
        let probed = ProbeLog()
        let connector = MacConnector(probe: { url, _ in
            probed.add(url)
            return url.host == host ? .reachable(instance: "mac-1") : .unreachable
        }, remoteHeadStart: .zero)
        let store = InMemoryDeviceTokenStore()
        let pairing = PairingClient(store: store, session: session)

        let device = try await pairing.pair(ticket: Self.issued(host: host), deviceName: " Ayşe'nin iPhone'u ", platform: .ios, connector: connector)
        #expect(device.id == "d9")
        #expect(probed.urls.contains { $0.absoluteString == "http://192.0.2.1:8791" })

        let saved = try #require(try store.load())
        #expect(saved.token == token)
        #expect(saved.serverURL.absoluteString == "https://\(host)")
        #expect(saved.serverName == "Ayşe'nin Mac'i")
        #expect(saved.macId == "mac-1")
        #expect(saved.routes?.lanAddresses == ["192.0.2.1"])

        let claim = try #require(StubURLProtocol.recorded(host: host).first)
        #expect(claim.0.httpMethod == "POST")
        #expect(claim.0.value(forHTTPHeaderField: "Authorization") == nil)
        let body = try #require(try JSONSerialization.jsonObject(with: claim.1) as? [String: String])
        #expect(body == ["ticket": String(repeating: "t", count: 40), "deviceName": "Ayşe'nin iPhone'u", "platform": "ios"])
    }

    @Test func skipsAnAddressWhereAnotherComputerAnswers() async throws {
        let host = uniqueHost()
        let session = StubURLProtocol.session(host: host) { _, _ in
            Issue.record("the ticket must not be sent to another computer")
            return .init(status: 500, body: Data())
        }
        let connector = MacConnector(probe: { _, _ in .reachable(instance: "someone-else") }, remoteHeadStart: .zero)
        let pairing = PairingClient(store: InMemoryDeviceTokenStore(), session: session)
        await #expect(throws: StudioAPIError.self) {
            try await pairing.pair(ticket: Self.issued(host: host), deviceName: "iPhone", platform: .ios, connector: connector)
        }
        #expect(StubURLProtocol.recorded(host: host).isEmpty)
    }

    @Test func refusesAnExpiredTicketAndExplainsARefusal() async throws {
        let host = uniqueHost()
        let pairing = PairingClient(store: InMemoryDeviceTokenStore(), session: StubURLProtocol.session(host: host) { _, _ in
            .init(status: 401, body: Data(#"{"error":{"code":"unauthorized","message":"pairing ticket is wrong, expired or already used"}}"#.utf8))
        })
        await #expect(throws: StudioAPIError.invalidConfiguration("Eşleşme biletinin süresi doldu. Yeniden dene.")) {
            try await pairing.pair(ticket: Self.issued(host: host, expiresIn: -1), deviceName: "iPhone")
        }
        let connector = MacConnector(probe: { url, _ in url.host == host ? .reachable(instance: "mac-1") : .unreachable }, remoteHeadStart: .zero)
        await #expect(throws: StudioAPIError.invalidConfiguration("Bilgisayar bu girişi kabul etmedi. Yeniden Google ile giriş yap.")) {
            try await pairing.pair(ticket: Self.issued(host: host), deviceName: "iPhone", connector: connector)
        }
        #expect(!pairing.isPaired)
    }
}

private final class ProbeLog: @unchecked Sendable {
    private let lock = NSLock()
    private var seen: [URL] = []
    func add(_ url: URL) { lock.withLock { seen.append(url) } }
    var urls: [URL] { lock.withLock { seen } }
}
