import StudioKit
import StudioUI
import UIKit

/// "Profil": the brand's posts like an Instagram profile. The brand's header, a filter, and a
/// three-column grid; a post zooms out of its tile into its page.
final class PostsGridViewController: UIViewController, UICollectionViewDelegate, UICollectionViewDataSourcePrefetching {
    enum Filter: Int, CaseIterable {
        case all, awaiting, scheduled, published

        var label: String {
            switch self {
            case .all: "Tümü"
            case .awaiting: "Onay bekleyen"
            case .scheduled: "Zamanlanan"
            case .published: "Yayımlanan"
            }
        }

        func matches(_ post: ClientContentSummary) -> Bool {
            switch self {
            case .all: true
            case .awaiting: post.state.needsDecision
            case .scheduled: post.state == .scheduled
            case .published: post.state == .published
            }
        }
    }

    static let headerKind = "profile-header"

    let app: ClientAppModel
    private(set) var collectionView: UICollectionView!
    private var dataSource: UICollectionViewDiffableDataSource<Int, EntityID>!
    private let header = ProfileHeaderView()
    private let brandButton: UIButton
    private let emptyLabel = UILabel.studio("", size: 15, color: StudioTheme.textSecondary, lines: 0, style: .subheadline)
    private var observation: StudioObservationToken?
    private var signatures: [EntityID: Int] = [:]
    private(set) var filter: Filter = .all

    init(app: ClientAppModel) {
        self.app = app
        brandButton = BrandTitle.make(app: app)
        super.init(nibName: nil, bundle: nil)
        title = "Profil"
    }

    required init?(coder: NSCoder) { fatalError("not used") }

    override func viewDidLoad() {
        super.viewDidLoad()
        view.backgroundColor = StudioTheme.canvas
        navigationItem.titleView = brandButton
        navigationItem.rightBarButtonItem = UIBarButtonItem(image: UIImage(systemName: "plus"), primaryAction: UIAction { [weak self] _ in
            guard let self else { return }
            self.navigationController?.pushViewController(UploadsViewController(app: self.app), animated: true)
        })
        navigationItem.rightBarButtonItem?.accessibilityLabel = "Malzeme gönder"

        collectionView = UICollectionView(frame: .zero, collectionViewLayout: makeLayout())
        collectionView.translatesAutoresizingMaskIntoConstraints = false
        collectionView.backgroundColor = StudioTheme.canvas
        collectionView.delegate = self
        collectionView.prefetchDataSource = self
        collectionView.alwaysBounceVertical = true
        view.addSubview(collectionView)
        collectionView.pin(to: view)

        let cellRegistration = UICollectionView.CellRegistration<PostTileCell, EntityID> { [weak self] cell, _, id in
            guard let self, let post = self.app.post(id) else { return }
            cell.configure(post, images: self.app.images)
        }
        dataSource = UICollectionViewDiffableDataSource(collectionView: collectionView) { collectionView, indexPath, id in
            collectionView.dequeueConfiguredReusableCell(using: cellRegistration, for: indexPath, item: id)
        }
        let headerRegistration = UICollectionView.SupplementaryRegistration<UICollectionReusableView>(elementKind: Self.headerKind) { [weak self] supplementary, _, _ in
            guard let self, self.header.superview !== supplementary else { return }
            supplementary.subviews.forEach { $0.removeFromSuperview() }
            supplementary.addSubview(self.header)
            self.header.pin(to: supplementary)
        }
        dataSource.supplementaryViewProvider = { collectionView, _, indexPath in
            collectionView.dequeueConfiguredReusableSupplementary(using: headerRegistration, for: indexPath)
        }
        header.onFilter = { [weak self] filter in
            self?.filter = filter
            self?.render()
        }
        header.onResults = { [weak self] in self?.tabBarController?.selectedIndex = 3 }
        header.onCalendar = { [weak self] in self?.tabBarController?.selectedIndex = 2 }

        let refresh = UIRefreshControl()
        refresh.addAction(UIAction { [weak self, weak refresh] _ in
            guard let self else { return }
            Task {
                await self.app.refresh(force: true)
                refresh?.endRefreshing()
            }
        }, for: .valueChanged)
        collectionView.refreshControl = refresh

        emptyLabel.textAlignment = .center
        emptyLabel.isHidden = true
        view.addSubview(emptyLabel)
        NSLayoutConstraint.activate([
            emptyLabel.leadingAnchor.constraint(equalTo: view.leadingAnchor, constant: 32),
            emptyLabel.trailingAnchor.constraint(equalTo: view.trailingAnchor, constant: -32),
            emptyLabel.topAnchor.constraint(equalTo: view.safeAreaLayoutGuide.topAnchor, constant: 280),
        ])
        observation = observeStudio { [weak self] in self?.render() }
    }

