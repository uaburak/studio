#if DEBUG
import Foundation
import StudioKit

/// Simulator end-to-end testing (Debug builds only; this file compiles to nothing in Release):
/// `-StudioDebugServerURL <url> -StudioDebugSessionToken <sus_…>` (or the environment variables
/// `STUDIO_DEBUG_SERVER_URL` / `STUDIO_DEBUG_SESSION_TOKEN`) start the app signed in to that
/// account, kept exactly as the cloud sign-in keeps it.
extension IOSAppModel {
    static var debugLaunchRequest: DebugSessionLaunch.Request? {
        DebugSessionLaunch.parse(arguments: ProcessInfo.processInfo.arguments, environment: ProcessInfo.processInfo.environment)
    }

    /// The same as a successful `signIn`, with the account read from `GET /api/auth/me`.
    func applyDebugLaunch(_ request: DebugSessionLaunch.Request, urlSession: URLSession = .shared) async throws {
        let account = try await DebugSessionLaunch.session(for: request, urlSession: urlSession)
        try settings.saveAccountSession(account)
        sessionNotice = nil
        reconnect()
    }
}
#endif
