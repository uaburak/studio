// What the agent does, in its reply: the step rows (Claude Code's tool rows: a mark, the words, a
// chevron, small pictures at the far right), the agent's progress list, and the working line at
// the bottom while it works.
import type { ProgressPart, ToolStepDetail, ToolStepPart } from "@studio/contract";
import { useState } from "react";
import { openPostDetail } from "../../features/posts/store.ts";
import { formatDuration } from "../../lib/format.ts";
import { type StepGroup, stepLabel, type WorkingItem, workingLabel } from "../../lib/transcript.ts";
import { cn, WorkingDots } from "../ui/controls.tsx";
import { IconChevronRight } from "../ui/icons.tsx";
import { useNow } from "./blocks-clock.ts";
import { FoldList, FoldListItem, FoldMark, type FoldState } from "./fold.tsx";
import { StepThumbnails } from "./images.tsx";
import { StageDot, stageOfLabel } from "./stage-dot.tsx";

const STEP_MARK: Record<ToolStepPart["state"], FoldState> = {
  running: "running",
  done: "done",
  error: "error",
};

/**
 * Consecutive steps of a reply: one step is one row ("Marka profili okundu · Gituar"); several are
 * one summary row ("2 görsel üretti, 1 post oluşturdu ›") that opens into their rows. A row opens
 * into what it really found (or its whole error); a row with nothing more to say does not open.
 * Everything starts closed.
 */
export function StepLine({ group, onToggle }: { group: StepGroup; onToggle(): void }) {
  const first = group.steps[0];
  if (group.steps.length === 1 && first) {
    return (
      <div className="my-1.5">
        <StepRow
          step={first}
          group={group}
          expanded={group.isExpanded}
          onToggle={onToggle}
          thumbnails
        />
      </div>
    );
  }
  const running = group.steps.some((s) => s.state === "running");
  return (
    <div className="my-1.5">
      <div className="flex w-full items-center">
        <button
          type="button"
          aria-expanded={group.isExpanded}
          onClick={onToggle}
          className="group/step flex min-w-0 flex-1 items-center gap-2 self-stretch rounded-[6px] py-0.5 text-left text-body text-fg-2 hover:text-fg"
        >
          <FoldMark state={running ? "running" : group.hasErrors ? "error" : "done"} />
          <span className={cn("truncate", group.hasErrors && "text-danger")}>{group.summary}</span>
          <IconChevronRight
            size={13}
            strokeWidth={1.75}
            className={cn(
              "shrink-0 text-fg-3 transition-transform duration-200 ease-snap",
              group.isExpanded && "rotate-90",
            )}
          />
        </button>
        <StepThumbnails images={group.thumbnails} />
      </div>
      {group.isExpanded && (
        <div data-testid="step-list" className="animate-fade-in">
          <FoldList>
            {group.steps.map((step) => (
              <FoldListItem key={step.id}>
                <StepItem step={step} group={group} />
              </FoldListItem>
            ))}
          </FoldList>
        </div>
      )}
    </div>
  );
}

/** A step inside an opened group: its own row, opened on its own. */
function StepItem({ step, group }: { step: ToolStepPart; group: StepGroup }) {
  const [expanded, setExpanded] = useState(false);
  return (
    <StepRow
      step={step}
      group={group}
      expanded={expanded}
      onToggle={() => setExpanded((e) => !e)}
    />
  );
}

/** "Post üretimi kuyruğa alındı · Kapo Kullanım Rehberi": the label, then the short target. */
function StepRow({
  step,
  group,
  expanded,
  onToggle,
  thumbnails = false,
}: {
  step: ToolStepPart;
  group: StepGroup;
  expanded: boolean;
  onToggle(): void;
  thumbnails?: boolean;
}) {
  const since = group.starts?.[step.id] ?? null;
  const now = useNow(1_000, step.state === "running" && since !== null);
  const error = step.state === "error";
  // A row opens only into something it does not already say (Burak: "17 ürün" must open to the
  // products): what the step found, or the whole error.
  const opens = (step.details?.length ?? 0) > 0 || (error && Boolean(step.summary));
  const Row = opens ? "button" : "div";
  return (
    <div data-step={step.id} data-state={step.state}>
      <div className="flex w-full items-center">
        <Row
          {...(opens
            ? { type: "button" as const, "aria-expanded": expanded, onClick: onToggle }
            : {})}
          className={cn(
            "flex min-w-0 flex-1 items-center gap-2 self-stretch rounded-[6px] py-0.5 text-left text-body",
            opens && "group/step",
          )}
        >
          <FoldMark state={STEP_MARK[step.state]} />
          <span
            className={cn(
              "shrink-0",
              error ? "text-danger" : "text-fg-2",
              opens && !error && "group-hover/step:text-fg",
            )}
          >
            {stepLabel(step.label)}
          </span>
          {step.summary && (
            <span className={cn("min-w-0 truncate", error ? "text-danger/80" : "text-fg-3")}>
              · {step.summary}
            </span>
          )}
          {step.state === "running" && since !== null && (
            <span className="shrink-0 text-fg-3 tabular-nums">{formatDuration(now - since)}</span>
          )}
          {opens && (
            <IconChevronRight
              size={13}
              strokeWidth={1.75}
              className={cn(
                "shrink-0 text-fg-3 transition-transform duration-200 ease-snap group-hover/step:text-fg",
                expanded && "rotate-90",
              )}
            />
          )}
        </Row>
        {thumbnails && <StepThumbnails images={group.thumbnails} />}
      </div>
      {opens && expanded && <StepDetails step={step} />}
    </div>
  );
}

