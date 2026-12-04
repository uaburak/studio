import StudioKit
import UIKit

/// What a Postlar tab lists, like an Instagram profile: the grid (posts and carousels), Reels
/// and stories.
enum PostTab: Int, CaseIterable {
    case grid, reels, stories

    /// The tab's Instagram icon (from the Wecra "instagram icons" frame).
    var instaIcon: InstaIcon {
        switch self {
        case .grid: .grid
        case .reels: .reels
        case .stories: .stories
        }
    }

    var symbol: String {
        switch self {
        case .grid: "square.grid.3x3"
        case .reels: "play.rectangle"
        case .stories: "circle.dashed"
        }
    }

    var label: String {
        switch self {
        case .grid: "Gönderiler"
        case .reels: "Reels"
        case .stories: "Hikâyeler"
        }
    }

    func matches(_ type: ContentType) -> Bool {
        switch self {
        case .grid: type != .reel && type != .story
        case .reels: type == .reel
        case .stories: type == .story
        }
    }

    /// Height ÷ width of a tile (Instagram's 3:4 grid, tall Reels and stories).
    var tileRatio: CGFloat { self == .grid ? 4.0 / 3.0 : 16.0 / 9.0 }
}

/// Postlar, like an Instagram profile (no tab bar): the drawer button, the brand picker in the
/// middle and "+" at the right; under the brand's header, Gönderiler / Reels / Hikâyeler tabs that
/// stay pinned and also change with a sideways swipe; a three-column grid. A post opens like
/// Instagram (zooming out of its tile): posts as a feed, Reels full screen, stories in the story
/// player; "Düzenle" there opens the editor.
final class IOSPostsViewController: UIViewController, UICollectionViewDelegate, UICollectionViewDataSourcePrefetching, UIGestureRecognizerDelegate, DrawerSwipeBlocking {
    private unowned let app: IOSAppModel
    private var model: IOSPostsModel { app.posts }

    private(set) var collectionView: UICollectionView!
    private var dataSource: UICollectionViewDiffableDataSource<Int, EntityID>!
    private let profile = PostsProfileHeader()
    private let tabs = PostsTabBar()
    private let brandButton = UIButton(type: .system)
    private let approveBar = UIView()
    private let approveLabel = UILabel.studio("", size: 15, weight: .semibold, style: .subheadline)
    private var approveButton: UIButton!
    private let emptyView = EmptyStateView()
    /// Picking many posts (the bulk bar: "Müşteriye gönder"); the owner and Admins only.
    private(set) var isSelecting = false
    private(set) var selectedIds: [EntityID] = []
    private let selectBar = UIView()
    private let selectLabel = UILabel.studio("", size: 15, weight: .semibold, style: .subheadline)
    private(set) var selectSendButton: UIButton!
    private var observation: IOSObservationToken?
    private var lastBrandId: EntityID?
    private var signatures: [EntityID: Int] = [:]

