import StudioKit
import StudioUI
import UIKit

/// A post's page: its slides (swipe; a reel plays), state, the decision buttons, title and
/// caption, when it goes out, the agency's note and the thread of notes. Opens from the copy on
/// disk and asks the server when that copy is old.
final class ClientPostPageViewController: UIViewController {
    let app: IOSClientModel
    let contentId: EntityID
    private(set) var summary: ClientContentSummary?
    private(set) var content: ClientContent?
    private(set) var feedback: [ClientFeedback] = []

    private let scroll = UIScrollView()
    private(set) lazy var pager = ClientSlidePagerView(app: app)
    private let chip = StateChip()
    private let avatarSlot = UIView()
    private var avatar: BrandAvatarView?
    private let brandLabel = UILabel.studio("", size: 15, weight: .semibold, style: .subheadline)
    private let versionLabel = UILabel.studio("", size: 12, color: StudioTheme.textTertiary, style: .caption1)
    private lazy var approveButton = UIButton.studioPill(title: "Onayla", kind: .primary, image: "checkmark") { [weak self] in self?.approve() }
    private lazy var changesButton = UIButton.studioPill(title: "Revize iste", kind: .secondary, image: "pencil.tip.crop.circle") { [weak self] in self?.requestChanges() }
    private lazy var noteButton = UIButton.studioPill(title: "Not bırak", kind: .secondary, image: "text.bubble") { [weak self] in self?.writeNote() }
    private let decisionNote = UILabel.studio("", size: 13, color: StudioTheme.textSecondary, lines: 0, style: .footnote)
    private lazy var actions = UIStackView.h([approveButton, changesButton, noteButton, UIView.spacer()], spacing: 8)
    private let titleLabel = UILabel.studio("", size: 20, weight: .bold, lines: 0, style: .title3)
    private let captionLabel = UILabel.studio("", size: 15, lines: 0, style: .body)
    private let schedulesStack = UIStackView.v([], spacing: 8)
    private let messageCard = StudioCardView(padding: 14, spacing: 6, background: StudioTheme.fill)
    private let messageLabel = UILabel.studio("", size: 14, lines: 0, style: .subheadline)
    private let threadTitle = UILabel.studio("Notlar", size: 17, weight: .semibold, style: .headline)
    private let threadStack = UIStackView.v([], spacing: 10)
    private let threadEmpty = UILabel.studio("Henüz not yok. Bir slayta dokunup not bırakabilirsin.", size: 14, color: StudioTheme.textSecondary, lines: 0, style: .subheadline)
    private let offline = OfflineBanner()
    private let spinner = UIActivityIndicatorView(style: .medium)
    private var observation: StudioObservationToken?
    private var seenRevision = -1

    init(app: IOSClientModel, contentId: EntityID, summary: ClientContentSummary?) {
        self.app = app
        self.contentId = contentId
        self.summary = summary
        super.init(nibName: nil, bundle: nil)
        title = summary?.displayTitle
        navigationItem.largeTitleDisplayMode = .never
        hidesBottomBarWhenPushed = true
    }

    required init?(coder: NSCoder) { fatalError("not used") }

