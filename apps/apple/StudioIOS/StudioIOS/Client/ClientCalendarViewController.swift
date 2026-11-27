import StudioKit
import StudioUI
import UIKit

/// "Takvim": when what goes out. The brand's scheduled and published posts from 30 days back to
/// 60 days ahead, by day; today's day is scrolled to. Read-only (no moving, no cancelling).
final class ClientCalendarViewController: UIViewController, UICollectionViewDelegate {
    let app: IOSClientModel
    private(set) var collectionView: UICollectionView!
    private var dataSource: UICollectionViewDiffableDataSource<Date, String>!
    private let emptyView = EmptyStateView()
    private let offline = OfflineBanner()
    private let brandButton: UIButton
    private var observation: StudioObservationToken?
    private(set) var calendar: ClientCalendar?
    private var itemsByKey: [String: ClientCalendarItem] = [:]
    private var loadedBrandId: EntityID?
    private var didScrollToToday = false
    private var inFlight: Set<String> = []

    init(app: IOSClientModel) {
        self.app = app
        brandButton = BrandTitle.make(app: app)
        super.init(nibName: nil, bundle: nil)
        title = "Takvim"
    }

    required init?(coder: NSCoder) { fatalError("not used") }

    override func viewDidLoad() {
        super.viewDidLoad()
        view.backgroundColor = StudioTheme.canvas
        navigationItem.titleView = brandButton
        var config = UICollectionLayoutListConfiguration(appearance: .insetGrouped)
        config.headerMode = .supplementary
        config.backgroundColor = StudioTheme.groupedBackground
        collectionView = UICollectionView(frame: .zero, collectionViewLayout: UICollectionViewCompositionalLayout.list(using: config))
        collectionView.translatesAutoresizingMaskIntoConstraints = false
        collectionView.delegate = self
        view.addSubview(collectionView)
        collectionView.pin(to: view)

        let cell = UICollectionView.CellRegistration<UICollectionViewListCell, String> { [weak self] cell, _, key in
            guard let self, let item = self.itemsByKey[key] else { return }
            cell.contentConfiguration = CalendarRowConfiguration(item: item, post: self.app.post(item.contentId), images: self.app.images)
            cell.accessories = [.disclosureIndicator()]
        }
        dataSource = UICollectionViewDiffableDataSource(collectionView: collectionView) { collectionView, indexPath, key in
            collectionView.dequeueConfiguredReusableCell(using: cell, for: indexPath, item: key)
        }
        let header = UICollectionView.SupplementaryRegistration<UICollectionViewListCell>(elementKind: UICollectionView.elementKindSectionHeader) { [weak self] cell, _, indexPath in
            guard let self, let day = self.dataSource.sectionIdentifier(for: indexPath.section) else { return }
            var content = UIListContentConfiguration.header()
            content.text = ClientFormat.dayHeader(day)
            content.textProperties.color = Calendar.current.isDateInToday(day) ? StudioTheme.accent : StudioTheme.textSecondary
            cell.contentConfiguration = content
        }
        dataSource.supplementaryViewProvider = { collectionView, _, indexPath in
            collectionView.dequeueConfiguredReusableSupplementary(using: header, for: indexPath)
        }
        let refresh = UIRefreshControl()
        refresh.addAction(UIAction { [weak self, weak refresh] _ in
            guard let self else { return }
            Task {
                await self.load(force: true)
                refresh?.endRefreshing()
            }
        }, for: .valueChanged)
        collectionView.refreshControl = refresh

        emptyView.translatesAutoresizingMaskIntoConstraints = false
        emptyView.isHidden = true
        view.addSubview(emptyView)
        offline.isHidden = true
        view.addSubview(offline)
        NSLayoutConstraint.activate([
            emptyView.leadingAnchor.constraint(equalTo: view.leadingAnchor),
            emptyView.trailingAnchor.constraint(equalTo: view.trailingAnchor),
            emptyView.topAnchor.constraint(equalTo: view.safeAreaLayoutGuide.topAnchor),
            emptyView.bottomAnchor.constraint(equalTo: view.safeAreaLayoutGuide.bottomAnchor),
            offline.centerXAnchor.constraint(equalTo: view.centerXAnchor),
            offline.leadingAnchor.constraint(greaterThanOrEqualTo: view.leadingAnchor, constant: 16),
            offline.topAnchor.constraint(equalTo: view.safeAreaLayoutGuide.topAnchor, constant: 6),
        ])
        observation = observeStudio { [weak self] in
            guard let self else { return }
            BrandTitle.update(self.brandButton, app: self.app)
            self.offline.isHidden = !self.app.isOffline
            if self.app.currentBrand?.id != self.loadedBrandId {
                Task { await self.load(force: false) }
            }
        }
    }

    override func viewWillAppear(_ animated: Bool) {
        super.viewWillAppear(animated)
        Task { await load(force: false) }
    }

    /// 30 days back to 60 ahead (the API's default window, sent explicitly).
    static func window(now: Date = Date(), calendar: Calendar = .current) -> (from: Date, to: Date) {
        let today = calendar.startOfDay(for: now)
        return (calendar.date(byAdding: .day, value: -30, to: today) ?? today, calendar.date(byAdding: .day, value: 61, to: today) ?? today)
    }

