#if DEBUG
import Foundation

/// Simulator end-to-end testing: start an app already signed in, without typing (the simulator
/// takes no pasted or non-US keyboard text).
///
///     xcrun simctl launch booted <bundle id> \
///         -StudioDebugServerURL http://127.0.0.1:8790 -StudioDebugSessionToken sus_…
///
/// (or the environment variables `STUDIO_DEBUG_SERVER_URL` / `STUDIO_DEBUG_SESSION_TOKEN`, e.g.
/// `SIMCTL_CHILD_STUDIO_DEBUG_SERVER_URL=… xcrun simctl launch …`). The apps call this ONLY inside
/// `#if DEBUG`; a Release build never reads these names. The session is kept exactly as a
/// normal sign-in keeps it, with the account filled from `GET /api/auth/me`. The whole type exists
/// only in Debug builds of StudioKit, so a Release app cannot reach it even by mistake.
public enum DebugSessionLaunch {
    public static let serverArgument = "-StudioDebugServerURL"
    public static let tokenArgument = "-StudioDebugSessionToken"
    public static let serverEnvironment = "STUDIO_DEBUG_SERVER_URL"
    public static let tokenEnvironment = "STUDIO_DEBUG_SESSION_TOKEN"

    public struct Request: Sendable, Equatable {
        public var server: URL
        public var token: String
    }

    /// Both values present and well-formed (an http(s) origin and a `sus_` + 43 character
    /// token): the request; anything else (one missing, malformed): nil, nothing happens.
    public static func parse(arguments: [String], environment: [String: String]) -> Request? {
        func argument(_ name: String) -> String? {
            guard let index = arguments.firstIndex(of: name), arguments.indices.contains(index + 1) else { return nil }
            return arguments[index + 1]
        }
        guard let serverText = argument(serverArgument) ?? environment[serverEnvironment],
              let token = (argument(tokenArgument) ?? environment[tokenEnvironment])?.trimmingCharacters(in: .whitespacesAndNewlines),
              isSessionToken(token),
              let server = try? ClientServer.normalize(serverText, allowInsecure: true) else { return nil }
        return Request(server: server, token: token)
    }

    public static func isSessionToken(_ token: String) -> Bool {
        guard token.hasPrefix(AccountRules.sessionTokenPrefix) else { return false }
        let body = token.dropFirst(AccountRules.sessionTokenPrefix.count)
        let allowed = Set("ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789_-")
        return body.count == 43 && body.allSatisfy { allowed.contains($0) }
    }

    /// The account session for `request`: `GET /api/auth/me` with the token fills who it is.
    /// A token the server refuses throws (401) and nothing is kept.
    public static func session(for request: Request, urlSession: URLSession = .shared) async throws(StudioAPIError) -> AccountSession {
        let probe = AccountSession(
            token: request.token, serverURL: request.server, userId: "", email: "", name: "", role: .unknown,
            expiresAt: Date().addingTimeInterval(86_400))
        let client = APIClient(baseURL: request.server, auth: AccountSessionAuth(store: InMemoryAccountSessionStore(probe)), session: urlSession)
        let me = try await client.accountMe()
        return AccountSession(
            token: request.token, serverURL: request.server, userId: me.user.id, email: me.user.email, name: me.user.name,
            role: me.user.role, expiresAt: me.session.expiresAt)
    }
}
#endif
