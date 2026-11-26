import StudioKit
import StudioUI
import UIKit

// MARK: - Formatting

enum ClientFormat {
    /// "3 gün önce", "az önce".
    static func relative(_ date: Date, now: Date = Date()) -> String {
        if abs(now.timeIntervalSince(date)) < 60 { return "az önce" }
        let formatter = RelativeDateTimeFormatter()
        formatter.locale = TurkishFormat.locale
        formatter.unitsStyle = .full
        return formatter.localizedString(for: date, relativeTo: now)
    }

    /// "28 Kasım, 08:30".
    static func dayTime(_ date: Date) -> String { TurkishFormat.dayAndTime(date) }

    /// "28 Kasım Cuma".
    static func dayHeader(_ date: Date, calendar: Calendar = .current, now: Date = Date()) -> String {
        if calendar.isDate(date, inSameDayAs: now) { return "Bugün" }
        if let tomorrow = calendar.date(byAdding: .day, value: 1, to: now), calendar.isDate(date, inSameDayAs: tomorrow) { return "Yarın" }
        if let yesterday = calendar.date(byAdding: .day, value: -1, to: now), calendar.isDate(date, inSameDayAs: yesterday) { return "Dün" }
        let formatter = DateFormatter()
        formatter.locale = TurkishFormat.locale
        formatter.dateFormat = calendar.component(.year, from: date) == calendar.component(.year, from: now) ? "d MMMM EEEE" : "d MMMM yyyy EEEE"
        return formatter.string(from: date)
    }

    /// "09:30".
    static func time(_ date: Date) -> String {
        let formatter = DateFormatter()
        formatter.locale = TurkishFormat.locale
        formatter.dateFormat = "HH:mm"
        return formatter.string(from: date)
    }

    /// "2,4 MB".
    static func bytes(_ count: Int) -> String {
        let formatter = ByteCountFormatter()
        formatter.countStyle = .file
        return formatter.string(fromByteCount: Int64(count))
    }

    /// "1.240", "12,5 B", "—" for an unknown number.
    static func metric(_ value: Double?) -> String {
        guard let value else { return "—" }
        if value >= 10_000 {
            let formatter = NumberFormatter()
            formatter.locale = TurkishFormat.locale
            formatter.maximumFractionDigits = 1
            if value >= 1_000_000 { return (formatter.string(from: NSNumber(value: value / 1_000_000)) ?? "") + " Mn" }
            return (formatter.string(from: NSNumber(value: value / 1_000)) ?? "") + " B"
        }
        let formatter = NumberFormatter()
        formatter.locale = TurkishFormat.locale
        formatter.numberStyle = .decimal
        formatter.maximumFractionDigits = 0
        return formatter.string(from: NSNumber(value: value)) ?? "\(Int(value))"
    }

    static func kindSymbol(_ type: ContentType, slideCount: Int) -> String? {
        switch type {
        case .reel: "play.fill"
        case .carousel: "square.fill.on.square.fill"
        case .story: "circle.dashed"
        default: slideCount > 1 ? "square.fill.on.square.fill" : nil
        }
    }
}

// MARK: - State chip

/// A post's state as a small capsule: orange while it waits for the customer, ink otherwise.
final class StateChip: UIView {
    private let label = UILabel.studio("", size: 11, weight: .semibold, style: .caption2)
    private let icon = UIImageView()

    override init(frame: CGRect) {
        super.init(frame: frame)
        translatesAutoresizingMaskIntoConstraints = false
        layer.cornerRadius = 11
        layer.cornerCurve = .continuous
        icon.translatesAutoresizingMaskIntoConstraints = false
        icon.preferredSymbolConfiguration = UIImage.SymbolConfiguration(pointSize: 9, weight: .bold)
        icon.contentMode = .scaleAspectFit
        let row = UIStackView.h([icon, label], spacing: 4)
        addSubview(row)
        row.pin(to: self, insets: UIEdgeInsets(top: 4, left: 8, bottom: 4, right: 9))
        setContentHuggingPriority(.required, for: .horizontal)
        setContentCompressionResistancePriority(.required, for: .horizontal)
    }

    required init?(coder: NSCoder) { fatalError("not used") }

