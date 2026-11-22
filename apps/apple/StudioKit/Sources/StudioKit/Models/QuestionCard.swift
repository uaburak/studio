import Foundation

/// The owner's unsent choice for one question of a card (the free text lives with the screen
/// while typing; it joins the draft when the card goes on).
public struct QuestionDraft: Hashable, Sendable {
    public var selected: [String]
    /// "Diğer" is picked: the inline text field is the answer (with the options, when multiple).
    public var other: Bool
    public var text: String
    public var skipped: Bool

    public init(selected: [String] = [], other: Bool = false, text: String = "", skipped: Bool = false) {
        self.selected = selected
        self.other = other
        self.text = text
        self.skipped = skipped
    }
}

/// The agent's question card (same model as the Mac's `question-card.ts`): rows (recommended
/// first, then "Diğer"), checks before İleri / Gönder, the batch body and the answered summary.
public enum QuestionCard {
    public static let otherRowId = "__diger__"
    public static let otherLabel = "Diğer"
    public static let otherPlaceholder = "Kendi cevabını yaz"
    public static let recommendedSuffix = " (Önerilen)"
    public static let waitingLabel = "Cevabın bekleniyor"

    public struct Row: Hashable, Sendable {
        public var id: String
        public var label: String
        public var description: String?
        public var recommended: Bool
        public var preview: String?
        public var isOther: Bool
    }

    /// Adjacent question parts of a message form one card (one `ask_user` call asks 1–4).
    public static func groups(_ parts: [MessagePart]) -> [[QuestionPart]] {
        var out: [[QuestionPart]] = []
        var current: [QuestionPart] = []
        for part in parts {
            if case .question(let q) = part {
                current.append(q)
            } else if !current.isEmpty {
                out.append(current)
                current = []
            }
        }
        if !current.isEmpty { out.append(current) }
        return out
    }

    public static func rows(_ question: QuestionPart) -> [Row] {
        guard question.mode != .text else { return [] }
        let options = question.options.enumerated()
            .sorted { a, b in
                a.element.isRecommended != b.element.isRecommended ? a.element.isRecommended : a.offset < b.offset
            }
            .map { Row(id: $0.element.id, label: $0.element.label, description: $0.element.description, recommended: $0.element.isRecommended, preview: $0.element.preview, isOther: false) }
        guard question.allowText else { return options }
        return options + [Row(id: otherRowId, label: otherLabel, description: nil, recommended: false, preview: nil, isOther: true)]
    }

    public static func isChosen(_ draft: QuestionDraft, _ row: Row) -> Bool {
        row.isOther ? draft.other : draft.selected.contains(row.id)
    }

    /// Pick a row: a radio for single questions, a checkmark toggle for multiple ones.
    public static func choose(_ question: QuestionPart, _ draft: QuestionDraft, rowId: String) -> QuestionDraft {
        var next = draft
        next.skipped = false
        let isOther = rowId == otherRowId
        if question.mode == .single {
            next.selected = isOther ? [] : [rowId]
            next.other = isOther
            return next
        }
        if isOther {
            next.other.toggle()
        } else if let at = next.selected.firstIndex(of: rowId) {
            next.selected.remove(at: at)
        } else {
            next.selected.append(rowId)
        }
        return next
    }

    /// Why İleri / Gönder cannot go on with this draft (Turkish), or nil.
    public static func problem(_ question: QuestionPart, _ draft: QuestionDraft) -> String? {
        if draft.skipped { return nil }
        let text = draft.text.trimmingCharacters(in: .whitespacesAndNewlines)
        if question.mode == .text { return text.isEmpty ? "Cevabını yaz ya da Atla." : nil }
        if draft.other && text.isEmpty { return "Kendi cevabını yaz ya da başka bir seçenek seç." }
        if draft.selected.isEmpty && !draft.other { return "Bir seçenek seç ya da Atla." }
        return nil
    }

    /// The draft as the API's answer (the free text only with "Diğer" or a text question).
    public static func answer(_ question: QuestionPart, _ draft: QuestionDraft) -> QuestionAnswerCreate {
        let text = draft.text.trimmingCharacters(in: .whitespacesAndNewlines)
        let withText = question.mode == .text || draft.other
        return QuestionAnswerCreate(
            questionId: question.questionId,
            optionIds: question.mode == .text ? [] : draft.selected,
            text: withText && !text.isEmpty ? text : nil)
    }

    /// Every question's answer or skip, as one `/answers` body.
    public static func batch(_ questions: [QuestionPart], drafts: [String: QuestionDraft]) -> QuestionAnswersCreate {
        var answers: [QuestionAnswerCreate] = []
        var skipped: [String] = []
        for q in questions {
            let draft = drafts[q.questionId] ?? QuestionDraft()
            if draft.skipped { skipped.append(q.questionId) } else { answers.append(answer(q, draft)) }
        }
        return QuestionAnswersCreate(answers: answers, skipped: skipped)
    }

    /// Read-only line for an answered question: labels and / or “text”, or "Atlandı".
    public static func summary(_ question: QuestionPart) -> String {
        guard let answer = question.answer else { return "" }
        if answer.isSkipped { return "Atlandı" }
        let labels = answer.optionIds.map { id in question.options.first { $0.id == id }?.label ?? id }
        let text = answer.text.map { "“\($0)”" }
        return (labels + [text].compactMap { $0 }).joined(separator: ", ")
    }
}
