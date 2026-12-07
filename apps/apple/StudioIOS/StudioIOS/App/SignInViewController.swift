import StudioKit
import UIKit

/// The rules of the sign-in screen's two tabs (no UI; tests read them).
enum SignInForm {
    enum Mode: Int, CaseIterable {
        case signIn, invite

        var title: String {
            switch self {
            case .signIn: "Giriş Yap"
            case .invite: "Davet kodum var"
            }
        }

        var subtitle: String {
            switch self {
            case .signIn: "Hesabına giriş yap"
            case .invite: "Ajansının davetiyle hesabını aç"
            }
        }
    }

    /// The invite tab's steps: the code, then (a valid invite) the new password.
    enum InviteStage: Equatable {
        case code
        case password(name: String?, email: String?)
    }

    /// A username or, with `@`, an older account's e-mail; the server tells them apart.
    static func canSignIn(identifier: String, password: String) -> Bool {
        let trimmed = identifier.trimmingCharacters(in: .whitespaces)
        return !trimmed.isEmpty && !password.isEmpty
    }

    static func canInspect(code: String) -> Bool { ClientInvite.token(from: code) != nil }

    static func canAccept(password: String, again: String) -> Bool {
        password.count >= AccountRules.passwordMin && password == again
    }

    /// Why the new password cannot be used yet (nil: it can).
    static func acceptProblem(password: String, again: String) -> String? {
        if password.count < AccountRules.passwordMin { return "Şifre en az \(AccountRules.passwordMin) karakter olmalı." }
        if password != again { return "İki şifre aynı değil." }
        return nil
    }

    /// "Merhaba Deniz (d***@ornek.com). Hesabın için bir şifre belirle."
    static func greeting(name: String?, email: String?) -> String {
        let hello = name.map { "Merhaba \($0)" } ?? "Merhaba"
        let mail = email.map { " (\($0))" } ?? ""
        return "\(hello)\(mail). Hesabın için bir şifre belirle."
    }

    static let invalidInvite = "Bu davet geçersiz, kullanılmış ya da süresi dolmuş. Ajansından yeni bir davet iste."
    static let badCode = "Davet kodu \"sui_\" ile başlar. Ajansının gönderdiği kodu ya da bağlantıyı yapıştır."
    static let forgotPassword = "Şifreni yenilemek için ajansından yeni bir şifre ya da yeni bir davet iste. Eski hesaplar kullanıcı adı yerine e-postayla da girebilir."
}

/// The first screen when nobody is signed in: the same design as the owner's Gituar app's
/// sign-in. The logo with its shadow, "Studio" and a subtitle; a segmented "Giriş Yap / Davet kodum
/// var" (switching with a snappy spring); Liquid Glass capsule fields; one large orange capsule
/// button (faded while it cannot be used); the error in red; "Şifremi unuttum" (a new invite from
/// the agency); "Sunucu" behind a small link at the bottom; a glass box with a spinner while it
/// works. No guest, no sign-up: accounts are opened by the agency.
///
/// Above the tabs: "Google ile giriş yap" for the owner and the family (each with their own
/// computer): the account directory lists the computers of that Google account and the iPhone
/// pairs with one through a signed ticket, no code (GoogleSignInFlow.swift). "Kodla eşleş" stays
/// as the second way (the Mac's QR code / 6-digit code). No Apple sign-in.
///
/// Written in UIKit like the rest of the app (no SwiftUI hosting): `UIGlassEffect` gives the
/// same glass capsules, and the tabs, the invite steps and the busy state stay plain UIKit views
/// the tests can drive.
final class SignInViewController: UIViewController, UITextFieldDelegate {
    private unowned let app: IOSAppModel
    private let onSignedIn: () -> Void
    /// The session used for the requests (tests inject a stub).
    var urlSession: URLSession = .shared

    private(set) var mode: SignInForm.Mode = .signIn
    private(set) var inviteStage: SignInForm.InviteStage = .code
    /// The invite code that was checked (accept sends this one).
    private(set) var inspectedToken: String?
    private(set) var isBusy = false

    private let scroll = UIScrollView()
    private let logo = UIImageView(image: StudioLogo.image(side: 76))
    private let titleLabel = UILabel()
    private let subtitleLabel = UILabel()
    let segmented = UISegmentedControl(items: SignInForm.Mode.allCases.map(\.title))

