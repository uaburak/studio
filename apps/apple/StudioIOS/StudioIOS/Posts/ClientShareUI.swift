import StudioKit
import UIKit

// "Müşteriye gönder" on the iPhone (2026-11-29, the Mac's rules and words: StudioKit
// `ClientShareRules`): the customer entries of a post's menus, the send sheet (Onay için / Bilgi
// için, the title the customer sees, a note), "Sözlü onay kaydet", "Müşteriden geri çek", the
// post's customer notes with a reply, the bulk send's result, and the coloured labels. The owner
// on every brand, an Admin on its own; a customer never sees any of it. Nothing here blocks
// scheduling: the customer's approval is never required.

extension ClientShareTone {
    /// The Mac's colours: approved green, waiting orange, changes red, info neutral, stale yellow.
    var fill: UIColor {
        switch self {
        case .success: UIColor.systemGreen
        case .accent: IOSTheme.accent
        case .danger: UIColor.systemRed
        case .neutral: UIColor.black.withAlphaComponent(0.6)
        case .warning: UIColor.systemYellow
        }
    }

    var text: UIColor { self == .warning ? .black : .white }
}

/// A small solid pill (legible on any picture): the tile's customer labels.
final class ClientSharePill: UIView {
    private let label = UILabel()

    override init(frame: CGRect) {
        super.init(frame: frame)
        translatesAutoresizingMaskIntoConstraints = false
        layer.cornerRadius = 9
        layer.cornerCurve = .continuous
        label.translatesAutoresizingMaskIntoConstraints = false
        label.font = .systemFont(ofSize: 10, weight: .semibold)
        label.lineBreakMode = .byTruncatingTail
        addSubview(label)
        label.pin(to: self, insets: UIEdgeInsets(top: 3, left: 7, bottom: 3, right: 7))
        setContentHuggingPriority(.required, for: .horizontal)
        isUserInteractionEnabled = false
    }

    required init?(coder: NSCoder) { fatalError("not used") }

    func set(_ text: String, tone: ClientShareTone) {
        if label.text != text { label.text = text }
        backgroundColor = tone.fill
        label.textColor = tone.text
    }

    var text: String? { label.text }
}

// MARK: - Menus and actions

extension PostActions {
    /// Whether this account may send the post to the brand's customers.
    func canShareWithClients(_ card: PostCard) -> Bool {
        app.clientModel == nil && permissions.contains(.edit) && app.surface.canShareWithClients(brandId: card.content.brandId)
    }

    /// The customer entries as an inline menu section (nil for a customer, or another brand of an Admin).
    func clientShareSection(for card: PostCard) -> UIMenu? {
        guard canShareWithClients(card) else { return nil }
        let entries = ClientShareRules.menuEntries(for: card.content, generating: model.isGenerating(card))
        let actions: [UIMenuElement] = entries.map { entry in
            var attributes: UIMenuElement.Attributes = []
            if entry.disabled { attributes.insert(.disabled) }
            if entry.destructive { attributes.insert(.destructive) }
            let image: String = switch entry.action {
            case .send: "person.crop.circle.badge.checkmark"
            case .verbal: "phone.badge.checkmark"
            case .notes: "text.bubble"
            case .withdraw: "arrow.uturn.backward.circle"
            }
            return UIAction(title: entry.title, subtitle: entry.detail, image: UIImage(systemName: image), attributes: attributes) { _ in
                self.perform(entry.action, on: card)
            }
        }
        return UIMenu(options: .displayInline, children: actions)
    }

    func perform(_ action: ClientShareMenuEntry.Action, on card: PostCard) {
        switch action {
        case .send: sendToClient([card])
        case .verbal: recordVerbalApproval(card)
        case .notes: openClientNotes(card)
        case .withdraw: withdrawFromClient(card)
        }
    }

