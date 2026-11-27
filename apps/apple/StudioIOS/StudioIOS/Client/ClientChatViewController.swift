import StudioKit
import UIKit

/// The customer's conversation with the agency (`/api/client/conversations…`): its messages live
/// over the stream (snapshot, then every event; resumes after a drop), a Liquid Glass composer at
/// the bottom. The customer's own messages sit on the right; the agency's answers ("Ajans") and
/// the agent's ("Studio") on the left in their own tints. The agent here only reads posts, the
/// calendar and passes notes on (the server's rule); posts it names open the customer's page.
final class ClientChatViewController: UIViewController, UITableViewDataSource, UITableViewDelegate, UITextViewDelegate {
    private unowned let app: IOSAppModel
    let client: IOSClientModel
    private(set) var conversationId: EntityID?
    private(set) var chat: ClientChatState?
    private(set) var live: LiveState?
    private var feedTask: Task<Void, Never>?
    private(set) var isSending = false
    private var error: String?

    let tableView = UITableView(frame: .zero, style: .plain)
    let textView = UITextView()
    private let placeholder = UILabel.studio("Ajansa yaz…", size: 17, color: IOSTheme.textSecondary)
    private let composer = UIVisualEffectView(effect: UIGlassEffect(style: .regular))
    private(set) lazy var sendButton = UIButton(type: .system, primaryAction: UIAction { [weak self] _ in
        guard let self else { return }
        Task { await self.send() }
    })
    private let typingLabel = UILabel.studio("", size: 13, color: IOSTheme.textSecondary, style: .footnote)
    private let emptyView = EmptyStateView()
    private var textHeight: NSLayoutConstraint!

    /// Messages on screen (tests).
    var rows: [ClientMessage] { chat?.visibleMessages ?? [] }

    init(app: IOSAppModel, client: IOSClientModel, conversationId: EntityID?) {
        self.app = app
        self.client = client
        self.conversationId = conversationId
        super.init(nibName: nil, bundle: nil)
        navigationItem.largeTitleDisplayMode = .never
        navigationItem.backButtonDisplayMode = .minimal
        updateTitle()
    }

    required init?(coder: NSCoder) { fatalError("not used") }

    deinit { feedTask?.cancel() }

    override func viewDidLoad() {
        super.viewDidLoad()
        view.backgroundColor = IOSTheme.canvas

        tableView.translatesAutoresizingMaskIntoConstraints = false
        tableView.backgroundColor = IOSTheme.canvas
        tableView.separatorStyle = .none
        tableView.dataSource = self
        tableView.delegate = self
        tableView.keyboardDismissMode = .interactive
        tableView.rowHeight = UITableView.automaticDimension
        tableView.estimatedRowHeight = 72
        tableView.allowsSelection = false
        tableView.register(ClientChatCell.self, forCellReuseIdentifier: ClientChatCell.reuseId)
        tableView.bottomEdgeEffect.style = .soft
        view.addSubview(tableView)

        composer.translatesAutoresizingMaskIntoConstraints = false
        composer.layer.cornerRadius = 24
        composer.layer.cornerCurve = .continuous
        composer.clipsToBounds = true
        textView.translatesAutoresizingMaskIntoConstraints = false
        textView.backgroundColor = .clear
        textView.font = IOSTheme.font(17)
        textView.adjustsFontForContentSizeCategory = true
        textView.textColor = IOSTheme.textPrimary
        textView.isScrollEnabled = false
        textView.delegate = self
        textView.textContainerInset = UIEdgeInsets(top: 13, left: 2, bottom: 13, right: 2)
        textView.accessibilityLabel = "Mesaj"
        placeholder.translatesAutoresizingMaskIntoConstraints = false
        placeholder.isAccessibilityElement = false
        var send = UIButton.Configuration.filled()
        send.cornerStyle = .capsule
        send.baseBackgroundColor = IOSTheme.accent
        send.baseForegroundColor = .white
        send.image = UIImage(systemName: "arrow.up", withConfiguration: UIImage.SymbolConfiguration(pointSize: 15, weight: .bold))
        sendButton.configuration = send
        sendButton.translatesAutoresizingMaskIntoConstraints = false
        sendButton.accessibilityLabel = "Gönder"
        composer.contentView.addSubview(textView)
        composer.contentView.addSubview(placeholder)
        composer.contentView.addSubview(sendButton)
        view.addSubview(composer)

        typingLabel.translatesAutoresizingMaskIntoConstraints = false
        typingLabel.isHidden = true
        view.addSubview(typingLabel)

        emptyView.translatesAutoresizingMaskIntoConstraints = false
        emptyView.configure(icon: "bubble.left.and.text.bubble.right", title: "Ajansına yaz",
                            message: "Postların, takvimin ya da bir değişiklik isteğin hakkında sor. Notların ajansa iletilir.")
        view.addSubview(emptyView)

        textHeight = textView.heightAnchor.constraint(equalToConstant: 48)
        NSLayoutConstraint.activate([
            tableView.leadingAnchor.constraint(equalTo: view.leadingAnchor),
            tableView.trailingAnchor.constraint(equalTo: view.trailingAnchor),
            tableView.topAnchor.constraint(equalTo: view.topAnchor),
            tableView.bottomAnchor.constraint(equalTo: view.bottomAnchor),

            composer.leadingAnchor.constraint(equalTo: view.leadingAnchor, constant: 14),
            composer.trailingAnchor.constraint(equalTo: view.trailingAnchor, constant: -14),
            composer.bottomAnchor.constraint(equalTo: view.keyboardLayoutGuide.topAnchor, constant: -8),
            textView.leadingAnchor.constraint(equalTo: composer.contentView.leadingAnchor, constant: 16),
            textView.topAnchor.constraint(equalTo: composer.contentView.topAnchor),
            textView.bottomAnchor.constraint(equalTo: composer.contentView.bottomAnchor),
            textView.trailingAnchor.constraint(equalTo: sendButton.leadingAnchor, constant: -6),
            textHeight,
            placeholder.leadingAnchor.constraint(equalTo: textView.leadingAnchor, constant: 7),
            placeholder.centerYAnchor.constraint(equalTo: textView.centerYAnchor),
            sendButton.trailingAnchor.constraint(equalTo: composer.contentView.trailingAnchor, constant: -6),
            sendButton.bottomAnchor.constraint(equalTo: composer.contentView.bottomAnchor, constant: -6),
            sendButton.widthAnchor.constraint(equalToConstant: 36),
            sendButton.heightAnchor.constraint(equalToConstant: 36),

            typingLabel.leadingAnchor.constraint(equalTo: view.leadingAnchor, constant: 24),
            typingLabel.bottomAnchor.constraint(equalTo: composer.topAnchor, constant: -6),

            emptyView.leadingAnchor.constraint(equalTo: view.leadingAnchor, constant: 32),
            emptyView.trailingAnchor.constraint(equalTo: view.trailingAnchor, constant: -32),
            emptyView.centerYAnchor.constraint(equalTo: view.centerYAnchor, constant: -40),
        ])
        renderComposer()
        render()
        start()
    }