    func set(_ state: ClientContentState) {
        label.text = state.label
        accessibilityLabel = state.label
        isAccessibilityElement = true
        let symbol: String
        switch state {
        case .awaitingApproval: symbol = "clock.fill"
        case .changesRequested: symbol = "arrow.uturn.backward"
        case .approved: symbol = "checkmark"
        case .shared: symbol = "info"
        case .scheduled: symbol = "calendar"
        case .published: symbol = "paperplane.fill"
        case .unknown: symbol = "questionmark"
        }
        icon.image = UIImage(systemName: symbol)
        let attention = state == .awaitingApproval
        backgroundColor = attention ? StudioTheme.accent : StudioTheme.fill
        label.textColor = attention ? StudioTheme.onAccent : StudioTheme.textPrimary
        icon.tintColor = label.textColor
    }
}

// MARK: - Brand avatar and title

/// The brand's logo in a circle (its initial until the logo loads, or when it has none).
final class BrandAvatarView: UIView {
    private let initial = UILabel()
    private let logo: StudioAssetImageView

    init(side: CGFloat, store: StudioImageStore) {
        logo = StudioAssetImageView(store: store, cornerRadius: side / 2, contentMode: .scaleAspectFill, displayWidth: side)
        super.init(frame: .zero)
        translatesAutoresizingMaskIntoConstraints = false
        initial.translatesAutoresizingMaskIntoConstraints = false
        initial.font = .systemFont(ofSize: side * 0.42, weight: .bold)
        initial.textAlignment = .center
        initial.textColor = StudioTheme.textPrimary
        initial.backgroundColor = StudioTheme.fill
        initial.layer.cornerRadius = side / 2
        initial.clipsToBounds = true
        addSubview(initial)
        initial.pin(to: self)
        logo.backgroundColor = .clear
        addSubview(logo)
        logo.pin(to: self)
        layer.cornerRadius = side / 2
        layer.borderWidth = 0.5
        layer.borderColor = StudioTheme.border.cgColor
        NSLayoutConstraint.activate([widthAnchor.constraint(equalToConstant: side), heightAnchor.constraint(equalToConstant: side)])
        isAccessibilityElement = false
    }

    required init?(coder: NSCoder) { fatalError("not used") }

    func set(_ brand: ClientBrand?) {
        initial.text = brand.map { String($0.name.prefix(1)).uppercased(with: TurkishFormat.locale) } ?? ""
        logo.assetId = brand?.logoAssetId
        logo.isHidden = brand?.logoAssetId == nil
    }
}

/// The brand's name in the middle of a bar; with more than one brand it opens a menu to switch.
@MainActor
enum BrandTitle {
    static func make(app: ClientAppModel) -> UIButton {
        let button = UIButton(type: .system)
        var config = UIButton.Configuration.plain()
        config.imagePlacement = .trailing
        config.imagePadding = 5
        config.baseForegroundColor = StudioTheme.textPrimary
        config.titleTextAttributesTransformer = UIConfigurationTextAttributesTransformer { var a = $0; a.font = .systemFont(ofSize: 17, weight: .bold); return a }
        button.configuration = config
        button.showsMenuAsPrimaryAction = true
        button.menu = UIMenu(children: [UIDeferredMenuElement.uncached { [weak app] completion in
            guard let app else { return completion([]) }
            completion(app.brands.map { brand in
                UIAction(title: brand.name, state: brand.id == app.currentBrand?.id ? .on : .off) { _ in app.selectBrand(brand.id) }
            })
        }])
        return button
    }

    static func update(_ button: UIButton, app: ClientAppModel) {
        let name = app.currentBrand?.name ?? (app.brands.isEmpty ? "Studio" : "Marka seç")
        var config = button.configuration
        config?.title = name.count > 22 ? String(name.prefix(21)) + "…" : name
        let switchable = app.brands.count > 1
        config?.image = switchable ? UIImage(systemName: "chevron.down", withConfiguration: UIImage.SymbolConfiguration(pointSize: 11, weight: .semibold)) : nil
        button.configuration = config
        button.isUserInteractionEnabled = switchable
        button.accessibilityLabel = "Marka: \(name)"
        button.accessibilityHint = switchable ? "Markayı değiştirir" : nil
        button.sizeToFit()
    }
}

// MARK: - Offline banner

/// "Çevrimdışı · son kaydedilen hâli" under the bar while the server cannot be reached.
final class OfflineBanner: UIView {
    private let label = UILabel.studio("Çevrimdışı · son kaydedilen hâli gösteriliyor", size: 12, weight: .medium, color: StudioTheme.textSecondary, lines: 2, style: .caption1)