    /// The send sheet for one post or the bulk bar's picked posts (`skipped`: left out already).
    func sendToClient(_ cards: [PostCard], mode: ClientShareMode = .approval, skipped: [ClientSkippedSend] = [], bulk: Bool = false, onDone: (() -> Void)? = nil) {
        guard let host, let first = cards.first, canShareWithClients(first) else { return }
        let sheet = ClientShareSendViewController(app: app, cards: cards, mode: mode, skipped: skipped, bulk: bulk)
        sheet.onDone = onDone
        host.presentSheet(sheet, detents: [.large()])
    }

    /// "Sözlü onay kaydet": a short optional note ("telefonda onayladı").
    func recordVerbalApproval(_ card: PostCard) {
        guard let host, canShareWithClients(card) else { return }
        let unsent = card.clientShare?.visible != true
        let message = "“\(card.title)” için müşterinin sözlü onayını kaydet. Etiket “Müşteri onayladı (sözlü)” olur; denetim kaydına yazılır."
            + (unsent ? " Post müşteriye gönderilmez, yalnızca kayıt tutulur." : "")
        let model = model
        host.prompt("Müşteri sözlü onayladı", message: message, text: nil, placeholder: "Kısa not (isteğe bağlı), örn. telefonda onayladı", action: "Kaydet") { [weak host] note in
            Task {
                if await model.recordVerbalApproval(card, note: note) {
                    Haptics.success()
                    Toast.show("Sözlü onay kaydedildi.", in: host?.view)
                } else if let error = model.error {
                    host?.presentError(error)
                    model.error = nil
                }
            }
        }
    }

    /// "Müşteriden geri çek" (asks first) / "Sözlü onay kaydını kaldır".
    func withdrawFromClient(_ card: PostCard) {
        guard let host, canShareWithClients(card), let share = card.clientShare, !share.automatic else { return }
        let visible = share.visible
        let model = model
        host.confirm(
            visible ? "“\(card.title)” müşteriden geri çekilsin mi?" : "“\(card.title)” sözlü onay kaydı kaldırılsın mı?",
            message: visible ? "Müşteri bu postu artık görmez; kararı silinir, notları sende kalır." : "Sözlü onay etiketi kalkar; not akışındaki kayıt kalır.",
            action: visible ? "Geri çek" : "Kaldır"
        ) { [weak host] in
            Task {
                if await model.withdrawClientShare(card) {
                    Haptics.success()
                    Toast.show(visible ? "Post müşteriden geri çekildi." : "Sözlü onay kaydı kaldırıldı.", in: host?.view)
                } else if let error = model.error {
                    host?.presentError(error)
                    model.error = nil
                }
            }
        }
    }

    /// The post's customer notes: the decision, the thread, a reply and the actions.
    func openClientNotes(_ card: PostCard) {
        guard let host, canShareWithClients(card) else { return }
        host.presentSheet(ClientShareNotesViewController(app: app, contentId: card.id), detents: [.medium(), .large()])
    }
}

/// The result of a bulk send: how many went, which were left out and why.
@MainActor
enum ClientShareResultAlert {
    static func make(_ result: ClientBulkSendResult) -> UIAlertController {
        let alert = UIAlertController(title: "Müşteriye gönderim", message: result.skipped.isEmpty ? nil : result.message, preferredStyle: .alert)
        if result.skipped.isEmpty { alert.message = result.headline }
        alert.addAction(UIAlertAction(title: "Tamam", style: .default))
        return alert
    }
}

// MARK: - The send sheet

/// "Müşteriye gönder": Onay için / Bilgi için, the title the customer sees (one post only; an
/// empty one is not sent and the internal title never goes out), a note to the customer. A brand
/// without a customer account says so, but the post can still be sent.
final class ClientShareSendViewController: UIViewController, UITextViewDelegate {
    private unowned let app: IOSAppModel
    private let cards: [PostCard]
    private let skipped: [ClientSkippedSend]
    private let bulk: Bool
    private(set) var mode: ClientShareMode
    var onDone: (() -> Void)?

