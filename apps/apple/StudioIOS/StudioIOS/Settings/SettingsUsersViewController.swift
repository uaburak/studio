import StudioKit
import UIKit

/// Ayarlar → Kullanıcılar ve roller (the owner, while the phone works with the Mac): the one
/// place where accounts are made and given their brands and role (2026-12-14; a brand page only
/// shows who works on it, an Admin manages no accounts). Under the accounts the two fixed roles'
/// permissions: a switch per plain permission, saved at once (Süper admin may do everything). Every account with its sign-in name,
/// role, brands and state, narrowed to a brand or a role; "Hesap oluştur" opens an Admin or
/// customer account with a username and a password (active at once) or by an e-mail invite, for
/// the brand picked (more brands are ticked on the account's page, which opens right after).
/// Accounts belong to the Mac (Mac-first), so the row is not offered in the cloud; `owner`
/// accounts are changed on the Mac itself (the API refuses them from a phone).
final class SettingsUsersViewController: SettingsTableViewController {
    static let title = "Kullanıcılar ve roller"

    private(set) var users: [AccountUser] = []
    private(set) var roles: [Role] = []
    private(set) var loadError: String?
    private(set) var hasLoaded = false
    /// The list's brand filter (nil: every brand); a new account gets it (else the current brand).
    private(set) var brandFilter: EntityID?
    private(set) var roleFilter: UserRole?

    init(app: IOSAppModel, brandId: EntityID? = nil) {
        super.init(app: app, title: Self.title)
        brandFilter = brandId
    }

    required init?(coder: NSCoder) { fatalError("not used") }

    /// The brand a new account gets: the filter's, else the current one, else the first.
    var newAccountBrandId: EntityID? { brandFilter ?? app.currentBrandId ?? app.brands.first?.id }

    var shownUsers: [AccountUser] { UserAccess.filter(users, brandId: brandFilter, role: roleFilter) }

    override func refresh() async {
        guard let service = app.usersService else { return }
        if let rolesService = app.rolesService, let list = try? await rolesService.roles() { roles = list }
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
        let brandName = app.brands.first { $0.id == newAccountBrandId }?.name ?? "—"
        let hasBrand = newAccountBrandId != nil
        var sections = [SettingsSection(
            "Yeni hesap",
            footer: "Hesap \(brandName) markasıyla açılır; başka markaları hesabın sayfasından eklersin. Kullanıcı adıyla açılan hesap hemen etkin olur (parola en az \(AccountRules.passwordMin) karakter); e-posta davetinde kişi kodla kendi şifresini belirler.",
            rows: [
                .menu("Hesap oluştur", value: "Seç", icon: "person.badge.plus", enabled: hasBrand, createMenu()),
            ])]
        let brandOptions: [(EntityID?, String)] = [(nil, "Tüm markalar")] + app.brands.map { (Optional($0.id), $0.name) }
        let roleOptions: [(UserRole?, String)] = [(nil, "Tüm roller"), (.member, UserRole.member.label), (.client, UserRole.client.label), (.owner, UserRole.owner.label)]
        sections.append(SettingsSection("Süzgeç", rows: [
            .menu("Marka", value: app.brands.first { $0.id == brandFilter }?.name ?? "Tüm markalar", icon: "building.2",
                  Self.choiceMenu(brandOptions, selected: brandFilter) { [weak self] id in
                      self?.brandFilter = id
                      self?.rebuild()
                  }),
            .menu("Rol", value: roleFilter?.label ?? "Tüm roller", icon: "person.badge.key",
                  Self.choiceMenu(roleOptions, selected: roleFilter) { [weak self] role in
                      self?.roleFilter = role
                      self?.rebuild()
                  }),
        ]))
        if let loadError {
            sections.append(SettingsSection(footer: loadError, rows: []))
        } else if !hasLoaded {
            sections.append(SettingsSection(footer: "Hesaplar okunuyor…", rows: []))
        }
        let shown = shownUsers
        if hasLoaded, loadError == nil, shown.isEmpty {
            sections.append(SettingsSection(footer: users.isEmpty ? "Henüz hesap yok." : "Bu süzgece uyan hesap yok.", rows: []))
        }
        if !shown.isEmpty {
            sections.append(SettingsSection("Hesaplar · \(shown.count)", rows: shown.map(row)))
        }
        sections += permissionSections()
        return sections
    }

    // MARK: Roles

