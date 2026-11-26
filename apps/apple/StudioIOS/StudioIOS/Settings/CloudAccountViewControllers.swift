import StudioKit
import UIKit

// The cloud account on the phone: the sign-in screen (the first screen when nothing is saved),
// the password prompt for sensitive actions (step-up), the open sessions and the password change.
// The password is never stored: it goes into one request and the field is cleared.

/// Asks for the account password in an alert over whatever is on screen (step-up).
@MainActor
enum IOSPasswordPrompt {
    static func ask(message: String) async -> String? {
        guard let presenter = topController() else { return nil }
        return await withCheckedContinuation { continuation in
            var answered = false
            let finish: (String?) -> Void = { value in
                guard !answered else { return }
                answered = true
                continuation.resume(returning: value)
            }
            let alert = UIAlertController(title: "Parolanı gir", message: message, preferredStyle: .alert)
            alert.addTextField { field in
                field.isSecureTextEntry = true
                field.textContentType = .password
                field.placeholder = "Parola"
                field.returnKeyType = .done
            }
            alert.addAction(UIAlertAction(title: "Vazgeç", style: .cancel) { _ in finish(nil) })
            let confirm = UIAlertAction(title: "Doğrula", style: .default) { [weak alert] _ in
                finish(alert?.textFields?.first?.text ?? "")
            }
            alert.addAction(confirm)
            alert.preferredAction = confirm
            presenter.present(alert, animated: true)
        }
    }

    /// The controller on top of the key window (presented ones included).
    static func topController() -> UIViewController? {
        let scenes = UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }
        let window = scenes.flatMap(\.windows).first { $0.isKeyWindow } ?? scenes.first?.windows.first
        var top = window?.rootViewController
        while let presented = top?.presentedViewController, !presented.isBeingDismissed { top = presented }
        return top
    }
}

/// "Studio'ya giriş yap": server address (the cloud by default, https only), e-mail and password
/// (AutoFill / password managers), "Giriş yap"; below it "Bunun yerine Mac'e eşleş" opens the
/// older pairing. Full screen and not dismissable while nothing is saved.
final class CloudSignInViewController: UIViewController, UITextFieldDelegate {
    private unowned let app: IOSAppModel
    private let onSignedIn: () -> Void

    let serverField = UITextField()
    let emailField = UITextField()
    let passwordField = UITextField()
    private let noticeLabel = UILabel.studio("", size: 15, color: IOSTheme.accent, lines: 0, style: .subheadline)
    private let statusLabel = UILabel.studio("", size: 14, color: IOSTheme.accent, lines: 0, style: .subheadline)
    private var signInButton: UIButton!
    private(set) var isSigningIn = false
    /// The session used for the sign-in request (tests inject a stub).
    var urlSession: URLSession = .shared

    /// The error line under the fields (tests).
    var statusText: String? { statusLabel.isHidden ? nil : statusLabel.text }

    init(app: IOSAppModel, onSignedIn: @escaping () -> Void = {}) {
        self.app = app
        self.onSignedIn = onSignedIn
        super.init(nibName: nil, bundle: nil)
        title = "Giriş yap"
        isModalInPresentation = true
    }

    required init?(coder: NSCoder) { fatalError("not used") }