    private let modeControl = UISegmentedControl(items: ["Onay için", "Bilgi için"])
    private let hint = UILabel.studio("", size: 13, color: IOSTheme.textSecondary, lines: 0, style: .footnote)
    let titleField = UITextField()
    let noteView = UITextView()
    private let notePlaceholder = UILabel.studio("Örn. Cuma paylaşmayı düşünüyoruz, bakabilir misin?", size: 15, color: IOSTheme.textTertiary, lines: 0, style: .body)
    let noClientsLabel = UILabel.studio(ClientShareRules.noClientsNote, size: 13, color: IOSTheme.accent, lines: 0, style: .footnote)
    private let errorLabel = UILabel.studio("", size: 13, color: .systemRed, lines: 0, style: .footnote)
    private var sendItem: UIBarButtonItem!
    private var busy = false

    /// One post (not the bulk bar): the title field is offered.
    var isSingle: Bool { cards.count == 1 && !bulk }

    init(app: IOSAppModel, cards: [PostCard], mode: ClientShareMode = .approval, skipped: [ClientSkippedSend] = [], bulk: Bool = false) {
        self.app = app
        self.cards = cards
        self.skipped = skipped
        self.bulk = bulk
        self.mode = mode == .info ? .info : .approval
        super.init(nibName: nil, bundle: nil)
        title = isSingle ? "Müşteriye gönder" : "\(cards.count) post müşteriye"
    }

    required init?(coder: NSCoder) { fatalError("not used") }

    override func viewDidLoad() {
        super.viewDidLoad()
        view.backgroundColor = IOSTheme.groupedBackground
        navigationItem.leftBarButtonItem = UIBarButtonItem(title: "Vazgeç", primaryAction: UIAction { [weak self] _ in
            guard let self, !self.busy else { return }
            self.dismiss(animated: true)
        })
        sendItem = UIBarButtonItem(title: "Gönder", primaryAction: UIAction { [weak self] _ in self?.submit() })
        sendItem.style = .prominent
        sendItem.tintColor = IOSTheme.accent
        navigationItem.rightBarButtonItem = sendItem

        let heading = UILabel.studio(isSingle ? "“\(cards[0].title)” müşteriye gönderilsin" : "\(cards.count) post müşteriye gönderilsin",
                                     size: 17, weight: .semibold, lines: 0, style: .headline)
        modeControl.selectedSegmentIndex = mode == .info ? 1 : 0
        modeControl.accessibilityLabel = "Gönderme amacı"
        modeControl.addAction(UIAction { [weak self] _ in
            guard let self else { return }
            self.mode = self.modeControl.selectedSegmentIndex == 1 ? .info : .approval
            self.hint.text = ClientShareRules.modeHint(self.mode)
            Haptics.selection()
        }, for: .valueChanged)
        hint.text = ClientShareRules.modeHint(mode)

        var rows: [UIView] = [heading, modeControl, hint]
        if isSingle {
            titleField.placeholder = "Boşsa başlık gitmez; iç başlık müşteriye hiç gitmez"
            titleField.accessibilityLabel = "Müşterinin göreceği başlık"
            titleField.borderStyle = .none
            titleField.backgroundColor = IOSTheme.elevated
            titleField.layer.cornerRadius = 12
            titleField.layer.cornerCurve = .continuous
            titleField.font = IOSTheme.font(15)
            titleField.leftView = UIView(frame: CGRect(x: 0, y: 0, width: 12, height: 10))
            titleField.leftViewMode = .always
            titleField.clearButtonMode = .whileEditing
            titleField.translatesAutoresizingMaskIntoConstraints = false
            titleField.heightAnchor.constraint(equalToConstant: 44).isActive = true
            rows += [UILabel.studio("Müşterinin göreceği başlık (isteğe bağlı)", size: 13, weight: .semibold, color: IOSTheme.textSecondary, style: .footnote), titleField]
        }
        noteView.font = IOSTheme.font(15)
        noteView.adjustsFontForContentSizeCategory = true
        noteView.backgroundColor = IOSTheme.elevated
        noteView.layer.cornerRadius = 12
        noteView.layer.cornerCurve = .continuous
        noteView.textContainerInset = UIEdgeInsets(top: 10, left: 8, bottom: 10, right: 8)
        noteView.accessibilityLabel = "Müşteriye not"
        noteView.delegate = self
        noteView.translatesAutoresizingMaskIntoConstraints = false
        noteView.heightAnchor.constraint(equalToConstant: 96).isActive = true
        notePlaceholder.isUserInteractionEnabled = false
        noteView.addSubview(notePlaceholder)
        NSLayoutConstraint.activate([
            notePlaceholder.topAnchor.constraint(equalTo: noteView.topAnchor, constant: 10),
            notePlaceholder.leadingAnchor.constraint(equalTo: noteView.leadingAnchor, constant: 13),
            notePlaceholder.widthAnchor.constraint(equalTo: noteView.widthAnchor, constant: -26),
        ])
        rows += [UILabel.studio("Müşteriye not (isteğe bağlı)", size: 13, weight: .semibold, color: IOSTheme.textSecondary, style: .footnote), noteView]
        noClientsLabel.isHidden = true
        rows.append(noClientsLabel)
        if !skipped.isEmpty {
            rows.append(UILabel.studio("\(skipped.count) post gönderilmeyecek (sonuçta listelenir).", size: 13, color: IOSTheme.textTertiary, lines: 0, style: .footnote))
        }
        errorLabel.isHidden = true
        rows.append(errorLabel)

        let stack = UIStackView.v(rows, spacing: 10)
        stack.setCustomSpacing(16, after: heading)
        let scroll = UIScrollView()
        scroll.translatesAutoresizingMaskIntoConstraints = false
        scroll.keyboardDismissMode = .interactive
        view.addSubview(scroll)
        scroll.pin(to: view)
        scroll.addSubview(stack)
        NSLayoutConstraint.activate([
            stack.leadingAnchor.constraint(equalTo: scroll.contentLayoutGuide.leadingAnchor, constant: IOSTheme.gutter),
            stack.trailingAnchor.constraint(equalTo: scroll.contentLayoutGuide.trailingAnchor, constant: -IOSTheme.gutter),
            stack.topAnchor.constraint(equalTo: scroll.contentLayoutGuide.topAnchor, constant: 12),
            stack.bottomAnchor.constraint(equalTo: scroll.contentLayoutGuide.bottomAnchor, constant: -24),
            stack.widthAnchor.constraint(equalTo: scroll.frameLayoutGuide.widthAnchor, constant: -2 * IOSTheme.gutter),
        ])
        checkClients()
    }

