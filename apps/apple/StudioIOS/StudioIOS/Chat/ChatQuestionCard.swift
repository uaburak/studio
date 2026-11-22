import StudioKit
import UIKit

/// The agent's question card, as on the Mac (Claude Code's "needs your input" card in Studio's
/// colours): 1–4 questions with a pager, option rows (radio / checkmark, bold label, muted
/// description, "(Önerilen)" on the recommended one), a "Diğer" row with an inline text field, the
/// picked option's preview, Atla and İleri / Gönder. Every answer is sent once, together.
extension ChatViews {
    static func questionCard(message: Message, questions: [QuestionPart], context: ChatCellContext) -> UIView {
        let open = questions.filter { $0.answer == nil }
        guard !open.isEmpty else { return answeredQuestionCard(questions) }
        let model = context.model
        let key = model.questionCardKey(message, open)
        let state = model.questionCards[key] ?? IOSConversationModel.QuestionCardState()
        let page = min(state.page, open.count - 1)
        let question = open[page]
        let draft = model.questionDraft(message, open, question)
        let busy = open.contains { model.busyQuestions.contains(message.id + $0.questionId) }
        let last = page == open.count - 1

        let chip = UIStackView.h([
            IOSStatusDotView(color: IOSTheme.accent, size: 7),
            UILabel.studio(QuestionCard.waitingLabel, size: 12, weight: .semibold, color: IOSTheme.accent, style: .caption1),
            UIView.spacer(),
        ], spacing: 6)

        let card = IOSCardView(padding: 0, spacing: 0)
        card.layer.borderColor = IOSTheme.accent.withAlphaComponent(0.6).cgColor
        card.accessibilityIdentifier = "question-card"

        // Header: the question (with its short name) and, for several questions, the pager.
        var titles: [UIView] = []
        if let header = question.header, !header.isEmpty {
            titles.append(UILabel.studio(header, size: 12, weight: .semibold, color: IOSTheme.accent, style: .caption1))
        }
        titles.append(UILabel.studio(question.prompt, size: 16, weight: .semibold, lines: 0, style: .headline))
        var headerViews: [UIView] = [UIStackView.v(titles, spacing: 2)]
        if open.count > 1 {
            let back = UIButton.studioIcon("chevron.left", label: "Önceki soru", size: 13, tint: IOSTheme.textSecondary) {
                model.showQuestion(message, open, page: page - 1)
            }
            back.isEnabled = page > 0
            let next = UIButton.studioIcon("chevron.right", label: "Sonraki soru", size: 13, tint: IOSTheme.textSecondary) {
                model.showQuestion(message, open, page: page + 1)
            }
            next.isEnabled = !last
            let count = UILabel.studio("\(page + 1) / \(open.count)", size: 13, color: IOSTheme.textSecondary, style: .footnote)
            count.font = IOSTheme.monoDigits(13)
            count.accessibilityLabel = "Soru \(page + 1) / \(open.count)"
            let pager = UIStackView.h([back, count, next], spacing: 0)
            pager.setContentHuggingPriority(.required, for: .horizontal)
            headerViews.append(pager)
        }
        let header = UIStackView.h(headerViews, spacing: 8, alignment: .top)
        card.stack.addArrangedSubview(padded(header, top: 14, bottom: 10))

        // Rows, separated by hairlines.
        let rows = QuestionCard.rows(question)
        for row in rows {
            card.stack.addArrangedSubview(hairline())
            let chosen = QuestionCard.isChosen(draft, row)
            let rowView = QuestionOptionRow(row: row, multiple: question.mode == .multiple, chosen: chosen) {
                model.chooseQuestionRow(message, open, question, rowId: row.id)
            }
            rowView.isEnabled = !busy
            var block: [UIView] = [rowView]
            if chosen, let preview = row.preview, !preview.isEmpty {
                block.append(previewBlock(preview))
            }
            if row.isOther && chosen {
                block.append(answerField(message: message, open: open, question: question, text: draft.text, busy: busy, context: context))
            }
            card.stack.addArrangedSubview(padded(UIStackView.v(block, spacing: 8), top: 10, bottom: 10))
        }
        if question.mode == .text {
            card.stack.addArrangedSubview(hairline())
            card.stack.addArrangedSubview(padded(answerField(message: message, open: open, question: question, text: draft.text, busy: busy, context: context), top: 10, bottom: 10))
        }

        // Footer: the problem (if any), Atla, İleri / Gönder.
        card.stack.addArrangedSubview(hairline())
        var footer: [UIView] = []
        if let problem = model.questionErrors[key] {
            let label = UILabel.studio(problem, size: 13, color: .systemRed, lines: 0, style: .footnote)
            label.accessibilityTraits = .staticText
            footer.append(label)
        } else {
            footer.append(UIView.spacer())
        }
        let skip = UIButton.studioPill(title: "Atla", kind: .secondary) {
            Task { await model.advanceQuestionCard(message, open, skip: true) }
        }
        skip.isEnabled = !busy
        let go = UIButton.studioPill(title: last ? "Gönder" : "İleri", kind: .primary) {
            Task { await model.advanceQuestionCard(message, open, skip: false) }
        }
        go.configuration?.showsActivityIndicator = busy
        go.isEnabled = !busy
        footer.append(contentsOf: [skip, go])
        card.stack.addArrangedSubview(padded(UIStackView.h(footer, spacing: 8), top: 10, bottom: 12))

        return UIStackView.v([chip, card], spacing: 6)
    }

