import StudioKit
import UIKit

/// Ayarlar → Kullanıcılar (the owner, while the phone works with the Mac): every account with its
/// sign-in name, role and state; "Hesap oluştur" opens an Admin or customer account with a
/// username and a password (active at once, no invite) for the picked brand; each account's menu
/// gives or changes its username, sets a new password (its sessions end) and turns it off or on.
/// Accounts belong to the Mac (Mac-first), so the row is not offered in the cloud; `owner`
/// accounts are changed on the Mac itself (the API refuses them from a phone).
final class SettingsUsersViewController: SettingsTableViewController {
    private(set) var users: [AccountUser] = []
    private(set) var loadError: String?
    private(set) var hasLoaded = false
    /// The brand new accounts get (the current brand at first).
    private(set) var brandId: EntityID?

    init(app: IOSAppModel) {
        super.init(app: app, title: "Kullanıcılar")
        brandId = app.currentBrandId ?? app.brands.first?.id
    }

    required init?(coder: NSCoder) { fatalError("not used") }

    override func refresh() async {
        guard let service = app.usersService else { return }
        do {
            users = try await service.users()
            loadError = nil
        } catch {
            loadError = IOSSettingsStore.describe(error)
        }
        hasLoaded = true
        rebuild()
    }

    override func buildSections() -> [SettingsSection] {
        guard app.usersService != nil else {
            return [SettingsSection(footer: BrandAccessModel.macOnly, rows: [])]
        }
        let brandName = app.brands.first { $0.id == brandId }?.name ?? "Marka seç"
        var sections = [SettingsSection(
            "Yeni hesap",
            footer: "Hesap hemen açılır; davet ya da e-posta gerekmez. Kullanıcı adı ve parolayı bilen herkes giriş yapabilir. Parola en az \(AccountRules.passwordMin) karakter.",
            rows: [
                .menu("Marka", value: brandName, icon: "building.2", Self.choiceMenu(app.brands.map { ($0.id, $0.name) }, selected: brandId) { [weak self] id in
                    self?.brandId = id
                    self?.rebuild()
                }),
                .action("Admin hesabı oluştur", icon: "person.badge.key", enabled: brandId != nil) { [weak self] in self?.askNewAccount(role: .member) },
                .action("Müşteri hesabı oluştur", icon: "person.badge.plus", enabled: brandId != nil) { [weak self] in self?.askNewAccount(role: .client) },
            ])]
        if let loadError {
            sections.append(SettingsSection(footer: loadError, rows: []))
        } else if !hasLoaded {
            sections.append(SettingsSection(footer: "Hesaplar okunuyor…", rows: []))
        }
        if !users.isEmpty {
            sections.append(SettingsSection("Hesaplar", rows: users.map(row)))
        }
        return sections
    }

    private func row(_ user: AccountUser) -> SettingsRow {
        let detail = [user.accountLine, user.role.label].filter { !$0.isEmpty }.joined(separator: " · ")
        let state = Self.statusLabel(user.status)
        // `owner` accounts are the Mac's alone.
        guard user.role != .owner else { return .info(user.name, detail: detail, value: state, icon: "crown") }
        var row = SettingsRow.menu(user.name, detail: detail, value: state, icon: "person.crop.circle", menu(for: user))
        row.id = user.id
        return row
    }

    private func menu(for user: AccountUser) -> UIMenu {
        let disabled = user.status == .disabled
        return UIMenu(title: user.signInName, children: [
            UIAction(title: user.username == nil ? "Kullanıcı adı ver…" : "Kullanıcı adını değiştir…", image: UIImage(systemName: "at")) { [weak self] _ in
                self?.askUsername(for: user)
            },
            UIAction(title: "Parola belirle…", subtitle: "Açık oturumları kapanır", image: UIImage(systemName: "key")) { [weak self] _ in
                self?.askPassword(for: user)
            },
            UIAction(title: disabled ? "Etkinleştir" : "Devre dışı bırak", image: UIImage(systemName: disabled ? "person.crop.circle.badge.checkmark" : "person.crop.circle.badge.xmark"),
                     attributes: disabled ? [] : .destructive) { [weak self] _ in
                self?.setDisabled(user, !disabled)
            },
        ])
    }

