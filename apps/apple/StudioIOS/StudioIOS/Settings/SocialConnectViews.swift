import AuthenticationServices
import StudioKit
import UIKit

/// The login page of a connect flow in `ASWebAuthenticationSession` (it shares Safari's
/// sign-ins, so a Facebook already signed in there needs no password). The code exchange happens
/// on the cloud API; once it is done the API sends the browser on to `studio://oauth-done?flow=…`
/// (`returnTo: "app"`), the session's callback scheme, so the page closes by itself and hands that
/// URL over (`onEnd(url)`). It also ends when the flow moved on (`close()`) or when the person
/// closes it (`onEnd(nil)`).
@MainActor
final class WebAuthenticationBrowser: NSObject, OAuthBrowser, ASWebAuthenticationPresentationContextProviding {
    /// The redirect's way back (`OAuthAppReturn`): only this session sees it, the app's own link
    /// handling never does.
    static let callbackScheme = OAuthAppReturn.scheme

    private let anchor: () -> UIWindow?
    private var session: ASWebAuthenticationSession?
    private var window: UIWindow?
    private var onEnd: (@MainActor (URL?) -> Void)?

    init(anchor: @escaping () -> UIWindow?) {
        self.anchor = anchor
    }

    func open(_ url: URL, onEnd: @escaping @MainActor (URL?) -> Void) {
        close()
        self.onEnd = onEnd
        guard let window = anchor() ?? IOSPasswordPrompt.topController()?.view.window else {
            ended(nil)
            return
        }
        self.window = window
        let session = ASWebAuthenticationSession(url: url, callback: .customScheme(Self.callbackScheme)) { [weak self] callbackURL, _ in
            // Back to the app (`studio://oauth-done?…`), or "Vazgeç" / a page that could not open.
            Task { @MainActor in self?.ended(callbackURL) }
        }
        session.presentationContextProvider = self
        session.prefersEphemeralWebBrowserSession = false
        self.session = session
        if !session.start() { ended(nil) }
    }

    func close() {
        onEnd = nil
        session?.cancel()
        session = nil
        window = nil
    }

    private func ended(_ callbackURL: URL?) {
        session = nil
        window = nil
        let end = onEnd
        onEnd = nil
        end?(callbackURL)
    }

    nonisolated func presentationAnchor(for session: ASWebAuthenticationSession) -> ASPresentationAnchor {
        MainActor.assumeIsolated {
            if let window { return window }
            // `open` keeps the window the page opened over; this is only a fallback.
            let scenes = UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }
            return scenes.flatMap(\.windows).first { $0.isKeyWindow } ?? UIWindow(windowScene: scenes[0])
        }
    }
}

/// "Instagram ve Facebook bağla" / "LinkedIn bağla": the brand, the app's ID and — only when the
/// cloud does not hold it — its secret. When the form opens it reads what the cloud keeps
/// (`GET /api/social-accounts/oauth/config`): its App / Client ID comes filled in (else the one the
/// Mac shared), and when the cloud has the secret for that very ID the secret is neither shown nor
/// asked for (typing another ID brings it back). A secret typed here is sent once, sealed on the
/// flow and wiped after the login; the phone never keeps it.
final class SocialConnectFormViewController: UITableViewController, UITextFieldDelegate {
    /// What the cloud keeps: still being read, or read (nil: it could not be read — the form asks
    /// as before, the secret shown).
    enum CloudConfig: Equatable {
        case loading
        case loaded(OAuthAppConfig?)
    }

    private let app: IOSAppModel
    private let platform: OAuthPlatform
    private let flow: SocialConnectFlow
    private var brandId: EntityID?
    private let idField = UITextField()
    private let secretField = UITextField()
    private var errorText: String?
    private var starting = false
    /// The person typed in the ID field (the cloud's value no longer replaces it).
    private var idEdited = false
    /// The API said the secret is needed after all (`needsSecret`).
    private var secretAsked = false
    private(set) var cloud: CloudConfig = .loading
    private var configTask: Task<Void, Never>?