    func textViewDidChange(_ textView: UITextView) {
        notePlaceholder.isHidden = !textView.text.isEmpty
    }

    /// Brands of the posts without a customer account (one request per brand, when the sheet
    /// opens; not offered where the brand users cannot be read).
    private func checkClients() {
        guard let service = app.brandUsersService else { return }
        let brandIds = Array(Set(cards.map(\.content.brandId)))
        Task { [weak self] in
            var missing = false
            for brandId in brandIds {
                if let users = try? await service.brandUsers(brandId: brandId), !ClientShareRules.hasClients(users) { missing = true }
            }
            self?.noClientsLabel.isHidden = !missing
        }
    }

    /// What goes to the API: the title only for one post, blank fields left out.
    var input: ClientShareCreate {
        ClientShareCreate(mode: mode, title: isSingle ? titleField.text : nil, message: noteView.text)
    }

    func submit() {
        guard !busy, !cards.isEmpty else { return }
        busy = true
        sendItem.isEnabled = false
        errorLabel.isHidden = true
        let input = input
        let mode = mode
        let model = app.posts
        let presenter = presentingViewController
        Task {
            let (sent, failed) = await model.sendToClient(cards, input)
            busy = false
            sendItem.isEnabled = true
            if isSingle {
                if let failure = failed.first {
                    errorLabel.text = failure.reason
                    errorLabel.isHidden = false
                    Haptics.error()
                    return
                }
                Haptics.success()
                dismiss(animated: true) {
                    Toast.show(ClientShareRules.sentMessage(mode, count: 1), in: presenter?.view)
                }
            } else {
                let result = ClientBulkSendResult(mode: mode, sent: sent.count, skipped: skipped + failed)
                if sent.count > 0 { Haptics.success() }
                dismiss(animated: true) {
                    presenter?.present(ClientShareResultAlert.make(result), animated: true)
                }
            }
            if !sent.isEmpty { onDone?() }
        }
    }
}