    static func statusLabel(_ status: UserStatus) -> String {
        switch status {
        case .invited: "Davet bekliyor"
        case .active: "Etkin"
        case .disabled: "Devre dışı"
        case .unknown: "—"
        }
    }

    // MARK: Actions

    func askNewAccount(role: UserRole) {
        guard let service = app.usersService, let brandId else { return }
        let alert = UIAlertController(
            title: role == .member ? "Admin hesabı" : "Müşteri hesabı",
            message: "Marka: \(app.brands.first { $0.id == brandId }?.name ?? "—")", preferredStyle: .alert)
        alert.addTextField { field in
            field.placeholder = "Ad"
            field.autocapitalizationType = .words
            field.textContentType = .name
        }
        alert.addTextField { field in
            field.placeholder = "Kullanıcı adı (ör. Burak1)"
            field.autocapitalizationType = .none
            field.autocorrectionType = .no
            field.spellCheckingType = .no
            field.keyboardType = .asciiCapable
            field.textContentType = .username
        }
        alert.addTextField { field in
            field.placeholder = "Parola"
            field.isSecureTextEntry = true
            field.textContentType = .newPassword
        }
        alert.addAction(UIAlertAction(title: "Vazgeç", style: .cancel))
        let create = UIAlertAction(title: "Oluştur", style: .default) { [weak self, weak alert] _ in
            guard let self else { return }
            let fields = alert?.textFields ?? []
            let name = fields.first?.text ?? ""
            let username = fields.count > 1 ? fields[1].text ?? "" : ""
            let password = fields.last?.text ?? ""
            if let problem = UserCreate.problem(name: name, username: username, password: password, role: role, brandIds: [brandId]) {
                self.presentError(problem)
                return
            }
            self.run("Hesap açıldı: \(username.trimmingCharacters(in: .whitespacesAndNewlines))") {
                _ = try await service.createUser(UserCreate(
                    name: name.trimmingCharacters(in: .whitespacesAndNewlines),
                    username: username.trimmingCharacters(in: .whitespacesAndNewlines),
                    password: password, role: role, brandIds: [brandId]))
                await self.refresh()
            }
        }
        alert.addAction(create)
        alert.preferredAction = create
        present(alert, animated: true)
    }

    func askUsername(for user: AccountUser) {
        guard let service = app.usersService else { return }
        enterText(title: "Kullanıcı adı", message: "\(user.name) bundan sonra bununla giriş yapar. Büyük-küçük harf fark etmez.",
                  placeholder: "ör. Burak1", text: user.username, secure: false, keyboard: .asciiCapable) { [weak self] text in
            if let problem = AccountRules.usernameProblem(text) { throw StudioAPIError.invalidConfiguration(problem) }
            _ = try await service.updateUser(id: user.id, UserUpdate(username: text.trimmingCharacters(in: .whitespacesAndNewlines)))
            await self?.refresh()
        }
    }

    func askPassword(for user: AccountUser) {
        guard let service = app.usersService else { return }
        enterText(title: "Parola belirle", message: "\(user.name) bundan sonra bu parolayla girer; açık oturumları kapanır.",
                  placeholder: "En az \(AccountRules.passwordMin) karakter", secure: true) { [weak self] text in
            if let problem = AccountRules.passwordProblem(text) { throw StudioAPIError.invalidConfiguration(problem) }
            _ = try await service.setUserPassword(id: user.id, password: text)
            await self?.refresh()
        }
    }

    func setDisabled(_ user: AccountUser, _ disabled: Bool) {
        guard let service = app.usersService else { return }
        run(disabled ? "\(user.name) devre dışı" : "\(user.name) etkin") { [weak self] in
            _ = try await service.updateUser(id: user.id, UserUpdate(disabled: disabled))
            await self?.refresh()
        }
    }
}