    /// Every question answered: a compact read-only summary.
    static func answeredQuestionCard(_ questions: [QuestionPart]) -> UIView {
        let card = IOSCardView(padding: 14, spacing: 6)
        for q in questions {
            let text = NSMutableAttributedString(string: "\(q.header ?? q.prompt) · ", attributes: [
                .font: IOSTheme.font(14, style: .subheadline), .foregroundColor: IOSTheme.textSecondary,
            ])
            let skipped = q.answer?.isSkipped == true
            text.append(NSAttributedString(string: QuestionCard.summary(q), attributes: [
                .font: IOSTheme.font(14, skipped ? .regular : .semibold, style: .subheadline),
                .foregroundColor: skipped ? IOSTheme.textTertiary : IOSTheme.textPrimary,
            ]))
            let label = UILabel.studio(lines: 0, style: .subheadline)
            label.attributedText = text
            card.stack.addArrangedSubview(UIStackView.h([icon("checkmark", IOSTheme.textTertiary), label], spacing: 6, alignment: .top))
        }
        return card
    }

    private static func padded(_ view: UIView, top: CGFloat, bottom: CGFloat) -> UIView {
        let wrapper = UIView()
        wrapper.translatesAutoresizingMaskIntoConstraints = false
        wrapper.addSubview(view)
        view.translatesAutoresizingMaskIntoConstraints = false
        view.pin(to: wrapper, insets: UIEdgeInsets(top: top, left: 16, bottom: bottom, right: 16))
        return wrapper
    }

    private static func hairline() -> UIView {
        let line = UIView()
        line.translatesAutoresizingMaskIntoConstraints = false
        line.backgroundColor = IOSTheme.hairline
        line.heightAnchor.constraint(equalToConstant: 1 / UIScreen.main.scale).isActive = true
        return line
    }

    private static func previewBlock(_ text: String) -> UIView {
        let box = UIView()
        box.translatesAutoresizingMaskIntoConstraints = false
        box.backgroundColor = IOSTheme.fill
        box.layer.cornerRadius = 10
        box.layer.cornerCurve = .continuous
        let label = UILabel.studio(text, lines: 0, style: .footnote)
        label.font = UIFontMetrics(forTextStyle: .footnote).scaledFont(for: .monospacedSystemFont(ofSize: 13, weight: .regular))
        box.addSubview(label)
        label.pin(to: box, insets: UIEdgeInsets(top: 8, left: 10, bottom: 8, right: 10))
        let wrapper = UIView()
        wrapper.translatesAutoresizingMaskIntoConstraints = false
        wrapper.addSubview(box)
        box.pin(to: wrapper, insets: UIEdgeInsets(top: 0, left: QuestionOptionRow.textInset, bottom: 0, right: 0))
        return wrapper
    }

    private static func answerField(message: Message, open: [QuestionPart], question: QuestionPart, text: String, busy: Bool, context: ChatCellContext) -> UIView {
        let model = context.model
        let field = QuestionTextField()
        field.text = text
        field.isEnabled = !busy
        field.accessibilityIdentifier = "question-other-text"
        field.addAction(UIAction { [weak field] _ in
            model.setQuestionText(message, question, field?.text ?? "")
        }, for: .editingChanged)
        field.addAction(UIAction { _ in
            Task { await model.advanceQuestionCard(message, open, skip: false) }
        }, for: .editingDidEndOnExit)
        let focusKey = message.id + question.questionId
        if model.focusQuestionText == focusKey {
            model.focusQuestionText = nil
            DispatchQueue.main.async { [weak field] in field?.becomeFirstResponder() }
        }
        if question.mode == .text { return field }
        let wrapper = UIView()
        wrapper.translatesAutoresizingMaskIntoConstraints = false
        wrapper.addSubview(field)
        field.pin(to: wrapper, insets: UIEdgeInsets(top: 0, left: QuestionOptionRow.textInset, bottom: 0, right: 0))
        return wrapper
    }
}