    override func viewDidLoad() {
        super.viewDidLoad()
        view.backgroundColor = IOSTheme.groupedBackground
        navigationItem.largeTitleDisplayMode = .always

        let intro = UILabel.studio(
            "Studio hesabınla giriş yap. Postlar, sohbetler ve takvim buluttaki Studio'dan gelir.",
            size: 15, color: IOSTheme.textSecondary, lines: 0, style: .subheadline)

        noticeLabel.text = app.sessionNotice
        noticeLabel.isHidden = app.sessionNotice == nil

        serverField.text = app.settings.cloudServerText
        serverField.placeholder = CloudServer.defaultURL.absoluteString
        serverField.keyboardType = .URL
        serverField.textContentType = .URL
        serverField.returnKeyType = .next
        serverField.accessibilityLabel = "Sunucu adresi"
        style(serverField)

        emailField.text = app.settings.lastCloudEmail
        emailField.placeholder = "E-posta"
        emailField.keyboardType = .emailAddress
        emailField.textContentType = .username
        emailField.returnKeyType = .next
        emailField.accessibilityLabel = "E-posta"
        style(emailField)

        passwordField.placeholder = "Parola"
        passwordField.isSecureTextEntry = true
        passwordField.textContentType = .password
        passwordField.returnKeyType = .go
        passwordField.accessibilityLabel = "Parola"
        style(passwordField)

        statusLabel.isHidden = true
        signInButton = UIButton.studioPill(title: "Giriş yap", kind: .primary) { [weak self] in
            guard let self else { return }
            Task { await self.performSignIn() }
        }

        var pairConfig = UIButton.Configuration.plain()
        pairConfig.title = "Bunun yerine Mac'e eşleş"
        pairConfig.baseForegroundColor = IOSTheme.textSecondary
        pairConfig.titleTextAttributesTransformer = UIConfigurationTextAttributesTransformer { attributes in
            var updated = attributes
            updated.font = IOSTheme.font(14, style: .footnote)
            return updated
        }
        let pairButton = UIButton(configuration: pairConfig, primaryAction: UIAction { [weak self] _ in
            self?.app.open(.pair)
        })
        pairButton.accessibilityHint = "Bulut yerine Mac'teki Studio'ya QR kodla bağlanır."

        let serverCaption = UILabel.studio("Sunucu", size: 13, weight: .semibold, color: IOSTheme.textSecondary, style: .footnote)
        let accountCaption = UILabel.studio("Hesap", size: 13, weight: .semibold, color: IOSTheme.textSecondary, style: .footnote)
        let stack = UIStackView.v([intro, noticeLabel, serverCaption, serverField, accountCaption, emailField, passwordField, statusLabel, signInButton, pairButton], spacing: 10)
        stack.setCustomSpacing(18, after: intro)
        stack.setCustomSpacing(18, after: noticeLabel)
        stack.setCustomSpacing(18, after: serverField)
        stack.setCustomSpacing(16, after: statusLabel)
        stack.setCustomSpacing(16, after: signInButton)
        let scroll = UIScrollView()
        scroll.translatesAutoresizingMaskIntoConstraints = false
        scroll.keyboardDismissMode = .interactive
        view.addSubview(scroll)
        scroll.pin(to: view)
        scroll.addSubview(stack)
        NSLayoutConstraint.activate([
            stack.leadingAnchor.constraint(equalTo: scroll.contentLayoutGuide.leadingAnchor, constant: 20),
            stack.trailingAnchor.constraint(equalTo: scroll.contentLayoutGuide.trailingAnchor, constant: -20),
            stack.topAnchor.constraint(equalTo: scroll.contentLayoutGuide.topAnchor, constant: 16),
            stack.bottomAnchor.constraint(equalTo: scroll.contentLayoutGuide.bottomAnchor, constant: -24),
            stack.widthAnchor.constraint(equalTo: scroll.frameLayoutGuide.widthAnchor, constant: -40),
        ])
    }

    override func viewDidAppear(_ animated: Bool) {
        super.viewDidAppear(animated)
        let first = (emailField.text ?? "").isEmpty ? emailField : passwordField
        first.becomeFirstResponder()
    }

    private func style(_ field: UITextField) {
        field.font = IOSTheme.font(16)
        field.adjustsFontForContentSizeCategory = true
        field.textColor = IOSTheme.textPrimary
        field.backgroundColor = IOSTheme.elevated
        field.layer.cornerRadius = 14
        field.layer.cornerCurve = .continuous
        field.leftView = UIView(frame: CGRect(x: 0, y: 0, width: 14, height: 1))
        field.leftViewMode = .always
        field.clearButtonMode = .whileEditing
        field.autocapitalizationType = .none
        field.autocorrectionType = .no
        field.spellCheckingType = .no
        field.delegate = self
        field.translatesAutoresizingMaskIntoConstraints = false
        field.heightAnchor.constraint(greaterThanOrEqualToConstant: 48).isActive = true
    }

    func textFieldShouldReturn(_ textField: UITextField) -> Bool {
        if textField === serverField {
            emailField.becomeFirstResponder()
        } else if textField === emailField {
            passwordField.becomeFirstResponder()
        } else {
            Task { await performSignIn() }
        }
        return false
    }