// MARK: - The post's customer notes

/// "Müşteri notları": the decision (and "Yeni sürüm müşteriye gitmedi"), the thread with the
/// customer's notes and the agency's replies ("Ajans · Sözlü onayı kaydetti"), a reply field, and
/// "Müşteriye (tekrar) gönder", "Sözlü onay kaydet", "Müşteriden geri çek". Reads the fresh card
/// from the board (the `client-shares` notice refreshes it).
final class ClientShareNotesViewController: UIViewController, UITextViewDelegate {
    private unowned let app: IOSAppModel
    let contentId: EntityID
    private let stack = UIStackView.v([], spacing: 12)
    private let labels = UIStackView.h([], spacing: 6)
    private let advice = UILabel.studio("", size: 13, color: IOSTheme.textSecondary, lines: 0, style: .footnote)
    private let thread = UIStackView.v([], spacing: 8)
    let replyView = UITextView()
    private var replyButton: UIButton!
    private let buttons = UIStackView.v([], spacing: 8)
    private var observation: IOSObservationToken?
    private(set) var notes: [ClientFeedback] = []
    private var loading = true

    init(app: IOSAppModel, contentId: EntityID) {
        self.app = app
        self.contentId = contentId
        super.init(nibName: nil, bundle: nil)
        title = "Müşteri"
    }

    required init?(coder: NSCoder) { fatalError("not used") }

    private var card: PostCard? { app.posts.card(contentId) }

    override func viewDidLoad() {
        super.viewDidLoad()
        view.backgroundColor = IOSTheme.groupedBackground
        navigationItem.rightBarButtonItem = UIBarButtonItem(title: "Kapat", primaryAction: UIAction { [weak self] _ in self?.dismiss(animated: true) })

        replyView.font = IOSTheme.font(15)
        replyView.backgroundColor = IOSTheme.elevated
        replyView.layer.cornerRadius = 12
        replyView.layer.cornerCurve = .continuous
        replyView.textContainerInset = UIEdgeInsets(top: 10, left: 8, bottom: 10, right: 8)
        replyView.accessibilityLabel = "Müşteriye yanıt"
        replyView.delegate = self
        replyView.translatesAutoresizingMaskIntoConstraints = false
        replyView.heightAnchor.constraint(equalToConstant: 72).isActive = true
        replyButton = UIButton.studioPill(title: "Yanıtla", kind: .secondary) { [weak self] in self?.reply() }
        replyButton.isEnabled = false

        labels.alignment = .center
        let scroll = UIScrollView()
        scroll.translatesAutoresizingMaskIntoConstraints = false
        scroll.keyboardDismissMode = .interactive
        view.addSubview(scroll)
        scroll.pin(to: view)
        scroll.addSubview(stack)
        NSLayoutConstraint.activate([
            stack.leadingAnchor.constraint(equalTo: scroll.contentLayoutGuide.leadingAnchor, constant: IOSTheme.gutter),
            stack.trailingAnchor.constraint(equalTo: scroll.contentLayoutGuide.trailingAnchor, constant: -IOSTheme.gutter),
            stack.topAnchor.constraint(equalTo: scroll.contentLayoutGuide.topAnchor, constant: 12),
            stack.bottomAnchor.constraint(equalTo: scroll.contentLayoutGuide.bottomAnchor, constant: -24),
            stack.widthAnchor.constraint(equalTo: scroll.frameLayoutGuide.widthAnchor, constant: -2 * IOSTheme.gutter),
        ])
        observation = observeIOS { [weak self] in self?.renderIfChanged() }
        Task { await load() }
    }

    func textViewDidChange(_ textView: UITextView) {
        replyButton.isEnabled = !textView.text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
    }

