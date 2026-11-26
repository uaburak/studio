import StudioKit
import StudioUI
import UIKit

/// The first screen: sign in with e-mail and password, or open the invite the agency sent
/// (a code or a link) and set a password.
final class WelcomeViewController: UIViewController, UITextFieldDelegate {
    enum Mode: Int { case signIn, invite }

    let app: ClientAppModel
    private(set) var mode: Mode = .signIn
    private let scroll = UIScrollView()
    private let segmented = UISegmentedControl(items: ["Giriş yap", "Davet kodum var"])

    // Sign in
    let emailField = WelcomeViewController.field("E-posta", content: .username, keyboard: .emailAddress)
    let passwordField = WelcomeViewController.field("Parola", content: .password, secure: true)
    private lazy var signInButton = UIButton.studioPill(title: "Giriş yap", kind: .primary) { [weak self] in self?.signIn() }
    private lazy var signInStack = UIStackView.v([emailField, passwordField, signInButton], spacing: 12)

    // Invite
    let codeField = WelcomeViewController.field("Davet kodu ya da bağlantısı", content: .oneTimeCode)
    private lazy var pasteButton = UIButton.studioPill(title: "Yapıştır", kind: .secondary, image: "doc.on.clipboard") { [weak self] in self?.paste() }
    private lazy var checkButton = UIButton.studioPill(title: "Devam", kind: .primary) { [weak self] in self?.inspect() }
    private let greeting = UILabel.studio("", size: 15, weight: .medium, lines: 0, style: .subheadline)
    let newPasswordField = WelcomeViewController.field("Yeni parola (en az 10 karakter)", content: .newPassword, secure: true)
    let repeatField = WelcomeViewController.field("Parolayı tekrar yaz", content: .newPassword, secure: true)
    private lazy var acceptButton = UIButton.studioPill(title: "Hesabımı oluştur", kind: .primary) { [weak self] in self?.accept() }
    private lazy var acceptStack = UIStackView.v([greeting, newPasswordField, repeatField, acceptButton], spacing: 12)
    private lazy var inviteStack = UIStackView.v([codeField, UIStackView.h([pasteButton, checkButton], spacing: 10, alignment: .fill), acceptStack], spacing: 12)
    /// The invite code that was checked (accept sends this one).
    private(set) var inspectedToken: String?

    private let notice = UILabel.studio("", size: 14, weight: .medium, color: StudioTheme.accent, lines: 0, style: .subheadline)
    private let serverLabel = UILabel.studio("", size: 12, color: StudioTheme.textTertiary, lines: 0, style: .caption1)

    init(app: ClientAppModel) {
        self.app = app
        super.init(nibName: nil, bundle: nil)
    }

    required init?(coder: NSCoder) { fatalError("not used") }

    static func field(_ placeholder: String, content: UITextContentType, keyboard: UIKeyboardType = .default, secure: Bool = false) -> UITextField {
        let field = UITextField()
        field.translatesAutoresizingMaskIntoConstraints = false
        field.placeholder = placeholder
        field.textContentType = content
        field.keyboardType = keyboard
        field.isSecureTextEntry = secure
        field.autocapitalizationType = .none
        field.autocorrectionType = .no
        field.font = StudioTheme.font(16, style: .body)
        field.adjustsFontForContentSizeCategory = true
        field.backgroundColor = StudioTheme.fill
        field.layer.cornerRadius = 14
        field.layer.cornerCurve = .continuous
        field.leftView = UIView(frame: CGRect(x: 0, y: 0, width: 14, height: 1))
        field.leftViewMode = .always
        field.clearButtonMode = .whileEditing
        field.heightAnchor.constraint(greaterThanOrEqualToConstant: 50).isActive = true
        return field
    }

    override func viewDidLoad() {
        super.viewDidLoad()
        view.backgroundColor = StudioTheme.canvas
        navigationItem.largeTitleDisplayMode = .never

        let mark = UIImageView(image: UIImage(systemName: "sparkles.rectangle.stack", withConfiguration: UIImage.SymbolConfiguration(pointSize: 40, weight: .light)))
        mark.tintColor = StudioTheme.accent
        mark.contentMode = .scaleAspectFit
        let title = UILabel.studio("Studio", size: 40, weight: .semibold, lines: 1, style: .largeTitle)
        title.font = StudioTheme.serif(40, .semibold, style: .largeTitle)
        let subtitle = UILabel.studio("Ajansının senin için hazırladığı postları gör, onayla ya da değişiklik iste.", size: 16, color: StudioTheme.textSecondary, lines: 0, style: .body)

        segmented.selectedSegmentIndex = 0
        segmented.addAction(UIAction { [weak self] _ in
            guard let self else { return }
            self.setMode(Mode(rawValue: self.segmented.selectedSegmentIndex) ?? .signIn)
        }, for: .valueChanged)

        for field in [emailField, passwordField, codeField, newPasswordField, repeatField] { field.delegate = self }
        emailField.returnKeyType = .next
        passwordField.returnKeyType = .go
        codeField.returnKeyType = .continue
        newPasswordField.returnKeyType = .next
        repeatField.returnKeyType = .done
        acceptStack.isHidden = true
        acceptStack.setCustomSpacing(4, after: greeting)

        if app.serverIsOverride { serverLabel.text = "Sunucu: \(CloudServer.display(app.server))" }
        serverLabel.isHidden = !app.serverIsOverride
        notice.isHidden = true

        let content = UIStackView.v([mark, title, subtitle, segmented, notice, signInStack, inviteStack, serverLabel], spacing: 14, alignment: .fill)
        content.setCustomSpacing(4, after: mark)
        content.setCustomSpacing(28, after: subtitle)
        content.setCustomSpacing(20, after: segmented)
        mark.setContentHuggingPriority(.required, for: .vertical)
        mark.contentMode = .left

        scroll.translatesAutoresizingMaskIntoConstraints = false
        scroll.keyboardDismissMode = .interactive
        scroll.alwaysBounceVertical = true
        view.addSubview(scroll)
        scroll.pin(to: view)
        scroll.addSubview(content)
        NSLayoutConstraint.activate([
            content.topAnchor.constraint(equalTo: scroll.contentLayoutGuide.topAnchor, constant: 56),
            content.bottomAnchor.constraint(equalTo: scroll.contentLayoutGuide.bottomAnchor, constant: -32),
            content.leadingAnchor.constraint(equalTo: scroll.frameLayoutGuide.leadingAnchor, constant: 24),
            content.trailingAnchor.constraint(equalTo: scroll.frameLayoutGuide.trailingAnchor, constant: -24),
        ])
        setMode(mode)
    }