    /// "Giriş yap": checks the fields, signs in, keeps only the session.
    func performSignIn() async {
        guard !isSigningIn else { return }
        let server = serverField.text ?? ""
        let email = (emailField.text ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        let password = passwordField.text ?? ""
        isSigningIn = true
        signInButton.setPill(title: "Giriş yapılıyor", kind: .primary, busy: true)
        statusLabel.isHidden = true
        defer {
            isSigningIn = false
            signInButton.setPill(title: "Giriş yap", kind: .primary)
        }
        do {
            try await app.signIn(server: server, email: email, password: password, session: urlSession)
            passwordField.text = ""
            Haptics.success()
            let done = onSignedIn
            if presentingViewController != nil {
                dismiss(animated: true) { done() }
            } else {
                done()
            }
        } catch {
            Haptics.error()
            passwordField.text = ""
            show(Self.describe(error))
        }
    }

    /// The server's own words for a wrong password or too many tries; plain words otherwise.
    static func describe(_ error: StudioAPIError) -> String {
        switch error {
        case .server(_, .unauthorized, let message, _) where !message.isEmpty: return message
        case .server(_, .rateLimited, let message, _) where !message.isEmpty: return message
        case .server(_, .validationError, _, _): return "E-posta ya da parola geçersiz."
        case .offline, .timedOut: return "Sunucuya ulaşılamıyor. İnternet bağlantını ve sunucu adresini kontrol et."
        case .unexpectedResponse, .decoding, .http: return "Bu adreste Studio sunucusu yanıt vermiyor. Sunucu adresini kontrol et."
        default: return error.errorDescription ?? "Giriş yapılamadı."
        }
    }

    private func show(_ message: String) {
        statusLabel.text = message
        statusLabel.isHidden = false
        UIAccessibility.post(notification: .announcement, argument: message)
    }
}

/// Ayarlar → Açık oturumlar: the account's live sessions; another one can be ended.
final class SettingsAccountSessionsViewController: SettingsTableViewController {
    init(app: IOSAppModel) {
        super.init(app: app, title: "Açık oturumlar")
    }

    required init?(coder: NSCoder) { fatalError("not used") }

    override func refresh() async {
        await store.loadAccountSessions()
    }

    override func buildSections() -> [SettingsSection] {
        guard let sessions = store.accountSessions else {
            return [SettingsSection(footer: store.accountSessionsError, rows: [.info(store.accountSessionsError == nil ? "Yükleniyor…" : "Oturumlar okunamadı")])]
        }
        let rows: [SettingsRow] = sessions.map { session in
            let seen = AssistantStatus.relative(session.lastSeenAt)
            let detail = session.current ? "Bu iPhone · şimdi" : "\(session.platform.label) · son görülme \(seen)"
            guard !session.current else {
                return .info(session.deviceName, detail: detail, icon: "iphone", tint: IOSTheme.accent)
            }
            return SettingsRow(title: session.deviceName, detail: detail, icon: session.platform == .macos ? "laptopcomputer" : "iphone",
                               kind: .action(destructive: false) { [weak self] in self?.confirmEnd(session) })
        }
        return [SettingsSection(footer: "Bir oturuma dokunup kapatabilirsin; o cihaz yeniden giriş ister.", rows: rows)]
    }

    private func confirmEnd(_ session: AccountSessionInfo) {
        confirm("Oturum kapatılsın mı?", message: "\(session.deviceName) yeniden giriş yapana kadar Studio'yu kullanamaz.", action: "Kapat") { [weak self] in
            guard let self else { return }
            self.run("Oturum kapatıldı") { try await self.store.endAccountSession(session.id) }
        }
    }
}

/// Ayarlar → Parolayı değiştir: the current password and the new one twice. The other sessions
/// of the account end; this one stays.
final class SettingsPasswordChangeViewController: UITableViewController, UITextFieldDelegate {
    private let app: IOSAppModel
    let currentField = UITextField()
    let newField = UITextField()
    let repeatField = UITextField()
    private var errorText: String?
    private var saving = false

    init(app: IOSAppModel) {
        self.app = app
        super.init(style: .insetGrouped)
        title = "Parolayı değiştir"
    }

    required init?(coder: NSCoder) { fatalError("not used") }

    private var fields: [UITextField] { [currentField, newField, repeatField] }