    func load(force: Bool) async {
        let backend = app.backend
        guard let brandId = app.currentBrand?.id else { return }
        if brandId != loadedBrandId {
            loadedBrandId = brandId
            calendar = nil
            didScrollToToday = false
            if let cached = await backend.cachedCalendar(brandId: brandId) { show(cached) } else { show(nil) }
        }
        let key = "calendar-\(brandId)"
        guard force || !app.isFresh(key), !inFlight.contains(key) else { return }
        inFlight.insert(key)
        defer { inFlight.remove(key) }
        let window = Self.window()
        do {
            let fresh = try await backend.calendar(brandId: brandId, from: window.from, to: window.to)
            app.markFetched(key)
            guard app.currentBrand?.id == brandId else { return }
            show(fresh)
        } catch {
            if calendar == nil {
                emptyView.isHidden = false
                emptyView.configure(icon: "wifi.slash", title: "Takvim okunamadı", message: ClientErrors.describe(error), actions: [
                    UIButton.studioPill(title: "Yeniden dene", kind: .secondary) { [weak self] in Task { await self?.load(force: true) } },
                ])
            }
        }
    }

    private func show(_ calendar: ClientCalendar?) {
        self.calendar = calendar
        let items = (calendar?.items ?? []).sorted { $0.scheduledAt < $1.scheduledAt }
        itemsByKey = [:]
        var snapshot = NSDiffableDataSourceSnapshot<Date, String>()
        let days = Dictionary(grouping: items) { Calendar.current.startOfDay(for: $0.scheduledAt) }
        for day in days.keys.sorted() {
            snapshot.appendSections([day])
            let keys = (days[day] ?? []).map { item -> String in
                let key = "\(item.contentId)|\(item.platform.rawValue)|\(Timestamp.format(item.scheduledAt))"
                itemsByKey[key] = item
                return key
            }
            snapshot.appendItems(keys, toSection: day)
        }
        snapshot.reconfigureItems(snapshot.itemIdentifiers)
        dataSource.apply(snapshot, animatingDifferences: false)
        emptyView.isHidden = !items.isEmpty || calendar == nil
        if items.isEmpty, calendar != nil {
            emptyView.configure(icon: "calendar", title: "Takvim boş", message: "Önümüzdeki iki ayda zamanlanmış ya da son bir ayda yayımlanmış post yok.")
        }
        scrollToTodayIfNeeded(sections: snapshot.sectionIdentifiers)
    }

    private func scrollToTodayIfNeeded(sections: [Date]) {
        guard !didScrollToToday, !sections.isEmpty else { return }
        didScrollToToday = true
        let today = Calendar.current.startOfDay(for: Date())
        guard let index = sections.firstIndex(where: { $0 >= today }), index > 0 else { return }
        collectionView.layoutIfNeeded()
        collectionView.scrollToItem(at: IndexPath(item: 0, section: index), at: .top, animated: false)
    }

    func collectionView(_ collectionView: UICollectionView, didSelectItemAt indexPath: IndexPath) {
        collectionView.deselectItem(at: indexPath, animated: true)
        guard let key = dataSource.itemIdentifier(for: indexPath), let item = itemsByKey[key] else { return }
        let detail = ClientPostPageViewController(app: app, contentId: item.contentId, summary: app.post(item.contentId))
        navigationController?.pushViewController(detail, animated: true)
    }
}

/// A calendar row: time, cover, title, platform and whether it went out.
struct CalendarRowConfiguration: UIContentConfiguration {
    var item: ClientCalendarItem
    var post: ClientContentSummary?
    weak var images: StudioImageStore?

    func makeContentView() -> any UIView & UIContentView { CalendarRowView(configuration: self) }
    func updated(for state: any UIConfigurationState) -> CalendarRowConfiguration { self }
}

final class CalendarRowView: UIView, UIContentView {
    private let time = UILabel.studio("", size: 15, weight: .semibold, style: .subheadline)
    private let cover = StudioAssetImageView(store: nil, cornerRadius: 8, contentMode: .scaleAspectFill, displayWidth: 44)
    private let titleLabel = UILabel.studio("", size: 15, weight: .medium, lines: 2, style: .subheadline)
    private let meta = UILabel.studio("", size: 12, color: StudioTheme.textSecondary, style: .caption1)

    var configuration: any UIContentConfiguration {
        didSet { apply() }
    }

    init(configuration: CalendarRowConfiguration) {
        self.configuration = configuration
        super.init(frame: .zero)
        time.font = StudioTheme.monoDigits(15, .semibold)
        time.setContentHuggingPriority(.required, for: .horizontal)
        let text = UIStackView.v([titleLabel, meta], spacing: 2)
        let row = UIStackView.h([time, cover, text], spacing: 12)
        addSubview(row)
        row.pin(to: self, insets: UIEdgeInsets(top: 8, left: 16, bottom: 8, right: 8))
        NSLayoutConstraint.activate([
            cover.widthAnchor.constraint(equalToConstant: 44),
            cover.heightAnchor.constraint(equalToConstant: 55),
            time.widthAnchor.constraint(greaterThanOrEqualToConstant: 48),
        ])
        apply()
    }

    required init?(coder: NSCoder) { fatalError("not used") }

    private func apply() {
        guard let config = configuration as? CalendarRowConfiguration else { return }
        let item = config.item
        time.text = ClientFormat.time(item.scheduledAt)
        cover.store = config.images
        cover.assetId = item.coverAssetId
        titleLabel.text = item.title ?? config.post?.displayTitle ?? ClientContentSummary.kindLabel(item.type)
        let status = item.status == .published ? "Yayımlandı" : "Zamanlandı"
        meta.text = "\(item.platform.displayName) · \(ClientContentSummary.kindLabel(item.type)) · \(status)"
        accessibilityLabel = "\(time.text ?? ""), \(titleLabel.text ?? ""), \(meta.text ?? "")"
        isAccessibilityElement = true
    }
}