    let identifierField = SignInViewController.textField("Kullanıcı adı", content: .username, keyboard: .asciiCapable)
    let passwordField = SignInViewController.textField("Şifre", content: .password, secure: true)
    let codeField = SignInViewController.textField("Davet kodu ya da bağlantısı", content: .oneTimeCode)
    let newPasswordField = SignInViewController.textField("Yeni şifre (en az \(AccountRules.passwordMin) karakter)", content: .newPassword, secure: true)
    let repeatField = SignInViewController.textField("Şifreyi tekrar yaz", content: .newPassword, secure: true)
    let serverField = SignInViewController.textField(CloudServer.defaultURL.absoluteString, content: .URL, keyboard: .URL)

    private lazy var identifierCapsule = GlassFieldCapsule(field: identifierField)
    private lazy var passwordCapsule = GlassFieldCapsule(field: passwordField)
    private lazy var codeCapsule = GlassFieldCapsule(field: codeField, trailing: pasteButton)
    private lazy var newPasswordCapsule = GlassFieldCapsule(field: newPasswordField)
    private lazy var repeatCapsule = GlassFieldCapsule(field: repeatField)
    private lazy var serverCapsule = GlassFieldCapsule(field: serverField)
    private(set) lazy var pasteButton: UIButton = {
        var config = UIButton.Configuration.plain()
        config.image = UIImage(systemName: "doc.on.clipboard", withConfiguration: UIImage.SymbolConfiguration(pointSize: 16, weight: .medium))
        config.baseForegroundColor = IOSTheme.textSecondary
        let button = UIButton(configuration: config, primaryAction: UIAction { [weak self] _ in self?.paste() })
        button.accessibilityLabel = "Yapıştır"
        return button
    }()

    let primaryButton = UIButton(type: .system)
    let greetingLabel = UILabel.studio("", size: 15, weight: .medium, lines: 0, style: .subheadline)
    let errorLabel = UILabel()
    let infoLabel = UILabel.studio("", size: 14, color: IOSTheme.textSecondary, lines: 0, style: .subheadline)
    private(set) lazy var forgotButton = SignInViewController.linkButton("Şifremi unuttum", size: 15) { [weak self] in self?.showForgot() }
    private(set) lazy var serverLink = SignInViewController.linkButton("Sunucu", size: 13) { [weak self] in self?.toggleServer() }
    private(set) lazy var googleButton: UIButton = {
        var config = UIButton.Configuration.glass()
        config.cornerStyle = .capsule
        config.title = GoogleSignInText.button
        config.image = UIImage(systemName: "g.circle.fill")
        config.imagePadding = 10
        config.baseForegroundColor = IOSTheme.textPrimary
        config.titleTextAttributesTransformer = UIConfigurationTextAttributesTransformer { attributes in
            var updated = attributes
            updated.font = .systemFont(ofSize: 17, weight: .semibold)
            return updated
        }
        let button = UIButton(configuration: config, primaryAction: UIAction { [weak self] _ in
            Task { await self?.performGoogleSignIn() }
        })
        button.translatesAutoresizingMaskIntoConstraints = false
        button.accessibilityLabel = GoogleSignInText.button
        return button
    }()
    private(set) lazy var codePairButton = SignInViewController.linkButton(GoogleSignInText.codePair, size: 15) { [weak self] in self?.app.open(.pair) }
    private let orLabel = UILabel.studio("ya da hesabınla", size: 13, color: IOSTheme.textSecondary, lines: 1, style: .footnote)
    /// Google's page (tests never open it).
    private let googleAuth = GoogleWebAuthenticator()
    private let serverBlock = UIStackView()
    private let busyOverlay = UIView()

    private lazy var signInGroup = UIStackView.v([identifierCapsule, passwordCapsule], spacing: 12)
    private lazy var inviteGroup = UIStackView.v([codeCapsule, greetingLabel, newPasswordCapsule, repeatCapsule], spacing: 12)

    /// The red line under the button (tests).
    var statusText: String? { errorLabel.isHidden ? nil : errorLabel.text }
    /// Whether the large button can be used now (tests; the button fades otherwise).
    var canSubmit: Bool {
        switch (mode, inviteStage) {
        case (.signIn, _): SignInForm.canSignIn(identifier: identifierField.text ?? "", password: passwordField.text ?? "")
        case (.invite, .code): SignInForm.canInspect(code: codeField.text ?? "")
        case (.invite, .password): SignInForm.canAccept(password: newPasswordField.text ?? "", again: repeatField.text ?? "")
        }
    }