/// One option row: a radio (single) or checkmark (multiple), the bold label and its muted line.
final class QuestionOptionRow: UIControl {
    /// Where the label starts: previews and the "Diğer" field line up with it.
    static let textInset: CGFloat = 30
    private let action: () -> Void

    init(row: QuestionCard.Row, multiple: Bool, chosen: Bool, action: @escaping () -> Void) {
        self.action = action
        super.init(frame: .zero)
        translatesAutoresizingMaskIntoConstraints = false
        let symbol = chosen ? (multiple ? "checkmark.circle.fill" : "largecircle.fill.circle") : "circle"
        let indicator = UIImageView(image: UIImage(systemName: symbol, withConfiguration: UIImage.SymbolConfiguration(pointSize: 18, weight: .regular)))
        indicator.tintColor = chosen ? IOSTheme.accent : IOSTheme.textTertiary
        indicator.contentMode = .center
        indicator.translatesAutoresizingMaskIntoConstraints = false
        NSLayoutConstraint.activate([indicator.widthAnchor.constraint(equalToConstant: 22), indicator.heightAnchor.constraint(equalToConstant: 22)])

        let title = NSMutableAttributedString(string: row.label, attributes: [
            .font: IOSTheme.font(15, .semibold, style: .subheadline), .foregroundColor: IOSTheme.textPrimary,
        ])
        if row.recommended {
            title.append(NSAttributedString(string: QuestionCard.recommendedSuffix, attributes: [
                .font: IOSTheme.font(15, style: .subheadline), .foregroundColor: IOSTheme.textSecondary,
            ]))
        }
        let label = UILabel.studio(lines: 0, style: .subheadline)
        label.attributedText = title
        var texts: [UIView] = [label]
        if let description = row.description, !description.isEmpty {
            texts.append(UILabel.studio(description, size: 13, color: IOSTheme.textSecondary, lines: 0, style: .footnote))
        }
        let column = UIStackView.v(texts, spacing: 2)
        let stack = UIStackView.h([indicator, column], spacing: 8, alignment: .top)
        stack.isUserInteractionEnabled = false
        addSubview(stack)
        stack.pin(to: self)

        isAccessibilityElement = true
        accessibilityLabel = [row.label + (row.recommended ? QuestionCard.recommendedSuffix : ""), row.description].compactMap { $0 }.joined(separator: ", ")
        accessibilityTraits = chosen ? [.button, .selected] : [.button]
        addAction(UIAction { [weak self] _ in self?.action() }, for: .touchUpInside)
    }

    required init?(coder: NSCoder) { fatalError("not used") }

    override var isEnabled: Bool {
        didSet { alpha = isEnabled ? 1 : 0.5 }
    }

    override var isHighlighted: Bool {
        didSet { alpha = isHighlighted ? 0.6 : (isEnabled ? 1 : 0.5) }
    }
}

/// The inline "Kendi cevabını yaz" field.
final class QuestionTextField: UITextField {
    init() {
        super.init(frame: .zero)
        translatesAutoresizingMaskIntoConstraints = false
        placeholder = QuestionCard.otherPlaceholder
        font = IOSTheme.font(15, style: .body)
        textColor = IOSTheme.textPrimary
        backgroundColor = IOSTheme.fill
        layer.cornerRadius = 12
        layer.cornerCurve = .continuous
        returnKeyType = .next
        heightAnchor.constraint(greaterThanOrEqualToConstant: 40).isActive = true
    }

    required init?(coder: NSCoder) { fatalError("not used") }

    override func textRect(forBounds bounds: CGRect) -> CGRect { bounds.insetBy(dx: 12, dy: 0) }
    override func editingRect(forBounds bounds: CGRect) -> CGRect { bounds.insetBy(dx: 12, dy: 0) }
    override func placeholderRect(forBounds bounds: CGRect) -> CGRect { bounds.insetBy(dx: 12, dy: 0) }
}