    override func viewWillAppear(_ animated: Bool) {
        super.viewWillAppear(animated)
        navigationController?.setNavigationBarHidden(true, animated: false)
        if let message = app.sessionEndedNotice {
            show(message)
            app.sessionEndedNotice = nil
        }
    }

    func setMode(_ mode: Mode) {
        self.mode = mode
        segmented.selectedSegmentIndex = mode.rawValue
        signInStack.isHidden = mode != .signIn
        inviteStack.isHidden = mode != .invite
        notice.isHidden = true
    }

    /// An invite code from a link: the invite tab opens with it and checks it.
    func prefillInvite(_ token: String) {
        loadViewIfNeeded()
        setMode(.invite)
        codeField.text = token
        inspect()
    }

    private func show(_ message: String) {
        notice.text = message
        notice.isHidden = false
        UIAccessibility.post(notification: .announcement, argument: message)
    }

    func textFieldShouldReturn(_ textField: UITextField) -> Bool {
        switch textField {
        case emailField: passwordField.becomeFirstResponder()
        case passwordField: signIn()
        case codeField: inspect()
        case newPasswordField: repeatField.becomeFirstResponder()
        default: textField.resignFirstResponder()
        }
        return true
    }

    // MARK: Actions

    private func signIn() {
        view.endEditing(true)
        notice.isHidden = true
        signInButton.setPill(title: "Giriş yapılıyor…", kind: .primary, busy: true)
        Task {
            defer { signInButton.setPill(title: "Giriş yap", kind: .primary) }
            do {
                try await app.signIn(email: emailField.text ?? "", password: passwordField.text ?? "")
                passwordField.text = nil
                Haptics.success()
            } catch {
                Haptics.error()
                let api = StudioAPIError.from(error)
                show(api.isSessionRejected ? "E-posta ya da parola hatalı." : ClientErrors.describe(error))
            }
        }
    }

    private func paste() {
        guard let text = UIPasteboard.general.string else { return show("Panoda davet kodu yok.") }
        codeField.text = ClientInvite.token(from: text) ?? text
        inspect()
    }

    private func inspect() {
        view.endEditing(true)
        notice.isHidden = true
        guard let token = ClientInvite.token(from: codeField.text ?? "") else {
            acceptStack.isHidden = true
            return show("Davet kodu \"sui_\" ile başlar. Ajansının gönderdiği kodu ya da bağlantıyı yapıştır.")
        }
        codeField.text = token
        checkButton.setPill(title: "Bakılıyor…", kind: .primary, busy: true)
        Task {
            defer { checkButton.setPill(title: "Devam", kind: .primary) }
            do {
                let invite = try await app.inspectInvite(token)
                guard invite.valid else {
                    inspectedToken = nil
                    acceptStack.isHidden = true
                    return show("Bu davet geçersiz, kullanılmış ya da süresi dolmuş. Ajansından yeni bir davet iste.")
                }
                inspectedToken = token
                let name = invite.name.map { "Merhaba \($0)" } ?? "Merhaba"
                let email = invite.email.map { " (\($0))" } ?? ""
                greeting.text = "\(name)\(email). Hesabın için bir parola belirle."
                UIView.animate(withDuration: 0.25) { self.acceptStack.isHidden = false }
                newPasswordField.becomeFirstResponder()
            } catch {
                show(ClientErrors.describe(error))
            }
        }
    }

    private func accept() {
        view.endEditing(true)
        guard let token = inspectedToken else { return inspect() }
        let password = newPasswordField.text ?? ""
        guard password.count >= AccountRules.passwordMin else { return show("Parola en az \(AccountRules.passwordMin) karakter olmalı.") }
        guard password == repeatField.text else { return show("İki parola aynı değil.") }
        acceptButton.setPill(title: "Hesap oluşturuluyor…", kind: .primary, busy: true)
        Task {
            defer { acceptButton.setPill(title: "Hesabımı oluştur", kind: .primary) }
            do {
                try await app.acceptInvite(token: token, password: password)
                newPasswordField.text = nil
                repeatField.text = nil
                Haptics.success()
            } catch {
                Haptics.error()
                show(ClientErrors.describe(error))
            }
        }
    }
}
