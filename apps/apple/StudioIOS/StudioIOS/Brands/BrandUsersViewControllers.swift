import CoreImage.CIFilterBuiltins
import Observation
import StudioKit
import UIKit

/// A brand's people and its AI cap (marka → "Kullanıcılar", Genel → "Yapay zekâ harcaması"):
/// the owner adds Admins and customers, changes roles, sets the monthly cap; an Admin of the
/// brand adds, re-invites and removes customers and sees the cap. A sensitive step that needs the
/// password again (`403 reauth_required`) asks for it through the app's session hooks.
@MainActor
@Observable
final class BrandAccessModel {
    let brandId: EntityID
    @ObservationIgnored let service: any BrandUsersService
    let surface: RoleSurface

    private(set) var users: [BrandUser] = []
    private(set) var hasLoaded = false
    private(set) var isLoading = false
    private(set) var error: String?
    private(set) var spend: BrandAiSpend?
    private(set) var spendError: String?

    init(brandId: EntityID, service: any BrandUsersService, surface: RoleSurface) {
        self.brandId = brandId
        self.service = service
        self.surface = surface
    }

    func load() async {
        guard !isLoading else { return }
        isLoading = true
        defer {
            isLoading = false
            hasLoaded = true
        }
        if surface.canManageBrandUsers {
            do {
                users = try await service.brandUsers(brandId: brandId)
                error = nil
            } catch {
                self.error = IOSAppModel.describe(error)
            }
        }
        if surface.canReadBrandSpend { await loadSpend() }
    }

    func loadSpend() async {
        do {
            spend = try await service.brandAiSpend(brandId: brandId)
            spendError = nil
        } catch {
            spendError = IOSAppModel.describe(error)
        }
    }

    /// "Ekle": the account and its single-use invite (shown once).
    func add(name: String, email: String, role: BrandUserRole) async throws -> BrandUserWithInvite {
        if let problem = BrandUserCreate.problem(name: name, email: email) { throw StudioAPIError.invalidConfiguration(problem) }
        guard surface.addableBrandUserRoles.contains(role) else {
            throw StudioAPIError.invalidConfiguration("Bu rolü yalnızca süper admin ekleyebilir.")
        }
        let created = try await service.addBrandUser(brandId: brandId, BrandUserCreate(
            name: name.trimmingCharacters(in: .whitespacesAndNewlines), email: email.trimmingCharacters(in: .whitespacesAndNewlines).lowercased(), role: role))
        users.removeAll { $0.id == created.user.id }
        users.append(created.user)
        return created
    }

    /// "Rol değiştir" (the owner only).
    func changeRole(_ user: BrandUser, to role: BrandUserRole) async throws {
        guard surface.canChangeBrandUserRole else { throw StudioAPIError.invalidConfiguration("Rolü yalnızca süper admin değiştirebilir.") }
        let updated = try await service.changeBrandUserRole(brandId: brandId, userId: user.id, role: role)
        if let index = users.firstIndex(where: { $0.id == updated.id }) { users[index] = updated }
    }

    /// "Yeniden davet et" (a password reset): a new single-use invite.
    func reinvite(_ user: BrandUser) async throws -> BrandUserWithInvite {
        let issued = try await service.reinviteBrandUser(brandId: brandId, userId: user.id)
        if let index = users.firstIndex(where: { $0.id == issued.user.id }) { users[index] = issued.user }
        return issued
    }

    /// "Markadan çıkar" (asked first).
    func remove(_ user: BrandUser) async throws {
        try await service.removeBrandUser(brandId: brandId, userId: user.id)
        users.removeAll { $0.id == user.id }
    }

    /// The monthly cap typed by the owner ("" removes it).
    func setCap(_ text: String) async throws {
        guard surface.canSetBrandCap else { throw StudioAPIError.invalidConfiguration("Tavanı yalnızca süper admin değiştirebilir.") }
        switch BrandAiSpend.parseCap(text) {
        case .failure(let problem): throw StudioAPIError.invalidConfiguration(problem.message)
        case .success(let value): spend = try await service.setBrandAiCap(brandId: brandId, monthlyUsd: value)
        }
    }
}