    init(app: IOSAppModel, platform: OAuthPlatform, flow: SocialConnectFlow, brandId: EntityID?, clientId: String?) {
        self.app = app
        self.platform = platform
        self.flow = flow
        let brands = Self.brands(app)
        self.brandId = brands.contains { $0.id == brandId } ? brandId : brands.first?.id
        super.init(style: .insetGrouped)
        title = platform == .linkedin ? "LinkedIn bağla" : "Instagram ve Facebook bağla"
        // The Mac's shared value until the cloud's arrives.
        idField.text = clientId?.trimmingCharacters(in: .whitespacesAndNewlines)
    }

    required init?(coder: NSCoder) { fatalError("not used") }

    static func brands(_ app: IOSAppModel) -> [Brand] {
        app.brands.filter { $0.status != .archived }.sorted { $0.name.localizedCompare($1.name) == .orderedAscending }
    }

    private var idTitle: String { platform == .linkedin ? "Client ID" : "App ID" }
    private var secretTitle: String { platform == .linkedin ? "Client Secret" : "App Secret" }

    private var typedId: String { (idField.text ?? "").trimmingCharacters(in: .whitespacesAndNewlines) }

    /// The cloud's settings, once read.
    private var config: OAuthAppConfig? {
        if case .loaded(let config) = cloud { return config }
        return nil
    }

    /// The cloud holds the secret for the ID in the field: nothing to ask.
    var cloudHasSecret: Bool { !secretAsked && config?.hasSecret(for: platform, clientId: typedId) == true }

    /// The secret row is on the form (not while the cloud is read, nor when it holds the secret).
    var showsSecret: Bool { cloud != .loading && !cloudHasSecret }

    /// The ID in the field (tests).
    var clientIdText: String { typedId }

    /// Tests: the person types an ID.
    func type(clientId: String) {
        idField.text = clientId
        idChanged()
    }

    override func viewDidLoad() {
        super.viewDidLoad()
        tableView.backgroundColor = IOSTheme.groupedBackground
        tableView.register(UITableViewCell.self, forCellReuseIdentifier: "row")
        navigationItem.leftBarButtonItem = UIBarButtonItem(title: "Vazgeç", primaryAction: UIAction { [weak self] _ in self?.dismiss(animated: true) })
        let connect = UIBarButtonItem(title: "Bağla", primaryAction: UIAction { [weak self] _ in self?.connect() })
        connect.style = .prominent
        connect.tintColor = IOSTheme.accent
        navigationItem.rightBarButtonItem = connect
        for field in [idField, secretField] {
            field.autocapitalizationType = .none
            field.autocorrectionType = .no
            field.spellCheckingType = .no
            field.clearButtonMode = .whileEditing
            field.font = .preferredFont(forTextStyle: .body)
            field.adjustsFontForContentSizeCategory = true
            field.delegate = self
        }
        idField.placeholder = platform == .linkedin ? "Client ID" : "1234567890"
        idField.keyboardType = platform == .linkedin ? .asciiCapable : .numberPad
        idField.accessibilityLabel = idTitle
        idField.returnKeyType = .next
        idField.addAction(UIAction { [weak self] _ in self?.idChanged() }, for: .editingChanged)
        secretField.isSecureTextEntry = true
        secretField.textContentType = .password
        secretField.accessibilityLabel = secretTitle
        secretField.returnKeyType = .go
        updateSecretPlaceholder()
        updateButton()
        loadConfig()
    }

    override func viewDidAppear(_ animated: Bool) {
        super.viewDidAppear(animated)
        focusFirstEmpty()
    }

    /// The ID field when it is empty, else the secret when it is asked for; nothing when the form
    /// is complete (no keyboard over a "Bağla" ready to tap).
    private func focusFirstEmpty() {
        guard viewIfLoaded?.window != nil, !starting else { return }
        if typedId.isEmpty {
            idField.becomeFirstResponder()
        } else if showsSecret, (secretField.text ?? "").isEmpty {
            secretField.becomeFirstResponder()
        }
    }

