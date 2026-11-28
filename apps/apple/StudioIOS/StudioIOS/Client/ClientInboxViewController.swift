import StudioKit
import StudioUI
import UIKit

/// "Onay bekleyenler", the opening tab: the posts waiting for the customer's decision, each
/// with one-tap "Onayla" and "Revize iste"; under them the ones sent back for changes.
final class ClientInboxViewController: UIViewController, UICollectionViewDelegate {
    enum Section: Int { case awaiting, changes }

    let app: IOSClientModel
    private(set) var collectionView: UICollectionView!
    private var dataSource: UICollectionViewDiffableDataSource<Section, EntityID>!
    private let emptyView = EmptyStateView()
    private let offline = OfflineBanner()
    private let brandButton: UIButton
    private var observation: StudioObservationToken?
    private var signatures: [EntityID: Int] = [:]

    init(app: IOSClientModel) {
        self.app = app
        brandButton = BrandTitle.make(app: app)
        super.init(nibName: nil, bundle: nil)
        title = "Onay bekleyenler"
    }

    required init?(coder: NSCoder) { fatalError("not used") }

    override func viewDidLoad() {
        super.viewDidLoad()
        view.backgroundColor = StudioTheme.canvas
        navigationItem.titleView = brandButton
        navigationItem.rightBarButtonItem = UIBarButtonItem(image: UIImage(systemName: "tray.and.arrow.up"), primaryAction: UIAction { [weak self] _ in
            guard let self else { return }
            self.navigationController?.pushViewController(ClientUploadsViewController(app: self.app), animated: true)
        })
        navigationItem.rightBarButtonItem?.accessibilityLabel = "Malzeme gönder"

        var layoutConfig = UICollectionLayoutListConfiguration(appearance: .plain)
        layoutConfig.showsSeparators = false
        layoutConfig.backgroundColor = StudioTheme.canvas
        layoutConfig.headerMode = .supplementary
        collectionView = UICollectionView(frame: .zero, collectionViewLayout: UICollectionViewCompositionalLayout.list(using: layoutConfig))
        collectionView.translatesAutoresizingMaskIntoConstraints = false
        collectionView.delegate = self
        collectionView.alwaysBounceVertical = true
        view.addSubview(collectionView)
        collectionView.pin(to: view)

        let cellRegistration = UICollectionView.CellRegistration<InboxCardCell, EntityID> { [weak self] cell, _, id in
            guard let self, let post = self.app.post(id) else { return }
            cell.configure(post, images: self.app.images)
            cell.onApprove = { [weak self] in self?.approve(id) }
            cell.onRequestChanges = { [weak self] in self?.requestChanges(id) }
        }
        dataSource = UICollectionViewDiffableDataSource(collectionView: collectionView) { collectionView, indexPath, id in
            collectionView.dequeueConfiguredReusableCell(using: cellRegistration, for: indexPath, item: id)
        }
        let header = UICollectionView.SupplementaryRegistration<UICollectionViewListCell>(elementKind: UICollectionView.elementKindSectionHeader) { [weak self] cell, _, indexPath in
            guard let self, let section = self.dataSource.sectionIdentifier(for: indexPath.section) else { return }
            var content = UIListContentConfiguration.header()
            let count = self.dataSource.snapshot().numberOfItems(inSection: section)
            content.text = section == .awaiting
                ? (count == 1 ? "1 post kararını bekliyor" : "\(count) post kararını bekliyor")
                : "Revize istediklerin · ajansta"
            content.textProperties.font = StudioTheme.font(13, .semibold, style: .footnote)
            content.textProperties.color = StudioTheme.textSecondary
            cell.contentConfiguration = content
            cell.backgroundConfiguration = .clear()
        }
        dataSource.supplementaryViewProvider = { collectionView, _, indexPath in
            collectionView.dequeueConfiguredReusableSupplementary(using: header, for: indexPath)
        }

        let refresh = UIRefreshControl()
        refresh.addAction(UIAction { [weak self, weak refresh] _ in
            guard let self else { return }
            Task {
                await self.app.refresh(force: true)
                refresh?.endRefreshing()
            }
        }, for: .valueChanged)
        collectionView.refreshControl = refresh

        emptyView.translatesAutoresizingMaskIntoConstraints = false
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
        observation = observeStudio { [weak self] in self?.render() }
    }

    override func viewWillAppear(_ animated: Bool) {
        super.viewWillAppear(animated)
        Task { await app.refreshContents(force: false) }
    }