/** What a step found (one row each), or its whole error. */
function StepDetails({ step }: { step: ToolStepPart }) {
  const details = step.details ?? [];
  return (
    <div
      data-testid="step-details"
      className="mt-0.5 mb-1.5 ml-[6px] flex animate-fade-in flex-col gap-1.5 border-l border-hairline pl-3.5"
    >
      {step.state === "error" && step.summary && (
        <p className="selectable text-footnote whitespace-pre-wrap text-danger">
          Hata: {step.summary}
        </p>
      )}
      {details.length > 0 && (
        <ul aria-label="Adımın sonucu" className="flex flex-col">
          {details.map((detail, index) => (
            <StepDetailRow key={`${index}-${detail.title}`} detail={detail} />
          ))}
        </ul>
      )}
    </div>
  );
}

/** One thing a step found: its name, a grey second line, its picture at the far right. */
function StepDetailRow({ detail }: { detail: ToolStepDetail }) {
  const words = (
    <>
      <span className="min-w-0 truncate text-fg-2 group-hover/detail:text-fg">{detail.title}</span>
      {detail.sub && <span className="min-w-0 shrink truncate text-fg-3">· {detail.sub}</span>}
    </>
  );
  return (
    <li className="flex min-h-7 min-w-0 items-center text-footnote">
      {detail.contentId ? (
        <button
          type="button"
          onClick={() => detail.contentId && openPostDetail(detail.contentId)}
          className="group/detail flex min-w-0 items-center gap-1.5 text-left hover:underline"
        >
          {words}
        </button>
      ) : (
        <span className="flex min-w-0 items-center gap-1.5">{words}</span>
      )}
      <StepThumbnails
        images={detail.assetId ? [{ assetId: detail.assetId, caption: detail.title }] : []}
      />
    </li>
  );
}

/** The line at the bottom while the agent works: orange dots, what it does, elapsed time, "›". */
export function WorkingLine({
  working,
  onOpenGroup,
  onCancel,
}: {
  working: WorkingItem;
  onOpenGroup?: (() => void) | undefined;
  onCancel?: (() => void) | undefined;
}) {
  const now = useNow(1_000, working.since !== null);
  const step = working.phase.kind === "step";
  const queued = working.phase.kind === "queued";
  return (
    <div className="my-3.5 flex items-center gap-2 text-body-lg" aria-live="polite">
      <WorkingDots animated={!queued} />
      <span className={cn("truncate", step ? "text-fg" : "text-fg-2")}>
        {workingLabel(working.phase)}
      </span>
      {working.since !== null && (
        <span className="shrink-0 text-fg-2 tabular-nums">
          {formatDuration(now - working.since)}
        </span>
      )}
      {working.groupKey && onOpenGroup && (
        <button
          type="button"
          aria-label="Adımları göster"
          onClick={onOpenGroup}
          className="text-fg-2 hover:text-fg"
        >
          <IconChevronRight size={14} strokeWidth={1.75} />
        </button>
      )}
      {working.cancellable && onCancel && (
        <button
          type="button"
          onClick={onCancel}
          className="ml-1 text-body text-fg-2 underline-offset-2 hover:text-fg hover:underline"
        >
          Vazgeç
        </button>
      )}
    </div>
  );
}

const PROGRESS_MARK: Record<ProgressPart["state"], FoldState> = {
  done: "done",
  running: "running",
  failed: "error",
  pending: "waiting",
  skipped: "none",
};

/** The agent's progress steps (two or more), with the chat's fold marks. */
export function ProgressCard({ steps }: { steps: ProgressPart[] }) {
  return (
    <ul className="my-3.5 flex flex-col">
      {steps.map((step) => (
        <li key={step.stepId} className="flex min-h-7 items-center gap-2 text-body">
          <FoldMark state={PROGRESS_MARK[step.state] ?? "waiting"} />
          <StageDot stage={stageOfLabel(step.label)} />
          <span
            className={cn(
              step.state === "done"
                ? "text-fg-2"
                : step.state === "skipped"
                  ? "text-fg-3 line-through"
                  : "text-fg",
              step.state === "failed" && "text-danger",
            )}
          >
            {step.label}
            {step.current !== null && step.total !== null && ` · ${step.current}/${step.total}`}
          </span>
          {step.detail && (
            <span className="min-w-0 truncate text-footnote text-fg-3">· {step.detail}</span>
          )}
        </li>
      ))}
    </ul>
  );
}