    private var currentTab: PostTab = .grid
    /// The page sliding sideways between tabs (stopped where it is when a swipe catches it).
    private var pageAnimator: UIViewPropertyAnimator?
    private var pageTarget: PostTab?
    private var pageOffset: CGFloat = 0
    private var panBase: CGFloat = 0
    private var isPaging = false
    private lazy var pagePan = UIPanGestureRecognizer(target: self, action: #selector(paged(_:)))

    init(app: IOSAppModel) {
        self.app = app
        super.init(nibName: nil, bundle: nil)
        title = "Profil"
    }

    required init?(coder: NSCoder) { fatalError("not used") }

    /// The same profile for every role; what it offers follows the cards' source.
    private var permissions: PostGalleryPermissions { model.permissions }
    private var isClient: Bool { !permissions.contains(.edit) }

    /// The bar's "+" (new posts are made in the chat): not for a customer.
    private func makeCreateItem() -> UIBarButtonItem? {
        guard permissions.contains(.create) else { return nil }
        let create = UIBarButtonItem(image: UIImage(systemName: "plus"), menu: UIMenu(children: [
            UIAction(title: "Sohbette üret", image: UIImage(systemName: "bubble.left.and.text.bubble.right")) { [weak self] _ in self?.app.open(.newConversation) },
            UIAction(title: "Takvimi aç", image: UIImage(systemName: "calendar")) { [weak self] _ in self?.app.open(.calendar) },
        ]))
        create.accessibilityLabel = "Yeni post"
        return create
    }

    override func viewDidLoad() {
        super.viewDidLoad()
        view.backgroundColor = IOSTheme.canvas
        buildBar()

        collectionView = UICollectionView(frame: .zero, collectionViewLayout: makeLayout())
        collectionView.translatesAutoresizingMaskIntoConstraints = false
        collectionView.backgroundColor = IOSTheme.canvas
        collectionView.delegate = self
        collectionView.prefetchDataSource = self
        collectionView.alwaysBounceVertical = true
        collectionView.contentInset.bottom = 90
        collectionView.topEdgeEffect.style = .soft
        setContentScrollView(collectionView, for: .top)
        view.addSubview(collectionView)
        collectionView.pin(to: view)
        pagePan.delegate = self
        view.addGestureRecognizer(pagePan)
        collectionView.panGestureRecognizer.require(toFail: pagePan)

        let cellRegistration = UICollectionView.CellRegistration<PostGridCell, EntityID> { [weak self] cell, _, id in
            guard let self, let card = self.model.card(id) else { return }
            cell.configure(card: card, images: self.app.images, job: self.model.activeJob(for: id), upload: self.model.slotUploads[id], designFailed: self.model.designFailed(card))
            cell.transform = CGAffineTransform(translationX: self.pageOffset, y: 0)
        }
        dataSource = UICollectionViewDiffableDataSource(collectionView: collectionView) { collectionView, indexPath, id in
            collectionView.dequeueConfiguredReusableCell(using: cellRegistration, for: indexPath, item: id)
        }
        let profileRegistration = UICollectionView.SupplementaryRegistration<UICollectionReusableView>(elementKind: PostsLayout.profileKind) { [weak self] supplementary, _, _ in
            guard let self, self.profile.superview !== supplementary else { return }
            supplementary.subviews.forEach { $0.removeFromSuperview() }
            supplementary.addSubview(self.profile)
            self.profile.pin(to: supplementary)
        }
        let tabsRegistration = UICollectionView.SupplementaryRegistration<UICollectionReusableView>(elementKind: PostsLayout.tabsKind) { [weak self] supplementary, _, _ in
            guard let self, self.tabs.superview !== supplementary else { return }
            supplementary.subviews.forEach { $0.removeFromSuperview() }
            supplementary.addSubview(self.tabs)
            self.tabs.pin(to: supplementary)
        }
        dataSource.supplementaryViewProvider = { collectionView, kind, indexPath in
            kind == PostsLayout.profileKind
                ? collectionView.dequeueConfiguredReusableSupplementary(using: profileRegistration, for: indexPath)
                : collectionView.dequeueConfiguredReusableSupplementary(using: tabsRegistration, for: indexPath)
        }

        tabs.onSelect = { [weak self] tab in self?.slide(to: tab) }
        profile.isClient = isClient
        // Mac kapalı: the button stays, passive, saying when it works.
        profile.productionNote = app.surface.productionNote
        profile.onCreate = { [weak self] in
            guard let self else { return }
            self.app.open(self.isClient ? .clientApprovals : .newConversation)
        }
        profile.onCalendar = { [weak self] in self?.app.open(.calendar) }

        emptyView.isUserInteractionEnabled = true
        emptyView.translatesAutoresizingMaskIntoConstraints = false
        view.addSubview(emptyView)
        NSLayoutConstraint.activate([
            emptyView.leadingAnchor.constraint(equalTo: view.leadingAnchor, constant: 32),
            emptyView.trailingAnchor.constraint(equalTo: view.trailingAnchor, constant: -32),
            emptyView.topAnchor.constraint(equalTo: view.safeAreaLayoutGuide.topAnchor, constant: 290),
        ])

        buildApproveBar()
        buildSelectBar()

        let refresh = UIRefreshControl()
        refresh.addAction(UIAction { [weak self, weak refresh] _ in
            guard let self else { return }
            Task {
                await self.model.refreshFully()
                refresh?.endRefreshing()
            }
        }, for: .valueChanged)
        collectionView.refreshControl = refresh

        observation = observeIOS { [weak self] in self?.render() }
    }

    override func viewWillAppear(_ animated: Bool) {
        super.viewWillAppear(animated)
        if model.hasLoaded { Task { await model.load() } }
    }

    // MARK: Bar

    /// The brand picker in the middle (its menu lists the brands), "+" at the right; the drawer
    /// button at the left comes from the root.
    private func buildBar() {
        var config = UIButton.Configuration.plain()
        config.image = UIImage(systemName: "chevron.down", withConfiguration: UIImage.SymbolConfiguration(pointSize: 12, weight: .semibold))
        config.imagePlacement = .trailing
        config.imagePadding = 5
        config.baseForegroundColor = IOSTheme.textPrimary
        config.titleTextAttributesTransformer = UIConfigurationTextAttributesTransformer { var a = $0; a.font = .systemFont(ofSize: 20, weight: .bold); return a }
        brandButton.configuration = config
        brandButton.showsMenuAsPrimaryAction = true
        brandButton.menu = UIMenu(children: [UIDeferredMenuElement.uncached { [weak self] completion in
            guard let self else { return completion([]) }
            completion(StudioMenus.brandSection(self.app, onPick: { self.app.selectBrand($0) }, onProfile: { self.app.open(.brand($0)) }))
        }])
        brandButton.accessibilityHint = "Markayı değiştirir"
        navigationItem.titleView = brandButton
        navigationItem.largeTitleDisplayMode = .never
        navigationItem.rightBarButtonItem = makeCreateItem()
    }

    /// What the bar last showed: it is rebuilt only when that changes (a new bar button mid-zoom
    /// or mid-scroll relaid the whole navigation bar).
    private var barState: (title: String, filter: PostListFilter)?

    private func renderBar() {
        let name = app.currentBrand?.name ?? (app.brands.isEmpty ? "Marka yok" : "Marka seç")
        if let barState, barState.title == name, barState.filter == model.filter { return }
        barState = (name, model.filter)
        var config = brandButton.configuration
        config?.title = name.count > 20 ? String(name.prefix(19)) + "…" : name
        brandButton.configuration = config
        brandButton.accessibilityLabel = "Marka: \(app.currentBrand?.name ?? "seçilmedi")"
        brandButton.sizeToFit()
        let create = makeCreateItem()
        if model.filter != .all {
            let clearFilter = UIBarButtonItem(title: "\(model.filter.label) ×", primaryAction: UIAction { [weak self] _ in
                self?.model.filter = .all
            })
            clearFilter.accessibilityLabel = "\(model.filter.label) filtresini kaldır"
            navigationItem.rightBarButtonItems = [create, clearFilter].compactMap { $0 }
        } else {
            navigationItem.rightBarButtonItems = [create].compactMap { $0 }
        }
    }

    // MARK: Layout

    private func makeLayout() -> UICollectionViewLayout {
        UICollectionViewCompositionalLayout { [weak self] sectionIndex, environment in
            let width = environment.container.effectiveContentSize.width
            if sectionIndex == 0 {
                // The brand's header (no items; it scrolls away).
                let item = NSCollectionLayoutItem(layoutSize: NSCollectionLayoutSize(widthDimension: .fractionalWidth(1), heightDimension: .absolute(0.1)))
                let group = NSCollectionLayoutGroup.horizontal(layoutSize: NSCollectionLayoutSize(widthDimension: .fractionalWidth(1), heightDimension: .absolute(0.1)), subitems: [item])
                let section = NSCollectionLayoutSection(group: group)
                let header = NSCollectionLayoutBoundarySupplementaryItem(
                    layoutSize: NSCollectionLayoutSize(widthDimension: .fractionalWidth(1), heightDimension: .estimated(170)),
                    elementKind: PostsLayout.profileKind, alignment: .top)
                section.boundarySupplementaryItems = [header]
                return section
            }
            let tab = self?.currentTab ?? .grid
            let spacing: CGFloat = 1.5
            let itemWidth = (width - 2 * spacing) / 3
            let item = NSCollectionLayoutItem(layoutSize: NSCollectionLayoutSize(widthDimension: .fractionalWidth(1 / 3), heightDimension: .fractionalHeight(1)))
            let group = NSCollectionLayoutGroup.horizontal(
                layoutSize: NSCollectionLayoutSize(widthDimension: .fractionalWidth(1), heightDimension: .absolute((itemWidth * tab.tileRatio).rounded())),
                repeatingSubitem: item, count: 3)
            group.interItemSpacing = .fixed(spacing)
            let section = NSCollectionLayoutSection(group: group)
            section.interGroupSpacing = spacing
            // The tabs scroll away with the header (not pinned under the bar).
            let tabs = NSCollectionLayoutBoundarySupplementaryItem(
                layoutSize: NSCollectionLayoutSize(widthDimension: .fractionalWidth(1), heightDimension: .absolute(48)),
                elementKind: PostsLayout.tabsKind, alignment: .top)
            tabs.zIndex = 2
            section.boundarySupplementaryItems = [tabs]
            return section
        }
    }

    private func buildApproveBar() {
        approveBar.translatesAutoresizingMaskIntoConstraints = false
        approveBar.backgroundColor = IOSTheme.elevated
        approveBar.layer.cornerRadius = 26
        approveBar.layer.cornerCurve = .continuous
        approveBar.layer.borderWidth = 1
        approveBar.layer.borderColor = IOSTheme.border.cgColor
        approveBar.layer.shadowColor = UIColor.black.cgColor
        approveBar.layer.shadowOpacity = 0.12
        approveBar.layer.shadowRadius = 16
        approveBar.layer.shadowOffset = CGSize(width: 0, height: 6)
        approveBar.isHidden = true
        approveButton = UIButton.studioPill(title: "Tümünü onayla", kind: .primary) { [weak self] in
            self?.approveAll()
        }
        let row = UIStackView.h([IOSStatusDotView(color: IOSTheme.ink, size: 7), approveLabel, UIView.spacer(), approveButton], spacing: 10)
        approveBar.addSubview(row)
        row.pin(to: approveBar, insets: UIEdgeInsets(top: 8, left: 18, bottom: 8, right: 8))
        view.addSubview(approveBar)
        NSLayoutConstraint.activate([
            approveBar.leadingAnchor.constraint(equalTo: view.leadingAnchor, constant: IOSTheme.gutter),
            approveBar.trailingAnchor.constraint(equalTo: view.trailingAnchor, constant: -IOSTheme.gutter),
            approveBar.bottomAnchor.constraint(equalTo: view.safeAreaLayoutGuide.bottomAnchor, constant: -10),
        ])
        registerForTraitChanges([UITraitUserInterfaceStyle.self]) { (self: Self, _) in
            self.approveBar.layer.borderColor = IOSTheme.border.cgColor
        }
    }

    // MARK: Render

    /// Every post of the brand on the tab matching the active filter, newest day first (undated last).
    private func cards(on tab: PostTab) -> [PostCard] {
        model.board.cards
            .filter { tab.matches($0.content.type) && model.filter.matches($0.state) }
            .sorted { lhs, rhs in
                switch (lhs.day, rhs.day) {
                case let (l?, r?): l != r ? l > r : lhs.title < rhs.title
                case (_?, nil): true
                case (nil, _?): false
                default: lhs.title < rhs.title
                }
            }
    }

    private func render() {
        if app.currentBrandId != lastBrandId {
            lastBrandId = app.currentBrandId
            if isSelecting { setSelecting(false) }
            Task { await model.load() }
        }
        if model.filter != .all, !isPaging, cards(on: currentTab).isEmpty,
           let matchingTab = PostTab.allCases.first(where: { !cards(on: $0).isEmpty }) {
            currentTab = matchingTab
            collectionView.collectionViewLayout.invalidateLayout()
        }
        renderBar()
        let counts = Dictionary(uniqueKeysWithValues: PostTab.allCases.map { ($0, cards(on: $0).count) })
        profile.configureIfChanged(brand: app.currentBrand?.name ?? "Marka seçilmedi", counts: counts, waiting: model.attentionCount, loading: model.isLoading)
        tabs.select(currentTab, animated: false)

        let cards = cards(on: currentTab)
        var newSignatures: [EntityID: Int] = [:]
        for card in cards {
            var hasher = Hasher()
            hasher.combine(card)
            hasher.combine(model.activeJob(for: card.id)?.progressMessage)
            hasher.combine(model.activeJob(for: card.id)?.status)
            hasher.combine(model.slotUploads[card.id])
            newSignatures[card.id] = hasher.finalize()
        }
        let changed = cards.map(\.id).filter { signatures[$0] != nil && signatures[$0] != newSignatures[$0] }
        signatures = newSignatures
        var snapshot = NSDiffableDataSourceSnapshot<Int, EntityID>()
        snapshot.appendSections([0, 1])
        snapshot.appendItems(cards.map(\.id), toSection: 1)
        snapshot.reconfigureItems(changed)
        dataSource.apply(snapshot, animatingDifferences: view.window != nil && !isPaging)
        if isSelecting { restoreSelection() }
        // The feed a grid post opens into measures every caption at once; done here ahead,
        // off the main thread, so the zoom starts without that pause.
        let feedCards = currentTab == .grid ? cards : self.cards(on: .grid)
        let feedWidth = view.bounds.width
        let brand = PostPresentation.brandName(app)
        Task { await PostFeedCell.prepareCaptions(feedCards, brand: brand, feedWidth: feedWidth) }

        if app.connection == .notPaired {
            emptyView.isHidden = false
            if app.isCloud {
                emptyView.configure(icon: "person.crop.circle", title: app.connectionTitle, message: "Postları görmek için Studio hesabınla giriş yap.",
                                    actions: [UIButton.studioPill(title: MacLinkAction.signIn.title, kind: .primary) { [weak self] in self?.app.open(.signIn) }])
            } else {
                emptyView.configure(icon: "laptopcomputer.and.iphone", title: MacLinkState.notPaired.title, message: "Postlar Mac'te üretilir. Mac'teki QR kodu okutarak iPhone'u bağla.",
                                    actions: [UIButton.studioPill(title: MacLinkAction.pair.title, kind: .primary) { [weak self] in self?.app.open(.pair) }])
            }
        } else if let error = model.error, model.board.cards.isEmpty {
            emptyView.isHidden = false
            emptyView.configure(icon: "exclamationmark.triangle", title: "Postlar yüklenemedi", message: error,
                                actions: [UIButton.studioPill(title: "Yeniden dene", kind: .secondary) { [weak self] in Task { await self?.model.load() } }])
        } else if cards.isEmpty && model.hasLoaded && model.filter != .all {
            emptyView.isHidden = false
            emptyView.configure(
                icon: "line.3.horizontal.decrease.circle",
                title: "“\(model.filter.label)” durumunda post yok",
                message: "Bu sekmede seçili filtreye uyan içerik kalmadı.",
                actions: [UIButton.studioPill(title: "Tüm postları göster", kind: .secondary) { [weak self] in self?.model.filter = .all }])
        } else if cards.isEmpty && model.hasLoaded {
            emptyView.isHidden = false
            let what = switch currentTab {
            case .grid: "Henüz gönderi yok"
            case .reels: "Henüz Reels yok"
            case .stories: "Henüz hikâye yok"
            }
            if isClient {
                emptyView.configure(icon: currentTab.symbol, title: what,
                                    message: "Ajansın sana bir post gönderdiğinde burada görünür.")
            } else if let note = app.surface.productionNote {
                emptyView.configure(icon: currentTab.symbol, title: what, message: "Post üretimi Mac'te: \(note).")
            } else {
                emptyView.configure(icon: currentTab.symbol, title: what,
                                    message: "Sohbette “bu ayın postlarını üret” de; plan onaylanınca burada belirir.",
                                    actions: [UIButton.studioPill(title: "Sohbette üret", kind: .primary) { [weak self] in self?.app.open(.newConversation) }])
            }
        } else {
            emptyView.isHidden = true
        }
        emptyView.transform = CGAffineTransform(translationX: pageOffset, y: 0)

        // "Tümünü onayla" is the owner's (checks and hashes); a customer decides post by post.
        let ready = permissions.contains(.approveAsOwner) ? model.approvable.count : 0
        approveBar.isHidden = ready == 0 || isSelecting
        if isSelecting, !model.canShareWithClients { setSelecting(false) }
        approveLabel.text = "\(ready) post onaya hazır"
        approveButton.setPill(title: "Tümünü onayla", kind: .primary, busy: model.isApproving)
        approveButton.isEnabled = !model.isApproving
    }

    // MARK: Tabs: swipe and slide

    private var pageHeading: PostTab { pageAnimator != nil ? (pageTarget ?? currentTab) : currentTab }

    /// Rightward swipes page back while not on the first tab; on it the drawer takes them.
    var blocksDrawerSwipe: Bool { pageHeading != .grid }

    func gestureRecognizerShouldBegin(_ gestureRecognizer: UIGestureRecognizer) -> Bool {
        guard gestureRecognizer === pagePan else { return true }
        let velocity = pagePan.velocity(in: view)
        guard abs(velocity.x) > abs(velocity.y) * 1.2 else { return false }
        if velocity.x < 0 { return pageAnimator != nil || currentTab != .stories }
        return pageHeading != .grid
    }

    @objc private func paged(_ pan: UIPanGestureRecognizer) {
        let width = max(collectionView.bounds.width, 1)
        let dx = pan.translation(in: view).x
        switch pan.state {
        case .began:
            // The distance the finger went before the pan was recognised is not applied at
            // once (the page jumped by it): the page follows from here.
            panBase = interruptPaging() - dx
            pageTarget = nil
        case .changed:
            var offset = panBase + dx
            if (currentTab == .grid && offset > 0) || (currentTab == .stories && offset < 0) { offset *= 0.3 }
            setPage(offset: offset)
        case .ended, .cancelled, .failed:
            let offset = pageOffset
            let velocity = pan.state == .ended ? pan.velocity(in: view).x : 0
            var target = currentTab
            if offset < -width * 0.25 || velocity < -500 {
                target = (neighborSide < 0 ? neighborTab : nil) ?? PostTab(rawValue: currentTab.rawValue + 1) ?? currentTab
            }
            if offset > width * 0.25 || velocity > 500 {
                target = (neighborSide > 0 ? neighborTab : nil) ?? PostTab(rawValue: currentTab.rawValue - 1) ?? currentTab
            }
            slide(to: target, from: offset)
        default:
            break
        }
    }

    /// Space between the two pages while they slide: the same hairline as between the tiles.
    private let pageGap: CGFloat = 1.5
    /// The other tab's tiles, riding right beside the current page while it slides.
    private var neighborPage: UIView?
    private var neighborTab: PostTab?
    /// -1: the neighbour is to the right (the next tab), 1: to the left, 0: none.
    private var neighborSide: CGFloat = 0
    /// Carries the page's offset through the animators, so a catch knows where the page is.
    private lazy var pageTracker: UIView = {
        let tracker = UIView()
        tracker.isUserInteractionEnabled = false
        view.insertSubview(tracker, at: 0)
        return tracker
    }()

    /// The grid's tiles and the empty state moved sideways (the header and the tabs stay), with
    /// the neighbouring tab's page glued to their side.
    private func setPage(offset: CGFloat) {
        // On whole pixels: a page standing between two pixels draws its words soft, then sharp,
        // then soft again as the finger moves (white titles on pictures shimmered).
        let scale = max(traitCollection.displayScale, 1)
        let offset = (offset * scale).rounded() / scale
        pageOffset = offset
        let move = CGAffineTransform(translationX: offset, y: 0)
        for cell in collectionView.visibleCells { cell.transform = move }
        emptyView.transform = move
        pageTracker.transform = move
        let side: CGFloat = offset < 0 ? -1 : (offset > 0 ? 1 : 0)
        // While a finger drags, the side it uncovers decides which tab shows there.
        if pageTarget == nil, side != 0, side != neighborSide {
            showNeighbor(PostTab(rawValue: currentTab.rawValue - Int(side)), side: side)
        }
        let span = collectionView.bounds.width + pageGap
        neighborPage?.transform = CGAffineTransform(translationX: offset - neighborSide * span, y: 0)
        // The underline under the tabs moves with the page (a jump over two tabs covers both).
        let steps = neighborTab.map { CGFloat(abs($0.rawValue - currentTab.rawValue)) } ?? 1
        tabs.follow(CGFloat(currentTab.rawValue) - offset / max(span, 1) * max(steps, 1))
    }

    /// Lays `tab`'s tiles out as its grid would show them at the current scroll, on `side`.
    private func showNeighbor(_ tab: PostTab?, side: CGFloat) {
        neighborPage?.removeFromSuperview()
        neighborPage = nil
        neighborTab = tab
        neighborSide = side
        guard let tab, collectionView.bounds.width > 0 else { return }
        UIView.performWithoutAnimation {
            let width = collectionView.bounds.width
            let itemWidth = (width - 2 * pageGap) / 3
            let rowHeight = (itemWidth * tab.tileRatio).rounded()
            var top: CGFloat = 0
            if collectionView.numberOfItems(inSection: 1) > 0, let first = collectionView.layoutAttributesForItem(at: IndexPath(item: 0, section: 1)) {
                top = first.frame.minY
            } else if let header = collectionView.layoutAttributesForSupplementaryElement(ofKind: PostsLayout.profileKind, at: IndexPath(item: 0, section: 0)) {
                top = header.frame.maxY + 48
            }
            let visibleTop = collectionView.contentOffset.y
            let visibleBottom = visibleTop + collectionView.bounds.height
            let page = UIView(frame: CGRect(x: 0, y: top, width: width, height: max(visibleBottom - top, 0)))
            page.isUserInteractionEnabled = false
            for (index, card) in cards(on: tab).enumerated() {
                let y = CGFloat(index / 3) * (rowHeight + pageGap)
                if top + y > visibleBottom { break }
                if top + y + rowHeight < visibleTop { continue }
                let cell = PostGridCell(frame: CGRect(x: CGFloat(index % 3) * (itemWidth + pageGap), y: y, width: itemWidth, height: rowHeight))
                cell.configure(card: card, images: app.images, job: model.activeJob(for: card.id), upload: model.slotUploads[card.id], designFailed: model.designFailed(card))
                page.addSubview(cell)
                cell.layoutIfNeeded()
            }
            collectionView.insertSubview(page, at: 0)
            neighborPage = page
        }
    }

    private func dropNeighbor() {
        neighborPage?.removeFromSuperview()
        neighborPage = nil
        neighborTab = nil
        neighborSide = 0
    }

    /// Stops a running slide where it is on screen and returns the page's offset. A slide caught
    /// on its way to another tab hands over to that tab at once (its page becomes the current
    /// one, at the same spot on screen), so a quick second swipe carries on from there: from
    /// Hikâye through Reels to Gönderiler without stopping at Reels.
    private func interruptPaging() -> CGFloat {
        if let animator = pageAnimator {
            pageAnimator = nil
            animator.stopAnimation(false)
            animator.finishAnimation(at: .current)
            setPage(offset: pageTracker.transform.tx)
            if let target = pageTarget, target != currentTab, neighborTab == target {
                let onScreen = pageOffset - neighborSide * (collectionView.bounds.width + pageGap)
                let previous = currentTab
                pageTarget = nil
                isPaging = true
                currentTab = target
                collectionView.collectionViewLayout.invalidateLayout()
                render()
                collectionView.layoutIfNeeded()
                isPaging = false
                dropNeighbor()
                // The page it left stays beside it (also after a jump over two tabs).
                if onScreen != 0 { showNeighbor(previous, side: onScreen < 0 ? -1 : 1) }
                setPage(offset: onScreen)
            }
        }
        tabs.select(currentTab, animated: true)
        return pageOffset
    }

    /// To `target`: both pages slide together, side by side, until the other tab's fills the
    /// screen; or back into place. Interruptible at any moment (a new swipe or tap takes over).
    private func slide(to target: PostTab, from offset: CGFloat? = nil) {
        let start = offset ?? interruptPaging()
        if let animator = pageAnimator {
            pageAnimator = nil
            animator.stopAnimation(true)
        }
        let width = max(collectionView.bounds.width, 1)
        tabs.select(target, animated: true)
        pageTarget = target
        guard target != currentTab else {
            setPage(offset: start)
            let back = UIViewPropertyAnimator(duration: 0.32, dampingRatio: 1) { self.setPage(offset: 0) }
            back.addCompletion { [weak self] position in
                guard let self, position == .end, self.pageAnimator === back else { return }
                self.pageAnimator = nil
                self.pageTarget = nil
                self.dropNeighbor()
            }
            pageAnimator = back
            back.startAnimation()
            return
        }
        let side: CGFloat = target.rawValue > currentTab.rawValue ? -1 : 1
        if neighborTab != target || neighborSide != side || neighborPage == nil { showNeighbor(target, side: side) }
        setPage(offset: start)
        let end = side * (width + pageGap)
        let remaining = min(max(abs(end - start) / width, 0.3), 1)
        let across = UIViewPropertyAnimator(duration: 0.38 * remaining, dampingRatio: 1) { self.setPage(offset: end) }
        across.addCompletion { [weak self] position in
            guard let self, position == .end, self.pageAnimator === across else { return }
            self.pageAnimator = nil
            self.pageTarget = nil
            self.isPaging = true
            self.currentTab = target
            self.collectionView.collectionViewLayout.invalidateLayout()
            self.render()
            self.collectionView.layoutIfNeeded()
            self.isPaging = false
            self.dropNeighbor()
            self.setPage(offset: 0)
        }
        pageAnimator = across
        across.startAnimation()
        Haptics.selection()
    }

    // MARK: Prefetching

    /// Pictures of the rows coming into view are fetched and decoded before their tiles show
    /// (off the main thread), so a tile scrolled in finds its picture ready.
    func collectionView(_ collectionView: UICollectionView, prefetchItemsAt indexPaths: [IndexPath]) {
        let width = PostGridCell.pixelWidth
        for path in indexPaths {
            guard let id = dataSource.itemIdentifier(for: path), let card = model.card(id),
                  let asset = PostGridCell.prefetchKey(card) else { continue }
            app.images.load(asset, width: width)
        }
    }

    // MARK: Opening a post

    func collectionView(_ collectionView: UICollectionView, didSelectItemAt indexPath: IndexPath) {
        guard let id = dataSource.itemIdentifier(for: indexPath), let card = model.card(id) else { return }
        if isSelecting {
            if !selectedIds.contains(id) { selectedIds.append(id) }
            Haptics.selection()
            renderSelectBar()
            return
        }
        // A tap opens the post; the tile is not left marked as picked.
        collectionView.deselectItem(at: indexPath, animated: false)
        open(card)
    }

    func collectionView(_ collectionView: UICollectionView, didDeselectItemAt indexPath: IndexPath) {
        guard isSelecting, let id = dataSource.itemIdentifier(for: indexPath) else { return }
        selectedIds.removeAll { $0 == id }
        renderSelectBar()
    }

    /// The tab's posts open like Instagram, the picture zooming out of its tile: the grid as a
    /// feed of posts, Reels one per screen, stories in the story player. A post with no picture
    /// yet opens the editor.
    private func open(_ card: PostCard) {
        guard card.renderedAssetIds.first != nil, !card.needsImage else {
            if isClient {
                // No picture yet: the customer's post page (never the editor).
                PostActions(app: app, host: self).openClientPage(card)
                return
            }
            navigationController?.pushViewController(IOSPostDetailViewController(app: app, card: card), animated: true)
            return
        }
        let tab = currentTab
        let ids = cards(on: tab).map(\.id)
        // The tile a post flies out of and back into; scrolled into view when it is off screen
        // (the feed may close on another post than the one opened).
        let sourceFor: (EntityID) -> UIView? = { [weak self] id in
            guard let self, self.currentTab == tab, let path = self.dataSource.indexPath(for: id) else { return nil }
            if self.collectionView.cellForItem(at: path) == nil || !self.collectionView.bounds.intersects(self.collectionView.layoutAttributesForItem(at: path)?.frame ?? .zero) {
                self.collectionView.scrollToItem(at: path, at: .centeredVertically, animated: false)
                self.collectionView.layoutIfNeeded()
            }
            return (self.collectionView.cellForItem(at: path) as? PostGridCell)?.artworkView
        }
        if navigationController?.delegate == nil { navigationController?.delegate = PhotoViewerNavigationDelegate.shared }
        // Only the chevron on the opened page's back button, as on Instagram.
        navigationItem.backButtonDisplayMode = .minimal
        let page: UIViewController = switch tab {
        case .grid: PostFeedViewController(app: app, ids: ids, start: card.id, sourceFor: sourceFor)
        case .reels: PostReelsViewController(app: app, ids: ids, start: card.id, sourceFor: sourceFor)
        case .stories: PostStoryViewController(app: app, ids: ids, start: card.id, sourceFor: sourceFor)
        }
        // The system's zoom (as in Photos): the tile grows into the page, and the page shrinks
        // back into the tile of the post it shows by then, by the back button, a drag down or
        // the swipe from the edge.
        let options = UIViewController.Transition.ZoomOptions()
        options.alignmentRectProvider = { context in
            guard let page = context.zoomedViewController as? PostZoomPage else { return .zero }
            return page.pictureRect(in: page.view)
        }
        page.preferredTransition = .zoom(options: options) { context in
            (context.zoomedViewController as? PostZoomPage)?.currentSource()
        }
        (page as? PostZoomPage)?.openSignpost = IOSPerf.signposter.beginInterval("PostZoomOpen", id: IOSPerf.signposter.makeSignpostID(), "\(tab.label)")
        navigationController?.pushViewController(page, animated: true)
    }

    func collectionView(_ collectionView: UICollectionView, contextMenuConfigurationForItemsAt indexPaths: [IndexPath], point: CGPoint) -> UIContextMenuConfiguration? {
        guard !isSelecting, let indexPath = indexPaths.first, let id = dataSource.itemIdentifier(for: indexPath), let card = model.card(id) else { return nil }
        let source = collectionView.cellForItem(at: indexPath)
        return UIContextMenuConfiguration(identifier: id as NSString, previewProvider: nil) { [weak self] _ in
            guard let self else { return nil }
            return self.menu(for: card, source: source)
        }
    }

    private func menu(for card: PostCard, source: UIView?) -> UIMenu {
        if isClient {
            // The customer's menu (Onayla, Revize iste, Not bırak), with "Aç" first.
            let open = UIAction(title: "Aç", image: UIImage(systemName: "arrow.up.left.and.arrow.down.right")) { [weak self] _ in self?.open(card) }
            return UIMenu(children: [UIMenu(options: .displayInline, children: [open]), PostActions(app: app, host: self).menu(for: card, source: source)])
        }
        var primary: [UIMenuElement] = [UIAction(title: "Aç", image: UIImage(systemName: "arrow.up.left.and.arrow.down.right")) { [weak self] _ in self?.open(card) }]
        if card.state == .ready, card.approvableHash != nil {
            primary.append(UIAction(title: "Onayla", image: UIImage(systemName: "checkmark.circle")) { [weak self] _ in
                guard let self else { return }
                self.approveGuarded(card)
            })
        }
        if card.state == .generationFailed, let note = app.surface.productionNote {
            primary.append(UIAction(title: "Yeniden dene", subtitle: note, image: UIImage(systemName: "arrow.clockwise"), attributes: .disabled) { _ in })
        } else if card.state == .generationFailed {
            primary.append(UIAction(title: "Yeniden dene", image: UIImage(systemName: "arrow.clockwise")) { [weak self] _ in
                guard let self else { return }
                Task {
                    if await self.model.retryGeneration(card) { Toast.show("Yeniden üretiliyor", in: self.view) } else if let error = self.model.error { self.presentError(error) }
                }
            })
        }
        if !card.slots.isEmpty, !card.isCanvasVersion {
            var slotActions: [UIMenuElement] = [UIAction(title: "Fotoğraflardan", image: UIImage(systemName: "photo")) { [weak self] _ in
                guard let self else { return }
                self.confirmSlotFillIfNeeded(for: card) {
                    ImagePicking.photos(from: self) { images in if let first = images.first { self.model.fillSlot(of: card, with: first) } }
                }
            }]
            if ImagePicking.cameraAvailable {
                slotActions.append(UIAction(title: "Kamerayla çek", image: UIImage(systemName: "camera")) { [weak self] _ in
                    guard let self else { return }
                    self.confirmSlotFillIfNeeded(for: card) {
                        ImagePicking.camera(from: self) { images in if let first = images.first { self.model.fillSlot(of: card, with: first) } }
                    }
                })
            }
            primary.append(UIMenu(title: card.needsImage ? "Görsel ekle" : "Görseli değiştir", image: UIImage(systemName: "photo.badge.plus"), children: slotActions))
        }
        let share: [UIMenuElement] = [
            UIAction(title: "Açıklamayı kopyala", image: UIImage(systemName: "doc.on.doc")) { [weak self] _ in
                UIPasteboard.general.string = card.content.caption
                Toast.show("Açıklama kopyalandı", in: self?.view)
            },
            UIAction(title: "Paylaş", image: UIImage(systemName: "square.and.arrow.up"), attributes: card.renderedAssetIds.isEmpty ? .disabled : []) { [weak self] _ in
                self?.share(card, source: source)
            },
        ]
        let manage: [UIMenuElement] = [
            UIAction(title: "Çoğalt", image: UIImage(systemName: "plus.square.on.square")) { [weak self] _ in
                guard let self else { return }
                Task {
                    if let copy = await self.model.duplicate(card) { Toast.show("“\(copy.title)” oluşturuldu", in: self.view) } else if let error = self.model.error { self.presentError(error) }
                }
            },
            UIAction(title: "Sil…", image: UIImage(systemName: "trash"), attributes: IOSPostsModel.deletionBlocker(card) == nil ? .destructive : [.destructive, .disabled]) { [weak self] _ in
                guard let self else { return }
                self.confirm("“\(card.title)” silinsin mi?", message: IOSPostsModel.deleteMessage, action: "Sil") {
                    Task {
                        if await self.model.delete(card) {
                            Haptics.success()
                            IOSPostsModel.showUndo(for: card, model: self.model, in: self.view)
                        } else if let error = self.model.error { self.presentError(error) }
                    }
                }
            },
        ]
        let actions = PostActions(app: app, host: self)
        var client: [UIMenuElement] = actions.clientShareSection(for: card).map { [$0] } ?? []
        if model.canShareWithClients {
            // Many posts at once (the bulk bar: "Müşteriye gönder").
            client.append(UIMenu(options: .displayInline, children: [
                UIAction(title: "Seç", image: UIImage(systemName: "checkmark.circle")) { [weak self] _ in self?.setSelecting(true, preselect: card.id) },
            ]))
        }
        return UIMenu(children: [UIMenu(options: .displayInline, children: primary)] + client + [
            UIMenu(options: .displayInline, children: share),
            UIMenu(options: .displayInline, children: manage),
        ])
    }

    private func confirmSlotFillIfNeeded(for card: PostCard, proceed: @escaping () -> Void) {
        switch card.content.status {
        case .approved:
            let alert = UIAlertController(
                title: "Onay kaldırılacak",
                message: "“\(card.title)” onaylanmış durumda. Görseli değiştirmek yeni bir sürüm oluşturur ve mevcut onayı düşürür.",
                preferredStyle: .alert)
            alert.addAction(UIAlertAction(title: "Vazgeç", style: .cancel))
            alert.addAction(UIAlertAction(title: "Devam et", style: .destructive) { _ in proceed() })
            present(alert, animated: true)
        case .scheduled:
            let alert = UIAlertController(
                title: "Zamanlama ve onay kaldırılacak",
                message: "“\(card.title)” zamanlanmış durumda. Görseli değiştirmek yeni bir sürüm oluşturur; onay ve zamanlanmış yayınlar iptal edilir.",
                preferredStyle: .alert)
            alert.addAction(UIAlertAction(title: "Vazgeç", style: .cancel))
            alert.addAction(UIAlertAction(title: "Devam et", style: .destructive) { _ in proceed() })
            present(alert, animated: true)
        default:
            proceed()
        }
    }

    private func share(_ card: PostCard, source: UIView?) {
        Task {
            var images: [UIImage] = []
            for id in card.renderedAssetIds {
                if let data = await app.images.data(id), let image = UIImage(data: data) { images.append(image) }
            }
            guard !images.isEmpty else { return presentError("Görsel indirilemedi.") }
            FileSharing.share(images + [card.content.caption], from: self, source: source)
        }
    }
}

/// Element kinds of the Postlar layout.
enum PostsLayout {
    static let profileKind = "posts-profile"
    static let tabsKind = "posts-tabs"
}

// MARK: - Brand header

/// The brand at the top, like an Instagram profile: its initial in a ring, its name, the number
/// of posts, Reels and stories, and two wide buttons.
final class PostsProfileHeader: UIView {
    var onCreate: (() -> Void)?
    var onCalendar: (() -> Void)?
    /// The first wide button: "Sohbette üret" (the owner, Admins) or "Onay bekleyenler" (the
    /// customer).
    private(set) var create: UIButton!
    /// Mac kapalı ("Mac açılınca yapılacak"): "Sohbette üret" stays, passive, with this text.
    var productionNote: String? {
        didSet {
            guard productionNote != oldValue, !isClient else { return }
            create.setPill(title: productionNote ?? "Sohbette üret", kind: .secondary)
            create.isEnabled = productionNote == nil
            shown = nil
        }
    }
    /// The customer's header: its own words for what waits on it.
    var isClient = false {
        didSet {
            guard isClient != oldValue else { return }
            create.setPill(title: isClient ? "Onay bekleyenler" : "Sohbette üret", kind: .secondary)
            shown = nil
        }
    }