    /// Admin's and Müşteri's permissions, a switch per row the role has ("—" rows are left out).
    func permissionSections() -> [SettingsSection] {
        RoleKind.allCases.compactMap { kind in
            guard let role = roles.first(where: { $0.kind == kind }) else { return nil }
            let rows: [SettingsRow] = SimplePermission.all.compactMap { permission in
                guard let on = Permissions.allowed(role.permissions, kind: kind, permission) else { return nil }
                var row = SettingsRow.toggle(permission.label, detail: permission.detail, isOn: on) { [weak self] next in
                    self?.setPermission(kind, permission, on: next)
                }
                row.id = "\(kind.rawValue).\(permission.id)"
                return row
            }
            return SettingsSection(
                "\(kind.accountRole.label) yetkileri",
                footer: kind == .member
                    ? "Süper admin her şeyi yapar. Değişiklik hemen kaydedilir; o roldeki herkes bir sonraki adımda buna göre çalışır."
                    : nil,
                rows: rows)
        }
    }

    /// Saves one switch at once (shown right away; the old set comes back on an error).
    func setPermission(_ kind: RoleKind, _ permission: SimplePermission, on: Bool) {
        guard let service = app.rolesService, let index = roles.firstIndex(where: { $0.kind == kind }) else { return }
        let old = roles[index]
        let permissions = Permissions.set(old.permissions, kind: kind, permission, on: on)
        roles[index].permissions = permissions
        rebuild()
        Task { [weak self] in
            do {
                let saved = try await service.updateRole(id: old.id, permissions: permissions)
                guard let self, let i = self.roles.firstIndex(where: { $0.id == saved.id }) else { return }
                self.roles[i] = saved
                self.rebuild()
            } catch {
                guard let self, let i = self.roles.firstIndex(where: { $0.id == old.id }) else { return }
                self.roles[i] = old
                self.rebuild()
                self.presentError(IOSSettingsStore.describe(error))
            }
        }
    }

    /// "Admin · MTM Agro, Partner Agro" (a super admin: every brand).
    func brandLine(_ user: AccountUser) -> String {
        if user.role == .owner { return "Tüm markalar" }
        let names = user.brandIds.compactMap { id in app.brands.first { $0.id == id }?.name }
        return names.isEmpty ? "Markası yok" : names.joined(separator: ", ")
    }

    private func row(_ user: AccountUser) -> SettingsRow {
        let detail = [user.accountLine, "\(user.role.label) · \(brandLine(user))"].filter { !$0.isEmpty }.joined(separator: "\n")
        let state = Self.statusLabel(user.status)
        var row = SettingsRow.navigate(user.name, detail: detail, value: state, icon: user.role == .owner ? "crown" : "person.crop.circle") { [weak self] in
            guard let self else { return }
            self.push(SettingsUserDetailViewController(app: self.app, user: user) { [weak self] in await self?.refresh() })
        }
        row.id = user.id
        return row
    }