    override init(frame: CGRect) {
        super.init(frame: frame)
        translatesAutoresizingMaskIntoConstraints = false
        backgroundColor = StudioTheme.fill
        layer.cornerRadius = 14
        layer.cornerCurve = .continuous
        let icon = UIImageView(image: UIImage(systemName: "wifi.slash", withConfiguration: UIImage.SymbolConfiguration(pointSize: 11, weight: .semibold)))
        icon.tintColor = StudioTheme.textSecondary
        icon.setContentHuggingPriority(.required, for: .horizontal)
        let row = UIStackView.h([icon, label], spacing: 6)
        addSubview(row)
        row.pin(to: self, insets: UIEdgeInsets(top: 7, left: 12, bottom: 7, right: 12))
    }

    required init?(coder: NSCoder) { fatalError("not used") }
}

// MARK: - Cover tile

/// A post's cover in a grid: the whole design inside the 3:4 tile (a 4:5 post or a 9:16 Reels
/// cover is never cut, the customer approves what they see), a mark for carousels and Reels,
/// an orange dot while it waits for the customer.
final class PostTileCell: UICollectionViewCell {
    static let displayWidth: CGFloat = 140
    let imageView = StudioAssetImageView(store: nil, cornerRadius: 0, contentMode: .scaleAspectFit, displayWidth: PostTileCell.displayWidth)
    private let kindMark = UIImageView()
    private let dot = StudioStatusDotView(size: 9)
    private let placeholder = UILabel.studio("", size: 11, weight: .heavy, color: StudioTheme.textSecondary, lines: 4, style: .caption1)

    override init(frame: CGRect) {
        super.init(frame: frame)
        contentView.clipsToBounds = true
        contentView.backgroundColor = StudioTheme.postMuted
        contentView.addSubview(placeholder)
        placeholder.pin(to: contentView, insets: UIEdgeInsets(top: 10, left: 8, bottom: 10, right: 8))
        contentView.addSubview(imageView)
        imageView.pin(to: contentView)
        kindMark.translatesAutoresizingMaskIntoConstraints = false
        kindMark.tintColor = .white
        kindMark.layer.shadowColor = UIColor.black.cgColor
        kindMark.layer.shadowOpacity = 0.35
        kindMark.layer.shadowRadius = 3
        kindMark.layer.shadowOffset = .zero
        kindMark.layer.shouldRasterize = true
        kindMark.layer.rasterizationScale = 3
        contentView.addSubview(kindMark)
        dot.layer.borderColor = UIColor.white.cgColor
        dot.layer.borderWidth = 1.5
        contentView.addSubview(dot)
        NSLayoutConstraint.activate([
            kindMark.topAnchor.constraint(equalTo: contentView.topAnchor, constant: 7),
            kindMark.trailingAnchor.constraint(equalTo: contentView.trailingAnchor, constant: -7),
            dot.topAnchor.constraint(equalTo: contentView.topAnchor, constant: 8),
            dot.leadingAnchor.constraint(equalTo: contentView.leadingAnchor, constant: 8),
        ])
        isAccessibilityElement = true
        accessibilityTraits = .button
    }

    required init?(coder: NSCoder) { fatalError("not used") }

    func configure(_ post: ClientContentSummary, images: StudioImageStore) {
        imageView.store = images
        imageView.assetId = post.coverAssetId
        imageView.isHidden = post.coverAssetId == nil
        placeholder.text = TurkishFormat.upper(post.displayTitle)
        let symbol = ClientFormat.kindSymbol(post.type, slideCount: post.slideCount)
        kindMark.image = symbol.map { UIImage(systemName: $0, withConfiguration: UIImage.SymbolConfiguration(pointSize: 13, weight: .semibold)) } ?? nil
        kindMark.isHidden = symbol == nil
        dot.isHidden = !post.state.needsDecision
        accessibilityLabel = "\(post.displayTitle), \(post.state.label)"
        accessibilityHint = "Postu açar"
    }
}

// MARK: - Zoom into a post

@MainActor
enum PostOpening {
    /// Pushes the post's page with the system zoom out of `source` (the tile or the card picture).
    static func open(_ post: ClientContentSummary, app: ClientAppModel, from host: UIViewController, source: @escaping () -> UIView?) {
        let detail = PostDetailViewController(app: app, contentId: post.id, summary: post)
        let options = UIViewController.Transition.ZoomOptions()
        options.alignmentRectProvider = { context in
            guard let page = context.zoomedViewController as? PostDetailViewController else { return .zero }
            return page.pictureRect(in: page.view)
        }
        detail.preferredTransition = .zoom(options: options) { _ in source() }
        host.navigationItem.backButtonDisplayMode = .minimal
        host.navigationController?.pushViewController(detail, animated: true)
    }
}