    override func viewDidLayoutSubviews() {
        super.viewDidLayoutSubviews()
        let inset = max(0, view.bounds.height - composer.frame.minY - view.safeAreaInsets.bottom) + 28
        if abs(tableView.contentInset.bottom - inset) > 0.5 {
            tableView.contentInset.bottom = inset
            tableView.verticalScrollIndicatorInsets.bottom = inset
        }
    }

    // MARK: Stream

    private func start() {
        guard feedTask == nil, let id = conversationId else { return }
        let stream = client.backend.chatEvents(conversationId: id, from: chat)
        feedTask = Task { [weak self] in
            for await event in stream {
                guard let self else { return }
                switch event {
                case .state(let state): self.live = state
                case .chat(let next):
                    self.chat = next
                    self.client.conversationChanged(next.conversation)
                    self.render()
                }
            }
        }
    }

    func stop() {
        feedTask?.cancel()
        feedTask = nil
    }

    /// Applies a state as the stream would (tests, and a message just sent).
    func show(_ state: ClientChatState) {
        chat = state
        render()
    }

    private func updateTitle() {
        let conversation = chat?.conversation ?? conversationId.flatMap(client.conversation)
        navigationItem.title = conversation?.displayTitle ?? "Yeni sohbet"
        navigationItem.subtitle = client.currentBrand?.name
    }

    private func render() {
        updateTitle()
        guard isViewLoaded else { return }
        let messages = rows
        emptyView.isHidden = !messages.isEmpty
        tableView.reloadData()
        let busy = chat?.conversation.agentBusy == true
        typingLabel.text = busy ? "Studio yazıyor…" : nil
        typingLabel.isHidden = !busy
        if !messages.isEmpty {
            tableView.layoutIfNeeded()
            tableView.scrollToRow(at: IndexPath(row: messages.count - 1, section: 0), at: .bottom, animated: view.window != nil)
        }
    }

    private func renderComposer() {
        let text = textView.text.trimmingCharacters(in: .whitespacesAndNewlines)
        placeholder.isHidden = !textView.text.isEmpty
        sendButton.isEnabled = !text.isEmpty && !isSending
        let fitting = textView.sizeThatFits(CGSize(width: max(textView.bounds.width, 100), height: .greatestFiniteMagnitude)).height
        textHeight.constant = min(max(48, fitting), 140)
        textView.isScrollEnabled = fitting > 140
    }

    func textViewDidChange(_ textView: UITextView) { renderComposer() }

    // MARK: Sending

    /// Types `text` into the composer (tests).
    func type(_ text: String) {
        textView.text = text
        renderComposer()
    }

    func send() async {
        let text = textView.text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !text.isEmpty, !isSending else { return }
        isSending = true
        renderComposer()
        defer {
            isSending = false
            renderComposer()
        }
        do {
            if conversationId == nil {
                let created = try await client.createConversation()
                conversationId = created.id
                if chat == nil { chat = ClientChatState(conversation: created) }
                start()
            }
            guard let id = conversationId else { return }
            let result = try await client.backend.send(conversationId: id, text: text, attachmentAssetIds: [])
            var state = chat ?? ClientChatState(conversation: client.conversation(id) ?? ClientConversation(id: id, brandId: client.currentBrand?.id ?? "", lastActivityAt: Date(), createdAt: Date()))
            state.insertSent(result.message)
            if result.agentReplying { state.conversation.agentBusy = true }
            chat = state
            textView.text = ""
            Haptics.tap()
            render()
        } catch {
            Haptics.error()
            presentError(ClientErrors.describe(error))
        }
    }

