import AuthenticationServices
import StudioKit
import UIKit

/// The words of the Google path on the sign-in screen (no UI; tests read them).
@MainActor
enum GoogleSignInText {
    static let button = "Google ile giriş yap"
    static let codePair = "Kodla eşleş"
    static let noComputers = "Bu hesapla giriş yapmış bilgisayar yok. Bilgisayardaki Studio'da Google ile giriş yap."
    static let pickerTitle = "Bilgisayarını seç"
    static let pickerFooter = "Bu Google hesabıyla giriş yapılmış bilgisayarlar. iPhone seçtiğine kod sormadan bağlanır."

    /// "Mac · 5 dk önce görüldü".
    static func subtitle(for computer: DirectoryComputer, now: Date = .now) -> String {
        guard let seen = computer.lastSeenAt else { return computer.platformTitle }
        let relative = RelativeDateTimeFormatter()
        relative.locale = Locale(identifier: "tr_TR")
        relative.unitsStyle = .short
        return "\(computer.platformTitle) · \(relative.localizedString(for: seen, relativeTo: now)) görüldü"
    }

    /// The message for anything the Google path threw (nil: the person closed the sheet).
    static func describe(_ error: any Error) -> String? {
        if let google = error as? GoogleSignInError {
            return google == .cancelled ? nil : google.errorDescription
        }
        if let api = error as? StudioAPIError {
            if case .invalidConfiguration(let message) = api { return message }
            if case .cancelled = api { return nil }
        }
        return SignInViewController.describe(error)
    }
}

/// Google's sign-in page in an ASWebAuthenticationSession on the iOS client's reversed-id
/// scheme (only this session sees the redirect), then the code for an id_token (PKCE, no secret).
@MainActor
final class GoogleWebAuthenticator: NSObject, ASWebAuthenticationPresentationContextProviding {
    private var session: ASWebAuthenticationSession?
    private var window: UIWindow?

    /// The id_token of the account the person chose.
    func signIn(over window: UIWindow, urlSession: URLSession = .shared) async throws(GoogleSignInError) -> String {
        let request = GoogleSignIn.makeRequest()
        let result: Result<URL, GoogleSignInError> = await withCheckedContinuation { continuation in
            self.window = window
            let session = ASWebAuthenticationSession(
                url: request.url, callback: .customScheme(GoogleSignIn.redirectScheme)
            ) { [weak self] callbackURL, error in
                Task { @MainActor in
                    self?.session = nil
                    self?.window = nil
                    if let callbackURL {
                        continuation.resume(returning: .success(callbackURL))
                    } else if let error = error as? ASWebAuthenticationSessionError, error.code == .canceledLogin {
                        continuation.resume(returning: .failure(.cancelled))
                    } else {
                        continuation.resume(returning: .failure(.network))
                    }
                }
            }
            session.presentationContextProvider = self
            session.prefersEphemeralWebBrowserSession = false
            self.session = session
            if !session.start() {
                self.session = nil
                continuation.resume(returning: .failure(.invalidCallback))
            }
        }
        let callback = try result.get()
        let code = try GoogleSignIn.authorizationCode(from: callback, expecting: request.state)
        return try await GoogleSignIn.exchange(code: code, request: request, session: urlSession)
    }

    func cancel() {
        session?.cancel()
        session = nil
    }

    nonisolated func presentationAnchor(for session: ASWebAuthenticationSession) -> ASPresentationAnchor {
        MainActor.assumeIsolated {
            if let window { return window }
            let scenes = UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }
            return scenes.flatMap(\.windows).first { $0.isKeyWindow } ?? UIWindow(windowScene: scenes[0])
        }
    }
}

/// More than one computer on the account: the person picks the one this iPhone connects to.
final class ComputerPickerViewController: UITableViewController {
    let computers: [DirectoryComputer]
    private let onPick: (DirectoryComputer) -> Void

    init(computers: [DirectoryComputer], onPick: @escaping (DirectoryComputer) -> Void) {
        self.computers = computers
        self.onPick = onPick
        super.init(style: .insetGrouped)
    }

    required init?(coder: NSCoder) { fatalError("not used") }

    override func viewDidLoad() {
        super.viewDidLoad()
        title = GoogleSignInText.pickerTitle
        tableView.register(UITableViewCell.self, forCellReuseIdentifier: "computer")
        navigationItem.leftBarButtonItem = UIBarButtonItem(systemItem: .cancel, primaryAction: UIAction { [weak self] _ in
            self?.dismiss(animated: true)
        })
    }

    override func tableView(_ tableView: UITableView, numberOfRowsInSection section: Int) -> Int { computers.count }

    override func tableView(_ tableView: UITableView, titleForFooterInSection section: Int) -> String? {
        GoogleSignInText.pickerFooter
    }

    override func tableView(_ tableView: UITableView, cellForRowAt indexPath: IndexPath) -> UITableViewCell {
        let cell = tableView.dequeueReusableCell(withIdentifier: "computer", for: indexPath)
        let computer = computers[indexPath.row]
        var content = UIListContentConfiguration.subtitleCell()
        content.text = computer.name
        content.secondaryText = GoogleSignInText.subtitle(for: computer)
        content.secondaryTextProperties.color = .secondaryLabel
        content.image = UIImage(systemName: computer.platform == "macos" ? "laptopcomputer" : "pc")
        content.imageProperties.tintColor = IOSTheme.accent
        cell.contentConfiguration = content
        cell.accessoryType = .disclosureIndicator
        return cell
    }

    override func tableView(_ tableView: UITableView, didSelectRowAt indexPath: IndexPath) {
        tableView.deselectRow(at: indexPath, animated: true)
        let computer = computers[indexPath.row]
        let pick = onPick
        dismiss(animated: true) { pick(computer) }
    }
}