    init(app: IOSAppModel, onSignedIn: @escaping () -> Void = {}) {
        self.app = app
        self.onSignedIn = onSignedIn
        super.init(nibName: nil, bundle: nil)
        isModalInPresentation = true
    }

    required init?(coder: NSCoder) { fatalError("not used") }

    // MARK: Building

    static func textField(_ placeholder: String, content: UITextContentType, keyboard: UIKeyboardType = .default, secure: Bool = false) -> UITextField {
        let field = UITextField()
        field.placeholder = placeholder
        field.textContentType = content
        field.keyboardType = keyboard
        field.isSecureTextEntry = secure
        field.autocapitalizationType = .none
        field.autocorrectionType = .no
        field.spellCheckingType = .no
        field.font = .systemFont(ofSize: 17)
        field.adjustsFontForContentSizeCategory = true
        field.textColor = IOSTheme.textPrimary
        field.clearButtonMode = .whileEditing
        field.accessibilityLabel = placeholder
        return field
    }

    static func linkButton(_ title: String, size: CGFloat, action: @escaping () -> Void) -> UIButton {
        var config = UIButton.Configuration.plain()
        config.title = title
        config.baseForegroundColor = size >= 15 ? IOSTheme.accent : IOSTheme.textSecondary
        config.titleTextAttributesTransformer = UIConfigurationTextAttributesTransformer { attributes in
            var updated = attributes
            updated.font = .systemFont(ofSize: size, weight: .medium)
            return updated
        }
        return UIButton(configuration: config, primaryAction: UIAction { _ in action() })
    }