    private let avatar = UILabel()
    private let ring = UIView()
    private let nameLabel = UILabel.studio("", size: 17, weight: .semibold, style: .headline)
    private let waitingLabel = UILabel.studio("", size: 14, color: IOSTheme.textSecondary, lines: 2, style: .subheadline)
    private let countStack = UIStackView()
    private let spinner = UIActivityIndicatorView(style: .medium)

    override init(frame: CGRect) {
        super.init(frame: frame)
        translatesAutoresizingMaskIntoConstraints = false
        ring.translatesAutoresizingMaskIntoConstraints = false
        ring.layer.cornerRadius = 43
        ring.layer.borderWidth = 2.5
        ring.layer.borderColor = IOSTheme.accent.cgColor
        avatar.translatesAutoresizingMaskIntoConstraints = false
        avatar.font = .systemFont(ofSize: 32, weight: .bold)
        avatar.textAlignment = .center
        avatar.textColor = IOSTheme.textPrimary
        avatar.backgroundColor = IOSTheme.fill
        avatar.layer.cornerRadius = 38
        avatar.clipsToBounds = true
        ring.addSubview(avatar)
        NSLayoutConstraint.activate([
            ring.widthAnchor.constraint(equalToConstant: 86),
            ring.heightAnchor.constraint(equalToConstant: 86),
            avatar.widthAnchor.constraint(equalToConstant: 76),
            avatar.heightAnchor.constraint(equalToConstant: 76),
            avatar.centerXAnchor.constraint(equalTo: ring.centerXAnchor),
            avatar.centerYAnchor.constraint(equalTo: ring.centerYAnchor),
        ])
        countStack.axis = .horizontal
        countStack.distribution = .fillEqually
        countStack.spacing = 8
        spinner.hidesWhenStopped = true
        let nameRow = UIStackView.h([nameLabel, spinner, UIView.spacer()], spacing: 6)
        let right = UIStackView.v([nameRow, countStack], spacing: 6)
        let top = UIStackView.h([ring, right], spacing: 18, alignment: .center)

        create = UIButton.studioPill(title: "Sohbette üret", kind: .secondary) { [weak self] in self?.onCreate?() }
        let calendar = UIButton.studioPill(title: "Takvim", kind: .secondary) { [weak self] in self?.onCalendar?() }
        let buttons = UIStackView.h([create, calendar], spacing: 8)
        buttons.distribution = .fillEqually
        let stack = UIStackView.v([top, waitingLabel, buttons], spacing: 12)
        addSubview(stack)
        stack.pin(to: self, insets: UIEdgeInsets(top: 8, left: IOSTheme.gutter, bottom: 14, right: IOSTheme.gutter))
        registerForTraitChanges([UITraitUserInterfaceStyle.self]) { (self: Self, _) in
            self.ring.layer.borderColor = IOSTheme.accent.cgColor
        }
    }