    override func viewDidLoad() {
        super.viewDidLoad()
        view.backgroundColor = StudioTheme.canvas
        scroll.translatesAutoresizingMaskIntoConstraints = false
        scroll.alwaysBounceVertical = true
        view.addSubview(scroll)
        scroll.pin(to: view)

        avatarSlot.translatesAutoresizingMaskIntoConstraints = false
        let made = BrandAvatarView(side: 32, store: app.images)
        avatarSlot.addSubview(made)
        made.pin(to: avatarSlot)
        avatar = made
        let brandInfo = UIStackView.v([brandLabel, versionLabel], spacing: 0)
        let headerRow = UIStackView.h([avatarSlot, brandInfo, UIView.spacer(), chip], spacing: 10)
        let header = padded(headerRow)

        decisionNote.isHidden = true
        let actionBlock = padded(UIStackView.v([actions, decisionNote], spacing: 8))
        messageCard.stack.addArrangedSubview(UILabel.studio("Ajansın notu", size: 12, weight: .semibold, color: StudioTheme.textSecondary, style: .caption1))
        messageCard.stack.addArrangedSubview(messageLabel)
        messageCard.isHidden = true
        let threadHeader = UIStackView.h([threadTitle, UIView.spacer(), spinner], spacing: 8)
        spinner.hidesWhenStopped = true
        offline.isHidden = true

        let body = UIStackView.v([titleLabel, captionLabel, schedulesStack, messageCard, threadHeader, threadEmpty, threadStack], spacing: 12)
        body.setCustomSpacing(20, after: messageCard)
        body.setCustomSpacing(20, after: schedulesStack)
        let bodyBlock = padded(body)
        let offlineBlock = padded(offline)

        let stack = UIStackView.v([header, pager, offlineBlock, actionBlock, bodyBlock], spacing: 10)
        stack.setCustomSpacing(4, after: pager)
        scroll.addSubview(stack)
        NSLayoutConstraint.activate([
            avatarSlot.widthAnchor.constraint(equalToConstant: 32),
            avatarSlot.heightAnchor.constraint(equalToConstant: 32),
            stack.topAnchor.constraint(equalTo: scroll.contentLayoutGuide.topAnchor, constant: 8),
            stack.bottomAnchor.constraint(equalTo: scroll.contentLayoutGuide.bottomAnchor, constant: -40),
            stack.leadingAnchor.constraint(equalTo: scroll.frameLayoutGuide.leadingAnchor),
            stack.trailingAnchor.constraint(equalTo: scroll.frameLayoutGuide.trailingAnchor),
        ])
        pager.maxHeight = max(view.bounds.height * 0.62, 360)
        pager.onTapPoint = nil

        let refresh = UIRefreshControl()
        refresh.addAction(UIAction { [weak self, weak refresh] _ in
            guard let self else { return }
            Task {
                await self.load(force: true)
                refresh?.endRefreshing()
            }
        }, for: .valueChanged)
        scroll.refreshControl = refresh

        if let summary { render(summary: summary) }
        observation = observeStudio { [weak self] in
            guard let self else { return }
            // An action elsewhere (the inbox, the composer) changed a post: read our copy again.
            let revision = self.app.contentRevision
            if let fresh = self.app.post(self.contentId), fresh != self.summary {
                self.summary = fresh
                self.render(summary: fresh)
            }
            self.offline.isHidden = !self.app.isOffline
            if revision != self.seenRevision {
                let first = self.seenRevision == -1
                self.seenRevision = revision
                if !first { Task { await self.loadFromDisk() } }
            }
        }
        Task { await load(force: false) }
    }

    override func viewDidAppear(_ animated: Bool) {
        super.viewDidAppear(animated)
        pager.setPlaying(true)
    }

    override func viewWillDisappear(_ animated: Bool) {
        super.viewWillDisappear(animated)
        pager.setPlaying(false)
    }

    private func padded(_ view: UIView) -> UIView {
        let wrapper = UIView()
        wrapper.translatesAutoresizingMaskIntoConstraints = false
        wrapper.addSubview(view)
        view.pin(to: wrapper, insets: UIEdgeInsets(top: 0, left: StudioTheme.gutter, bottom: 0, right: StudioTheme.gutter))
        return wrapper
    }

    /// Where the slides are (the zoom from the tile lands there).
    func pictureRect(in container: UIView) -> CGRect {
        loadViewIfNeeded()
        container.layoutIfNeeded()
        return pager.pictureView.convert(pager.pictureView.bounds, to: container)
    }

    // MARK: Loading

    private func loadFromDisk() async {
        let backend = app.backend
        if let cached = await backend.cachedContent(contentId) { apply(cached) }
        if let notes = await backend.cachedFeedback(contentId: contentId) { apply(notes) }
    }

    func load(force: Bool) async {
        let backend = app.backend
        if content == nil { await loadFromDisk() }
        // A post whose list row says it changed (a new version, a new state) is read again.
        let key = "content-\(contentId)"
        let listChanged = summary.map { $0.contentHash != content?.contentHash || $0.state != content?.state } ?? true
        guard force || listChanged || !app.isFresh(key) else { return }
        spinner.startAnimating()
        defer { spinner.stopAnimating() }
        do {
            async let fresh = backend.content(contentId)
            async let notes = backend.feedback(contentId: contentId)
            let (post, thread) = try await (fresh, notes)
            app.markFetched(key)
            apply(post)
            apply(thread)
            if app.post(contentId)?.contentHash != post.contentHash || app.post(contentId)?.state != post.state { app.apply(post) }
        } catch {
            if content == nil, !StudioAPIError.from(error).isConnectivity {
                presentError(ClientErrors.describe(error))
            }
        }
    }

