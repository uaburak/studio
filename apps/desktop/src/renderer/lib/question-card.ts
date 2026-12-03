// The question card's model (framework-free): one draft per question, the rows a question shows
// (options, recommended first, then "Diğer"), checks before İleri / Gönder and the batch payload.
import type { QuestionAnswerCreate, QuestionAnswersCreate, QuestionPart } from "@studio/contract";

/** The owner's unsent choice for one question. */
export interface QuestionDraft {
  selected: string[];
  /** "Diğer" is picked: the inline text field is the answer (with the options, when multiple). */
  other: boolean;
  text: string;
  skipped: boolean;
}

export interface QuestionRow {
  id: string;
  label: string;
  description: string | null;
  recommended: boolean;
  preview: string | null;
  /** The "Diğer" row (free text). */
  other: boolean;
}

export const OTHER_ROW_ID = "__diger__";
export const OTHER_LABEL = "Diğer";
export const OTHER_PLACEHOLDER = "Kendi cevabını yaz";
export const RECOMMENDED_SUFFIX = " (Önerilen)";

export function emptyDraft(): QuestionDraft {
  return { selected: [], other: false, text: "", skipped: false };
}

/** Options (the recommended one first), then "Diğer" when free text is allowed. */
export function rowsOf(question: QuestionPart): QuestionRow[] {
  if (question.mode === "text") return [];
  const options = [...question.options]
    .map((o) => ({
      id: o.id,
      label: o.label,
      description: o.description ?? null,
      recommended: o.recommended === true,
      preview: o.preview ?? null,
      other: false,
    }))
    .sort((a, b) => Number(b.recommended) - Number(a.recommended));
  return question.allowText
    ? [
        ...options,
        {
          id: OTHER_ROW_ID,
          label: OTHER_LABEL,
          description: null,
          recommended: false,
          preview: null,
          other: true,
        },
      ]
    : options;
}

export function isRowChosen(draft: QuestionDraft, row: QuestionRow): boolean {
  return row.other ? draft.other : draft.selected.includes(row.id);
}

/** Pick a row: a radio for single questions, a checkbox for multiple ones. */
export function chooseRow(question: QuestionPart, draft: QuestionDraft, row: QuestionRow) {
  const next = { ...draft, skipped: false };
  if (question.mode === "single") {
    return row.other
      ? { ...next, selected: [], other: true }
      : { ...next, selected: [row.id], other: false };
  }
  if (row.other) return { ...next, other: !draft.other };
  return {
    ...next,
    selected: draft.selected.includes(row.id)
      ? draft.selected.filter((id) => id !== row.id)
      : [...draft.selected, row.id],
  };
}

/** Why İleri / Gönder cannot go on with this draft (Turkish), or null. */
export function draftProblem(question: QuestionPart, draft: QuestionDraft): string | null {
  if (draft.skipped) return null;
  const text = draft.text.trim();
  if (question.mode === "text") return text ? null : "Cevabını yaz ya da Atla.";
  if (draft.other && !text) return "Kendi cevabını yaz ya da başka bir seçenek seç.";
  if (draft.selected.length === 0 && !draft.other) return "Bir seçenek seç ya da Atla.";
  return null;
}

/** The draft as the API's answer (the free text only when "Diğer" / a text question). */
export function draftAnswer(question: QuestionPart, draft: QuestionDraft): QuestionAnswerCreate {
  const text = draft.text.trim();
  const withText = question.mode === "text" || draft.other;
  return {
    questionId: question.questionId,
    optionIds: question.mode === "text" ? [] : draft.selected,
    ...(withText && text ? { text } : {}),
  };
}

/** Every question's answer or skip, as one `/answers` body. */
export function batchOf(
  questions: readonly QuestionPart[],
  drafts: Readonly<Record<string, QuestionDraft>>,
): QuestionAnswersCreate & { answers: QuestionAnswerCreate[]; skipped: string[] } {
  const answers: QuestionAnswerCreate[] = [];
  const skipped: string[] = [];
  for (const q of questions) {
    const draft = drafts[q.questionId] ?? emptyDraft();
    if (draft.skipped) skipped.push(q.questionId);
    else answers.push(draftAnswer(q, draft));
  }
  return { answers, skipped };
}

/** Read-only line for an answered question: the picked labels and / or the text, or "Atlandı". */
export function answerSummary(question: QuestionPart): string {
  const answer = question.answer;
  if (!answer) return "";
  if (answer.skipped) return "Atlandı";
  const labels = answer.optionIds.map(
    (id) => question.options.find((o) => o.id === id)?.label ?? id,
  );
  return [...labels, answer.text ? `“${answer.text}”` : ""].filter(Boolean).join(", ");
}

/** The questions of a card still waiting for the owner. */
export function openQuestions(questions: readonly QuestionPart[]): QuestionPart[] {
  return questions.filter((q) => q.answer === null);
}

/**
 * A card the generation tools asked before making a post (the worker's brief gate: question ids
 * `brief-…`): what the design would otherwise invent (product, price, date, contact).
 */
export function isBriefCard(questions: readonly QuestionPart[]): boolean {
  return questions.length > 0 && questions.every((q) => q.questionId.startsWith("brief-"));
}

/** The card's note under its badge for a brief card. */
export const BRIEF_CARD_NOTE = "Üretimden önce · uydurmamak için soruluyor; boş geçebilirsin";