    required init?(coder: NSCoder) { fatalError("not used") }

    private var shown: (brand: String, counts: [PostTab: Int], waiting: Int, loading: Bool)?

    /// `configure` when something changed (the grid renders often; the counts were rebuilt as
    /// new labels each time).
    func configureIfChanged(brand: String, counts: [PostTab: Int], waiting: Int, loading: Bool) {
        if let shown, shown.brand == brand, shown.counts == counts, shown.waiting == waiting, shown.loading == loading { return }
        shown = (brand, counts, waiting, loading)
        configure(brand: brand, counts: counts, waiting: waiting, loading: loading)
    }

    func configure(brand: String, counts: [PostTab: Int], waiting: Int, loading: Bool) {
        nameLabel.text = brand
        avatar.text = String(brand.prefix(1)).uppercased(with: Locale(identifier: "tr_TR"))
        loading ? spinner.startAnimating() : spinner.stopAnimating()
        waitingLabel.text = waiting > 0 ? (isClient ? "\(waiting) post onayını bekliyor" : "\(waiting) post seni bekliyor (onay ya da görsel)") : nil
        waitingLabel.isHidden = waiting == 0
        ring.layer.borderColor = (waiting > 0 ? IOSTheme.accent : IOSTheme.border).cgColor
        countStack.removeAllArranged()
        for (tab, title) in [(PostTab.grid, "gönderi"), (.reels, "reels"), (.stories, "hikâye")] {
            let number = UILabel.studio("\(counts[tab] ?? 0)", size: 17, weight: .semibold, style: .headline)
            let label = UILabel.studio(title, size: 14, color: IOSTheme.textSecondary, style: .subheadline)
            let column = UIStackView.v([number, label], spacing: 0)
            column.isAccessibilityElement = true
            column.accessibilityLabel = "\(counts[tab] ?? 0) \(title)"
            countStack.addArrangedSubview(column)
        }
    }
}

// MARK: - Tabs

/// Gönderiler / Reels / Hikâyeler as icons with a sliding underline (pinned under the bar).
final class PostsTabBar: UIView {
    var onSelect: ((PostTab) -> Void)?
    private var buttons: [UIButton] = []
    private let underline = UIView()
    private var selected: PostTab = .grid