    // MARK: Table

    func tableView(_ tableView: UITableView, numberOfRowsInSection section: Int) -> Int { rows.count }

    func tableView(_ tableView: UITableView, cellForRowAt indexPath: IndexPath) -> UITableViewCell {
        let cell = tableView.dequeueReusableCell(withIdentifier: ClientChatCell.reuseId, for: indexPath) as! ClientChatCell
        cell.configure(rows[indexPath.row]) { [weak self] contentId in self?.openPost(contentId) }
        return cell
    }

    /// A post the agent named: the customer's page of it.
    private func openPost(_ contentId: EntityID) {
        navigationController?.pushViewController(ClientPostPageViewController(app: client, contentId: contentId, summary: client.post(contentId)), animated: true)
    }
}

/// One message: the customer's on the right (ink), the agency's and the agent's on the left with
/// their name above (the agency in the accent's tint).
final class ClientChatCell: UITableViewCell {
    static let reuseId = "client-message"
    private let column = UIStackView()

    override init(style: UITableViewCell.CellStyle, reuseIdentifier: String?) {
        super.init(style: style, reuseIdentifier: reuseIdentifier)
        backgroundColor = .clear
        selectionStyle = .none
        column.axis = .vertical
        column.spacing = 6
        column.translatesAutoresizingMaskIntoConstraints = false
        contentView.addSubview(column)
        column.pin(to: contentView, insets: UIEdgeInsets(top: 6, left: 20, bottom: 6, right: 20))
    }

    required init?(coder: NSCoder) { fatalError("not used") }

    /// The bubble's colours per author (tests).
    static func bubbleColor(_ author: ClientMessageAuthor) -> UIColor {
        switch author {
        case .client: IOSTheme.fill
        case .agency: IOSTheme.accent.withAlphaComponent(0.14)
        case .assistant, .unknown: .clear
        }
    }

    func configure(_ message: ClientMessage, openPost: @escaping (EntityID) -> Void) {
        column.removeAllArranged()
        let mine = message.author == .client
        column.alignment = mine ? .trailing : .leading
        if !mine {
            let name = UILabel.studio(message.author.label, size: 12, weight: .semibold,
                                      color: message.author == .agency ? IOSTheme.accent : IOSTheme.textSecondary, style: .caption1)
            name.accessibilityElementsHidden = true
            column.addArrangedSubview(name)
        }
        for part in message.parts {
            switch part {
            case .text(let text) where !text.isEmpty:
                let view = bubble(text, author: message.author)
                column.addArrangedSubview(view)
                // At most ~4/5 of the line (activated once the bubble is in the cell).
                view.widthAnchor.constraint(lessThanOrEqualTo: contentView.widthAnchor, multiplier: 0.82).isActive = true
            case .attachment(_, let kind, _, let filename):
                let label = UILabel.studio("📎 \(filename ?? kind.label)", size: 14, color: IOSTheme.textSecondary, lines: 2, style: .subheadline)
                column.addArrangedSubview(label)
            case .contentRef(let contentId, let note):
                let button = UIButton.studioPill(title: note.map { "Postu aç · \($0)" } ?? "Postu aç", kind: .secondary, image: "photo") { openPost(contentId) }
                column.addArrangedSubview(button)
            case .status(let label, let state, let detail):
                let text = [label, detail].compactMap { $0 }.joined(separator: ": ")
                let line = UILabel.studio(state == "running" ? "\(text)…" : text, size: 13, color: IOSTheme.textSecondary, lines: 0, style: .footnote)
                column.addArrangedSubview(line)
            case .error(let text):
                column.addArrangedSubview(UILabel.studio(text.isEmpty ? "Bir sorun oldu." : text, size: 14, color: .systemRed, lines: 0, style: .subheadline))
            default:
                break
            }
        }
        if message.status == .streaming, message.plainText.isEmpty {
            column.addArrangedSubview(UILabel.studio("…", size: 17, color: IOSTheme.textSecondary))
        }
        accessibilityLabel = "\(message.author.label): \(message.plainText)"
    }

    private func bubble(_ text: String, author: ClientMessageAuthor) -> UIView {
        let label = UILabel.studio(text, size: 17, lines: 0, style: .body)
        guard author != .assistant else { return label }
        let bubble = UIView()
        bubble.translatesAutoresizingMaskIntoConstraints = false
        bubble.backgroundColor = Self.bubbleColor(author)
        bubble.layer.cornerRadius = 20
        bubble.layer.cornerCurve = .continuous
        bubble.addSubview(label)
        label.pin(to: bubble, insets: UIEdgeInsets(top: 10, left: 14, bottom: 10, right: 14))
        return bubble
    }
}