extension BrandProfileViewController {
    // MARK: - Kullanıcılar

    func buildUsers() {
        guard let access = accessModel else {
            addBlock([BrandUI.footnote("Kullanıcılar bulut hesabıyla yönetilir.", color: IOSTheme.textTertiary)])
            return
        }
        if !access.hasLoaded, !access.isLoading { Task { await access.load() } }
        let roles = access.surface.addableBrandUserRoles
        let add: UIView? = roles.isEmpty ? nil : BrandUI.menuPill("Ekle", menu: UIMenu(children: roles.map { role in
            UIAction(title: role.label, image: UIImage(systemName: role == .member ? "person.badge.key" : "person")) { [weak self] _ in
                self?.askNewUser(role: role)
            }
        }))
        let detail = access.surface.isOwner
            ? "Admin bu markada senin yaptığın her şeyi yapar; müşteri yalnızca gönderdiğin postları görür, onaylar ve not bırakır."
            : "Admin olarak bu markaya yalnızca müşteri ekleyebilir, yeniden davet edebilir ve çıkarabilirsin."
        addBlock([BrandUI.header(access.users.isEmpty ? "Kullanıcılar" : "Kullanıcılar · \(access.users.count)", detail: detail, action: add)], top: 16, bottom: 14)
        if let error = access.error, access.users.isEmpty {
            addBlock([BrandUI.footnote(error, color: .systemRed)], top: 0)
            return
        }
        if access.users.isEmpty {
            addBlock([BrandUI.footnote(access.hasLoaded ? "Bu markada henüz kullanıcı yok. “Ekle” ile davet oluştur; kodu kişiye sen iletirsin (e-posta gitmez)." : "Yükleniyor…", color: IOSTheme.textTertiary)], top: 0)
            return
        }
        addHairline()
        addRows(access.users.map { user in
            let row = BrandRowView(title: user.name, detail: "\(user.email) · \(user.roleLabel) · \(user.statusLabel)",
                                   value: nil, leading: nil, menu: userMenu(user, access: access))
            row.accessibilityLabel = "\(user.name), \(user.roleLabel), \(user.statusLabel)"
            return row
        })
    }

    /// A user's actions: re-invite, the role (the owner), remove.
    func userMenu(_ user: BrandUser, access: BrandAccessModel) -> UIMenu? {
        guard access.surface.canManage(user) else { return nil }
        var actions: [UIMenuElement] = [
            UIAction(title: "Yeniden davet et", subtitle: "Şifreyi sıfırlar; yeni kod 72 saat geçerli", image: UIImage(systemName: "envelope.arrow.triangle.branch")) { [weak self] _ in
                guard let self else { return }
                Task {
                    do {
                        let issued = try await access.reinvite(user)
                        self.presentInvite(issued)
                    } catch {
                        self.presentError(IOSAppModel.describe(error))
                    }
                }
            },
        ]
        if access.surface.canChangeBrandUserRole {
            let roles: [UIMenuElement] = [BrandUserRole.member, .client].map { role in
                UIAction(title: role.label, state: user.role.rawValue == role.rawValue ? .on : .off) { [weak self] _ in
                    guard let self, user.role.rawValue != role.rawValue else { return }
                    Task {
                        do {
                            try await access.changeRole(user, to: role)
                            Toast.show("\(user.name): \(role.label)", in: self.view)
                        } catch {
                            self.presentError(IOSAppModel.describe(error))
                        }
                    }
                }
            }
            actions.append(UIMenu(title: "Rol", image: UIImage(systemName: "person.badge.key"), children: roles))
        }
        let remove = UIAction(title: "Markadan çıkar…", image: UIImage(systemName: "person.badge.minus"), attributes: .destructive) { [weak self] _ in
            self?.confirm("\(user.name) markadan çıkarılsın mı?", message: "Bu markayı artık göremez. Başka markası yoksa hesabı devre dışı kalır.", action: "Çıkar") {
                guard let self else { return }
                Task {
                    do {
                        try await access.remove(user)
                        Haptics.success()
                        Toast.show("\(user.name) çıkarıldı", in: self.view)
                    } catch {
                        self.presentError(IOSAppModel.describe(error))
                    }
                }
            }
        }
        return UIMenu(title: user.email, children: [UIMenu(options: .displayInline, children: actions), UIMenu(options: .displayInline, children: [remove])])
    }