    /// Reads what the cloud keeps (once; the form works without it).
    private func loadConfig() {
        let service = app.dataService
        configTask = Task { [weak self] in
            let config = try? await service.oauthAppConfig()
            guard !Task.isCancelled else { return }
            self?.apply(config)
        }
    }

    /// The cloud's settings arrived (nil: they could not be read).
    func apply(_ config: OAuthAppConfig?) {
        let before = showsSecret
        cloud = .loaded(config)
        if !idEdited, let id = config?.clientId(for: platform) { idField.text = id }
        updateSecretPlaceholder()
        updateButton()
        guard isViewLoaded else { return }
        // Section 2 only (the secret row and the footer): the ID field keeps its keyboard.
        tableView.reloadSections(IndexSet(integer: 2), with: before != showsSecret ? .fade : .none)
        focusFirstEmpty()
    }

    /// Tests: the cloud's settings have been read.
    func waitForConfig() async {
        await configTask?.value
    }

    private func idChanged() {
        idEdited = true
        let before = showsSecret
        // `showsSecret` follows the typed ID: another ID than the cloud's needs its own secret.
        if before != showsSecret { secretRowChanged(was: before) }
    }

    /// The secret row comes or goes (with its footer); only section 2 reloads, so the ID field
    /// keeps its keyboard.
    private func secretRowChanged(was before: Bool) {
        guard isViewLoaded, before != showsSecret else { return }
        tableView.reloadSections(IndexSet(integer: 2), with: .fade)
    }

    private func updateSecretPlaceholder() {
        // Unknown (the cloud could not be read): Meta may still leave it to the cloud.
        secretField.placeholder = platform == .meta && config == nil ? "Bulutta tanımlıysa boş bırak" : secretTitle
    }

    private func updateButton() {
        guard isViewLoaded else { return }
        navigationItem.rightBarButtonItem?.isEnabled = !starting && cloud != .loading
    }

    func textFieldShouldReturn(_ textField: UITextField) -> Bool {
        if textField === idField, showsSecret {
            secretField.becomeFirstResponder()
        } else {
            connect()
        }
        return false
    }

    /// The values the form would send (tests). No secret when the cloud holds it for this ID.
    var input: OAuthFlowStart? {
        guard let brandId else { return nil }
        let id = typedId
        guard !id.isEmpty else { return nil }
        return OAuthFlowStart(platform: platform, brandId: brandId, clientId: id, clientSecret: showsSecret ? secretField.text : nil)
    }

    private func connect() {
        guard !starting, cloud != .loading else { return }
        guard let input else {
            show(error: brandId == nil ? "Önce bir marka oluştur." : "\(idTitle) gerekli.")
            return
        }
        // Known not to be in the cloud (LinkedIn: unless the cloud said it has it): asked here.
        if input.clientSecret == nil, showsSecret, platform == .linkedin || config != nil {
            show(error: "Bulutta bu \(idTitle) için \(secretTitle) yok; \(secretTitle) değerini gir.")
            secretField.becomeFirstResponder()
            return
        }
        starting = true
        updateButton()
        view.endEditing(true)
        Task {
            do {
                try await flow.start(input) {
                    // The form closes before the login page opens over the screen.
                    guard self.presentingViewController != nil else { return }
                    await withCheckedContinuation { done in self.dismiss(animated: true) { done.resume() } }
                }
            } catch {
                starting = false
                updateButton()
                Haptics.error()
                if SocialConnectFlow.needsSecret(error) {
                    let before = showsSecret
                    secretAsked = true
                    if before != showsSecret { secretRowChanged(was: before) }
                    show(error: "Bulutta bu \(idTitle) için \(secretTitle) yok; \(secretTitle) değerini gir.")
                    secretField.becomeFirstResponder()
                } else if case .server(_, .validationError, let message, _) = StudioAPIError.from(error), !message.isEmpty {
                    // The API's own Turkish words (a wrong App ID, a missing field).
                    show(error: message)
                } else {
                    show(error: IOSAppModel.describe(error))
                }
            }
        }
    }