    private func render() {
        BrandTitle.update(brandButton, app: app)
        let awaiting = app.awaiting
        let changes = app.changesRequested
        offline.isHidden = !app.isOffline
        var snapshot = NSDiffableDataSourceSnapshot<Section, EntityID>()
        if !awaiting.isEmpty {
            snapshot.appendSections([.awaiting])
            snapshot.appendItems(awaiting.map(\.id), toSection: .awaiting)
        }
        if !changes.isEmpty {
            snapshot.appendSections([.changes])
            snapshot.appendItems(changes.map(\.id), toSection: .changes)
        }
        // Rows whose post changed are configured again (the rest keep their cells).
        var changed: [EntityID] = []
        var next: [EntityID: Int] = [:]
        for post in awaiting + changes {
            next[post.id] = post.hashValue
            if let old = signatures[post.id], old != post.hashValue { changed.append(post.id) }
        }
        signatures = next
        if !changed.isEmpty { snapshot.reconfigureItems(changed) }
        snapshot.reloadSections(snapshot.sectionIdentifiers)
        dataSource.apply(snapshot, animatingDifferences: view.window != nil)

        let empty = awaiting.isEmpty && changes.isEmpty
        emptyView.isHidden = !empty
        if empty {
            if app.brands.isEmpty && app.isRefreshing {
                emptyView.configure(icon: "hourglass", title: "Yükleniyor…", message: nil)
            } else if let error = app.refreshError, app.posts.isEmpty {
                emptyView.configure(icon: "exclamationmark.triangle", title: "Postlar okunamadı", message: error, actions: [
                    UIButton.studioPill(title: "Yeniden dene", kind: .secondary) { [weak self] in Task { await self?.app.refresh(force: true) } },
                ])
            } else {
                emptyView.configure(icon: "checkmark.seal", title: "Kararını bekleyen post yok", message: "Ajans yeni bir post gönderdiğinde burada görünür. Aşağı çekerek yenileyebilirsin.")
            }
        }
    }

    func collectionView(_ collectionView: UICollectionView, didSelectItemAt indexPath: IndexPath) {
        collectionView.deselectItem(at: indexPath, animated: true)
        guard let id = dataSource.itemIdentifier(for: indexPath), let post = app.post(id) else { return }
        PostOpening.open(post, app: app, from: self) { [weak self] in
            guard let self, let path = self.dataSource.indexPath(for: id) else { return nil }
            return (self.collectionView.cellForItem(at: path) as? InboxCardCell)?.cover
        }
    }

    private func approve(_ id: EntityID) {
        guard let post = app.post(id) else { return }
        DecisionFlow.approve(post, app: app, from: self)
    }

    private func requestChanges(_ id: EntityID) {
        guard let post = app.post(id) else { return }
        DecisionFlow.requestChanges(post, app: app, from: self)
    }
}

/// One post waiting for a decision: its cover, title, when it was sent, the agency's note and
/// the two decisions.
final class InboxCardCell: UICollectionViewListCell {
    let cover = StudioAssetImageView(store: nil, cornerRadius: 14, contentMode: .scaleAspectFill, displayWidth: 96)
    private let titleLabel = UILabel.studio("", size: 16, weight: .semibold, lines: 2, style: .headline)
    private let metaLabel = UILabel.studio("", size: 13, color: StudioTheme.textSecondary, lines: 1, style: .footnote)
    private let captionLabel = UILabel.studio("", size: 14, color: StudioTheme.textSecondary, lines: 2, style: .subheadline)
    private let chip = StateChip()
    private let kindMark = UIImageView()
    private lazy var approveButton = UIButton.studioPill(title: "Onayla", kind: .primary, image: "checkmark") { [weak self] in self?.onApprove?() }
    private lazy var changesButton = UIButton.studioPill(title: "Revize iste", kind: .secondary, image: "pencil.tip.crop.circle") { [weak self] in self?.onRequestChanges?() }
    private lazy var buttons = UIStackView.h([changesButton, approveButton, UIView.spacer()], spacing: 8)
    var onApprove: (() -> Void)?
    var onRequestChanges: (() -> Void)?

    override init(frame: CGRect) {
        super.init(frame: frame)
        let card = UIView()
        card.translatesAutoresizingMaskIntoConstraints = false
        card.backgroundColor = StudioTheme.elevated
        card.layer.cornerRadius = StudioTheme.cardRadius
        card.layer.cornerCurve = .continuous
        card.layer.borderWidth = 1
        card.layer.borderColor = StudioTheme.border.cgColor
        contentView.addSubview(card)
        cover.backgroundColor = StudioTheme.fill
        kindMark.translatesAutoresizingMaskIntoConstraints = false
        kindMark.tintColor = .white
        kindMark.layer.shadowColor = UIColor.black.cgColor
        kindMark.layer.shadowOpacity = 0.35
        kindMark.layer.shadowRadius = 3
        kindMark.layer.shadowOffset = .zero
        cover.addSubview(kindMark)
        let text = UIStackView.v([chip, titleLabel, metaLabel, captionLabel], spacing: 4, alignment: .leading)
        text.setCustomSpacing(8, after: chip)
        let top = UIStackView.h([cover, text], spacing: 12, alignment: .top)
        let stack = UIStackView.v([top, buttons], spacing: 12)
        card.addSubview(stack)
        stack.pin(to: card, insets: UIEdgeInsets(top: 12, left: 12, bottom: 12, right: 12))
        NSLayoutConstraint.activate([
            card.topAnchor.constraint(equalTo: contentView.topAnchor, constant: 6),
            card.bottomAnchor.constraint(equalTo: contentView.bottomAnchor, constant: -6),
            card.leadingAnchor.constraint(equalTo: contentView.leadingAnchor, constant: StudioTheme.gutter),
            card.trailingAnchor.constraint(equalTo: contentView.trailingAnchor, constant: -StudioTheme.gutter),
            cover.widthAnchor.constraint(equalToConstant: 88),
            cover.heightAnchor.constraint(equalToConstant: 110),
            kindMark.topAnchor.constraint(equalTo: cover.topAnchor, constant: 6),
            kindMark.trailingAnchor.constraint(equalTo: cover.trailingAnchor, constant: -6),
        ])
        backgroundConfiguration = .clear()
        registerForTraitChanges([UITraitUserInterfaceStyle.self]) { (self: Self, _) in
            card.layer.borderColor = StudioTheme.border.cgColor
        }
    }