    override init(frame: CGRect) {
        super.init(frame: frame)
        translatesAutoresizingMaskIntoConstraints = false
        backgroundColor = IOSTheme.canvas
        let row = UIStackView()
        row.axis = .horizontal
        row.distribution = .fillEqually
        row.translatesAutoresizingMaskIntoConstraints = false
        for tab in PostTab.allCases {
            let button = UIButton(type: .system)
            button.setImage(tab.instaIcon.image(24), for: .normal)
            button.accessibilityLabel = tab.label
            button.addAction(UIAction { [weak self] _ in self?.onSelect?(tab) }, for: .touchUpInside)
            buttons.append(button)
            row.addArrangedSubview(button)
        }
        addSubview(row)
        row.pin(to: self)
        underline.backgroundColor = IOSTheme.textPrimary
        addSubview(underline)
        select(.grid, animated: false)
    }

    required init?(coder: NSCoder) { fatalError("not used") }

    override func layoutSubviews() {
        super.layoutSubviews()
        placeUnderline()
    }

    /// Where the underline stands, in tabs (1.5 = halfway between Reels and stories). The page
    /// drives it, so it moves with the finger and with the page's animations.
    private var position: CGFloat = 0

    /// Lights `tab`'s icon (the underline follows the page, see `follow`).
    func select(_ tab: PostTab, animated: Bool) {
        selected = tab
        for (index, button) in buttons.enumerated() {
            button.tintColor = index == tab.rawValue ? IOSTheme.textPrimary : IOSTheme.textTertiary
            button.accessibilityTraits = index == tab.rawValue ? [.button, .selected] : .button
        }
    }