    override func viewDidLoad() {
        super.viewDidLoad()
        view.backgroundColor = .systemBackground
        navigationController?.setNavigationBarHidden(true, animated: false)

        // The brand.
        logo.translatesAutoresizingMaskIntoConstraints = false
        logo.contentMode = .scaleAspectFit
        logo.layer.shadowColor = UIColor.black.cgColor
        logo.layer.shadowOpacity = 0.15
        logo.layer.shadowRadius = 16
        logo.layer.shadowOffset = CGSize(width: 0, height: 8)
        logo.isAccessibilityElement = false
        titleLabel.text = "Studio"
        titleLabel.font = .systemFont(ofSize: 34, weight: .bold)
        titleLabel.textColor = IOSTheme.textPrimary
        titleLabel.accessibilityTraits = .header
        subtitleLabel.font = .systemFont(ofSize: 16)
        subtitleLabel.textColor = .secondaryLabel
        subtitleLabel.textAlignment = .center
        subtitleLabel.numberOfLines = 0
        let brand = UIStackView.v([logo, titleLabel, subtitleLabel], spacing: 12, alignment: .center)

        // The tabs.
        segmented.selectedSegmentIndex = 0
        segmented.addAction(UIAction { [weak self] _ in
            guard let self else { return }
            self.setMode(SignInForm.Mode(rawValue: self.segmented.selectedSegmentIndex) ?? .signIn, animated: true)
        }, for: .valueChanged)
        segmented.translatesAutoresizingMaskIntoConstraints = false

        for field in [identifierField, passwordField, codeField, newPasswordField, repeatField, serverField] {
            field.delegate = self
            field.addAction(UIAction { [weak self] _ in self?.renderButton() }, for: .editingChanged)
        }
        identifierField.returnKeyType = .next
        passwordField.returnKeyType = .go
        codeField.returnKeyType = .continue
        newPasswordField.returnKeyType = .next
        repeatField.returnKeyType = .go
        serverField.returnKeyType = .done
        identifierField.text = app.settings.lastCloudEmail
        serverField.text = app.settings.cloudServerText

        // The large orange capsule.
        primaryButton.translatesAutoresizingMaskIntoConstraints = false
        primaryButton.addAction(UIAction { [weak self] _ in self?.submit() }, for: .touchUpInside)

        errorLabel.font = .systemFont(ofSize: 13)
        errorLabel.textColor = .systemRed
        errorLabel.textAlignment = .center
        errorLabel.numberOfLines = 0
        errorLabel.isHidden = true
        infoLabel.textAlignment = .center
        infoLabel.isHidden = true
        greetingLabel.isHidden = true
        newPasswordCapsule.isHidden = true
        repeatCapsule.isHidden = true

        orLabel.textAlignment = .center
        let form = UIStackView.v([googleButton, codePairButton, orLabel, segmented, signInGroup, inviteGroup, primaryButton, errorLabel], spacing: 12)
        form.setCustomSpacing(4, after: googleButton)
        form.setCustomSpacing(16, after: codePairButton)
        form.setCustomSpacing(16, after: segmented)

        // "Sunucu": the address behind a small link (the cloud by default).
        serverBlock.axis = .vertical
        serverBlock.spacing = 8
        serverBlock.addArrangedSubview(serverCapsule)
        serverBlock.isHidden = true

        let content = UIStackView.v([brand, form, forgotButton, infoLabel, UIView.spacer(), serverLink, serverBlock], spacing: 0)
        content.setCustomSpacing(48, after: brand)
        content.setCustomSpacing(20, after: form)
        content.setCustomSpacing(8, after: forgotButton)
        content.setCustomSpacing(8, after: serverLink)

        scroll.translatesAutoresizingMaskIntoConstraints = false
        scroll.keyboardDismissMode = .interactive
        scroll.alwaysBounceVertical = false
        view.addSubview(scroll)
        scroll.pin(to: view)
        scroll.addSubview(content)
        NSLayoutConstraint.activate([
            logo.widthAnchor.constraint(equalToConstant: 76),
            logo.heightAnchor.constraint(equalToConstant: 76),
            segmented.heightAnchor.constraint(equalToConstant: 40),
            googleButton.heightAnchor.constraint(equalToConstant: 54),
            primaryButton.heightAnchor.constraint(equalToConstant: 54),
            content.topAnchor.constraint(equalTo: scroll.contentLayoutGuide.topAnchor, constant: 72),
            content.bottomAnchor.constraint(equalTo: scroll.contentLayoutGuide.bottomAnchor, constant: -16),
            content.leadingAnchor.constraint(equalTo: scroll.frameLayoutGuide.leadingAnchor, constant: 24),
            content.trailingAnchor.constraint(equalTo: scroll.frameLayoutGuide.trailingAnchor, constant: -24),
            content.heightAnchor.constraint(greaterThanOrEqualTo: scroll.frameLayoutGuide.heightAnchor, constant: -88),
        ])
        let tap = UITapGestureRecognizer(target: self, action: #selector(dismissKeyboard))
        tap.cancelsTouchesInView = false
        view.addGestureRecognizer(tap)

        buildBusyOverlay()
        if let notice = app.sessionNotice { show(notice) }
        setMode(.signIn, animated: false)
    }

    override func viewWillAppear(_ animated: Bool) {
        super.viewWillAppear(animated)
        navigationController?.setNavigationBarHidden(true, animated: false)
        // An invite link opened the app: its tab, its code, checked at once.
        if let token = app.pendingInviteToken {
            app.pendingInviteToken = nil
            prefillInvite(token)
        }
    }

    /// The glass box with a spinner over a dimmed screen while a request runs.
    private func buildBusyOverlay() {
        busyOverlay.translatesAutoresizingMaskIntoConstraints = false
        busyOverlay.backgroundColor = UIColor.black.withAlphaComponent(0.15)
        busyOverlay.isHidden = true
        let box = UIVisualEffectView(effect: UIGlassEffect(style: .regular))
        box.translatesAutoresizingMaskIntoConstraints = false
        box.layer.cornerRadius = 24
        box.layer.cornerCurve = .continuous
        box.clipsToBounds = true
        let spinner = UIActivityIndicatorView(style: .large)
        spinner.translatesAutoresizingMaskIntoConstraints = false
        spinner.startAnimating()
        box.contentView.addSubview(spinner)
        busyOverlay.addSubview(box)
        view.addSubview(busyOverlay)
        busyOverlay.pin(to: view)
        NSLayoutConstraint.activate([
            box.centerXAnchor.constraint(equalTo: busyOverlay.centerXAnchor),
            box.centerYAnchor.constraint(equalTo: busyOverlay.centerYAnchor),
            spinner.centerXAnchor.constraint(equalTo: box.contentView.centerXAnchor),
            spinner.centerYAnchor.constraint(equalTo: box.contentView.centerYAnchor),
            box.widthAnchor.constraint(equalTo: spinner.widthAnchor, constant: 56),
            box.heightAnchor.constraint(equalTo: spinner.heightAnchor, constant: 56),
        ])
        busyOverlay.accessibilityLabel = "Bekleniyor"
    }

    // MARK: Tabs

    func setMode(_ mode: SignInForm.Mode, animated: Bool) {
        self.mode = mode
        segmented.selectedSegmentIndex = mode.rawValue
        hideMessages()
        let apply = {
            self.signInGroup.isHidden = mode != .signIn
            self.signInGroup.alpha = mode == .signIn ? 1 : 0
            self.inviteGroup.isHidden = mode != .invite
            self.inviteGroup.alpha = mode == .invite ? 1 : 0
            self.forgotButton.isHidden = mode != .signIn
            self.forgotButton.alpha = mode == .signIn ? 1 : 0
            self.view.layoutIfNeeded()
        }
        renderButton()
        if animated, view.window != nil {
            // SwiftUI's `.snappy`: a quick spring with a little bounce.
            UIView.transition(with: subtitleLabel, duration: 0.2, options: .transitionCrossDissolve) { self.subtitleLabel.text = mode.subtitle }
            UIView.animate(springDuration: 0.5, bounce: 0.15, initialSpringVelocity: 0, delay: 0, options: [.allowUserInteraction], animations: apply)
        } else {
            subtitleLabel.text = mode.subtitle
            apply()
        }
    }

    private func setInviteStage(_ stage: SignInForm.InviteStage, animated: Bool) {
        inviteStage = stage
        let apply = {
            if case .password(let name, let email) = stage {
                self.greetingLabel.text = SignInForm.greeting(name: name, email: email)
                self.greetingLabel.isHidden = false
                self.newPasswordCapsule.isHidden = false
                self.repeatCapsule.isHidden = false
            } else {
                self.greetingLabel.isHidden = true
                self.newPasswordCapsule.isHidden = true
                self.repeatCapsule.isHidden = true
            }
            self.view.layoutIfNeeded()
        }
        renderButton()
        if animated, view.window != nil {
            UIView.animate(springDuration: 0.5, bounce: 0.15, initialSpringVelocity: 0, delay: 0, options: [], animations: apply)
        } else {
            apply()
        }
    }

    /// The button's title for the tab and step; faded while it cannot be used.
    private func renderButton() {
        let title: String = switch (mode, inviteStage) {
        case (.signIn, _): "Giriş Yap"
        case (.invite, .code): "Devam"
        case (.invite, .password): "Hesabımı oluştur"
        }
        var config = UIButton.Configuration.filled()
        config.cornerStyle = .capsule
        config.baseBackgroundColor = canSubmit ? IOSTheme.accent : IOSTheme.accent.withAlphaComponent(0.4)
        config.baseForegroundColor = .white
        config.title = title
        config.titleTextAttributesTransformer = UIConfigurationTextAttributesTransformer { attributes in
            var updated = attributes
            updated.font = .systemFont(ofSize: 17, weight: .semibold)
            return updated
        }
        primaryButton.configuration = config
        primaryButton.isEnabled = canSubmit && !isBusy
        primaryButton.accessibilityLabel = title
    }

    // MARK: Messages

    private func show(_ message: String) {
        errorLabel.text = message
        UIView.animate(withDuration: 0.2) { self.errorLabel.isHidden = false }
        UIAccessibility.post(notification: .announcement, argument: message)
    }

    private func hideMessages() {
        errorLabel.isHidden = true
        infoLabel.isHidden = true
    }

    private func showForgot() {
        infoLabel.text = SignInForm.forgotPassword
        UIView.animate(withDuration: 0.2) { self.infoLabel.isHidden = false }
    }

    private func toggleServer() {
        UIView.animate(springDuration: 0.5, bounce: 0.15) {
            self.serverBlock.isHidden.toggle()
            self.view.layoutIfNeeded()
        }
    }

    private func setBusy(_ busy: Bool) {
        isBusy = busy
        busyOverlay.isHidden = !busy
        googleButton.isEnabled = !busy
        renderButton()
    }

    // MARK: Fields

    @objc private func dismissKeyboard() { view.endEditing(true) }

    func textFieldShouldReturn(_ textField: UITextField) -> Bool {
        switch textField {
        case identifierField: passwordField.becomeFirstResponder()
        case newPasswordField: repeatField.becomeFirstResponder()
        case passwordField, codeField, repeatField: submit()
        default: textField.resignFirstResponder()
        }
        return false
    }

    /// An invite code from a link or the pasteboard: the invite tab opens with it and checks it.
    func prefillInvite(_ token: String) {
        loadViewIfNeeded()
        setMode(.invite, animated: false)
        setInviteStage(.code, animated: false)
        codeField.text = token
        renderButton()
        Task { await inspect() }
    }

    private func paste() {
        guard let text = UIPasteboard.general.string, let token = ClientInvite.token(from: text) else {
            return show("Panoda davet kodu yok.")
        }
        codeField.text = token
        renderButton()
        Task { await inspect() }
    }

    // MARK: Actions

    private func submit() {
        guard canSubmit, !isBusy else { return }
        view.endEditing(true)
        Task {
            switch (mode, inviteStage) {
            case (.signIn, _): await performSignIn()
            case (.invite, .code): await inspect()
            case (.invite, .password): await accept()
            }
        }
    }

    /// "Giriş Yap": checks the fields, signs in, keeps only the session.
    func performSignIn() async {
        guard !isBusy else { return }
        hideMessages()
        setBusy(true)
        defer { setBusy(false) }
        do {
            try await app.signIn(server: serverField.text ?? "", identifier: identifierField.text ?? "", password: passwordField.text ?? "", session: urlSession)
            passwordField.text = ""
            Haptics.success()
            finish()
        } catch {
            Haptics.error()
            passwordField.text = ""
            show(Self.describe(error))
        }
    }

    /// "Devam": who the invite is for (`/api/auth/invites/inspect`).
    func inspect() async {
        guard !isBusy else { return }
        hideMessages()
        guard let token = ClientInvite.token(from: codeField.text ?? "") else {
            setInviteStage(.code, animated: true)
            return show(SignInForm.badCode)
        }
        codeField.text = token
        setBusy(true)
        defer { setBusy(false) }
        do {
            let invite = try await app.inspectInvite(server: serverField.text ?? "", token: token, session: urlSession)
            guard invite.valid else {
                inspectedToken = nil
                setInviteStage(.code, animated: true)
                return show(SignInForm.invalidInvite)
            }
            inspectedToken = token
            setInviteStage(.password(name: invite.name, email: invite.email), animated: true)
            if view.window != nil { newPasswordField.becomeFirstResponder() }
        } catch {
            show(Self.describe(error))
        }
    }

    /// "Hesabımı oluştur": the new password and the session (`/api/auth/invites/accept`).
    func accept() async {
        guard !isBusy else { return }
        hideMessages()
        guard let token = inspectedToken else { return await inspect() }
        let password = newPasswordField.text ?? ""
        if let problem = SignInForm.acceptProblem(password: password, again: repeatField.text ?? "") { return show(problem) }
        setBusy(true)
        defer { setBusy(false) }
        do {
            try await app.acceptInvite(server: serverField.text ?? "", token: token, password: password, session: urlSession)
            newPasswordField.text = ""
            repeatField.text = ""
            Haptics.success()
            finish()
        } catch {
            Haptics.error()
            show(Self.describe(error))
        }
    }

    /// "Google ile giriş yap": Google's page, the directory session, then this account's
    /// computers: none (a note), one (paired at once), several (the person picks one).
    func performGoogleSignIn() async {
        guard !isBusy, let window = view.window else { return }
        hideMessages()
        do {
            let idToken = try await googleAuth.signIn(over: window, urlSession: urlSession)
            setBusy(true)
            let computers = try await app.signInWithGoogle(idToken: idToken, directory: AccountDirectoryClient(session: urlSession))
            setBusy(false)
            switch computers.count {
            case 0:
                Haptics.error()
                show(GoogleSignInText.noComputers)
            case 1:
                await pairWith(computers[0])
            default:
                let picker = ComputerPickerViewController(computers: computers) { [weak self] computer in
                    Task { await self?.pairWith(computer) }
                }
                let nav = UINavigationController(rootViewController: picker)
                if let sheet = nav.sheetPresentationController { sheet.detents = [.medium(), .large()] }
                present(nav, animated: true)
            }
        } catch {
            setBusy(false)
            guard let message = GoogleSignInText.describe(error) else { return }
            Haptics.error()
            show(message)
        }
    }

    /// One computer of the Google account: a ticket from the directory, then the pairing.
    func pairWith(_ computer: DirectoryComputer) async {
        guard !isBusy else { return }
        hideMessages()
        setBusy(true)
        defer { setBusy(false) }
        do {
            try await app.pair(with: computer, directory: AccountDirectoryClient(session: urlSession))
            Haptics.success()
            finish()
        } catch {
            Haptics.error()
            show(GoogleSignInText.describe(error) ?? "Eşleşme yapılamadı.")
        }
    }

    private func finish() {
        let done = onSignedIn
        if presentingViewController != nil {
            dismiss(animated: true) { done() }
        } else {
            done()
        }
    }

    /// The server's own words for a wrong password, a used invite or too many tries; plain
    /// words otherwise.
    static func describe(_ error: any Error) -> String {
        let error = StudioAPIError.from(error)
        switch error {
        case .server(_, .unauthorized, let message, _) where !message.isEmpty: return message
        case .server(401, _, _, _), .unauthorized(401): return "Kullanıcı adı ya da şifre hatalı."
        case .server(_, .rateLimited, let message, _) where !message.isEmpty: return message
        case .server(_, .validationError, let message, _): return message.isEmpty ? "Kullanıcı adı ya da şifre geçersiz." : message
        case .server(_, .notFound, _, _), .server(_, .conflict, _, _): return SignInForm.invalidInvite
        case .offline, .timedOut: return "Sunucuya ulaşılamıyor. İnternet bağlantını ve sunucu adresini kontrol et."
        case .unexpectedResponse, .decoding, .http: return "Bu adreste Studio sunucusu yanıt vermiyor. Sunucu adresini kontrol et."
        default: return error.errorDescription ?? "Giriş yapılamadı."
        }
    }
}

/// A text field in a Liquid Glass capsule, 54 pt tall (the Gituar fields), with an optional
/// button at its end (the invite code's "Yapıştır").
final class GlassFieldCapsule: UIView {
    let field: UITextField
    private let glass = UIVisualEffectView(effect: UIGlassEffect(style: .regular))