    override func viewWillAppear(_ animated: Bool) {
        super.viewWillAppear(animated)
        Task { await app.refreshContents(force: false) }
    }

    private func makeLayout() -> UICollectionViewLayout {
        UICollectionViewCompositionalLayout { _, environment in
            let width = environment.container.effectiveContentSize.width
            let spacing: CGFloat = 1.5
            let itemWidth = (width - 2 * spacing) / 3
            let item = NSCollectionLayoutItem(layoutSize: NSCollectionLayoutSize(widthDimension: .fractionalWidth(1 / 3), heightDimension: .fractionalHeight(1)))
            let group = NSCollectionLayoutGroup.horizontal(
                layoutSize: NSCollectionLayoutSize(widthDimension: .fractionalWidth(1), heightDimension: .absolute((itemWidth * 4 / 3).rounded())),
                repeatingSubitem: item, count: 3)
            group.interItemSpacing = .fixed(spacing)
            let section = NSCollectionLayoutSection(group: group)
            section.interGroupSpacing = spacing
            section.contentInsets.bottom = 24
            let header = NSCollectionLayoutBoundarySupplementaryItem(
                layoutSize: NSCollectionLayoutSize(widthDimension: .fractionalWidth(1), heightDimension: .estimated(200)),
                elementKind: PostsGridViewController.headerKind, alignment: .top)
            section.boundarySupplementaryItems = [header]
            return section
        }
    }

    var shownPosts: [ClientContentSummary] { app.posts.filter(filter.matches) }

    private func render() {
        BrandTitle.update(brandButton, app: app)
        header.configure(brand: app.currentBrand, posts: app.posts, filter: filter, offline: app.isOffline, images: app.images)
        let posts = shownPosts
        var snapshot = NSDiffableDataSourceSnapshot<Int, EntityID>()
        snapshot.appendSections([0])
        snapshot.appendItems(posts.map(\.id))
        var changed: [EntityID] = []
        var next: [EntityID: Int] = [:]
        for post in posts {
            next[post.id] = post.hashValue
            if let old = signatures[post.id], old != post.hashValue { changed.append(post.id) }
        }
        signatures = next
        if !changed.isEmpty { snapshot.reconfigureItems(changed) }
        dataSource.apply(snapshot, animatingDifferences: view.window != nil)
        emptyLabel.isHidden = !posts.isEmpty
        if posts.isEmpty {
            emptyLabel.text = app.posts.isEmpty
                ? (app.isRefreshing ? "Yükleniyor…" : "Ajans henüz bu markada sana bir post göndermedi.")
                : "Bu filtrede post yok."
        }
    }

    func collectionView(_ collectionView: UICollectionView, didSelectItemAt indexPath: IndexPath) {
        guard let id = dataSource.itemIdentifier(for: indexPath), let post = app.post(id) else { return }
        PostOpening.open(post, app: app, from: self) { [weak self] in
            guard let self, let path = self.dataSource.indexPath(for: id) else { return nil }
            if self.collectionView.cellForItem(at: path) == nil {
                self.collectionView.scrollToItem(at: path, at: .centeredVertically, animated: false)
                self.collectionView.layoutIfNeeded()
            }
            return (self.collectionView.cellForItem(at: path) as? PostTileCell)?.imageView
        }
    }

    func collectionView(_ collectionView: UICollectionView, prefetchItemsAt indexPaths: [IndexPath]) {
        let width = AssetThumbnail.width(points: Double(PostTileCell.displayWidth), scale: Double(traitCollection.displayScale))
        for path in indexPaths {
            guard let id = dataSource.itemIdentifier(for: path), let cover = app.post(id)?.coverAssetId else { continue }
            app.images.load(cover, width: width)
        }
    }

