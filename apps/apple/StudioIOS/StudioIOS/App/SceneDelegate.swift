import StudioKit
import UIKit

final class SceneDelegate: UIResponder, UIWindowSceneDelegate {
    var window: UIWindow?
    private var appearanceToken: IOSObservationToken?

    private var model: IOSAppModel? { (UIApplication.shared.delegate as? AppDelegate)?.model }

    func scene(
        _ scene: UIScene,
        willConnectTo session: UISceneSession,
        options connectionOptions: UIScene.ConnectionOptions
    ) {
        guard let windowScene = scene as? UIWindowScene, let model else { return }

        let win = UIWindow(windowScene: windowScene)
        #if DEBUG
        if TransitionLab.isRequested {
            win.rootViewController = TransitionLab.makeRoot()
            win.makeKeyAndVisible()
            window = win
            return
        }
        #endif
        win.tintColor = IOSTheme.ink
        win.overrideUserInterfaceStyle = model.settings.appearance.interfaceStyle
        win.rootViewController = StudioRootViewController(app: model)
        win.makeKeyAndVisible()
        window = win

        appearanceToken = observeIOS { [weak win, weak model] in
            guard let win, let model else { return }
            win.overrideUserInterfaceStyle = model.settings.appearance.interfaceStyle
        }
        // The canvas worker follows the account at once: a sign-in while the app is open starts
        // it, a sign-out (or an ended session) stops it — not only the next time the app comes to
        // the front.
        if !AppDelegate.isUnderTest {
            model.onConnectionReset = { PhoneCanvasWorker.shared.appActive($0) }
        }

        if let response = connectionOptions.notificationResponse,
           let route = IOSNotifier.route(from: response.notification.request.content.userInfo) {
            model.open(route)
        }
        // Opened from a scanned `studio://pair` link (the system Camera app).
        if let url = connectionOptions.urlContexts.first?.url {
            model.openLink(url)
        }

        #if DEBUG
        // Simulator testing: start signed in with `-StudioDebugServerURL` + `-StudioDebugSessionToken`.
        if !AppDelegate.isUnderTest, let debug = IOSAppModel.debugLaunchRequest {
            Task { @MainActor in
                do {
                    try await model.applyDebugLaunch(debug)
                } catch {
                    NSLog("StudioDebugSessionToken refused: %@", String(describing: error))
                }
                await model.load()
            }
            return
        }
        #endif
        if !AppDelegate.isUnderTest {
            Task { @MainActor in await model.load() }
        }
    }

    /// `studio://pair?...` while running: pair with that Mac.
    func scene(_ scene: UIScene, openURLContexts URLContexts: Set<UIOpenURLContext>) {
        guard let url = URLContexts.first?.url else { return }
        model?.openLink(url)
    }

    func sceneDidBecomeActive(_ scene: UIScene) {
        guard !AppDelegate.isUnderTest, let model else { return }
        model.sceneDidBecomeActive()
        // The phone's Wecra engine as a canvas worker while the app is in front (Mac first).
        PhoneCanvasWorker.shared.appActive(model)
    }

    func sceneDidEnterBackground(_ scene: UIScene) {
        guard !AppDelegate.isUnderTest, let model else { return }
        model.sceneDidEnterBackground()
        PhoneCanvasWorker.shared.appBackground()
        // Keep the live streams for the few seconds iOS allows, so a finishing job still notifies;
        // then the chat streams close until the app is back.
        let holder = BackgroundTaskHolder()
        holder.id = UIApplication.shared.beginBackgroundTask(withName: "studio.stream") { [weak model] in
            model?.backgroundGraceEnded(expired: true)
            holder.end()
        }
        Task { @MainActor [weak model] in
            try? await Task.sleep(for: .seconds(IOSAppModel.backgroundGrace))
            model?.backgroundGraceEnded()
            holder.end()
        }
    }
}

/// The background task id, ended once (expiry or after the grace period).
@MainActor
private final class BackgroundTaskHolder {
    var id: UIBackgroundTaskIdentifier = .invalid

    func end() {
        guard id != .invalid else { return }
        UIApplication.shared.endBackgroundTask(id)
        id = .invalid
    }
}