    override func viewDidLoad() {
        super.viewDidLoad()
        tableView.backgroundColor = IOSTheme.groupedBackground
        tableView.register(UITableViewCell.self, forCellReuseIdentifier: "field")
        navigationItem.leftBarButtonItem = UIBarButtonItem(systemItem: .cancel, primaryAction: UIAction { [weak self] _ in
            self?.dismiss(animated: true)
        })
        navigationItem.rightBarButtonItem = UIBarButtonItem(title: "Kaydet", primaryAction: UIAction { [weak self] _ in
            guard let self else { return }
            Task { await self.commit() }
        })
        currentField.placeholder = "Mevcut parola"
        currentField.textContentType = .password
        newField.placeholder = "Yeni parola (en az \(AccountRules.passwordMin) karakter)"
        newField.textContentType = .newPassword
        repeatField.placeholder = "Yeni parola (tekrar)"
        repeatField.textContentType = .newPassword
        for field in fields {
            field.isSecureTextEntry = true
            field.autocapitalizationType = .none
            field.autocorrectionType = .no
            field.returnKeyType = field === repeatField ? .done : .next
            field.delegate = self
            field.font = .preferredFont(forTextStyle: .body)
        }
    }

    override func viewDidAppear(_ animated: Bool) {
        super.viewDidAppear(animated)
        currentField.becomeFirstResponder()
    }

    func textFieldShouldReturn(_ textField: UITextField) -> Bool {
        if let index = fields.firstIndex(where: { $0 === textField }), index + 1 < fields.count {
            fields[index + 1].becomeFirstResponder()
        } else {
            Task { await commit() }
        }
        return false
    }

    /// Why the form cannot be sent (nil: it can).
    static func problem(current: String, new: String, again: String) -> String? {
        if current.isEmpty { return "Mevcut parolanı gir." }
        if new.count < AccountRules.passwordMin { return "Yeni parola en az \(AccountRules.passwordMin) karakter olmalı." }
        if new.count > AccountRules.passwordMax { return "Yeni parola en çok \(AccountRules.passwordMax) karakter olabilir." }
        if new != again { return "Yeni parolalar aynı değil." }
        return nil
    }

    func commit() async {
        guard !saving else { return }
        let current = currentField.text ?? ""
        let new = newField.text ?? ""
        if let problem = Self.problem(current: current, new: new, again: repeatField.text ?? "") {
            show(problem)
            return
        }
        saving = true
        navigationItem.rightBarButtonItem?.isEnabled = false
        defer {
            saving = false
            navigationItem.rightBarButtonItem?.isEnabled = true
        }
        do {
            try await app.settingsStore.changePassword(current: current, new: new)
            fields.forEach { $0.text = "" }
            Haptics.success()
            let host = presentingViewController?.view
            dismiss(animated: true) { Toast.show("Parola değişti; diğer oturumlar kapandı", in: host) }
        } catch {
            Haptics.error()
            currentField.text = ""
            show(CloudSignInViewController.describe(StudioAPIError.from(error)))
        }
    }

    private func show(_ message: String) {
        errorText = message
        tableView.reloadData()
        UIAccessibility.post(notification: .announcement, argument: message)
    }

    /// The error line (tests).
    var errorLine: String? { errorText }

    override func numberOfSections(in tableView: UITableView) -> Int { 1 }
    override func tableView(_ tableView: UITableView, numberOfRowsInSection section: Int) -> Int { fields.count }

    override func tableView(_ tableView: UITableView, titleForFooterInSection section: Int) -> String? {
        [errorText, "Parola değişince bu hesabın diğer oturumları kapanır; bu iPhone açık kalır."].compactMap { $0 }.joined(separator: "\n\n")
    }

    override func tableView(_ tableView: UITableView, cellForRowAt indexPath: IndexPath) -> UITableViewCell {
        let cell = tableView.dequeueReusableCell(withIdentifier: "field", for: indexPath)
        cell.backgroundColor = IOSTheme.elevated
        cell.selectionStyle = .none
        let field = fields[indexPath.row]
        // A reused cell may still hold another row's field.
        for other in cell.contentView.subviews where other is UITextField && other !== field { other.removeFromSuperview() }
        if field.superview !== cell.contentView {
            field.removeFromSuperview()
            field.translatesAutoresizingMaskIntoConstraints = false
            cell.contentView.addSubview(field)
            field.pin(to: cell.contentView, insets: UIEdgeInsets(top: 12, left: 16, bottom: 12, right: 16))
        }
        return cell
    }
}
