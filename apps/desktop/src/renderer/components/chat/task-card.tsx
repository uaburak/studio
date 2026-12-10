// The turn's task list (lib/turn-tasks.ts), like Claude Code's: a framed card, one sentence, a
// line per step — ✓ done (faded), the one spinner at work, a dashed circle next, a cross for what
// will not be done. A failed step says why in one line and offers "Yeniden dene"; a step in line
// says what it waits for. Finished when the chat opened, it is one quiet line ("✓ 2 görsel
// üretildi ›") that opens into its steps; finished while watched, it stays open.
import type { Content } from "@studio/contract";
import { skipToken, useQueries } from "@tanstack/react-query";
import { useState } from "react";
import { postKeys } from "../../features/posts/data.ts";
import { followState, queuedReason } from "../../lib/job-follow.ts";
import { type TaskCard, type TaskState, type TaskStep, taskTitle } from "../../lib/turn-tasks.ts";
import { useJobsSnapshot } from "../../state/studio.tsx";
import { cn } from "../ui/controls.tsx";
import { IconChevronRight } from "../ui/icons.tsx";
import { useNow } from "./blocks-clock.ts";
import { FoldMark, type FoldState } from "./fold.tsx";
import { StuckLine } from "./job-follow.tsx";
import { StageDot } from "./stage-dot.tsx";

const MARK: Record<TaskState, FoldState> = {
  done: "complete",
  running: "running",
  pending: "pending",
  failed: "error",
  skipped: "skipped",
};

export function TaskCardView({ card }: { card: TaskCard }) {
  // Closed only when it was already finished at first sight (an old turn, the chat opened again).
  const [open, setOpen] = useState(() => !card.finished);
  const unknown = card.subject.posts.some((p) => p.type === null);
  const title = unknown ? <ResolvedTitle card={card} /> : card.title;
  if (!open) {
    return (
      <div className="my-2" data-testid="task-card" data-finished="true">
        <button
          type="button"
          aria-expanded={false}
          onClick={() => setOpen(true)}
          className="group/task flex min-h-7 min-w-0 items-center gap-2 text-left text-body"
        >
          <FoldMark state={card.failed ? "error" : "complete"} />
          <span className="min-w-0 truncate text-fg-2 group-hover/task:text-fg">{title}</span>
          <IconChevronRight
            size={13}
            strokeWidth={1.75}
            className="shrink-0 text-fg-3 group-hover/task:text-fg"
          />
        </button>
      </div>
    );
  }
  return (
    <div
      className="my-3 rounded-[12px] border border-hairline px-4 py-3"
      data-testid="task-card"
      data-finished={card.finished || undefined}
    >
      <div className="flex min-w-0 items-center gap-2">
        <p className="min-w-0 flex-1 text-body text-fg">{title}</p>
        {card.finished && (
          <button
            type="button"
            aria-expanded={true}
            aria-label="Adımları gizle"
            onClick={() => setOpen(false)}
            className="flex size-5 shrink-0 items-center justify-center rounded-full text-fg-3 hover:bg-control hover:text-fg"
          >
            <IconChevronRight size={13} strokeWidth={1.75} className="rotate-90" />
          </button>
        )}
      </div>
      <ul aria-label="Adımlar" className="mt-2 flex flex-col gap-1">
        {card.steps.map((step) => (
          <TaskStepRow key={step.key} step={step} />
        ))}
      </ul>
    </div>
  );
}

function TaskStepRow({ step }: { step: TaskStep }) {
  const { presence } = useJobsSnapshot();
  const now = useNow(5_000, step.state === "running" && step.job?.status === "running");
  const follow = step.state === "running" && step.job ? followState(step.job, presence, now) : null;
  // At work but stalled, or failed: one line of why, and "Yeniden dene".
  const stuck = step.state === "failed" || follow?.kind === "stuck";
  const state: TaskState = stuck ? "failed" : step.state;
  const why = follow?.kind === "queued" && step.job ? queuedReason(step.job, presence) : null;
  return (
    <li data-task-step={step.key} data-state={state} className="flex min-w-0 flex-col">
      <div className="flex min-h-6 min-w-0 items-center gap-2 text-body">
        <FoldMark state={MARK[state]} />
        <StageDot stage={step.key} />
        <span className={cn("min-w-0 truncate", state === "running" ? "text-fg" : "text-fg-3")}>
          {step.label}
          {why && <span className="text-fg-3"> · {why}</span>}
        </span>
      </div>
      {stuck && (
        <div className="ml-[22px]">
          <StuckLine job={step.job} presence={presence} />
        </div>
      )}
    </li>
  );
}

/** The title with the posts' own types (an old chat: the turn's jobs are gone). */
function ResolvedTitle({ card }: { card: TaskCard }) {
  const posts = useQueries({
    queries: card.subject.posts.map((p) => ({
      // The post cell loads it; this only reads the cache.
      queryKey: postKeys.content(p.contentId),
      queryFn: skipToken,
    })),
  });
  const subject = {
    ...card.subject,
    posts: card.subject.posts.map((p, i) => ({
      ...p,
      type: p.type ?? (posts[i]?.data as Content | undefined)?.type ?? null,
    })),
  };
  return <>{taskTitle(subject, card.finished)}</>;
}
