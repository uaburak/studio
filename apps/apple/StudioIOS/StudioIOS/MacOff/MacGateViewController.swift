import StudioKit
import UIKit

/// The owner's home while the Mac is not connected: a calm "Mac'e bağlanıyor…" or "Mac'e bağlı
/// değil" with "Tekrar dene", how to pair, and (on the cloud) the two cloud surfaces. Nothing of
/// Studio's data is on this screen, neither from the disk nor from the cloud's old copy.
final class MacGateViewController: UIViewController {
    private unowned let app: IOSAppModel
    private var observation: IOSObservationToken?

    private let scroll = UIScrollView()
    private let spinner = UIActivityIndicatorView(style: .medium)
    private let icon = UIImageView()
    let titleLabel = UILabel()
    let messageLabel = UILabel()
    let pairingLabel = UILabel()
    private(set) lazy var retryButton = Self.button(MacGate.retryTitle, prominent: true, id: "macGate.retry") { [weak self] in
        Haptics.tap()
        self?.app.retryConnection()
    }
    private(set) lazy var pairButton = Self.button(MacGate.pairTitle, prominent: false, id: "macGate.pair") { [weak self] in
        self?.app.open(.pair)
    }
    private(set) lazy var scheduleRow = Self.surfaceRow(
        MacGate.scheduleTitle, detail: "Zamanlanmış yayınlar: tarihi değiştir ya da iptal et.",
        symbol: "calendar.badge.clock", id: "macGate.schedule") { [weak self] in self?.app.open(.cloudSchedule) }
    private(set) lazy var chatRow = Self.surfaceRow(
        MacGate.chatTitle, detail: "Gemini ile sohbet. Üretim Mac açılınca yapılır.",
        symbol: "bubble.left.and.text.bubble.right", id: "macGate.chat") { [weak self] in self?.app.open(.macOffChat) }
    private let cloudHeader = UILabel()
    private let cloudStack = UIStackView()
    private let pairingStack = UIStackView()
    private let buttonRow = UIStackView()

    init(app: IOSAppModel) {
        self.app = app
        super.init(nibName: nil, bundle: nil)
    }

    required init?(coder: NSCoder) { fatalError("not used") }

    override func viewDidLoad() {
        super.viewDidLoad()
        view.backgroundColor = IOSTheme.canvas
        navigationItem.largeTitleDisplayMode = .never
        navigationItem.title = nil

        scroll.alwaysBounceVertical = true
        scroll.translatesAutoresizingMaskIntoConstraints = false
        view.addSubview(scroll)

        icon.contentMode = .scaleAspectFit
        icon.tintColor = IOSTheme.textSecondary
        icon.preferredSymbolConfiguration = UIImage.SymbolConfiguration(pointSize: 40, weight: .light)
        spinner.hidesWhenStopped = true

        titleLabel.font = .preferredFont(forTextStyle: .title2).withWeight(.semibold)
        titleLabel.adjustsFontForContentSizeCategory = true
        titleLabel.textColor = IOSTheme.textPrimary
        titleLabel.textAlignment = .center
        titleLabel.numberOfLines = 0

        messageLabel.font = .preferredFont(forTextStyle: .body)
        messageLabel.adjustsFontForContentSizeCategory = true
        messageLabel.textColor = IOSTheme.textSecondary
        messageLabel.textAlignment = .center
        messageLabel.numberOfLines = 0

        buttonRow.axis = .vertical
        buttonRow.spacing = 10
        buttonRow.addArrangedSubview(retryButton)
        buttonRow.addArrangedSubview(pairButton)

        let pairingTitle = UILabel()
        pairingTitle.text = "Eşleme"
        pairingTitle.font = .preferredFont(forTextStyle: .footnote).withWeight(.semibold)
        pairingTitle.textColor = IOSTheme.textSecondary
        pairingLabel.text = MacGate.pairingSteps
        pairingLabel.font = .preferredFont(forTextStyle: .footnote)
        pairingLabel.adjustsFontForContentSizeCategory = true
        pairingLabel.textColor = IOSTheme.textSecondary
        pairingLabel.numberOfLines = 0
        pairingStack.axis = .vertical
        pairingStack.spacing = 4
        pairingStack.addArrangedSubview(pairingTitle)
        pairingStack.addArrangedSubview(pairingLabel)

        cloudHeader.text = "Bulutta açık olanlar"
        cloudHeader.font = .preferredFont(forTextStyle: .footnote).withWeight(.semibold)
        cloudHeader.textColor = IOSTheme.textSecondary
        cloudStack.axis = .vertical
        cloudStack.spacing = 8
        cloudStack.addArrangedSubview(cloudHeader)
        cloudStack.addArrangedSubview(scheduleRow)
        cloudStack.addArrangedSubview(chatRow)

        let top = UIStackView(arrangedSubviews: [spinner, icon, titleLabel, messageLabel])
        top.axis = .vertical
        top.alignment = .center
        top.spacing = 10
        top.setCustomSpacing(16, after: icon)

        let column = UIStackView(arrangedSubviews: [top, buttonRow, pairingStack, cloudStack])
        column.axis = .vertical
        column.spacing = 28
        column.translatesAutoresizingMaskIntoConstraints = false
        scroll.addSubview(column)

        let guide = view.readableContentGuide
        NSLayoutConstraint.activate([
            scroll.topAnchor.constraint(equalTo: view.topAnchor),
            scroll.bottomAnchor.constraint(equalTo: view.bottomAnchor),
            scroll.leadingAnchor.constraint(equalTo: view.leadingAnchor),
            scroll.trailingAnchor.constraint(equalTo: view.trailingAnchor),
            column.topAnchor.constraint(greaterThanOrEqualTo: scroll.contentLayoutGuide.topAnchor, constant: 32),
            column.bottomAnchor.constraint(lessThanOrEqualTo: scroll.contentLayoutGuide.bottomAnchor, constant: -32),
            column.centerYAnchor.constraint(equalTo: scroll.frameLayoutGuide.centerYAnchor).withPriority(.defaultLow),
            column.leadingAnchor.constraint(equalTo: guide.leadingAnchor, constant: 8),
            column.trailingAnchor.constraint(equalTo: guide.trailingAnchor, constant: -8),
            scroll.contentLayoutGuide.widthAnchor.constraint(equalTo: scroll.frameLayoutGuide.widthAnchor),
        ])

        observation = observeIOS { [weak self] in self?.render() }
    }

