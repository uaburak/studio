import StudioKit
import StudioUI
import UIKit

/// Signed out: the welcome (sign in / invite). Signed in: the tabs. Swaps with a cross-fade.
final class ClientRootViewController: UIViewController {
    let app: ClientAppModel
    private var observation: StudioObservationToken?
    private var current: UIViewController?
    private var showingTabs: Bool?
    /// An invite link that arrived while signed in waits until sign out.
    private var pendingInvite: String?

    init(app: ClientAppModel) {
        self.app = app
        super.init(nibName: nil, bundle: nil)
    }

    required init?(coder: NSCoder) { fatalError("not used") }

    override func viewDidLoad() {
        super.viewDidLoad()
        view.backgroundColor = StudioTheme.canvas
        observation = observeStudio { [weak self] in self?.render() }
    }

    /// The tab bar while signed in (tests).
    var tabs: ClientTabBarController? { current as? ClientTabBarController }

    private func render() {
        let signedIn = app.isSignedIn
        guard signedIn != showingTabs else { return }
        let animated = showingTabs != nil
        showingTabs = signedIn
        let next: UIViewController
        if signedIn {
            next = ClientTabBarController(app: app)
        } else {
            let welcome = WelcomeViewController(app: app)
            if let pendingInvite {
                welcome.prefillInvite(pendingInvite)
                self.pendingInvite = nil
            }
            next = UINavigationController(rootViewController: welcome)
        }
        swap(to: next, animated: animated)
    }

    private func swap(to next: UIViewController, animated: Bool) {
        let old = current
        addChild(next)
        next.view.frame = view.bounds
        next.view.autoresizingMask = [.flexibleWidth, .flexibleHeight]
        view.addSubview(next.view)
        next.didMove(toParent: self)
        current = next
        let finish = {
            old?.willMove(toParent: nil)
            old?.view.removeFromSuperview()
            old?.removeFromParent()
        }
        guard animated, let old else { return finish() }
        next.view.alpha = 0
        UIView.animate(withDuration: 0.3, animations: {
            next.view.alpha = 1
            old.view.alpha = 0
        }, completion: { _ in finish() })
    }

    /// `studio-client://invite?token=sui_…` (or any link carrying an invite code).
    func openLink(_ url: URL) {
        guard let token = ClientInvite.token(from: url.absoluteString.removingPercentEncoding ?? url.absoluteString) else { return }
        if let welcome = (current as? UINavigationController)?.viewControllers.first as? WelcomeViewController {
            welcome.prefillInvite(token)
        } else {
            pendingInvite = token
            if app.isSignedIn {
                Toast.show("Davet bağlantısı açıldı. Başka bir hesapla girmek için önce çıkış yap.", in: view)
            }
        }
    }
}

/// The signed-in app: Onay, Profil, Takvim, Sonuçlar, Hesap (Liquid Glass tab bar).
final class ClientTabBarController: UITabBarController {
    let app: ClientAppModel
    private var observation: StudioObservationToken?
    let inbox: InboxViewController
    let grid: PostsGridViewController
    /// The number on the Onay tab (posts waiting for the customer).
    private(set) var inboxBadge: String?

    init(app: ClientAppModel) {
        self.app = app
        inbox = InboxViewController(app: app)
        grid = PostsGridViewController(app: app)
        super.init(nibName: nil, bundle: nil)
        let calendar = ClientCalendarViewController(app: app)
        let results = PerformanceViewController(app: app)
        let account = AccountViewController(app: app)
        let items: [(UIViewController, String, String)] = [
            (inbox, "Onay", "checkmark.seal"),
            (grid, "Profil", "square.grid.3x3"),
            (calendar, "Takvim", "calendar"),
            (results, "Sonuçlar", "chart.bar"),
            (account, "Hesap", "person.crop.circle"),
        ]
        viewControllers = items.map { controller, title, symbol in
            let navigation = UINavigationController(rootViewController: controller)
            navigation.tabBarItem = UITabBarItem(title: title, image: UIImage(systemName: symbol), selectedImage: UIImage(systemName: symbol + ".fill") ?? UIImage(systemName: symbol))
            navigation.navigationBar.prefersLargeTitles = false
            return navigation
        }
        tabBarMinimizeBehavior = .onScrollDown
    }

    required init?(coder: NSCoder) { fatalError("not used") }

    override func viewDidLoad() {
        super.viewDidLoad()
        observation = observeStudio { [weak self] in
            guard let self else { return }
            let count = self.app.awaiting.count
            self.inboxBadge = count > 0 ? "\(count)" : nil
            self.viewControllers?.first?.tabBarItem.badgeValue = self.inboxBadge
            self.viewControllers?.first?.tabBarItem.badgeColor = StudioTheme.accent
        }
    }
}