    func load() async {
        let thread = (try? await app.dataService.clientFeedback(contentId: contentId)) ?? []
        notes = thread
        loading = false
        render()
    }

    private static let time: DateFormatter = {
        let formatter = DateFormatter()
        formatter.locale = TurkishFormat.locale
        formatter.setLocalizedDateFormatFromTemplate("d MMM HH:mm")
        return formatter
    }()

    /// The header line of a note ("Deniz · Ajans · Sözlü onayı kaydetti · v3 · 2. kare · 12 Kas 10:00").
    static func header(_ note: ClientFeedback) -> String {
        var parts = [note.author.kind == .agency ? "\(note.author.name) · Ajans" : note.author.name]
        switch note.kind {
        case .approved: parts.append(note.author.kind == .agency ? "Sözlü onayı kaydetti" : "Onayladı")
        case .changesRequested: parts.append("Revize istedi")
        default: break
        }
        if let version = note.version { parts.append("v\(version)") }
        if let slide = note.slideIndex { parts.append("\(slide + 1). kare") }
        parts.append(time.string(from: note.createdAt))
        return parts.joined(separator: " · ")
    }

    /// What the sheet last drew from the board (the reply field keeps its focus otherwise).
    private var drawn: (share: ContentClientShare?, title: String?, generating: Bool)?

    private func renderIfChanged() {
        let card = card
        let now = (card?.clientShare, card?.title, card.map { app.posts.isGenerating($0) } ?? false)
        if let drawn, drawn.share == now.0, drawn.title == now.1, drawn.generating == now.2 { return }
        render()
    }

    private func render() {
        guard isViewLoaded else { return }
        drawn = (card?.clientShare, card?.title, card.map { app.posts.isGenerating($0) } ?? false)
        stack.removeAllArranged()
        labels.removeAllArranged()
        buttons.removeAllArranged()
        guard let card else {
            stack.addArrangedSubview(UILabel.studio("Post bulunamadı.", size: 15, color: IOSTheme.textSecondary, style: .body))
            return
        }
        title = "Müşteri · \(card.title)"
        let share = card.clientShare
        if let label = ClientShareRules.label(share) {
            labels.addArrangedSubview(Self.tag(label))
            if let stale = ClientShareRules.staleLabel(share) { labels.addArrangedSubview(Self.tag(stale)) }
            labels.addArrangedSubview(UIView.spacer())
            stack.addArrangedSubview(labels)
        } else {
            stack.addArrangedSubview(UILabel.studio("Müşteriye gönderilmedi.", size: 15, color: IOSTheme.textSecondary, style: .body))
        }
        if ClientShareRules.suggestsResend(share) {
            advice.text = share?.stale == true
                ? "Müşteri eski sürümü görüyor. Yeni sürümü göndermek kararı sıfırlar."
                : "Müşteri revize istedi. Yeni sürüm hazır olunca müşteriye tekrar gönder."
            stack.addArrangedSubview(advice)
        }

        thread.removeAllArranged()
        if loading {
            thread.addArrangedSubview(UILabel.studio("Notlar yükleniyor…", size: 15, color: IOSTheme.textSecondary, style: .body))
        } else if notes.isEmpty {
            thread.addArrangedSubview(UILabel.studio("Henüz not yok.", size: 15, color: IOSTheme.textTertiary, style: .body))
        } else {
            for note in notes.reversed() {
                let header = UILabel.studio(Self.header(note), size: 12, color: IOSTheme.textTertiary, lines: 0, style: .caption1)
                var lines: [UIView] = [header]
                if !note.body.isEmpty { lines.append(UILabel.studio(note.body, size: 15, lines: 0, style: .body)) }
                let row = UIStackView.v(lines, spacing: 3)
                row.isLayoutMarginsRelativeArrangement = true
                row.directionalLayoutMargins = NSDirectionalEdgeInsets(top: 10, leading: 12, bottom: 10, trailing: 12)
                row.backgroundColor = note.author.kind == .agency ? IOSTheme.fill : IOSTheme.elevated
                row.layer.cornerRadius = 14
                row.layer.cornerCurve = .continuous
                row.isAccessibilityElement = true
                row.accessibilityLabel = "\(Self.header(note)): \(note.body)"
                thread.addArrangedSubview(row)
            }
        }
        stack.addArrangedSubview(thread)

        if share?.visible == true {
            stack.addArrangedSubview(replyView)
            stack.addArrangedSubview(UIStackView.h([UIView.spacer(), replyButton], spacing: 8))
        }

        let actions = PostActions(app: app, host: self)
        let resend = ClientShareRules.isResend(share)
        let sendButton = UIButton.studioPill(title: resend ? "Müşteriye tekrar gönder" : "Müşteriye gönder",
                                             kind: ClientShareRules.suggestsResend(share) ? .primary : .secondary) { [weak self] in
            guard let self, let card = self.card else { return }
            let presenter = self.presentingViewController
            self.dismiss(animated: true) { PostActions(app: self.app, host: presenter).sendToClient([card]) }
        }
        sendButton.isEnabled = ClientShareRules.sendBlocker(card.content, generating: app.posts.isGenerating(card)) == nil
        buttons.addArrangedSubview(sendButton)
        if ClientShareRules.verbalApprovalAllowed(card.content) {
            buttons.addArrangedSubview(UIButton.studioPill(title: "Sözlü onay kaydet", kind: .secondary) { actions.recordVerbalApproval(card) })
        }
        if let share, !share.automatic {
            let withdraw = UIButton.studioPill(title: share.visible ? "Müşteriden geri çek" : "Kaydı kaldır", kind: .plain) { actions.withdrawFromClient(card) }
            withdraw.configuration?.baseForegroundColor = .systemRed
            buttons.addArrangedSubview(withdraw)
        }
        stack.addArrangedSubview(buttons)
    }