    /// Name and e-mail for a new account of `role`.
    func askNewUser(role: BrandUserRole) {
        guard let access = accessModel else { return }
        let alert = UIAlertController(title: "\(role.label) ekle", message: "Davet kodu oluşur; kişiye sen iletirsin.", preferredStyle: .alert)
        alert.addTextField { field in
            field.placeholder = "Ad"
            field.autocapitalizationType = .words
            field.textContentType = .name
        }
        alert.addTextField { field in
            field.placeholder = "E-posta"
            field.keyboardType = .emailAddress
            field.autocapitalizationType = .none
            field.textContentType = .emailAddress
        }
        alert.addAction(UIAlertAction(title: "Vazgeç", style: .cancel))
        let create = UIAlertAction(title: "Davet oluştur", style: .default) { [weak self, weak alert] _ in
            guard let self else { return }
            let name = alert?.textFields?.first?.text ?? ""
            let email = alert?.textFields?.last?.text ?? ""
            Task {
                do {
                    let created = try await access.add(name: name, email: email, role: role)
                    Haptics.success()
                    self.presentInvite(created)
                } catch {
                    self.presentError(IOSAppModel.describe(error))
                }
            }
        }
        alert.addAction(create)
        alert.preferredAction = create
        present(alert, animated: true)
    }

    func presentInvite(_ issued: BrandUserWithInvite) {
        presentSheet(InviteSheetViewController(user: issued.user, invite: issued.invite), detents: [.large()])
    }

    // MARK: - Yapay zekâ harcaması (Genel)

    /// The brand's spend this month and its cap: the owner sets it, an Admin sees it.
    func spendRow() -> UIView? {
        guard let access = accessModel, access.surface.canReadBrandSpend else { return nil }
        let spend = access.spend
        let value = spend.map { $0.monthlyCapUsd.map { BrandAiSpend.usd($0) } ?? "Tavan yok" } ?? (access.spendError == nil ? "…" : "—")
        var detail = spend?.summary ?? access.spendError ?? "Bu ayın harcaması yükleniyor."
        if let line = spend?.stateLine { detail += "\n\(line)" }
        let canSet = access.surface.canSetBrandCap
        let row = BrandRowView(
            title: "Yapay zekâ harcaması", detail: detail + (canSet ? "" : "\nTavanı süper admin belirler."), value: value, chevron: canSet,
            onTap: canSet ? { [weak self] in self?.askCap() } : nil)
        if spend?.exhausted == true || spend?.warning == true { row.valueLabel.textColor = IOSTheme.accent }
        return row
    }

    func askCap() {
        guard let access = accessModel else { return }
        let current = access.spend?.monthlyCapUsd.map { String(format: "%.2f", $0) } ?? ""
        prompt("Aylık harcama tavanı", message: "Dolar cinsinden. Boş bırakırsan tavan kalkar. Tavan dolunca markanın yeni ücretli üretimleri durur.",
               text: current, placeholder: "ör. 50", action: "Kaydet", keyboard: .decimalPad) { [weak self] text in
            Task {
                do {
                    try await access.setCap(text)
                    Haptics.success()
                    Toast.show("Tavan kaydedildi", in: self?.view)
                } catch {
                    self?.presentError(IOSAppModel.describe(error))
                }
            }
        }
    }
}

/// The invite just issued (shown once): the code to copy, the message to share, a QR code of the
/// link (opened with the phone's camera, it starts the invite in the app).
final class InviteSheetViewController: UIViewController {
    let user: BrandUser
    let invite: InviteIssued

