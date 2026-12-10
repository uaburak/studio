// The agent's question card (Claude Code's "needs your input" card in Studio's colours): one to
// four questions with a pager, option rows (radio / checkbox, bold label, muted description,
// "(Önerilen)" on the recommended one), the "Diğer" mark and its field (⇧↩ breaks the line); Atla
// and İleri / Gönder (⌘↩) at the top right. No preview under a picked option (Burak, 2026-12-07).
// Answers go out once, together.
import type { Message, QuestionPart } from "@studio/contract";
import {
  type ComponentProps,
  type KeyboardEvent,
  type ReactNode,
  type Ref,
  useMemo,
  useRef,
  useState,
} from "react";
import {
  answerSummary,
  BRIEF_CARD_NOTE,
  batchOf,
  chooseRow,
  draftProblem,
  emptyDraft,
  isBriefCard,
  isRowChosen,
  OTHER_LABEL,
  OTHER_PLACEHOLDER,
  openQuestions,
  type QuestionDraft,
  type QuestionRow,
  RECOMMENDED_SUFFIX,
  rowsOf,
} from "../../lib/question-card.ts";
import type { ConversationController } from "../../state/conversation.ts";
import { Button, cn, Kbd } from "../ui/controls.tsx";
import { IconCheck, IconChevronLeft, IconChevronRight } from "../ui/icons.tsx";
import { CheckMark } from "./fold.tsx";

export type QuestionActions = Pick<ConversationController, "answerAll">;

export function QuestionCard({
  message,
  questions,
  busy,
  controller,
}: {
  message: Message;
  questions: readonly QuestionPart[];
  busy: boolean;
  controller: QuestionActions;
}) {
  const open = useMemo(() => openQuestions(questions), [questions]);
  if (open.length === 0) return <AnsweredCard questions={questions} />;
  return <OpenCard message={message} questions={open} busy={busy} controller={controller} />;
}

/** Read-only summary once every question has its answer. */
function AnsweredCard({ questions }: { questions: readonly QuestionPart[] }) {
  return (
    <div className="my-3.5 rounded-[12px] border border-hairline px-4 py-2.5">
      {questions.map((q) => (
        <div key={q.questionId} className="flex items-baseline gap-2 py-1 text-body">
          <CheckMark className="translate-y-[2px]" />
          <span className="min-w-0 flex-1">
            <span className="text-fg-2">{q.header ?? q.prompt}</span>
            <span className="text-fg-3"> · </span>
            <span
              className={cn("selectable", q.answer?.skipped ? "text-fg-3" : "font-medium text-fg")}
            >
              {answerSummary(q)}
            </span>
          </span>
        </div>
      ))}
    </div>
  );
}

