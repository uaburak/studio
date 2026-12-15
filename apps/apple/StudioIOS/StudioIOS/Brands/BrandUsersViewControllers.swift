import CoreImage.CIFilterBuiltins
import Observation
import StudioKit
import UIKit

/// A brand's AI cap (Genel → "Yapay zekâ harcaması"). The brand page has no users tab: since
/// 2026-12-14 accounts, their brands and their role are given only in Ayarlar → Kullanıcılar ve
/// Yetkiler (the owner, while the phone works with the Mac). An Admin manages no accounts; it
/// still sees the brand's monthly cap.
@MainActor
@Observable
final class BrandAccessModel {
    let brandId: EntityID
    @ObservationIgnored let service: any BrandUsersService
    let surface: RoleSurface
    /// The phone works with the Mac (not the cloud): Kullanıcılar ve Yetkiler is open.
    let canCreateAccounts: Bool

    private(set) var users: [BrandUser] = []
    private(set) var hasLoaded = false
    private(set) var isLoading = false
    private(set) var error: String?
    private(set) var spend: BrandAiSpend?
    private(set) var spendError: String?

    init(brandId: EntityID, service: any BrandUsersService, surface: RoleSurface, canCreateAccounts: Bool = false) {
        self.brandId = brandId
        self.service = service
        self.surface = surface
        self.canCreateAccounts = canCreateAccounts
    }

    func load() async {
        guard !isLoading else { return }
        isLoading = true
        defer {
            isLoading = false
            hasLoaded = true
        }
        if surface.canSeeBrandUsers {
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

    static let macOnly = "Hesaplar Mac'e bağlıyken açılır ve değiştirilir."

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
    let name: String
    let roleLabel: String
    let invite: InviteIssued

    init(name: String, roleLabel: String, invite: InviteIssued) {
        self.name = name
        self.roleLabel = roleLabel
        self.invite = invite
        super.init(nibName: nil, bundle: nil)
        title = "Davet"
    }

    required init?(coder: NSCoder) { fatalError("not used") }

    override func viewDidLoad() {
        super.viewDidLoad()
        view.backgroundColor = IOSTheme.canvas
        navigationItem.rightBarButtonItem = UIBarButtonItem(systemItem: .done, primaryAction: UIAction { [weak self] _ in self?.dismiss(animated: true) })
        let intro = UILabel.studio("\(name) (\(roleLabel)) için davet hazır. Kod yalnızca şimdi görünür ve 72 saat geçerli; kişiye sen ilet.",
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
            FileSharing.share([self.invite.shareText(name: self.name)], from: self)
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
