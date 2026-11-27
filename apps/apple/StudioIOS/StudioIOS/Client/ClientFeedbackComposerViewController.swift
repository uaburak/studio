import StudioKit
import StudioUI
import UIKit

/// Writing to the agency about a post: a revision request or a plain note. Tap a slide to pin
/// the note on that point (optional); the note goes to the agency, never to an AI.
final class ClientFeedbackComposerViewController: UIViewController, UITextViewDelegate {
    enum Mode { case requestChanges, comment }
    enum Result {
        case content(ClientContent)
        case note(ClientFeedback)
    }

    let app: IOSClientModel
    let content: ClientContent
    let mode: Mode
    private let startSlide: Int
    private(set) lazy var pager = ClientSlidePagerView(app: app)
    let textView = UITextView()
    private let placeholder = UILabel.studio("", size: 16, color: StudioTheme.textTertiary, lines: 0, style: .body)
    private let pinLabel = UILabel.studio("", size: 13, color: StudioTheme.textSecondary, lines: 0, style: .footnote)
    private lazy var clearPin = UIButton.studioPill(title: "Noktayı kaldır", kind: .plain, image: "xmark.circle") { [weak self] in self?.setPin(nil) }
    private(set) var pin: ClientPin?
    private var sendItem: UIBarButtonItem!
    var onSent: ((Result) -> Void)?

    init(app: IOSClientModel, content: ClientContent, mode: Mode, startSlide: Int = 0) {
        self.app = app
        self.content = content
        self.mode = mode
        self.startSlide = startSlide
        super.init(nibName: nil, bundle: nil)
        title = mode == .requestChanges ? "Revize iste" : "Not bırak"
    }

    required init?(coder: NSCoder) { fatalError("not used") }

    override func viewDidLoad() {
        super.viewDidLoad()
        view.backgroundColor = StudioTheme.canvas
        navigationItem.leftBarButtonItem = UIBarButtonItem(systemItem: .cancel, primaryAction: UIAction { [weak self] _ in self?.dismiss(animated: true) })
        sendItem = UIBarButtonItem(title: "Gönder", primaryAction: UIAction { [weak self] _ in self?.send() })
        sendItem.style = .prominent
        sendItem.tintColor = StudioTheme.accent
        sendItem.isEnabled = false
        navigationItem.rightBarButtonItem = sendItem

        pager.maxHeight = 340
        pager.set(slides: content.slides)
        pager.onTapPoint = { [weak self] slideIndex, point in
            Haptics.selection()
            self?.setPin(ClientPin(slideIndex: slideIndex, x: Double(point.x), y: Double(point.y)))
        }
        pager.onPageChange = { [weak self] _ in self?.updatePinLabel() }

        textView.translatesAutoresizingMaskIntoConstraints = false
        textView.font = StudioTheme.font(16, style: .body)
        textView.adjustsFontForContentSizeCategory = true
        textView.backgroundColor = StudioTheme.fill
        textView.layer.cornerRadius = 16
        textView.layer.cornerCurve = .continuous
        textView.textContainerInset = UIEdgeInsets(top: 12, left: 10, bottom: 12, right: 10)
        textView.delegate = self
        textView.heightAnchor.constraint(greaterThanOrEqualToConstant: 120).isActive = true
        placeholder.text = mode == .requestChanges
            ? "Neyin değişmesini istiyorsun? Örn. “Logo biraz daha küçük olsun.”"
            : "Ajansa notun…"
        placeholder.isUserInteractionEnabled = false
        textView.addSubview(placeholder)
        NSLayoutConstraint.activate([
            placeholder.topAnchor.constraint(equalTo: textView.topAnchor, constant: 12),
            placeholder.leadingAnchor.constraint(equalTo: textView.leadingAnchor, constant: 15),
            placeholder.widthAnchor.constraint(equalTo: textView.widthAnchor, constant: -30),
        ])

        clearPin.isHidden = true
        let hint = UILabel.studio(
            mode == .requestChanges
                ? "Notun yapay zekâya değil, doğrudan ajansa gider. Revize istemek, bu sürüme verdiğin onayı da geri alır."
                : "Notun doğrudan ajansa gider.",
            size: 12, color: StudioTheme.textTertiary, lines: 0, style: .caption1)
        let pinRow = UIStackView.h([pinLabel, UIView.spacer(), clearPin], spacing: 8)
        let form = UIStackView.v([pinRow, textView, hint], spacing: 10)
        let formWrap = UIView()
        formWrap.addSubview(form)
        form.pin(to: formWrap, insets: UIEdgeInsets(top: 0, left: StudioTheme.gutter, bottom: 0, right: StudioTheme.gutter))
        let stack = UIStackView.v([pager, formWrap], spacing: 8)
        let scroll = UIScrollView()
        scroll.translatesAutoresizingMaskIntoConstraints = false
        scroll.keyboardDismissMode = .interactive
        scroll.alwaysBounceVertical = true
        view.addSubview(scroll)
        scroll.pin(to: view)
        scroll.addSubview(stack)
        NSLayoutConstraint.activate([
            stack.topAnchor.constraint(equalTo: scroll.contentLayoutGuide.topAnchor, constant: 8),
            stack.bottomAnchor.constraint(equalTo: scroll.contentLayoutGuide.bottomAnchor, constant: -24),
            stack.leadingAnchor.constraint(equalTo: scroll.frameLayoutGuide.leadingAnchor),
            stack.trailingAnchor.constraint(equalTo: scroll.frameLayoutGuide.trailingAnchor),
        ])
        updatePinLabel()
    }