function OpenCard({
  message,
  questions,
  busy,
  controller,
}: {
  message: Message;
  questions: readonly QuestionPart[];
  busy: boolean;
  controller: QuestionActions;
}) {
  const [page, setPage] = useState(0);
  const [drafts, setDrafts] = useState<Record<string, QuestionDraft>>({});
  const [error, setError] = useState<string | null>(null);
  const [sending, setSending] = useState(false);
  const rowRefs = useRef<(HTMLButtonElement | null)[]>([]);
  const textRef = useRef<HTMLTextAreaElement | null>(null);

  const at = Math.min(page, questions.length - 1);
  const question = questions[at] as QuestionPart;
  const draft = drafts[question.questionId] ?? emptyDraft();
  // "Diğer" is no row: it is the input beside Atla / Gönder (2026-12-07, Burak: "input olsun,
  // butonlar da input ile aynı rowda olsun"); typing in it picks it.
  const rows = rowsOf(question).filter((row) => !row.other);
  const otherRow = rowsOf(question).find((row) => row.other);
  const takesText = Boolean(otherRow) || question.mode === "text";
  const last = at === questions.length - 1;
  const disabled = busy || sending;
  const multi = questions.length > 1;
  const briefCard = isBriefCard(questions);

  const update = (next: QuestionDraft) => {
    setDrafts((all) => ({ ...all, [question.questionId]: next }));
    setError(null);
  };

  // Diğer picked by its mark or by going into its input (Burak: "inputa tıklayınca radio direkt
  // inputun olduğu row olacak").
  const pickOther = () => {
    if (otherRow && !draft.other) update(chooseRow(question, draft, otherRow));
  };
  const writeText = (text: string) => {
    if (!otherRow) return update({ ...draft, text });
    update({ ...(draft.other ? draft : chooseRow(question, draft, otherRow)), text });
  };

  const goTo = (next: number) => {
    if (next < 0 || next >= questions.length) return;
    setPage(next);
    setError(null);
  };

  const submit = async (all: Record<string, QuestionDraft>) => {
    setSending(true);
    setError(null);
    try {
      const problem = await controller.answerAll(message, batchOf(questions, all));
      if (problem) setError(problem);
    } finally {
      setSending(false);
    }
  };

  /** İleri / Gönder (or Atla with `skip`): record this question, then the next one or send. */
  const advance = (skip: boolean) => {
    if (disabled) return;
    const current = { ...draft, skipped: skip };
    if (!skip) {
      const problem = draftProblem(question, current);
      if (problem) {
        setError(problem);
        return;
      }
    }
    const all = { ...drafts, [question.questionId]: current };
    setDrafts(all);
    if (!last) {
      goTo(at + 1);
      return;
    }
    // Earlier questions left without an answer: show the first one.
    const missing = questions.findIndex(
      (q) => draftProblem(q, all[q.questionId] ?? emptyDraft()) !== null,
    );
    if (missing >= 0) {
      setPage(missing);
      setError(draftProblem(questions[missing] as QuestionPart, emptyDraft()));
      return;
    }
    void submit(all);
  };

  const onKeyDown = (event: KeyboardEvent<HTMLFieldSetElement>) => {
    if (event.nativeEvent.isComposing) return;
    const inField = event.target instanceof HTMLTextAreaElement;
    // In the answer field Enter sends and ⇧↩ breaks the line (Burak, 2026-12-07).
    if (event.key === "Enter" && (event.metaKey || event.ctrlKey || (inField && !event.shiftKey))) {
      event.preventDefault();
      advance(false);
      return;
    }
    // ↑ in the input goes back to the last row; ↓ on the last row goes into the input.
    if (inField) {
      if (event.key === "ArrowUp" && rows.length > 0) {
        event.preventDefault();
        rowRefs.current[rows.length - 1]?.focus();
      }
      return;
    }
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      const focused = rowRefs.current.indexOf(document.activeElement as HTMLButtonElement);
      const step = event.key === "ArrowDown" ? 1 : -1;
      if (step > 0 && focused === rows.length - 1 && takesText) {
        textRef.current?.focus();
        return;
      }
      const next =
        focused < 0
          ? step > 0
            ? 0
            : rows.length - 1
          : Math.max(0, Math.min(rows.length - 1, focused + step));
      rowRefs.current[next]?.focus();
      return;
    }
    if (multi && (event.key === "ArrowLeft" || event.key === "ArrowRight")) {
      event.preventDefault();
      goTo(at + (event.key === "ArrowRight" ? 1 : -1));
    }
  };

  return (
    <div className="my-3.5">
      <div className="mb-1.5 flex items-center gap-2">
        {/* Plain words (2026-12-07, Burak: "çok renkli; yalnız ana düğme turuncu olsun"). */}
        <span className="text-caption text-fg-3">Cevabın bekleniyor</span>
        {briefCard && <span className="text-caption text-fg-3">{BRIEF_CARD_NOTE}</span>}
      </div>
      {/* Keyboard shortcuts of the whole card (rows, pager, ⌘↩). */}
      <fieldset
        aria-label="Ajanın sorusu"
        onKeyDown={onKeyDown}
        className="m-0 min-w-0 rounded-[12px] border border-hairline p-0"
      >
        <div className="flex items-start gap-3 px-4 pt-3 pb-2">
          <div className="min-w-0 flex-1">
            {question.header && <div className="text-caption text-fg-3">{question.header}</div>}
            <div className="selectable text-heading font-semibold text-fg">{question.prompt}</div>
            {error && (
              <p className="mt-0.5 text-footnote text-danger" role="alert">
                {error}
              </p>
            )}
          </div>
          {multi && (
            <div className="flex shrink-0 items-center gap-0.5 text-footnote text-fg-2">
              <button
                type="button"
                aria-label="Önceki soru"
                disabled={at === 0}
                onClick={() => goTo(at - 1)}
                className="no-drag inline-flex size-6 items-center justify-center rounded-full hover:bg-control disabled:opacity-30"
              >
                <IconChevronLeft size={14} />
              </button>
              <span className="min-w-[34px] text-center tabular-nums" aria-live="polite">
                {at + 1} / {questions.length}
              </span>
              <button
                type="button"
                aria-label="Sonraki soru"
                disabled={last}
                onClick={() => goTo(at + 1)}
                className="no-drag inline-flex size-6 items-center justify-center rounded-full hover:bg-control disabled:opacity-30"
              >
                <IconChevronRight size={14} />
              </button>
            </div>
          )}
          {/* Atla / Gönder at the top right of the question (Burak, 2026-12-07). */}
          <div className="flex shrink-0 items-center gap-2">
            <Button variant="secondary" disabled={disabled} onClick={() => advance(true)}>
              Atla
            </Button>
            <Button variant="primary" disabled={disabled} onClick={() => advance(false)}>
              {sending ? "Gönderiliyor…" : last ? "Gönder" : "İleri"}
              <Kbd>
                <span className="text-on-accent/70">⌘↩</span>
              </Kbd>
            </Button>
          </div>
        </div>

        {rows.length > 0 && (
          // biome-ignore lint/a11y/useAriaPropsSupportedByRole: role is radiogroup or group, both take a label
          <div
            role={question.mode === "single" ? "radiogroup" : "group"}
            aria-label={question.prompt}
            className="border-t border-hairline"
          >
            {rows.map((row, i) => (
              <OptionRow
                key={row.id}
                ref={(el) => {
                  rowRefs.current[i] = el;
                }}
                row={row}
                multiple={question.mode === "multiple"}
                chosen={isRowChosen(draft, row)}
                disabled={disabled}
                onChoose={() => {
                  const next = chooseRow(question, draft, row);
                  // A single pick replaces the written answer.
                  update(next.other ? next : { ...next, text: "" });
                }}
              />
            ))}
          </div>
        )}
        {takesText && (
          <div className="flex items-start gap-2.5 border-t border-hairline px-4 py-2.5">
            {otherRow && (
              // biome-ignore lint/a11y/useAriaPropsSupportedByRole: role is checkbox or radio, both take aria-checked
              <button
                type="button"
                role={question.mode === "multiple" ? "checkbox" : "radio"}
                aria-checked={draft.other}
                aria-label={OTHER_LABEL}
                disabled={disabled}
                onClick={() => {
                  if (question.mode === "multiple" && draft.other)
                    update(chooseRow(question, draft, otherRow));
                  else {
                    pickOther();
                    textRef.current?.focus();
                  }
                }}
                className="no-drag flex h-9 shrink-0 items-center rounded-full outline-none focus-visible:ring-2 focus-visible:ring-fg/20 disabled:opacity-60"
              >
                <ChoiceMark multiple={question.mode === "multiple"} chosen={draft.other} inline />
              </button>
            )}
            {takesText ? (
              <AnswerInput
                ref={textRef}
                label={otherRow ? OTHER_LABEL : question.prompt}
                placeholder={OTHER_PLACEHOLDER}
                picked={draft.other}
                value={draft.text}
                disabled={disabled}
                onFocus={pickOther}
                onChange={(e) => writeText(e.target.value)}
              />
            ) : null}
          </div>
        )}
      </fieldset>
    </div>
  );
}