    init(field: UITextField, trailing: UIView? = nil) {
        self.field = field
        super.init(frame: .zero)
        translatesAutoresizingMaskIntoConstraints = false
        glass.translatesAutoresizingMaskIntoConstraints = false
        glass.layer.cornerRadius = 27
        glass.layer.cornerCurve = .continuous
        glass.clipsToBounds = true
        addSubview(glass)
        glass.pin(to: self)
        field.translatesAutoresizingMaskIntoConstraints = false
        let row = UIStackView.h([field] + (trailing.map { [$0] } ?? []), spacing: 4)
        trailing?.setContentHuggingPriority(.required, for: .horizontal)
        glass.contentView.addSubview(row)
        row.pin(to: glass.contentView, insets: UIEdgeInsets(top: 0, left: 20, bottom: 0, right: trailing == nil ? 20 : 8))
        heightAnchor.constraint(equalToConstant: 54).isActive = true
    }

    required init?(coder: NSCoder) { fatalError("not used") }
}

/// The app's mark (the placeholder icon): a white rounded square, a black "S", an orange dot.
enum StudioLogo {
    static func image(side: CGFloat) -> UIImage {
        UIGraphicsImageRenderer(size: CGSize(width: side, height: side)).image { context in
            let rect = CGRect(x: 0, y: 0, width: side, height: side)
            let path = UIBezierPath(roundedRect: rect, cornerRadius: side * 0.225)
            UIColor.white.setFill()
            path.fill()
            UIColor(white: 0, alpha: 0.08).setStroke()
            UIBezierPath(roundedRect: rect.insetBy(dx: 0.5, dy: 0.5), cornerRadius: side * 0.225).stroke()
            let text = NSAttributedString(string: "S", attributes: [
                .font: UIFont.systemFont(ofSize: side * 0.56, weight: .bold),
                .foregroundColor: UIColor(white: 0.06, alpha: 1),
            ])
            let size = text.size()
            text.draw(at: CGPoint(x: rect.midX - size.width / 2 - side * 0.04, y: rect.midY - size.height / 2))
            UIColor(red: 1, green: 0x6A / 255, blue: 0, alpha: 1).setFill()
            let dot = side * 0.12
            UIBezierPath(ovalIn: CGRect(x: rect.maxX - side * 0.26, y: rect.maxY - side * 0.2 - dot, width: dot, height: dot)).fill()
            _ = context
        }
    }
}