    private func show(error: String) {
        errorText = error
        tableView.reloadData()
    }

    // MARK: Table

    override func numberOfSections(in tableView: UITableView) -> Int { 3 }

    override func tableView(_ tableView: UITableView, numberOfRowsInSection section: Int) -> Int {
        section == 2 ? (showsSecret ? 1 : 0) : 1
    }

    override func tableView(_ tableView: UITableView, titleForHeaderInSection section: Int) -> String? {
        switch section {
        case 1: platform == .linkedin ? "LinkedIn uygulaması" : "Meta uygulaması"
        default: nil
        }
    }

    override func tableView(_ tableView: UITableView, titleForFooterInSection section: Int) -> String? {
        guard section == 2 else { return nil }
        let opens = "Giriş sayfası açılır; bitince kendiliğinden kapanır ve buraya dönülür. Erişim anahtarları telefona hiç gelmez."
        let note: String = switch cloud {
        case .loading:
            "Bulut ayarları okunuyor…"
        case .loaded where cloudHasSecret:
            "\(opens) \(secretTitle) bulutta tanımlı; telefondan gönderilmez."
        case .loaded(let config) where config == nil && platform == .meta:
            "\(opens) \(secretTitle) bir kez gönderilir, giriş bitince silinir; bulutta bu App ID için tanımlıysa boş bırakılabilir."
        case .loaded:
            "\(opens) \(secretTitle) bir kez gönderilir ve giriş bitince silinir."
        }
        return [errorText, note].compactMap { $0 }.joined(separator: "\n\n")
    }

    override func tableView(_ tableView: UITableView, cellForRowAt indexPath: IndexPath) -> UITableViewCell {
        let cell = tableView.dequeueReusableCell(withIdentifier: "row", for: indexPath)
        cell.backgroundColor = IOSTheme.elevated
        cell.selectionStyle = .none
        switch indexPath.section {
        case 0:
            let brands = Self.brands(app)
            let name = brands.first { $0.id == brandId }?.name ?? "Marka yok"
            let menu = SettingsTableViewController.choiceMenu(brands.map { ($0.id, $0.name) }, selected: brandId) { [weak self] id in
                self?.brandId = id
                self?.tableView.reloadData()
            }
            SettingsTableViewController.configure(cell, .menu("Marka", value: name, icon: "tag", enabled: brands.count > 1, menu))
        case 1:
            place(idField, in: cell, title: idTitle)
        default:
            place(secretField, in: cell, title: secretTitle)
        }
        return cell
    }

    private func place(_ field: UITextField, in cell: UITableViewCell, title: String) {
        cell.contentConfiguration = nil
        cell.accessoryView = nil
        guard field.superview !== cell.contentView else { return }
        cell.contentView.subviews.forEach { $0.removeFromSuperview() }
        let label = UILabel.studio(title, size: 15, color: IOSTheme.textSecondary, style: .body)
        label.setContentHuggingPriority(.required, for: .horizontal)
        label.widthAnchor.constraint(greaterThanOrEqualToConstant: 96).isActive = true
        field.removeFromSuperview()
        let row = UIStackView.h([label, field], spacing: 12)
        cell.contentView.addSubview(row)
        row.pin(to: cell.contentView, insets: UIEdgeInsets(top: 12, left: 16, bottom: 12, right: 16))
    }
}

/// Meta: which of the listed Pages (and their Instagram accounts) to connect to the brand. A Page
/// without publishing rights is shown, not offered. Closing it is "Vazgeç" (the flow is dropped).
final class MetaPagePickerViewController: SettingsTableViewController {
    private let flow: SocialConnectFlow
    private let pick: SocialConnectFlow.MetaPick
    private var selections: [String: MetaPageSelection]
    private var flowObservation: IOSObservationToken?