    func follow(_ position: CGFloat) {
        let last = CGFloat(PostTab.allCases.count - 1)
        self.position = min(max(position, 0), last)
        if let nearest = PostTab(rawValue: Int(self.position.rounded())), nearest != selected { select(nearest, animated: false) }
        placeUnderline()
    }

    private func placeUnderline() {
        guard bounds.width > 0 else { return }
        let width = bounds.width / CGFloat(PostTab.allCases.count)
        underline.frame = CGRect(x: width * position + width * 0.18, y: bounds.height - 1.5, width: width * 0.64, height: 1.5)
    }
}

// MARK: - Tile

/// One tile of the grid: the rendered picture (or the post's title on its tone while it has
/// none), a carousel / Reels mark at the top right, a status dot at the top left and a badge
/// while it is being made.
final class PostGridCell: UICollectionViewCell {
    /// About how wide a tile is on an iPhone (three columns), in points: grids load thumbnails.
    static let displayWidth: CGFloat = 140
    private let imageView = IOSAssetImageView(store: nil, cornerRadius: 0, displayWidth: PostGridCell.displayWidth)
    private let placeholder = UIStackView()
    private let titleLabel = UILabel.studio("", size: 12, weight: .heavy, lines: 5, style: .caption1)
    private let slotHint = UILabel.studio("+ Görsel", size: 11, weight: .semibold, color: IOSTheme.accent, style: .caption2)
    private let kindMark = UIImageView()
    private let dot = IOSStatusDotView(size: 8)
    private let badge = UIView()
    private let badgeSpinner = UIActivityIndicatorView(style: .medium)
    private let badgeLabel = UILabel.studio("", size: 10, weight: .semibold, color: .white, style: .caption2)
    /// The customer's decision (bottom right, the Mac's colours) and "Yeni sürüm müşteriye
    /// gitmedi"; from the list's own `clientShare` (no request per tile).
    private let clientPill = ClientSharePill()
    private let stalePill = ClientSharePill()
    private let clientStack = UIStackView()
    private var clientBottomToTile: NSLayoutConstraint!
    private var clientBottomToBadge: NSLayoutConstraint!
    /// The tick of a picked tile (the bulk bar).
    private let check = UIImageView(image: UIImage(systemName: "checkmark.circle.fill", withConfiguration: UIImage.SymbolConfiguration(pointSize: 20, weight: .semibold)))

    override var isSelected: Bool {
        didSet {
            guard isSelected != oldValue else { return }
            check.isHidden = !isSelected
            contentView.alpha = isSelected ? 0.82 : 1
        }
    }

    /// The tile's customer labels as shown (tests read them).
    var clientLabels: [String] { [clientPill, stalePill].filter { !$0.isHidden }.compactMap(\.text) }

    /// The picture the viewer zooms out of and back into.
    var artworkView: UIView { imageView }