    required init?(coder: NSCoder) { fatalError("not used") }

    func configure(_ post: ClientContentSummary, images: StudioImageStore) {
        cover.store = images
        cover.assetId = post.coverAssetId
        titleLabel.text = post.displayTitle
        metaLabel.text = "\(ClientContentSummary.kindLabel(post.type)) · \(ClientFormat.relative(post.sharedAt)) gönderildi"
        captionLabel.text = post.caption
        captionLabel.isHidden = post.caption.isEmpty || post.title == nil
        chip.set(post.state, decisionSource: post.decisionSource)
        let symbol = ClientFormat.kindSymbol(post.type, slideCount: post.slideCount)
        kindMark.image = symbol.map { UIImage(systemName: $0, withConfiguration: UIImage.SymbolConfiguration(pointSize: 11, weight: .semibold)) } ?? nil
        approveButton.isHidden = !post.state.needsDecision
        changesButton.isHidden = !post.state.needsDecision
        buttons.isHidden = !post.state.needsDecision
        accessibilityLabel = "\(post.displayTitle), \(post.stateLabel), \(ClientFormat.relative(post.sharedAt)) gönderildi"
    }
}

/// Approving and asking for changes, the same from the inbox and from a post's page.
@MainActor
enum DecisionFlow {
    /// "Onaylansın mı?" with an optional note, then the approval bound to the version's hash.
    static func approve(_ post: ClientContentSummary, app: IOSClientModel, from host: UIViewController, done: ((ClientContent) -> Void)? = nil) {
        let alert = UIAlertController(
            title: "“\(post.displayTitle)” onaylansın mı?",
            message: "Gördüğün sürümü (\(post.version). sürüm) onaylıyorsun. İstersen ajansa kısa bir not bırak.",
            preferredStyle: .alert)
        alert.addTextField { field in
            field.placeholder = "Not (isteğe bağlı)"
            field.autocapitalizationType = .sentences
        }
        alert.addAction(UIAlertAction(title: "Vazgeç", style: .cancel))
        alert.addAction(UIAlertAction(title: "Onayla", style: .default) { [weak alert, weak host] _ in
            let note = alert?.textFields?.first?.text
            Task {
                do {
                    let fresh = try await app.approve(post, comment: note)
                    Haptics.success()
                    Toast.show("Onaylandı", in: host?.view)
                    done?(fresh)
                } catch {
                    Haptics.error()
                    host?.presentError(ClientErrors.describe(error))
                }
            }
        })
        host.present(alert, animated: true)
    }

    /// The revision sheet (a note, optionally pinned on a slide). Needs the post's slides: from
    /// disk, else from the server.
    static func requestChanges(_ post: ClientContentSummary, app: IOSClientModel, from host: UIViewController, startSlide: Int = 0, done: ((ClientContent) -> Void)? = nil) {
        compose(.requestChanges, post: post, app: app, from: host, startSlide: startSlide) { result in
            if case .content(let fresh) = result { done?(fresh) }
        }
    }

    /// A note without a decision (also pinned on a slide when the customer taps one).
    static func writeNote(_ post: ClientContentSummary, app: IOSClientModel, from host: UIViewController, startSlide: Int = 0) {
        compose(.comment, post: post, app: app, from: host, startSlide: startSlide) { _ in
            Toast.show("Not ajansa iletildi", in: host.view)
        }
    }

    private static func compose(_ mode: ClientFeedbackComposerViewController.Mode, post: ClientContentSummary, app: IOSClientModel, from host: UIViewController, startSlide: Int,
                                sent: @escaping (ClientFeedbackComposerViewController.Result) -> Void) {
        Task {
            let backend = app.backend
            var content = await backend.cachedContent(post.id)
            if content == nil || content?.contentHash != post.contentHash {
                content = try? await backend.content(post.id)
            }
            guard let content else {
                host.presentError(ClientErrors.describe(StudioAPIError.offline))
                return
            }
            let composer = ClientFeedbackComposerViewController(app: app, content: content, mode: mode, startSlide: startSlide)
            composer.onSent = sent
            host.presentSheet(composer, detents: [.large()])
        }
    }
}