    init(user: BrandUser, invite: InviteIssued) {
        self.user = user
        self.invite = invite
        super.init(nibName: nil, bundle: nil)
        title = "Davet"
    }

    required init?(coder: NSCoder) { fatalError("not used") }

    override func viewDidLoad() {
        super.viewDidLoad()
        view.backgroundColor = IOSTheme.canvas
        navigationItem.rightBarButtonItem = UIBarButtonItem(systemItem: .done, primaryAction: UIAction { [weak self] _ in self?.dismiss(animated: true) })
        let intro = UILabel.studio("\(user.name) (\(user.roleLabel)) için davet hazır. Kod yalnızca şimdi görünür ve 72 saat geçerli; kişiye sen ilet.",
                                   size: 15, color: IOSTheme.textSecondary, lines: 0, style: .subheadline)
        let code = UILabel()
        code.text = invite.token
        code.font = .monospacedSystemFont(ofSize: 15, weight: .medium)
        code.numberOfLines = 0
        code.textAlignment = .center
        code.lineBreakMode = .byCharWrapping
        code.accessibilityLabel = "Davet kodu"
        let codeCard = IOSCardView(padding: 16, spacing: 0, background: IOSTheme.fill)
        codeCard.stack.addArrangedSubview(code)
        let qr = UIImageView(image: Self.qrImage(invite.link.absoluteString))
        qr.contentMode = .scaleAspectFit
        qr.layer.magnificationFilter = .nearest
        qr.translatesAutoresizingMaskIntoConstraints = false
        qr.accessibilityLabel = "Davet bağlantısının karekodu"
        qr.isAccessibilityElement = true
        let copy = UIButton.studioPill(title: "Kodu kopyala", kind: .secondary, image: "doc.on.doc") { [weak self] in
            guard let self else { return }
            UIPasteboard.general.string = self.invite.token
            Haptics.success()
            Toast.show("Kod kopyalandı", in: self.view)
        }
        let share = UIButton.studioPill(title: "Paylaş", kind: .primary, image: "square.and.arrow.up") { [weak self] in
            guard let self else { return }
            FileSharing.share([self.invite.shareText(name: self.user.name)], from: self)
        }
        let buttons = UIStackView.h([copy, share], spacing: 10)
        buttons.distribution = .fillEqually
        let expires = UILabel.studio("Son geçerlilik: \(TurkishFormat.dayAndTime(invite.expiresAt))", size: 13, color: IOSTheme.textTertiary, lines: 0, style: .footnote)
        let stack = UIStackView.v([intro, codeCard, buttons, qr, expires], spacing: 16, alignment: .fill)
        let scroll = UIScrollView()
        scroll.translatesAutoresizingMaskIntoConstraints = false
        view.addSubview(scroll)
        scroll.pin(to: view)
        scroll.addSubview(stack)
        NSLayoutConstraint.activate([
            stack.topAnchor.constraint(equalTo: scroll.contentLayoutGuide.topAnchor, constant: 20),
            stack.bottomAnchor.constraint(equalTo: scroll.contentLayoutGuide.bottomAnchor, constant: -24),
            stack.leadingAnchor.constraint(equalTo: scroll.frameLayoutGuide.leadingAnchor, constant: 20),
            stack.trailingAnchor.constraint(equalTo: scroll.frameLayoutGuide.trailingAnchor, constant: -20),
            qr.heightAnchor.constraint(equalToConstant: 200),
        ])
    }

    /// A sharp QR code of `text` (CoreImage, scaled without smoothing).
    static func qrImage(_ text: String) -> UIImage? {
        let filter = CIFilter.qrCodeGenerator()
        filter.message = Data(text.utf8)
        filter.correctionLevel = "M"
        guard let output = filter.outputImage?.transformed(by: CGAffineTransform(scaleX: 10, y: 10)),
              let cg = CIContext().createCGImage(output, from: output.extent) else { return nil }
        return UIImage(cgImage: cg)
    }
}