    private func apply(_ content: ClientContent) {
        self.content = content
        summary = content.summary
        render(summary: content.summary)
        pager.set(slides: content.slides)
        captionLabel.text = content.caption.isEmpty ? "Açıklama yok." : content.caption
        captionLabel.textColor = content.caption.isEmpty ? StudioTheme.textTertiary : StudioTheme.textPrimary
        if let message = content.message, !message.isEmpty {
            messageLabel.text = message
            messageCard.isHidden = false
        } else {
            messageCard.isHidden = true
        }
        schedulesStack.removeAllArranged()
        for schedule in content.schedules {
            schedulesStack.addArrangedSubview(scheduleRow(schedule))
        }
        schedulesStack.isHidden = content.schedules.isEmpty
    }

    private func apply(_ notes: [ClientFeedback]) {
        feedback = notes
        threadStack.removeAllArranged()
        var pins: [(Int, ClientPin)] = []
        var number = 0
        for note in notes {
            var shownNumber: Int?
            if let pin = note.pin, note.version == nil || note.version == content?.version {
                number += 1
                shownNumber = number
                pins.append((number, pin))
            }
            let row = FeedbackRow(note: note, number: shownNumber, currentVersion: content?.version)
            row.onTap = { [weak self] in
                guard let self, let slide = note.slideIndex else { return }
                self.scroll.setContentOffset(CGPoint(x: 0, y: -self.scroll.adjustedContentInset.top), animated: true)
                self.pager.scroll(to: slide, animated: true)
                if let shownNumber { DispatchQueue.main.asyncAfter(deadline: .now() + 0.35) { self.pager.pulse(number: shownNumber) } }
            }
            threadStack.addArrangedSubview(row)
        }
        pager.pins = pins.map { (number: $0.0, pin: $0.1) }
        threadEmpty.isHidden = !notes.isEmpty
    }

    private func render(summary: ClientContentSummary) {
        title = summary.displayTitle
        titleLabel.text = summary.title?.isEmpty == false ? summary.title : nil
        titleLabel.isHidden = titleLabel.text == nil
        chip.set(summary.state, decisionSource: summary.decisionSource)
        let brand = app.brands.first { $0.id == summary.brandId }
        avatar?.set(brand)
        brandLabel.text = brand?.name ?? "Marka"
        versionLabel.text = "\(ClientContentSummary.kindLabel(summary.type)) · \(summary.version). sürüm · \(ClientFormat.relative(summary.sharedAt)) gönderildi"

        let decidable = summary.isDecidable
        approveButton.isHidden = !decidable || summary.state == .approved
        changesButton.isHidden = !decidable
        noteButton.isHidden = decidable
        switch summary.state {
        case .approved where summary.isVerbalApproval:
            // Recorded by the agency (by phone / in person): never shown as the customer's own.
            decisionNote.text = "Ajans, bu sürüm için sözlü onayını kaydetti\(summary.decidedAt.map { " (\(ClientFormat.relative($0)))" } ?? ""). Fikrini değiştirirsen revize isteyebilirsin."
        case .approved:
            decisionNote.text = "Bu sürümü onayladın\(summary.decidedAt.map { " (\(ClientFormat.relative($0)))" } ?? ""). Fikrini değiştirirsen revize isteyebilirsin."
        case .changesRequested:
            decisionNote.text = "Revize istedin. Ajans yeni sürümü gönderdiğinde burada göreceksin."
        case .shared:
            decisionNote.text = "Bu post onayına değil, bilgine gönderildi. Not bırakabilirsin."
        case .scheduled, .published:
            decisionNote.text = summary.state == .published ? "Bu post yayımlandı." : "Bu post yayın için zamanlandı."
        default:
            decisionNote.text = nil
        }
        decisionNote.isHidden = decisionNote.text == nil
    }

    private func scheduleRow(_ schedule: ClientSchedule) -> UIView {
        let icon = UIImageView(image: UIImage(systemName: schedule.status == .published ? "paperplane.fill" : "calendar", withConfiguration: UIImage.SymbolConfiguration(pointSize: 13, weight: .semibold)))
        icon.tintColor = StudioTheme.textSecondary
        icon.setContentHuggingPriority(.required, for: .horizontal)
        let when = schedule.status == .published ? (schedule.publishedAt ?? schedule.scheduledAt) : schedule.scheduledAt
        let state = schedule.status == .published ? "Yayımlandı" : "Zamanlandı"
        let label = UILabel.studio("\(schedule.platform.displayName) · \(ClientFormat.dayTime(when)) · \(state)", size: 14, color: StudioTheme.textSecondary, lines: 0, style: .subheadline)
        var views: [UIView] = [icon, label, UIView.spacer()]
        if let link = schedule.permalink, let url = URL(string: link), url.scheme == "https" {
            views.append(UIButton.studioPill(title: "Aç", kind: .plain, image: "arrow.up.right") { UIApplication.shared.open(url) })
        }
        return UIStackView.h(views, spacing: 8)
    }

