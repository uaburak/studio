import StudioKit
import StudioUI
import UIKit

@main
final class AppDelegate: UIResponder, UIApplicationDelegate {
    static var isUnderTest: Bool { ProcessInfo.processInfo.environment["XCTestConfigurationFilePath"] != nil }

    /// One model for the app's lifetime; the scene shows it.
    private(set) lazy var model: ClientAppModel = ClientAppModel.live()

    func application(_ application: UIApplication, didFinishLaunchingWithOptions launchOptions: [UIApplication.LaunchOptionsKey: Any]? = nil) -> Bool {
        true
    }

    func application(_ application: UIApplication, configurationForConnecting connectingSceneSession: UISceneSession, options: UIScene.ConnectionOptions) -> UISceneConfiguration {
        let config = UISceneConfiguration(name: "Default Configuration", sessionRole: connectingSceneSession.role)
        config.delegateClass = SceneDelegate.self
        return config
    }
}

final class SceneDelegate: UIResponder, UIWindowSceneDelegate {
    var window: UIWindow?
    private var root: ClientRootViewController?

    private var model: ClientAppModel? { (UIApplication.shared.delegate as? AppDelegate)?.model }

    func scene(_ scene: UIScene, willConnectTo session: UISceneSession, options connectionOptions: UIScene.ConnectionOptions) {
        guard let windowScene = scene as? UIWindowScene, let model else { return }
        let window = UIWindow(windowScene: windowScene)
        window.tintColor = StudioTheme.ink
        let root = ClientRootViewController(app: model)
        window.rootViewController = root
        window.makeKeyAndVisible()
        self.window = window
        self.root = root
        // Opened from an invite link (`studio-client://invite?token=sui_…`).
        if let url = connectionOptions.urlContexts.first?.url { root.openLink(url) }
        #if DEBUG
        if !AppDelegate.isUnderTest, let debug = ClientAppModel.debugLaunchRequest {
            Task {
                do { try await model.applyDebugLaunch(debug) } catch { NSLog("StudioDebugSessionToken refused: %@", String(describing: error)) }
            }
            return
        }
        #endif
        if !AppDelegate.isUnderTest, model.isSignedIn {
            Task { await model.start() }
        }
    }

    func scene(_ scene: UIScene, openURLContexts URLContexts: Set<UIOpenURLContext>) {
        guard let url = URLContexts.first?.url else { return }
        root?.openLink(url)
    }

    func sceneWillEnterForeground(_ scene: UIScene) {
        guard !AppDelegate.isUnderTest else { return }
        model?.didBecomeActive()
    }
}