    override init(frame: CGRect) {
        super.init(frame: frame)
        contentView.clipsToBounds = true
        // Laid out by hand (`artworkFrame`): the whole design at its own ratio, never cropped.
        imageView.translatesAutoresizingMaskIntoConstraints = true
        imageView.backgroundColor = .clear
        // The frame follows the picture itself once it is shown (see `shownAspect`).
        imageView.onImageSizeChange = { [weak self] in self?.setNeedsLayout() }
        contentView.addSubview(imageView)

        placeholder.axis = .vertical
        placeholder.alignment = .leading
        placeholder.spacing = 4
        placeholder.translatesAutoresizingMaskIntoConstraints = false
        placeholder.addArrangedSubview(titleLabel)
        placeholder.addArrangedSubview(UIView.spacer())
        placeholder.addArrangedSubview(slotHint)
        contentView.addSubview(placeholder)
        placeholder.pin(to: contentView, insets: UIEdgeInsets(top: 24, left: 8, bottom: 10, right: 8))

        kindMark.translatesAutoresizingMaskIntoConstraints = false
        kindMark.tintColor = .white
        kindMark.layer.shadowColor = UIColor.black.cgColor
        kindMark.layer.shadowOpacity = 0.35
        kindMark.layer.shadowRadius = 3
        kindMark.layer.shadowOffset = .zero
        // The same shadow, drawn once into a bitmap: a shadow without a path was worked out
        // again offscreen on every frame while the grid scrolled (every Reels tile carries one).
        kindMark.layer.shouldRasterize = true
        kindMark.layer.rasterizationScale = UITraitCollection.current.displayScale > 0 ? UITraitCollection.current.displayScale : 3
        contentView.addSubview(kindMark)
        dot.translatesAutoresizingMaskIntoConstraints = false
        dot.layer.borderColor = UIColor.white.cgColor
        dot.layer.borderWidth = 1.5
        contentView.addSubview(dot)

        badge.translatesAutoresizingMaskIntoConstraints = false
        badge.backgroundColor = UIColor.black.withAlphaComponent(0.6)
        badge.layer.cornerRadius = 10
        badgeSpinner.color = .white
        badgeSpinner.transform = CGAffineTransform(scaleX: 0.55, y: 0.55)
        let badgeRow = UIStackView.h([badgeSpinner, badgeLabel], spacing: 0)
        badge.addSubview(badgeRow)
        badgeRow.pin(to: badge, insets: UIEdgeInsets(top: 2, left: 2, bottom: 2, right: 7))
        contentView.addSubview(badge)

        clientStack.axis = .vertical
        clientStack.alignment = .trailing
        clientStack.spacing = 3
        clientStack.translatesAutoresizingMaskIntoConstraints = false
        clientStack.isUserInteractionEnabled = false
        clientStack.addArrangedSubview(clientPill)
        clientStack.addArrangedSubview(stalePill)
        clientPill.isHidden = true
        stalePill.isHidden = true
        clientStack.isHidden = true
        contentView.addSubview(clientStack)
        clientBottomToTile = clientStack.bottomAnchor.constraint(equalTo: contentView.bottomAnchor, constant: -6)
        clientBottomToBadge = clientStack.bottomAnchor.constraint(equalTo: badge.topAnchor, constant: -4)
        check.translatesAutoresizingMaskIntoConstraints = false
        check.tintColor = IOSTheme.accent
        check.backgroundColor = .white
        check.layer.cornerRadius = 11
        check.isHidden = true
        contentView.addSubview(check)
        NSLayoutConstraint.activate([
            clientStack.trailingAnchor.constraint(equalTo: contentView.trailingAnchor, constant: -6),
            clientStack.leadingAnchor.constraint(greaterThanOrEqualTo: contentView.leadingAnchor, constant: 6),
            clientBottomToTile,
            check.centerXAnchor.constraint(equalTo: contentView.centerXAnchor),
            check.centerYAnchor.constraint(equalTo: contentView.centerYAnchor),
            kindMark.topAnchor.constraint(equalTo: contentView.topAnchor, constant: 7),
            kindMark.trailingAnchor.constraint(equalTo: contentView.trailingAnchor, constant: -7),
            dot.topAnchor.constraint(equalTo: contentView.topAnchor, constant: 8),
            dot.leadingAnchor.constraint(equalTo: contentView.leadingAnchor, constant: 8),
            badge.leadingAnchor.constraint(equalTo: contentView.leadingAnchor, constant: 6),
            badge.bottomAnchor.constraint(equalTo: contentView.bottomAnchor, constant: -6),
            badge.trailingAnchor.constraint(lessThanOrEqualTo: contentView.trailingAnchor, constant: -6),
        ])
        isAccessibilityElement = true
        accessibilityTraits = .button
    }

    required init?(coder: NSCoder) { fatalError("not used") }

    override func prepareForReuse() {
        super.prepareForReuse()
        transform = .identity
    }

    /// The design's width / height (a 1080×1350 slide: 0.8); nil until the version is known.
    private var artworkAspect: CGFloat?

    override func layoutSubviews() {
        super.layoutSubviews()
        imageView.frame = Self.artworkFrame(aspect: shownAspect, in: contentView.bounds)
    }

    /// The ratio the design is fitted by: the picture's own once it is shown (a version whose
    /// slide size differs from its render, a 1080×1080 slide rendered 1080×1350, was otherwise
    /// filled into the wrong frame and lost its top and bottom), else the version's slide.
    var shownAspect: CGFloat? {
        Self.fittingAspect(image: imageView.isHidden ? nil : imageView.image?.size, slide: artworkAspect)
    }

    static func fittingAspect(image: CGSize?, slide: CGFloat?) -> CGFloat? {
        if let image, image.width > 0, image.height > 0 { return image.width / image.height }
        return slide
    }

    /// The asset the tile shows and the pixel width it loads (the grid prefetches the same).
    static func prefetchKey(_ card: PostCard) -> EntityID? {
        guard let rendered = card.renderedAssetIds.first, !card.needsImage else { return nil }
        return rendered
    }

    static var pixelWidth: Int {
        AssetThumbnail.width(points: Double(displayWidth), scale: Double(UITraitCollection.current.displayScale))
    }

    /// Where the design sits in a tile: the whole picture at its own ratio, as large as fits,
    /// centred (a 4:5 post in a 3:4 tile gets thin bands above and below in the post's tone
    /// instead of losing its sides). Without a known ratio it fills the tile.
    static func artworkFrame(aspect: CGFloat?, in bounds: CGRect) -> CGRect {
        guard let aspect, aspect.isFinite, aspect > 0, bounds.width > 0, bounds.height > 0 else { return bounds }
        let tileAspect = bounds.width / bounds.height
        var size = bounds.size
        if aspect > tileAspect {
            size.height = bounds.width / aspect
        } else {
            size.width = bounds.height * aspect
        }
        let scale = UITraitCollection.current.displayScale > 0 ? UITraitCollection.current.displayScale : 2
        size.width = (size.width * scale).rounded() / scale
        size.height = (size.height * scale).rounded() / scale
        let origin = CGPoint(x: bounds.minX + ((bounds.width - size.width) / 2 * scale).rounded() / scale,
                             y: bounds.minY + ((bounds.height - size.height) / 2 * scale).rounded() / scale)
        return CGRect(origin: origin, size: size)
    }

