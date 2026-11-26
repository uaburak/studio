import StudioKit
import StudioUI
import UIKit

/// "Hesap": who is signed in, password change, open sessions, sending material, sign out and
/// deleting the account (App Store / KVKK).
final class AccountViewController: UITableViewController {
    enum Row {
        case name, email, server, brands
        case uploads, password, sessions
        case signOut, delete
    }

    let app: ClientAppModel
    private var observation: StudioObservationToken?
    private(set) var sections: [(title: String?, footer: String?, rows: [Row])] = []

    init(app: ClientAppModel) {
        self.app = app
        super.init(style: .insetGrouped)
        title = "Hesap"
    }

    required init?(coder: NSCoder) { fatalError("not used") }

    override func viewDidLoad() {
        super.viewDidLoad()
        tableView.backgroundColor = StudioTheme.groupedBackground
        observation = observeStudio { [weak self] in self?.rebuild() }
    }

    private func rebuild() {
        _ = app.session
        _ = app.brands
        let version = Bundle.main.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String ?? "?"
        sections = [
            ("Hesap", nil, [.name, .email, .brands] + (app.serverIsOverride ? [.server] : [])),
            ("Ajansla", nil, [.uploads]),
            ("Güvenlik", "Parolanı değiştirdiğinde bu telefon dışındaki bütün oturumların kapanır.", [.password, .sessions]),
            (nil, nil, [.signOut]),
            (nil, "Hesabın, oturumların ve marka bağlantıların kalıcı olarak silinir. Bıraktığın notlar ve onaylar markanın kaydında kalır. Studio \(version)", [.delete]),
        ]
        tableView.reloadData()
    }

    override func numberOfSections(in tableView: UITableView) -> Int { sections.count }
    override func tableView(_ tableView: UITableView, numberOfRowsInSection section: Int) -> Int { sections[section].rows.count }
    override func tableView(_ tableView: UITableView, titleForHeaderInSection section: Int) -> String? { sections[section].title }
    override func tableView(_ tableView: UITableView, titleForFooterInSection section: Int) -> String? { sections[section].footer }

    override func tableView(_ tableView: UITableView, cellForRowAt indexPath: IndexPath) -> UITableViewCell {
        let cell = UITableViewCell(style: .value1, reuseIdentifier: nil)
        var content = UIListContentConfiguration.valueCell()
        cell.backgroundColor = StudioTheme.elevated
        let session = app.session
        switch sections[indexPath.section].rows[indexPath.row] {
        case .name:
            content.text = "Ad"
            content.secondaryText = session?.name
            cell.selectionStyle = .none
        case .email:
            content.text = "E-posta"
            content.secondaryText = session?.email
            cell.selectionStyle = .none
        case .server:
            content.text = "Sunucu"
            content.secondaryText = CloudServer.display(app.server)
            cell.selectionStyle = .none
        case .brands:
            content.text = app.brands.count > 1 ? "Markalar" : "Marka"
            content.secondaryText = app.brands.map(\.name).joined(separator: ", ")
            content.secondaryTextProperties.numberOfLines = 2
            cell.selectionStyle = .none
        case .uploads:
            content.text = "Malzeme gönder"
            content.image = UIImage(systemName: "tray.and.arrow.up")
            cell.accessoryType = .disclosureIndicator
        case .password:
            content.text = "Parolayı değiştir"
            content.image = UIImage(systemName: "key")
            cell.accessoryType = .disclosureIndicator
        case .sessions:
            content.text = "Açık oturumlar"
            content.image = UIImage(systemName: "iphone")
            cell.accessoryType = .disclosureIndicator
        case .signOut:
            content.text = "Çıkış yap"
            content.textProperties.color = StudioTheme.textPrimary
        case .delete:
            content.text = "Hesabımı sil"
            content.textProperties.color = .systemRed
        }
        content.imageProperties.tintColor = StudioTheme.textSecondary
        cell.contentConfiguration = content
        return cell
    }

    override func tableView(_ tableView: UITableView, didSelectRowAt indexPath: IndexPath) {
        tableView.deselectRow(at: indexPath, animated: true)
        let source = tableView.cellForRow(at: indexPath)
        switch sections[indexPath.section].rows[indexPath.row] {
        case .uploads: navigationController?.pushViewController(UploadsViewController(app: app), animated: true)
        case .password: navigationController?.pushViewController(PasswordChangeViewController(app: app), animated: true)
        case .sessions: navigationController?.pushViewController(SessionsViewController(app: app), animated: true)
        case .signOut:
            confirm("Çıkış yapılsın mı?", message: "Bu telefondaki oturum kapanır ve kaydedilen veriler silinir.", action: "Çıkış yap", source: source) { [weak self] in
                guard let self else { return }
                Task { await self.app.signOut() }
            }
        case .delete: deleteAccount()
        default: break
        }
    }

    private func deleteAccount() {
        let alert = UIAlertController(
            title: "Hesabın silinsin mi?",
            message: "Bu geri alınamaz. Onaylamak için parolanı yaz.", preferredStyle: .alert)
        alert.addTextField { field in
            field.placeholder = "Parola"
            field.isSecureTextEntry = true
            field.textContentType = .password
        }
        alert.addAction(UIAlertAction(title: "Vazgeç", style: .cancel))
        alert.addAction(UIAlertAction(title: "Hesabımı sil", style: .destructive) { [weak self, weak alert] _ in
            guard let self, let password = alert?.textFields?.first?.text, !password.isEmpty else { return }
            Task {
                do {
                    try await self.app.deleteAccount(password: password)
                } catch {
                    let api = StudioAPIError.from(error)
                    self.presentError(api.isSessionRejected ? "Parola hatalı." : ClientErrors.describe(error))
                }
            }
        })
        present(alert, animated: true)
    }
}