    /// Follows the gate (connecting, not connected, the cloud surfaces).
    func render() {
        guard isViewLoaded else { return }
        // The gate went away (the Mac answered): the root rebuilds the home in a moment.
        let gate = app.macGate ?? .connecting
        titleLabel.text = gate.title
        messageLabel.text = gate.message
        if gate.isConnecting {
            spinner.startAnimating()
            icon.isHidden = true
        } else {
            spinner.stopAnimating()
            icon.isHidden = false
            icon.image = UIImage(systemName: gate.offersCloud ? "icloud" : "laptopcomputer.slash")
        }
        buttonRow.isHidden = gate.isConnecting
        pairingStack.isHidden = gate.isConnecting
        cloudStack.isHidden = !gate.offersCloud
    }

    // MARK: Pieces

    private static func button(_ title: String, prominent: Bool, id: String, action: @escaping () -> Void) -> UIButton {
        var config: UIButton.Configuration = prominent ? .filled() : .gray()
        config.title = title
        config.cornerStyle = .capsule
        config.buttonSize = .large
        if prominent {
            config.baseBackgroundColor = IOSTheme.ink
            config.baseForegroundColor = IOSTheme.onInk
        } else {
            config.baseForegroundColor = IOSTheme.textPrimary
        }
        let button = UIButton(configuration: config, primaryAction: UIAction { _ in action() })
        button.accessibilityIdentifier = id
        return button
    }

    private static func surfaceRow(_ title: String, detail: String, symbol: String, id: String, action: @escaping () -> Void) -> UIButton {
        var config = UIButton.Configuration.gray()
        config.title = title
        config.subtitle = detail
        config.image = UIImage(systemName: symbol)
        config.imagePadding = 12
        config.imagePlacement = .leading
        config.titleAlignment = .leading
        config.cornerStyle = .large
        config.baseForegroundColor = IOSTheme.textPrimary
        config.contentInsets = NSDirectionalEdgeInsets(top: 14, leading: 16, bottom: 14, trailing: 16)
        config.titleTextAttributesTransformer = UIConfigurationTextAttributesTransformer { incoming in
            var outgoing = incoming
            outgoing.font = .preferredFont(forTextStyle: .body).withWeight(.semibold)
            return outgoing
        }
        config.subtitleTextAttributesTransformer = UIConfigurationTextAttributesTransformer { incoming in
            var outgoing = incoming
            outgoing.font = .preferredFont(forTextStyle: .footnote)
            outgoing.foregroundColor = IOSTheme.textSecondary
            return outgoing
        }
        let button = UIButton(configuration: config, primaryAction: UIAction { _ in
            Haptics.selection()
            action()
        })
        button.contentHorizontalAlignment = .leading
        button.accessibilityIdentifier = id
        return button
    }
}

private extension UIFont {
    func withWeight(_ weight: UIFont.Weight) -> UIFont {
        let descriptor = fontDescriptor.addingAttributes([.traits: [UIFontDescriptor.TraitKey.weight: weight]])
        return UIFont(descriptor: descriptor, size: 0)
    }
}

private extension NSLayoutConstraint {
    func withPriority(_ priority: UILayoutPriority) -> NSLayoutConstraint {
        self.priority = priority
        return self
    }
}
