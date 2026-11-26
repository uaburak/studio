#if DEBUG
import Foundation
import StudioKit
import Testing
@testable import StudioIOS

/// `-StudioDebugServerURL` + `-StudioDebugSessionToken` exist only in Debug builds (the whole
/// hook, in the app and in StudioKit, is inside `#if DEBUG`).
@MainActor
@Suite("Debug launch session (simulator testing)")
struct IOSDebugLaunchTests {
    @Test func onlyBothWellFormedValuesCount() {
        let token = "sus_" + String(repeating: "k", count: 43)
        #expect(DebugSessionLaunch.parse(arguments: ["Studio", "-StudioDebugServerURL", "http://127.0.0.1:8790", "-StudioDebugSessionToken", token], environment: [:])?.token == token)
        #expect(DebugSessionLaunch.parse(arguments: ["Studio"], environment: ["STUDIO_DEBUG_SERVER_URL": "https://x.example.com"]) == nil)
        #expect(DebugSessionLaunch.parse(arguments: ["Studio", "-StudioDebugSessionToken", "sus_bad"], environment: ["STUDIO_DEBUG_SERVER_URL": "https://x.example.com"]) == nil)
        // The test host is launched without them: the app starts as usual.
        #expect(IOSAppModel.debugLaunchRequest == nil)
    }
}
#endif