    init(app: IOSAppModel, flow: SocialConnectFlow, pick: SocialConnectFlow.MetaPick) {
        self.flow = flow
        self.pick = pick
        selections = Dictionary(uniqueKeysWithValues: pick.initial.map { ($0.pageId, $0) })
        super.init(app: app, title: "Sayfaları seç")
    }

    required init?(coder: NSCoder) { fatalError("not used") }

    /// What "Bağla" sends (tests).
    var picked: [MetaPageSelection] {
        pick.initial.compactMap { selections[$0.pageId] }.filter { $0.facebook || $0.instagram }
    }

    override func viewDidLoad() {
        super.viewDidLoad()
        refreshControl = nil
        isModalInPresentation = true
        navigationItem.leftBarButtonItem = UIBarButtonItem(title: "Vazgeç", primaryAction: UIAction { [weak self] _ in
            self?.flow.cancel()
        })
        let connect = UIBarButtonItem(title: "Bağla", primaryAction: UIAction { [weak self] _ in
            guard let self else { return }
            Task { await self.flow.confirm(self.picked) }
        })
        connect.style = .prominent
        connect.tintColor = IOSTheme.accent
        navigationItem.rightBarButtonItem = connect
        // The pick ended (connected, failed, cancelled): the sheet closes; the accounts screen
        // says how it went.
        flowObservation = observeIOS { [weak self] in
            guard let self else { return }
            switch self.flow.phase {
            case .picking(let current) where current.flowId == self.pick.flowId:
                self.updateButton(busy: false)
            case .connecting:
                self.updateButton(busy: true)
            default:
                if self.presentingViewController != nil, !self.isBeingDismissed { self.dismiss(animated: true) }
            }
        }
    }

    private func updateButton(busy: Bool) {
        navigationItem.rightBarButtonItem?.isEnabled = !busy && !picked.isEmpty
        navigationItem.leftBarButtonItem?.isEnabled = !busy
    }

    override func buildSections() -> [SettingsSection] {
        var sections: [SettingsSection] = []
        for page in pick.pages {
            guard page.canPublish, let selection = selections[page.pageId] else {
                sections.append(SettingsSection(page.pageName, rows: [
                    .info("Bu Sayfada yayın yetkin yok", detail: "Sayfanın yöneticisi yayın yetkisi verince yeniden bağla.", icon: "lock"),
                ]))
                continue
            }
            var rows: [SettingsRow] = [
                .toggle("Facebook Sayfası", detail: page.pageName, icon: "f.cursive", isOn: selection.facebook) { [weak self] on in
                    self?.set(page.pageId) { $0.facebook = on }
                },
            ]
            if let instagram = page.instagram {
                rows.append(.toggle("Instagram", detail: "@\(instagram.username)", icon: "camera", isOn: selection.instagram) { [weak self] on in
                    self?.set(page.pageId) { $0.instagram = on }
                })
            } else {
                rows.append(.info("Bu Sayfaya bağlı Instagram hesabı yok", icon: "camera"))
            }
            sections.append(SettingsSection(page.pageName, rows: rows))
        }
        let brand = app.brand(pick.brandId)?.name ?? "marka"
        var footer = "Seçilen hesaplar \(brand) markasına bağlanır."
        if !pick.missingScopes.isEmpty {
            footer += " Girişte verilmeyen izinler: \(pick.missingScopes.joined(separator: ", ")). Yayın için yeniden bağlarken tüm izinleri onayla."
        }
        if var last = sections.popLast() {
            last.footer = footer
            sections.append(last)
        }
        return sections
    }

    private func set(_ pageId: String, _ change: (inout MetaPageSelection) -> Void) {
        guard var selection = selections[pageId] else { return }
        change(&selection)
        selections[pageId] = selection
        Haptics.selection()
        updateButton(busy: false)
    }
}