    override func viewDidAppear(_ animated: Bool) {
        super.viewDidAppear(animated)
        if startSlide > 0 { pager.scroll(to: startSlide, animated: false) }
    }

    func setPin(_ pin: ClientPin?) {
        self.pin = pin
        pager.draftPin = pin
        clearPin.isHidden = pin == nil
        updatePinLabel()
    }

    private func updatePinLabel() {
        if let pin {
            pinLabel.text = "Slayt \(pin.slideIndex + 1) üstüne nokta bıraktın."
        } else {
            pinLabel.text = content.slides.count > 1
                ? "İstersen slayta dokunup bir nokta bırak (\(pager.currentIndex + 1)/\(content.slides.count))."
                : "İstersen görsele dokunup bir nokta bırak."
        }
    }

    func textViewDidChange(_ textView: UITextView) {
        placeholder.isHidden = !textView.text.isEmpty
        let trimmed = textView.text.trimmingCharacters(in: .whitespacesAndNewlines)
        sendItem.isEnabled = !trimmed.isEmpty && trimmed.count <= ClientRules.feedbackMax
    }

    /// What is sent: the note, and the pin (or just the slide shown, for a carousel).
    var draft: ClientFeedbackCreate {
        let body = textView.text.trimmingCharacters(in: .whitespacesAndNewlines)
        if let pin { return ClientFeedbackCreate(body: body, pin: pin) }
        let slide = content.slides.count > 1 ? content.slides[safe: pager.currentIndex]?.index : nil
        return ClientFeedbackCreate(body: body, slideIndex: slide)
    }

    private func send() {
        let input = draft
        guard !input.body.isEmpty else { return }
        sendItem.isEnabled = false
        textView.resignFirstResponder()
        Task {
            do {
                switch mode {
                case .requestChanges:
                    let fresh = try await app.requestChanges(contentId: content.id, input)
                    Haptics.success()
                    onSent?(.content(fresh))
                    dismiss(animated: true) { [weak presenting = presentingViewController] in
                        Toast.show("Revize isteğin ajansa gitti", in: presenting?.view)
                    }
                case .comment:
                    let note = try await app.comment(contentId: content.id, input)
                    Haptics.success()
                    onSent?(.note(note))
                    dismiss(animated: true)
                }
            } catch {
                Haptics.error()
                sendItem.isEnabled = true
                presentError(ClientErrors.describe(error))
            }
        }
    }
}

extension Array {
    subscript(safe index: Int) -> Element? { indices.contains(index) ? self[index] : nil }
}