    func configure(card: PostCard, images: IOSImageStore, job: Job?, upload: Double?, designFailed: Bool = false) {
        imageView.store = images
        let rendered = card.renderedAssetIds.first
        let showImage = rendered != nil && !card.needsImage
        if showImage { imageView.assetId = rendered }
        let aspect = PostPresentation.aspect(card)
        if aspect != artworkAspect {
            artworkAspect = aspect
            setNeedsLayout()
        }
        // The post has a design but its version has not arrived yet: a quiet tile, never the
        // title placeholder (it flashed before the real picture).
        let designLoading = card.content.currentVersion != nil && card.version == nil
        if imageView.isHidden == showImage { setNeedsLayout() }
        imageView.isHidden = !showImage
        placeholder.isHidden = showImage || designLoading
        switch designLoading ? .muted : card.placeholderTone {
        case .light: contentView.backgroundColor = IOSTheme.postLight
        case .dark: contentView.backgroundColor = IOSTheme.postDark
        case .muted: contentView.backgroundColor = IOSTheme.postMuted
        }
        titleLabel.text = TurkishFormat.upper(card.title)
        titleLabel.textColor = card.placeholderTone == .dark ? .white : (card.placeholderTone == .light ? .black : IOSTheme.textPrimary)
        // A design the phone could not read says so (not a silent placeholder); pulling the
        // grid down loads it again.
        slotHint.text = designFailed ? "Tasarım yüklenemedi · aşağı çekip yenile" : "+ Görsel"
        slotHint.textColor = designFailed ? titleLabel.textColor.withAlphaComponent(0.7) : IOSTheme.accent
        slotHint.numberOfLines = designFailed ? 3 : 1
        slotHint.isHidden = !(card.needsImage || designFailed)

        let mark: String? = switch card.content.type {
        case .carousel: "square.fill.on.square.fill"
        case .reel: "play.fill"
        default: card.renderedAssetIds.count > 1 ? "square.fill.on.square.fill" : nil
        }
        kindMark.image = mark.map { UIImage(systemName: $0, withConfiguration: UIImage.SymbolConfiguration(pointSize: 14, weight: .semibold)) } ?? nil
        kindMark.isHidden = mark == nil
        // Published posts carry no dot (they are simply on the profile); the rest show their state.
        dot.dotColor = card.state.tone.uiColor
        dot.isHidden = card.state == .published

        var badgeText: String?
        if let upload {
            badgeText = upload >= 1 ? "Yerleştiriliyor" : "%\(Int(upload * 100))"
        } else if let job {
            badgeText = job.type == .contentRender ? "Render" : (job.status == .queued ? "Sırada" : "Üretiliyor")
        } else if card.state == .generating {
            badgeText = "Üretiliyor"
        }
        // A generated picture waits for the owner's word (docs/URETIM-RESIM.md §12).
        let waitsForApproval = badgeText == nil && card.content.waitingApprovals > 0
        if waitsForApproval { badgeText = "Onay bekliyor" }
        badge.isHidden = badgeText == nil
        badge.backgroundColor = waitsForApproval ? IOSTheme.accent : UIColor.black.withAlphaComponent(0.6)
        badgeLabel.text = badgeText
        badgeSpinner.isHidden = waitsForApproval
        badgeText == nil || waitsForApproval ? badgeSpinner.stopAnimating() : badgeSpinner.startAnimating()

        // The customer's labels (the owner's and Admins' cards; nothing for automatic shares).
        let clientText = card.client == nil ? ClientShareRules.tileText(card.clientShare) : nil
        let stale = card.client == nil ? ClientShareRules.staleLabel(card.clientShare) : nil
        if let clientText { clientPill.set(clientText.text, tone: clientText.tone) }
        clientPill.isHidden = clientText == nil
        if let stale { stalePill.set(stale.text, tone: stale.tone) }
        stalePill.isHidden = stale == nil
        clientStack.isHidden = clientText == nil && stale == nil
        let aboveBadge = !badge.isHidden
        if clientBottomToBadge.isActive != aboveBadge {
            clientBottomToTile.isActive = !aboveBadge
            clientBottomToBadge.isActive = aboveBadge
        }
        let clientWords = [clientText?.text, stale?.text].compactMap { $0 }.map { ", \($0)" }.joined()

        accessibilityLabel = "\(card.title), \(card.day.map(TurkishFormat.longDay) ?? "tarih yok"), \(card.statusLabel)\(badgeText.map { ", \($0)" } ?? "")\(clientWords)"
        accessibilityHint = "Postu açar. Daha fazla işlem için basılı tut."
    }
}

// MARK: - Picking many posts (the bulk bar)

extension IOSPostsViewController {
    fileprivate func buildSelectBar() {
        selectBar.translatesAutoresizingMaskIntoConstraints = false
        selectBar.backgroundColor = IOSTheme.elevated
        selectBar.layer.cornerRadius = 26
        selectBar.layer.cornerCurve = .continuous
        selectBar.layer.borderWidth = 1
        selectBar.layer.borderColor = IOSTheme.border.cgColor
        selectBar.layer.shadowColor = UIColor.black.cgColor
        selectBar.layer.shadowOpacity = 0.12
        selectBar.layer.shadowRadius = 16
        selectBar.layer.shadowOffset = CGSize(width: 0, height: 6)
        selectBar.isHidden = true
        selectSendButton = UIButton.studioPill(title: "Müşteriye gönder", kind: .primary, image: "person.crop.circle.badge.checkmark") {}
        selectSendButton.showsMenuAsPrimaryAction = true
        selectSendButton.menu = UIMenu(title: "Müşteriye gönder", children: [
            UIAction(title: "Onay için gönder…", image: UIImage(systemName: "checkmark.seal")) { [weak self] _ in self?.sendPickedToClient(.approval) },
            UIAction(title: "Bilgi için gönder…", image: UIImage(systemName: "info.circle")) { [weak self] _ in self?.sendPickedToClient(.info) },
        ])
        selectSendButton.accessibilityLabel = "Seçilenleri müşteriye gönder"
        let cancel = UIButton.studioPill(title: "Vazgeç", kind: .secondary) { [weak self] in self?.setSelecting(false) }
        selectLabel.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)
        let row = UIStackView.h([selectLabel, UIView.spacer(), cancel, selectSendButton], spacing: 8)
        selectBar.addSubview(row)
        row.pin(to: selectBar, insets: UIEdgeInsets(top: 8, left: 18, bottom: 8, right: 8))
        view.addSubview(selectBar)
        NSLayoutConstraint.activate([
            selectBar.leadingAnchor.constraint(equalTo: view.leadingAnchor, constant: IOSTheme.gutter),
            selectBar.trailingAnchor.constraint(equalTo: view.trailingAnchor, constant: -IOSTheme.gutter),
            selectBar.bottomAnchor.constraint(equalTo: view.safeAreaLayoutGuide.bottomAnchor, constant: -10),
        ])
        registerForTraitChanges([UITraitUserInterfaceStyle.self]) { (self: Self, _) in
            self.selectBar.layer.borderColor = IOSTheme.border.cgColor
        }
    }

    /// Picking starts (from a tile's "Seç") or ends (Vazgeç, a send, another brand).
    func setSelecting(_ on: Bool, preselect: EntityID? = nil) {
        guard on != isSelecting || preselect != nil else { return }
        isSelecting = on && model.canShareWithClients
        for path in collectionView.indexPathsForSelectedItems ?? [] { collectionView.deselectItem(at: path, animated: false) }
        selectedIds = []
        collectionView.allowsMultipleSelection = isSelecting
        if isSelecting, let preselect, let path = dataSource.indexPath(for: preselect) {
            selectedIds = [preselect]
            collectionView.selectItem(at: path, animated: false, scrollPosition: [])
        }
        approveBar.isHidden = isSelecting || approveBar.isHidden
        renderSelectBar()
        if !isSelecting { render() }
    }

    /// The picked tiles stay marked after the grid's snapshot changes (another tab, a refresh).
    fileprivate func restoreSelection() {
        let selected = Set(collectionView.indexPathsForSelectedItems ?? [])
        for id in selectedIds {
            guard let path = dataSource.indexPath(for: id), !selected.contains(path) else { continue }
            collectionView.selectItem(at: path, animated: false, scrollPosition: [])
        }
    }

    fileprivate func renderSelectBar() {
        selectBar.isHidden = !isSelecting
        selectLabel.text = selectedIds.isEmpty ? "Post seç" : "\(selectedIds.count) post seçili"
        selectSendButton.isEnabled = !selectedIds.isEmpty
    }

    /// The picked posts as cards, in the order they were picked.
    var pickedCards: [PostCard] { selectedIds.compactMap { model.card($0) } }

    /// "Müşteriye gönder" for the picked posts: the send sheet with those that can go; the rest
    /// (no version, being made, in the trash) are listed in the result with their reasons.
    func sendPickedToClient(_ mode: ClientShareMode) {
        let (take, skip) = ClientShareRules.bulkSendable(pickedCards) { [model] in model.isGenerating($0) }
        guard !take.isEmpty else {
            present(ClientShareResultAlert.make(ClientBulkSendResult(mode: mode, sent: 0, skipped: skip)), animated: true)
            return
        }
        PostActions(app: app, host: self).sendToClient(take, mode: mode, skipped: skip, bulk: true) { [weak self] in
            self?.setSelecting(false)
        }
    }
}

// MARK: - Approving with the checks

extension IOSPostsViewController {
    /// One post: ask first when its checks found problems, still run, or never ran.
    fileprivate func approveGuarded(_ card: PostCard) {
        Task {
            let gate = await model.approvalGates([card])[card.id] ?? .clear
            let approve: (Bool) -> Void = { acknowledging in
                Task {
                    if await self.model.approve(card, acknowledgingChecks: acknowledging) { Haptics.success() } else if let error = self.model.error { self.presentError(error) }
                }
            }
            guard let question = gate.question else {
                approve(false)
                return
            }
            // "Yine de onayla": the approval tells the API the user saw the checks (E7).
            confirm(question.title, message: "\(card.title)\n\(question.message ?? "")", action: "Yine de onayla", destructive: false) { approve(true) }
        }
    }

    /// "Tümünü onayla": posts whose checks are not clear are named, and can be left out.
    fileprivate func approveAll() {
        let cards = model.approvable
        let count = cards.count
        Task {
            let gates = await model.approvalGates(cards)
            let flagged = cards.filter { gates[$0.id]?.question != nil }
            let run = { (only: Set<EntityID>?, acknowledged: Set<EntityID>) in
                let approving = only?.count ?? count
                Task {
                    await self.model.approveReady(only: only, acknowledged: acknowledged)
                    if let error = self.model.error { self.presentError(error) } else {
                        Haptics.success()
                        Toast.show("\(approving) post onaylandı", in: self.view)
                    }
                }
            }
            guard !flagged.isEmpty else {
                confirm("\(count) post onaylansın mı?", message: "Her post gördüğün sürümün özetiyle (hash) onaylanır.", action: "Onayla", destructive: false) { run(nil, []) }
                return
            }
            let names = flagged.prefix(5).map { card -> String in
                switch gates[card.id] {
                case .problems(let checkRun): "• \(card.title): \(checkRun.blocking) sorun"
                case .running: "• \(card.title): kontroller sürüyor"
                case .notChecked: "• \(card.title): kontrol edilmedi"
                default: "• \(card.title): kontroller okunamadı"
                }
            }
            let more = flagged.count > 5 ? "\n… ve \(flagged.count - 5) post daha" : ""
            let alert = UIAlertController(
                title: "\(flagged.count) postun kontrolleri temiz değil",
                message: names.joined(separator: "\n") + more, preferredStyle: .alert)
            let clean = Set(cards.map(\.id)).subtracting(flagged.map(\.id))
            if !clean.isEmpty {
                alert.addAction(UIAlertAction(title: "Yalnızca sorunsuz \(clean.count) postu onayla", style: .default) { _ in run(clean, []) })
            }
            // "Yine de": the flagged posts' approvals tell the API the user saw their checks (E7).
            alert.addAction(UIAlertAction(title: "Yine de \(count) postu onayla", style: .destructive) { _ in run(nil, Set(flagged.map(\.id))) })
            alert.addAction(UIAlertAction(title: "Vazgeç", style: .cancel))
            present(alert, animated: true)
        }
    }
}
