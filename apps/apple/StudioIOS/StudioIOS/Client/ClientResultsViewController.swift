import StudioKit
import StudioUI
import UIKit

/// "Sonuçlar": the brand's published posts over 7 / 30 / 90 days, their totals (reach, views,
/// likes, comments, saves, shares) and the best posts the agency sent.
final class ClientResultsViewController: UIViewController {
    static let periods = [7, 30, 90]

    let app: IOSClientModel
    private let scroll = UIScrollView()
    private let periodControl = UISegmentedControl(items: ClientResultsViewController.periods.map { "\($0) gün" })
    private let rangeLabel = UILabel.studio("", size: 13, color: StudioTheme.textSecondary, style: .footnote)
    private let tiles = UIStackView.v([], spacing: 10)
    private let topTitle = UILabel.studio("En iyi postlar", size: 17, weight: .semibold, style: .headline)
    private let topStack = UIStackView.v([], spacing: 10)
    private let note = UILabel.studio("", size: 14, color: StudioTheme.textSecondary, lines: 0, style: .subheadline)
    private let offline = OfflineBanner()
    private let brandButton: UIButton
    private var observation: StudioObservationToken?
    private(set) var days = 30
    private(set) var performance: ClientPerformance?
    private var loadedKey: String?
    /// A request already on its way (the observer, the appearance and a pull do not ask twice).
    private var inFlight: Set<String> = []

    init(app: IOSClientModel) {
        self.app = app
        brandButton = BrandTitle.make(app: app)
        super.init(nibName: nil, bundle: nil)
        title = "Sonuçlar"
    }

    required init?(coder: NSCoder) { fatalError("not used") }

    override func viewDidLoad() {
        super.viewDidLoad()
        view.backgroundColor = StudioTheme.canvas
        navigationItem.titleView = brandButton
        periodControl.selectedSegmentIndex = 1
        periodControl.addAction(UIAction { [weak self] _ in
            guard let self else { return }
            self.days = Self.periods[self.periodControl.selectedSegmentIndex]
            Task { await self.load(force: false) }
        }, for: .valueChanged)
        offline.isHidden = true
        note.isHidden = true
        let stack = UIStackView.v([periodControl, rangeLabel, offline, tiles, note, topTitle, topStack], spacing: 12)
        stack.setCustomSpacing(4, after: periodControl)
        stack.setCustomSpacing(24, after: tiles)
        scroll.translatesAutoresizingMaskIntoConstraints = false
        scroll.alwaysBounceVertical = true
        view.addSubview(scroll)
        scroll.pin(to: view)
        scroll.addSubview(stack)
        NSLayoutConstraint.activate([
            stack.topAnchor.constraint(equalTo: scroll.contentLayoutGuide.topAnchor, constant: 12),
            stack.bottomAnchor.constraint(equalTo: scroll.contentLayoutGuide.bottomAnchor, constant: -32),
            stack.leadingAnchor.constraint(equalTo: scroll.frameLayoutGuide.leadingAnchor, constant: StudioTheme.gutter),
            stack.trailingAnchor.constraint(equalTo: scroll.frameLayoutGuide.trailingAnchor, constant: -StudioTheme.gutter),
        ])
        let refresh = UIRefreshControl()
        refresh.addAction(UIAction { [weak self, weak refresh] _ in
            guard let self else { return }
            Task {
                await self.load(force: true)
                refresh?.endRefreshing()
            }
        }, for: .valueChanged)
        scroll.refreshControl = refresh
        show(nil)
        observation = observeStudio { [weak self] in
            guard let self else { return }
            BrandTitle.update(self.brandButton, app: self.app)
            self.offline.isHidden = !self.app.isOffline
            if let brandId = self.app.currentBrand?.id, self.loadedKey?.hasPrefix(brandId + "-") != true {
                Task { await self.load(force: false) }
            }
        }
    }

    override func viewWillAppear(_ animated: Bool) {
        super.viewWillAppear(animated)
        Task { await load(force: false) }
    }

    func load(force: Bool) async {
        let backend = app.backend
        guard let brandId = app.currentBrand?.id else { return }
        let days = days
        let key = "\(brandId)-\(days)"
        if key != loadedKey {
            loadedKey = key
            show(await backend.cachedPerformance(brandId: brandId, days: days))
        }
        guard force || !app.isFresh("performance-\(key)", maxAge: 600), !inFlight.contains(key) else { return }
        inFlight.insert(key)
        defer { inFlight.remove(key) }
        do {
            let fresh = try await backend.performance(brandId: brandId, days: days)
            app.markFetched("performance-\(key)")
            guard loadedKey == key else { return }
            show(fresh)
        } catch {
            if performance == nil {
                note.text = ClientErrors.describe(error)
                note.isHidden = false
            }
        }
    }