    func collectionView(_ collectionView: UICollectionView, contextMenuConfigurationForItemsAt indexPaths: [IndexPath], point: CGPoint) -> UIContextMenuConfiguration? {
        guard let path = indexPaths.first, let id = dataSource.itemIdentifier(for: path), let post = app.post(id), post.state.needsDecision else { return nil }
        return UIContextMenuConfiguration(identifier: id as NSString, previewProvider: nil) { [weak self] _ in
            guard let self else { return nil }
            return UIMenu(children: [
                UIAction(title: "Onayla", image: UIImage(systemName: "checkmark.circle")) { _ in DecisionFlow.approve(post, app: self.app, from: self) },
                UIAction(title: "Revize iste", image: UIImage(systemName: "pencil.tip.crop.circle")) { _ in DecisionFlow.requestChanges(post, app: self.app, from: self) },
            ])
        }
    }
}

/// The brand's header: logo, name, counts, shortcuts and the filter.
final class ProfileHeaderView: UIView {
    private var avatar: BrandAvatarView?
    private let avatarSlot = UIView()
    private let nameLabel = UILabel.studio("", size: 20, weight: .bold, lines: 2, style: .title3)
    private let countsLabel = UILabel.studio("", size: 14, color: StudioTheme.textSecondary, lines: 2, style: .subheadline)
    private let filterControl = UISegmentedControl(items: PostsGridViewController.Filter.allCases.map(\.label))
    private let offline = OfflineBanner()
    var onFilter: ((PostsGridViewController.Filter) -> Void)?
    var onResults: (() -> Void)?
    var onCalendar: (() -> Void)?

    override init(frame: CGRect) {
        super.init(frame: frame)
        translatesAutoresizingMaskIntoConstraints = false
        avatarSlot.translatesAutoresizingMaskIntoConstraints = false
        let info = UIStackView.v([nameLabel, countsLabel], spacing: 2)
        let top = UIStackView.h([avatarSlot, info], spacing: 14)
        let results = UIButton.studioPill(title: "Sonuçlar", kind: .secondary, image: "chart.bar") { [weak self] in self?.onResults?() }
        let calendar = UIButton.studioPill(title: "Takvim", kind: .secondary, image: "calendar") { [weak self] in self?.onCalendar?() }
        let shortcuts = UIStackView.h([calendar, results, UIView.spacer()], spacing: 8)
        filterControl.selectedSegmentIndex = 0
        filterControl.addAction(UIAction { [weak self] _ in
            guard let self, let filter = PostsGridViewController.Filter(rawValue: self.filterControl.selectedSegmentIndex) else { return }
            Haptics.selection()
            self.onFilter?(filter)
        }, for: .valueChanged)
        offline.isHidden = true
        let stack = UIStackView.v([top, shortcuts, offline, filterControl], spacing: 14)
        addSubview(stack)
        stack.pin(to: self, insets: UIEdgeInsets(top: 12, left: StudioTheme.gutter, bottom: 12, right: StudioTheme.gutter))
        NSLayoutConstraint.activate([
            avatarSlot.widthAnchor.constraint(equalToConstant: 76),
            avatarSlot.heightAnchor.constraint(equalToConstant: 76),
        ])
    }

    required init?(coder: NSCoder) { fatalError("not used") }

    func configure(brand: ClientBrand?, posts: [ClientContentSummary], filter: PostsGridViewController.Filter, offline isOffline: Bool, images: StudioImageStore) {
        if avatar == nil {
            let made = BrandAvatarView(side: 76, store: images)
            avatarSlot.addSubview(made)
            made.pin(to: avatarSlot)
            avatar = made
        }
        avatar?.set(brand)
        nameLabel.text = brand?.name ?? "Marka"
        let waiting = posts.filter { $0.state.needsDecision }.count
        let published = posts.filter { $0.state == .published }.count
        var parts = ["\(posts.count) post"]
        if waiting > 0 { parts.append("\(waiting) onay bekliyor") }
        if published > 0 { parts.append("\(published) yayımlandı") }
        countsLabel.text = parts.joined(separator: " · ")
        filterControl.selectedSegmentIndex = filter.rawValue
        offline.isHidden = !isOffline
    }
}