    private func createMenu() -> UIMenu {
        let roles: [UserRole] = [.member, .client]
        return UIMenu(children: roles.map { role in
            UIMenu(title: role == .member ? "Admin hesabı" : "Müşteri hesabı", image: UIImage(systemName: role == .member ? "person.badge.key" : "person"), children: [
                UIAction(title: "Kullanıcı adı ve parolayla", image: UIImage(systemName: "key")) { [weak self] _ in self?.askNewAccount(role: role) },
                UIAction(title: "E-posta davetiyle", image: UIImage(systemName: "envelope")) { [weak self] _ in self?.askInvitedAccount(role: role) },
            ])
        })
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
        guard app.usersService != nil, let brandId = newAccountBrandId else { return }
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
            self.create(UserCreate(
                name: name.trimmingCharacters(in: .whitespacesAndNewlines),
                username: username.trimmingCharacters(in: .whitespacesAndNewlines),
                password: password, role: role, brandIds: [brandId]))
        }
        alert.addAction(create)
        alert.preferredAction = create
        present(alert, animated: true)
    }

    func askInvitedAccount(role: UserRole) {
        guard app.usersService != nil, let brandId = newAccountBrandId else { return }
        let alert = UIAlertController(
            title: role == .member ? "Admin daveti" : "Müşteri daveti",
            message: "Marka: \(app.brands.first { $0.id == brandId }?.name ?? "—"). Tek kullanımlık kod yalnızca bir kez gösterilir.", preferredStyle: .alert)
        alert.addTextField { field in
            field.placeholder = "Ad"
            field.autocapitalizationType = .words
            field.textContentType = .name
        }
        alert.addTextField { field in
            field.placeholder = "E-posta"
            field.autocapitalizationType = .none
            field.autocorrectionType = .no
            field.keyboardType = .emailAddress
            field.textContentType = .emailAddress
        }
        alert.addAction(UIAlertAction(title: "Vazgeç", style: .cancel))
        let create = UIAlertAction(title: "Davet et", style: .default) { [weak self, weak alert] _ in
            guard let self else { return }
            let fields = alert?.textFields ?? []
            let name = fields.first?.text ?? ""
            let email = fields.last?.text ?? ""
            if let problem = UserCreate.problem(name: name, email: email, role: role, brandIds: [brandId]) {
                self.presentError(problem)
                return
            }
            self.create(UserCreate(name: name.trimmingCharacters(in: .whitespacesAndNewlines), email: email, role: role, brandIds: [brandId]))
        }
        alert.addAction(create)
        alert.preferredAction = create
        present(alert, animated: true)
    }

    /// Creates the account, shows its invite (when it has one), then opens its page.
    func create(_ input: UserCreate) {
        guard let service = app.usersService else { return }
        run(input.password == nil ? nil : "Hesap açıldı: \(input.username ?? input.name)") { [weak self] in
            let created = try await service.createUser(input)
            guard let self else { return }
            await self.refresh()
            if let invite = created.invite {
                self.presentSheet(InviteSheetViewController(name: created.user.name, roleLabel: created.user.role.label, invite: invite), detents: [.large()])
            }
            self.push(SettingsUserDetailViewController(app: self.app, user: created.user) { [weak self] in await self?.refresh() })
        }
    }
}

/// One account in Kullanıcılar ve Yetkiler: its role, the brands it works on (a customer may have
/// several; never none), its sign-in (username, password, a new invite), turning it off and
/// deleting it. A super admin's account is shown but changed on the Mac itself.
final class SettingsUserDetailViewController: SettingsTableViewController {
    private(set) var user: AccountUser
    private let onChange: @MainActor () async -> Void

    init(app: IOSAppModel, user: AccountUser, onChange: @escaping @MainActor () async -> Void) {
        self.user = user
        self.onChange = onChange
        super.init(app: app, title: user.name)
    }

    required init?(coder: NSCoder) { fatalError("not used") }

    override func refresh() async {
        guard let service = app.usersService else { return }
        if let fresh = try? await service.users().first(where: { $0.id == user.id }) { user = fresh }
        rebuild()
    }

    override func buildSections() -> [SettingsSection] {
        let state = SettingsUsersViewController.statusLabel(user.status)
        var sections = [SettingsSection(footer: [user.accountLine, state].filter { !$0.isEmpty }.joined(separator: " · "), rows: [])]
        guard user.role != .owner else {
            sections.append(SettingsSection("Rol", footer: "Süper admin her markayı görür. Sahip hesapları Mac'in kendisinden değiştirilir.", rows: [
                .info("Rol", value: UserRole.owner.label, icon: "crown"),
            ]))
            return sections
        }
        let roles: [(UserRole, String)] = [(.member, UserRole.member.label), (.client, UserRole.client.label)]
        sections.append(SettingsSection(
            "Rol",
            footer: user.role == .client
                ? "Müşteri yalnızca müşteri panelini görür; birden çok markası varsa aralarında geçer."
                : "Admin seçili markalarda içerik üretir ve yönetir; hesap açamaz.",
            rows: [
                .menu("Rol", value: user.role.label, icon: "person.badge.key", Self.choiceMenu(roles, selected: user.role) { [weak self] role in
                    self?.save(role: role, brandIds: self?.user.brandIds ?? [])
                }),
            ]))
        sections.append(SettingsSection(
            user.role == .client ? "Müşterisi olduğu markalar" : "Yönettiği markalar",
            footer: user.role == .client ? "Müşteri hesabı en az bir markaya bağlı olmalı." : nil,
            rows: app.brands.map { brand in
                .toggle(brand.name, icon: "building.2", isOn: user.brandIds.contains(brand.id)) { [weak self] on in
                    guard let self else { return }
                    self.save(role: self.user.role, brandIds: UserAccess.toggled(self.user.brandIds, brand.id, on: on))
                }
            }))
        let disabled = user.status == .disabled
        var signIn: [SettingsRow] = [
            .action(user.username == nil ? "Kullanıcı adı ver…" : "Kullanıcı adını değiştir…", icon: "at") { [weak self] in self?.askUsername() },
            .action("Parola belirle…", detail: "Açık oturumları kapanır", icon: "key") { [weak self] in self?.askPassword() },
        ]
        if user.email != nil, !disabled {
            signIn.append(.action("Yeni davet kodu", detail: "Şifre sıfırlama da sayılır; önceki kodlar çalışmaz", icon: "envelope.arrow.triangle.branch") { [weak self] in self?.reinvite() })
        }
        sections.append(SettingsSection("Giriş", rows: signIn))
        sections.append(SettingsSection(
            footer: "Silinen hesabın oturumları ve marka bağlantıları kalıcı olarak gider; ürettiği içerik markada kalır.",
            rows: [
                .toggle("Hesap etkin", icon: "person.crop.circle.badge.checkmark", isOn: !disabled) { [weak self] on in self?.setDisabled(!on) },
                .action("Hesabı sil…", icon: "trash", destructive: true) { [weak self] in self?.askDelete() },
            ]))
        return sections
    }