    static func tag(_ label: ClientShareLabel) -> UIView {
        let pill = ClientSharePill()
        pill.set(label.text, tone: label.tone)
        pill.isAccessibilityElement = true
        pill.accessibilityLabel = label.text
        return pill
    }

    private func reply() {
        let body = replyView.text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !body.isEmpty else { return }
        replyButton.isEnabled = false
        Task {
            do {
                notes = try await app.dataService.replyToClient(contentId: contentId, body: body)
                replyView.text = ""
                Haptics.success()
                render()
            } catch {
                replyButton.isEnabled = true
                presentError(IOSAppModel.describe(error))
            }
        }
    }
}

/// The opened post's customer chip: the decision (and the stale / notes marks); a tap opens the
/// customer notes with "Müşteriye (tekrar) gönder", "Sözlü onay kaydet", "Geri çek".
@MainActor
enum ClientShareChip {
    static func make(for card: PostCard, onTap: @escaping () -> Void) -> UIButton? {
        guard let label = ClientShareRules.label(card.clientShare) else { return nil }
        var parts = [label.text]
        if let stale = ClientShareRules.staleLabel(card.clientShare) { parts.append(stale.text) }
        if let notes = ClientShareRules.notesBadge(card.clientShare) { parts.append(notes) }
        var config = UIButton.Configuration.filled()
        config.title = parts.joined(separator: " · ")
        config.cornerStyle = .capsule
        config.baseBackgroundColor = label.tone.fill
        config.baseForegroundColor = label.tone.text
        config.contentInsets = NSDirectionalEdgeInsets(top: 5, leading: 10, bottom: 5, trailing: 10)
        config.titleLineBreakMode = .byTruncatingTail
        config.titleTextAttributesTransformer = UIConfigurationTextAttributesTransformer { incoming in
            var outgoing = incoming
            outgoing.font = IOSTheme.font(12, .semibold, style: .caption1)
            return outgoing
        }
        let button = UIButton(configuration: config, primaryAction: UIAction { _ in onTap() })
        button.translatesAutoresizingMaskIntoConstraints = false
        button.accessibilityHint = "Müşteri notlarını ve işlemlerini açar"
        return button
    }
}