/// "Parolayı değiştir": the current one, the new one twice.
final class PasswordChangeViewController: UIViewController {
    let app: ClientAppModel
    let current = WelcomeViewController.field("Şu anki parola", content: .password, secure: true)
    let new = WelcomeViewController.field("Yeni parola (en az 10 karakter)", content: .newPassword, secure: true)
    let again = WelcomeViewController.field("Yeni parolayı tekrar yaz", content: .newPassword, secure: true)
    private lazy var save = UIButton.studioPill(title: "Parolayı değiştir", kind: .primary) { [weak self] in self?.submit() }

    init(app: ClientAppModel) {
        self.app = app
        super.init(nibName: nil, bundle: nil)
        title = "Parolayı değiştir"
        hidesBottomBarWhenPushed = true
    }

    required init?(coder: NSCoder) { fatalError("not used") }

    override func viewDidLoad() {
        super.viewDidLoad()
        view.backgroundColor = StudioTheme.canvas
        let hint = UILabel.studio("Parolan değişince bu telefon dışındaki oturumların kapanır.", size: 13, color: StudioTheme.textSecondary, lines: 0, style: .footnote)
        let stack = UIStackView.v([current, new, again, hint, save], spacing: 12)
        view.addSubview(stack)
        NSLayoutConstraint.activate([
            stack.topAnchor.constraint(equalTo: view.safeAreaLayoutGuide.topAnchor, constant: 20),
            stack.leadingAnchor.constraint(equalTo: view.leadingAnchor, constant: 20),
            stack.trailingAnchor.constraint(equalTo: view.trailingAnchor, constant: -20),
        ])
    }

    private func submit() {
        let newPassword = new.text ?? ""
        guard newPassword.count >= AccountRules.passwordMin else { return presentError("Yeni parola en az \(AccountRules.passwordMin) karakter olmalı.") }
        guard newPassword == again.text else { return presentError("İki yeni parola aynı değil.") }
        guard let backend = app.backend else { return }
        save.setPill(title: "Değiştiriliyor…", kind: .primary, busy: true)
        Task {
            defer { save.setPill(title: "Parolayı değiştir", kind: .primary) }
            do {
                try await backend.changePassword(current: current.text ?? "", new: newPassword)
                Haptics.success()
                Toast.show("Parolan değişti", in: view)
                navigationController?.popViewController(animated: true)
            } catch {
                Haptics.error()
                let api = StudioAPIError.from(error)
                presentError(api.isSessionRejected ? "Şu anki parola hatalı." : ClientErrors.describe(error))
            }
        }
    }
}

/// "Açık oturumlar": every device signed in to this account; another one can be closed.
final class SessionsViewController: UITableViewController {
    let app: ClientAppModel
    private(set) var sessions: [AccountSessionInfo] = []

    init(app: ClientAppModel) {
        self.app = app
        super.init(style: .insetGrouped)
        title = "Açık oturumlar"
        hidesBottomBarWhenPushed = true
    }

    required init?(coder: NSCoder) { fatalError("not used") }

    override func viewDidLoad() {
        super.viewDidLoad()
        tableView.backgroundColor = StudioTheme.groupedBackground
        refreshControl = UIRefreshControl()
        refreshControl?.addAction(UIAction { [weak self] _ in Task { await self?.load() } }, for: .valueChanged)
        Task { await load() }
    }

    func load() async {
        defer { refreshControl?.endRefreshing() }
        guard let backend = app.backend else { return }
        do {
            sessions = try await backend.sessions()
            tableView.reloadData()
        } catch {
            presentError(ClientErrors.describe(error))
        }
    }

    override func tableView(_ tableView: UITableView, numberOfRowsInSection section: Int) -> Int { sessions.count }

    override func tableView(_ tableView: UITableView, titleForFooterInSection section: Int) -> String? {
        "Tanımadığın bir cihaz görürsen sola kaydırıp kapat ve parolanı değiştir."
    }

    override func tableView(_ tableView: UITableView, cellForRowAt indexPath: IndexPath) -> UITableViewCell {
        let session = sessions[indexPath.row]
        let cell = UITableViewCell(style: .subtitle, reuseIdentifier: nil)
        var content = UIListContentConfiguration.subtitleCell()
        content.text = session.current ? "\(session.deviceName) · bu telefon" : session.deviceName
        content.secondaryText = "\(session.platform.label) · son kullanım \(ClientFormat.relative(session.lastSeenAt))"
        content.secondaryTextProperties.color = StudioTheme.textSecondary
        content.image = UIImage(systemName: session.platform == .macos ? "laptopcomputer" : (session.platform == .web ? "globe" : "iphone"))
        content.imageProperties.tintColor = StudioTheme.textSecondary
        cell.contentConfiguration = content
        cell.selectionStyle = .none
        cell.backgroundColor = StudioTheme.elevated
        return cell
    }

    override func tableView(_ tableView: UITableView, trailingSwipeActionsConfigurationForRowAt indexPath: IndexPath) -> UISwipeActionsConfiguration? {
        let session = sessions[indexPath.row]
        guard !session.current else { return nil }
        let end = UIContextualAction(style: .destructive, title: "Kapat") { [weak self] _, _, done in
            guard let self, let backend = self.app.backend else { return done(false) }
            Task {
                do {
                    try await backend.endSession(session.id)
                    self.sessions.removeAll { $0.id == session.id }
                    self.tableView.reloadData()
                    done(true)
                } catch {
                    self.presentError(ClientErrors.describe(error))
                    done(false)
                }
            }
        }
        return UISwipeActionsConfiguration(actions: [end])
    }
}