    // MARK: Actions

    /// Sends the new role / brands (a customer never without a brand); the screen shows the answer.
    func save(role: UserRole, brandIds: [EntityID]) {
        guard let service = app.usersService else { return }
        if let problem = UserAccess.brandsProblem(role: role, brandIds: brandIds) {
            presentError(problem)
            rebuild()
            return
        }
        guard let update = UserAccess.update(from: user, role: role, brandIds: brandIds) else { return }
        run("Yetkiler kaydedildi") { [weak self] in
            guard let self else { return }
            do {
                self.user = try await service.updateUser(id: self.user.id, update)
            } catch {
                self.rebuild()
                throw error
            }
            self.rebuild()
            await self.onChange()
        }
    }

    func askUsername() {
        guard let service = app.usersService else { return }
        enterText(title: "Kullanıcı adı", message: "\(user.name) bundan sonra bununla giriş yapar. Büyük-küçük harf fark etmez.",
                  placeholder: "ör. Burak1", text: user.username, secure: false, keyboard: .asciiCapable) { [weak self] text in
            guard let self else { return }
            if let problem = AccountRules.usernameProblem(text) { throw StudioAPIError.invalidConfiguration(problem) }
            self.user = try await service.updateUser(id: self.user.id, UserUpdate(username: text.trimmingCharacters(in: .whitespacesAndNewlines)))
            self.rebuild()
            await self.onChange()
        }
    }

    func askPassword() {
        guard let service = app.usersService else { return }
        enterText(title: "Parola belirle", message: "\(user.name) bundan sonra bu parolayla girer; açık oturumları kapanır.",
                  placeholder: "En az \(AccountRules.passwordMin) karakter", secure: true) { [weak self] text in
            guard let self else { return }
            if let problem = AccountRules.passwordProblem(text) { throw StudioAPIError.invalidConfiguration(problem) }
            self.user = try await service.setUserPassword(id: self.user.id, password: text)
            self.rebuild()
            await self.onChange()
        }
    }

    func reinvite() {
        guard let service = app.usersService else { return }
        run { [weak self] in
            guard let self else { return }
            let issued = try await service.inviteUser(id: self.user.id)
            self.user = issued.user
            self.rebuild()
            self.presentSheet(InviteSheetViewController(name: issued.user.name, roleLabel: issued.user.role.label, invite: issued.invite), detents: [.large()])
            await self.onChange()
        }
    }

    func setDisabled(_ disabled: Bool) {
        guard let service = app.usersService else { return }
        run(disabled ? "\(user.name) devre dışı" : "\(user.name) etkin") { [weak self] in
            guard let self else { return }
            do {
                self.user = try await service.updateUser(id: self.user.id, UserUpdate(disabled: disabled))
            } catch {
                self.rebuild()
                throw error
            }
            self.rebuild()
            await self.onChange()
        }
    }

    func askDelete() {
        guard let service = app.usersService else { return }
        confirm("\(user.name) silinsin mi?", message: "Hesap kalıcı olarak silinir ve geri alınamaz.", action: "Sil") { [weak self] in
            guard let self else { return }
            self.run("\(self.user.name) silindi") {
                try await service.deleteUser(id: self.user.id)
                await self.onChange()
                self.navigationController?.popViewController(animated: true)
            }
        }
    }
}
