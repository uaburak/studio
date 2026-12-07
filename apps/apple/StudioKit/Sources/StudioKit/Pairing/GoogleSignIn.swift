import CryptoKit
import Foundation
import Security

// Google sign-in of the phone (packages/contract/src/directory.ts): the iOS OAuth client with
// PKCE, no client secret and no Google SDK. The app opens `GoogleSignIn.Request.url` in an
// ASWebAuthenticationSession on the reversed-client-id scheme, reads the code from the callback
// (`authorizationCode(from:expecting:)`), trades it for an id_token at Google's token endpoint
// (`exchange`) and hands that id_token to the directory (`AccountDirectoryClient.signIn`), which
// checks its signature, issuer, audience (the iOS client), expiry and e-mail verification.

public enum GoogleSignIn {
    /// The iOS OAuth client (Google Cloud project studio-517000).
    public static let iosClientID = "235195246557-g9bqgs5s4fectpn3pdjuq71dkhvkgfkf.apps.googleusercontent.com"
    /// The reversed client id: the URL scheme Google redirects the iOS client to.
    public static let redirectScheme = "com.googleusercontent.apps.235195246557-g9bqgs5s4fectpn3pdjuq71dkhvkgfkf"
    public static let redirectURI = "\(redirectScheme):/oauth2redirect"
    public static let scopes = "openid email profile"
    public static let authorizationEndpoint = URL(string: "https://accounts.google.com/o/oauth2/v2/auth")!
    public static let tokenEndpoint = URL(string: "https://oauth2.googleapis.com/token")!

    /// One sign-in attempt: what the callback and the token exchange need again.
    public struct Request: Sendable, Equatable {
        public var verifier: String
        public var state: String
        public var nonce: String
        public var url: URL
    }

    /// A fresh attempt (random verifier, state and nonce); the arguments are for tests.
    public static func makeRequest(
        clientID: String = iosClientID, redirectURI: String = redirectURI,
        verifier: String? = nil, state: String? = nil, nonce: String? = nil, loginHint: String? = nil
    ) -> Request {
        let verifier = verifier ?? randomURLSafe(bytes: 48)
        let state = state ?? randomURLSafe(bytes: 24)
        let nonce = nonce ?? randomURLSafe(bytes: 24)
        var components = URLComponents(url: authorizationEndpoint, resolvingAgainstBaseURL: false)!
        var items = [
            URLQueryItem(name: "client_id", value: clientID),
            URLQueryItem(name: "redirect_uri", value: redirectURI),
            URLQueryItem(name: "response_type", value: "code"),
            URLQueryItem(name: "scope", value: scopes),
            URLQueryItem(name: "state", value: state),
            URLQueryItem(name: "nonce", value: nonce),
            URLQueryItem(name: "code_challenge", value: challenge(for: verifier)),
            URLQueryItem(name: "code_challenge_method", value: "S256"),
            URLQueryItem(name: "prompt", value: "select_account"),
        ]
        if let loginHint, !loginHint.isEmpty { items.append(URLQueryItem(name: "login_hint", value: loginHint)) }
        components.queryItems = items
        return Request(verifier: verifier, state: state, nonce: nonce, url: components.url!)
    }

    /// RFC 7636 S256: base64url(SHA-256(verifier)) without padding.
    public static func challenge(for verifier: String) -> String {
        base64URL(Data(SHA256.hash(data: Data(verifier.utf8))))
    }

    /// `bytes` random bytes, base64url without padding.
    public static func randomURLSafe(bytes: Int) -> String {
        var buffer = [UInt8](repeating: 0, count: bytes)
        if SecRandomCopyBytes(kSecRandomDefault, bytes, &buffer) != errSecSuccess {
            var generator = SystemRandomNumberGenerator()
            buffer = (0..<bytes).map { _ in UInt8.random(in: .min ... .max, using: &generator) }
        }
        return base64URL(Data(buffer))
    }

    static func base64URL(_ data: Data) -> String {
        data.base64EncodedString()
            .replacingOccurrences(of: "+", with: "-")
            .replacingOccurrences(of: "/", with: "_")
            .replacingOccurrences(of: "=", with: "")
    }

    /// The authorization code in Google's redirect; the state must be the one this attempt sent.
    public static func authorizationCode(from callback: URL, expecting state: String) throws(GoogleSignInError) -> String {
        guard callback.scheme?.lowercased() == redirectScheme.lowercased(),
              let items = URLComponents(url: callback, resolvingAgainstBaseURL: false)?.queryItems else {
            throw .invalidCallback
        }
        func value(_ name: String) -> String? { items.first { $0.name == name }?.value }
        guard value("state") == state else { throw .stateMismatch }
        if let error = value("error") {
            throw error == "access_denied" ? .cancelled : .denied(error)
        }
        guard let code = value("code"), !code.isEmpty else { throw .invalidCallback }
        return code
    }

    /// The token endpoint's form for the code (PKCE, no client secret).
    public static func tokenRequest(code: String, verifier: String, clientID: String = iosClientID,
                                    redirectURI: String = redirectURI) -> URLRequest {
        var request = URLRequest(url: tokenEndpoint)
        request.httpMethod = "POST"
        request.timeoutInterval = 30
        request.setValue("application/x-www-form-urlencoded", forHTTPHeaderField: "Content-Type")
        request.setValue("application/json", forHTTPHeaderField: "Accept")
        let fields = [
            ("grant_type", "authorization_code"),
            ("code", code),
            ("code_verifier", verifier),
            ("client_id", clientID),
            ("redirect_uri", redirectURI),
        ]
        request.httpBody = Data(fields.map { "\($0.0)=\(formEncode($0.1))" }.joined(separator: "&").utf8)
        return request
    }

    private static func formEncode(_ text: String) -> String {
        var allowed = CharacterSet.alphanumerics
        allowed.insert(charactersIn: "-._~")
        return text.addingPercentEncoding(withAllowedCharacters: allowed) ?? text
    }

    /// Trades the code for Google's id_token (what the directory verifies).
    public static func exchange(code: String, request: Request, session: URLSession = .shared) async throws(GoogleSignInError) -> String {
        let data: Data
        let response: URLResponse
        do {
            (data, response) = try await session.data(for: tokenRequest(code: code, verifier: request.verifier))
        } catch {
            throw .network
        }
        let status = (response as? HTTPURLResponse)?.statusCode ?? 0
        let body = try? JSONSerialization.jsonObject(with: data) as? [String: Any]
        guard status == 200 else {
            throw .exchangeFailed((body?["error"] as? String) ?? "HTTP \(status)")
        }
        guard let idToken = body?["id_token"] as? String, !idToken.isEmpty else {
            throw .exchangeFailed("id_token yok")
        }
        return idToken
    }
}

public enum GoogleSignInError: Error, Equatable, LocalizedError {
    /// The user closed the sheet or declined.
    case cancelled
    /// The redirect does not belong to this attempt.
    case stateMismatch
    case invalidCallback
    case denied(String)
    case exchangeFailed(String)
    case network

    public var errorDescription: String? {
        switch self {
        case .cancelled: "Google girişi iptal edildi."
        case .stateMismatch, .invalidCallback: "Google'dan gelen yanıt bu girişe ait değil. Yeniden dene."
        case .denied(let reason): "Google girişi reddedildi (\(reason))."
        case .exchangeFailed(let reason): "Google girişi tamamlanamadı (\(reason)). Yeniden dene."
        case .network: "Google'a ulaşılamadı. İnternet bağlantını kontrol et."
        }
    }
}