    private func show(_ performance: ClientPerformance?) {
        self.performance = performance
        tiles.removeAllArranged()
        topStack.removeAllArranged()
        guard let performance else {
            rangeLabel.text = "Yükleniyor…"
            topTitle.isHidden = true
            return
        }
        note.isHidden = true
        rangeLabel.text = "\(TurkishFormat.shortDay(performance.from)) – \(TurkishFormat.shortDay(performance.to)) · \(performance.posts) post yayımlandı"
        let totals = performance.totals
        let values: [(String, String, Double?)] = [
            ("Erişim", "person.2", totals.reach), ("Görüntülenme", "eye", totals.views),
            ("Beğeni", "heart", totals.likes), ("Yorum", "bubble.left", totals.comments),
            ("Kaydetme", "bookmark", totals.saves), ("Paylaşım", "paperplane", totals.shares),
        ]
        var index = 0
        while index < values.count {
            let pair = values[index..<min(index + 2, values.count)].map { MetricTile(title: $0.0, symbol: $0.1, value: $0.2) }
            let row = UIStackView.h(pair, spacing: 10, alignment: .fill)
            row.distribution = .fillEqually
            tiles.addArrangedSubview(row)
            index += 2
        }
        if performance.posts == 0 {
            note.text = "Bu dönemde yayımlanan post yok."
            note.isHidden = false
        }
        topTitle.isHidden = performance.top.isEmpty
        for (rank, post) in performance.top.enumerated() {
            topStack.addArrangedSubview(TopPostRow(rank: rank + 1, post: post, images: app.images) { [weak self] in
                guard let self else { return }
                let detail = ClientPostPageViewController(app: self.app, contentId: post.contentId, summary: self.app.post(post.contentId))
                self.navigationController?.pushViewController(detail, animated: true)
            })
        }
    }
}

/// One total: an icon, the number, its name.
final class MetricTile: UIView {
    init(title: String, symbol: String, value: Double?) {
        super.init(frame: .zero)
        translatesAutoresizingMaskIntoConstraints = false
        backgroundColor = StudioTheme.fill
        layer.cornerRadius = 18
        layer.cornerCurve = .continuous
        let icon = UIImageView(image: UIImage(systemName: symbol, withConfiguration: UIImage.SymbolConfiguration(pointSize: 13, weight: .semibold)))
        icon.tintColor = StudioTheme.textSecondary
        let number = UILabel.studio(ClientFormat.metric(value), size: 24, weight: .bold, style: .title2)
        number.font = StudioTheme.monoDigits(24, .bold)
        let name = UILabel.studio(title, size: 13, color: StudioTheme.textSecondary, style: .footnote)
        let stack = UIStackView.v([icon, number, name], spacing: 4, alignment: .leading)
        addSubview(stack)
        stack.pin(to: self, insets: UIEdgeInsets(top: 14, left: 14, bottom: 14, right: 14))
        isAccessibilityElement = true
        accessibilityLabel = "\(title): \(ClientFormat.metric(value))"
    }

    required init?(coder: NSCoder) { fatalError("not used") }
}

/// A best post: rank, cover, title, numbers, a link to it on the platform.
final class TopPostRow: UIControl {
    init(rank: Int, post: ClientPerformance.TopPost, images: StudioImageStore, onOpen: @escaping () -> Void) {
        super.init(frame: .zero)
        translatesAutoresizingMaskIntoConstraints = false
        backgroundColor = StudioTheme.elevated
        layer.cornerRadius = 16
        layer.cornerCurve = .continuous
        layer.borderWidth = 1
        layer.borderColor = StudioTheme.border.cgColor
        let rankLabel = UILabel.studio("\(rank)", size: 17, weight: .bold, color: StudioTheme.textTertiary, style: .headline)
        rankLabel.setContentHuggingPriority(.required, for: .horizontal)
        let cover = StudioAssetImageView(store: images, assetId: post.coverAssetId, cornerRadius: 10, contentMode: .scaleAspectFill, displayWidth: 56)
        let title = UILabel.studio(post.title ?? ClientContentSummary.kindLabel(post.type), size: 15, weight: .semibold, lines: 2, style: .subheadline)
        let metrics = post.metrics
        let line = [
            metrics.reach.map { "\(ClientFormat.metric($0)) erişim" },
            metrics.interactions.map { "\(ClientFormat.metric($0)) etkileşim" },
        ].compactMap { $0 }.joined(separator: " · ")
        let meta = UILabel.studio([post.platform.displayName, post.publishedAt.map { TurkishFormat.shortDay($0) }, line.isEmpty ? nil : line].compactMap { $0 }.joined(separator: " · "),
                                  size: 12, color: StudioTheme.textSecondary, lines: 2, style: .caption1)
        let text = UIStackView.v([title, meta], spacing: 3)
        var views: [UIView] = [rankLabel, cover, text, UIView.spacer()]
        if let link = post.permalink, let url = URL(string: link), url.scheme == "https" {
            views.append(UIButton.studioIcon("arrow.up.right.square", label: "Platformda aç") { UIApplication.shared.open(url) })
        }
        let row = UIStackView.h(views, spacing: 12)
        addSubview(row)
        row.pin(to: self, insets: UIEdgeInsets(top: 10, left: 12, bottom: 10, right: 8))
        NSLayoutConstraint.activate([cover.widthAnchor.constraint(equalToConstant: 56), cover.heightAnchor.constraint(equalToConstant: 70)])
        addAction(UIAction { _ in onOpen() }, for: .touchUpInside)
        isAccessibilityElement = true
        accessibilityLabel = "\(rank). \(title.text ?? ""), \(meta.text ?? "")"
        accessibilityTraits = .button
    }

    required init?(coder: NSCoder) { fatalError("not used") }
}