    // MARK: Actions

    private func approve() {
        guard let summary else { return }
        DecisionFlow.approve(summary, app: app, from: self) { [weak self] fresh in self?.apply(fresh) }
    }

    private func requestChanges() {
        guard let summary else { return }
        DecisionFlow.requestChanges(summary, app: app, from: self, startSlide: pager.currentIndex) { [weak self] fresh in
            self?.apply(fresh)
            Task { await self?.reloadThread() }
        }
    }

    private func writeNote() {
        guard let content else { return }
        let composer = ClientFeedbackComposerViewController(app: app, content: content, mode: .comment, startSlide: pager.currentIndex)
        composer.onSent = { [weak self] result in
            if case .note(let note) = result {
                guard let self else { return }
                self.apply(self.feedback + [note])
            }
        }
        presentSheet(composer, detents: [.large()])
    }

    private func reloadThread() async {
        let backend = app.backend
        guard let notes = try? await backend.feedback(contentId: contentId) else { return }
        apply(notes)
    }
}

/// One note in the thread: who, what kind, the text, where it is pinned, when.
final class FeedbackRow: UIControl {
    var onTap: (() -> Void)?

    init(note: ClientFeedback, number: Int?, currentVersion: Int?) {
        super.init(frame: .zero)
        translatesAutoresizingMaskIntoConstraints = false
        let isAgency = note.author.kind == .agency
        backgroundColor = isAgency ? StudioTheme.fill : StudioTheme.elevated
        layer.cornerRadius = 16
        layer.cornerCurve = .continuous
        layer.borderWidth = isAgency ? 0 : 1
        layer.borderColor = StudioTheme.border.cgColor

        let name = note.mine ? "Sen" : (isAgency ? "\(note.author.name) · Ajans" : note.author.name)
        // An approval written by the agency is a verbal approval it recorded.
        let kind = note.kindText
        let header = UILabel.studio([name, kind].compactMap { $0 }.joined(separator: " · "), size: 13, weight: .semibold, lines: 1, style: .footnote)
        let time = UILabel.studio(ClientFormat.relative(note.createdAt), size: 12, color: StudioTheme.textTertiary, style: .caption1)
        time.setContentHuggingPriority(.required, for: .horizontal)
        var top: [UIView] = []
        if let number {
            let dot = PinDot(number: number, draft: false)
            dot.translatesAutoresizingMaskIntoConstraints = false
            NSLayoutConstraint.activate([dot.widthAnchor.constraint(equalToConstant: 24), dot.heightAnchor.constraint(equalToConstant: 24)])
            top.append(dot)
        }
        top += [header, UIView.spacer(), time]
        let body = UILabel.studio(note.body.isEmpty ? (note.kind == .approved && !isAgency ? "Onayladı." : "") : note.body, size: 15, lines: 0, style: .body)
        var lines: [UIView] = [UIStackView.h(top, spacing: 8), body]
        var extras: [String] = []
        if let slide = note.slideIndex { extras.append(note.pin != nil ? "Slayt \(slide + 1) üstünde nokta" : "Slayt \(slide + 1)") }
        if let version = note.version, let currentVersion, version != currentVersion { extras.append("\(version). sürüm için") }
        if !extras.isEmpty {
            lines.append(UILabel.studio(extras.joined(separator: " · "), size: 12, color: StudioTheme.textSecondary, style: .caption1))
        }
        let stack = UIStackView.v(lines, spacing: 6)
        stack.isUserInteractionEnabled = false
        addSubview(stack)
        stack.pin(to: self, insets: UIEdgeInsets(top: 12, left: 12, bottom: 12, right: 12))
        addAction(UIAction { [weak self] _ in self?.onTap?() }, for: .touchUpInside)
        isAccessibilityElement = true
        accessibilityLabel = "\(name)\(kind.map { ", \($0)" } ?? ""): \(note.body)"
        accessibilityTraits = note.slideIndex != nil ? .button : .staticText
    }

    required init?(coder: NSCoder) { fatalError("not used") }
}