function OptionRow({
  ref,
  row,
  multiple,
  chosen,
  disabled,
  onChoose,
  children,
}: {
  ref: (el: HTMLButtonElement | null) => void;
  row: QuestionRow;
  multiple: boolean;
  chosen: boolean;
  disabled: boolean;
  onChoose(): void;
  children?: ReactNode;
}) {
  return (
    <div className="border-b border-hairline px-4 py-2 last:border-b-0">
      {/* biome-ignore lint/a11y/useAriaPropsSupportedByRole: role is checkbox or radio, both take aria-checked */}
      <button
        ref={ref}
        type="button"
        role={multiple ? "checkbox" : "radio"}
        aria-checked={chosen}
        disabled={disabled}
        onClick={onChoose}
        className="no-drag flex w-full items-start gap-2.5 rounded-[8px] text-left outline-none focus-visible:ring-2 focus-visible:ring-fg/20 disabled:opacity-60"
      >
        <ChoiceMark multiple={multiple} chosen={chosen} />
        <span className="min-w-0 flex-1">
          <span className="block text-body font-semibold text-fg">
            {row.label}
            {row.recommended && <span className="font-normal text-fg-2">{RECOMMENDED_SUFFIX}</span>}
          </span>
          {row.description && (
            <span className="block text-footnote text-fg-2">{row.description}</span>
          )}
        </span>
      </button>
      {children && <div className="ml-[26px]">{children}</div>}
    </div>
  );
}

/** The card's answer field: one comfortable line that grows with ⇧↩ lines. */
function AnswerInput({
  ref,
  label,
  picked,
  ...rest
}: ComponentProps<"textarea"> & { ref: Ref<HTMLTextAreaElement>; label: string; picked: boolean }) {
  return (
    <textarea
      ref={ref}
      rows={1}
      aria-label={label}
      className={cn(
        "no-drag selectable block max-h-40 min-h-9 min-w-0 flex-1 resize-none [field-sizing:content]",
        "rounded-[10px] border bg-transparent px-3 py-[7px] text-body leading-5 text-fg",
        "outline-none placeholder:text-fg-3 transition-colors duration-150 disabled:opacity-50",
        picked ? "border-fg/35" : "border-hairline hover:border-border focus:border-fg/35",
      )}
      {...rest}
    />
  );
}

/** The radio / checkbox mark of a row. */
function ChoiceMark({
  multiple,
  chosen,
  inline = false,
}: {
  multiple: boolean;
  chosen: boolean;
  /** Centred on its line (the Diğer input) instead of on a label's first line. */
  inline?: boolean;
}) {
  return (
    <span
      aria-hidden
      className={cn(
        !inline && "mt-[3px]",
        "inline-flex size-4 shrink-0 items-center justify-center transition-colors duration-150",
        multiple ? "rounded-[4px]" : "rounded-full",
        chosen ? "bg-fg text-page" : "bg-field shadow-[inset_0_0_0_1px_var(--border-default)]",
      )}
    >
      {chosen &&
        (multiple ? (
          <IconCheck size={12} strokeWidth={2.5} />
        ) : (
          <span className="size-1.5 rounded-full bg-page" />
        ))}
    </span>
  );
}
