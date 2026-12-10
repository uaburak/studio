// The chat's view of background jobs (lib/job-follow.ts): the one line a failed product shows
// ("Takıldı" with "Yeniden dene"), and the turn's list of its other jobs (a label read, a tool
// installed: what has no post or picture to show it), Claude Code's tool rows.
import { isTerminalJobStatus, type Job, type WorkerPresence } from "@studio/contract";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useContext, useState } from "react";
import { invalidatePosts } from "../../features/posts/data.ts";
import { ApiContext, describeError } from "../../lib/api.ts";
import { formatDuration } from "../../lib/format.ts";
import {
  chatJobName,
  type FollowState,
  followState,
  jobPurpose,
  latestPostJob,
} from "../../lib/job-follow.ts";
import { useAppStore } from "../../state/app-store.ts";
import { useJobsSnapshot } from "../../state/studio.tsx";
import { cn, Spinner } from "../ui/controls.tsx";
import { IconAlert, IconClock, IconRetry } from "../ui/icons.tsx";
import { useNow } from "./blocks-clock.ts";
import { CheckMark, FoldBody, FoldList, FoldListItem, FoldRow, type FoldState } from "./fold.tsx";

/** The icon of a follow-up state: spinner, clock, warning, check. */
function FollowIcon({ state, size = 12 }: { state: FollowState; size?: number }) {
  switch (state.kind) {
    case "running":
      return <Spinner size={size} />;
    case "queued":
      return <IconClock size={size + 1} strokeWidth={1.75} className="text-fg-3" />;
    case "stuck":
      return <IconAlert size={size + 1} strokeWidth={1.75} className="text-danger" />;
    default:
      return <CheckMark />;
  }
}

/** "Yeniden dene" (failed job) / "Durdur" (no progress) for a stuck job. */
export function useJobActions() {
  const api = useContext(ApiContext);
  const queryClient = useQueryClient();
  const [busy, setBusy] = useState(false);
  const toast = (message: string, tone: "default" | "danger" = "default") =>
    useAppStore.getState().showToast({ message, tone });
  const run = async (fn: () => Promise<unknown>, done: string) => {
    if (!api) return;
    setBusy(true);
    try {
      await fn();
      void invalidatePosts(queryClient);
      toast(done);
    } catch (error) {
      toast(describeError(error), "danger");
    } finally {
      setBusy(false);
    }
  };
  return {
    busy,
    available: api !== null,
    retry: (job: Job) =>
      run(
        () => api?.jobs.retry(job.id) ?? Promise.resolve(),
        `“${chatJobName(job)}” yeniden kuyruğa alındı.`,
      ),
    cancel: (job: Job) =>
      run(
        () => api?.jobs.cancel(job.id) ?? Promise.resolve(),
        `“${chatJobName(job)}” durduruluyor.`,
      ),
  };
}

/**
 * One line: what happens to `job` now. `prefix` names the job ("Görsel yerleştiriliyor"); the
 * line ticks while the job runs (stall detection, elapsed time).
 */
function FollowLine({
  job,
  presence,
  prefix,
  className,
}: {
  job: Job;
  presence: WorkerPresence | null;
  prefix?: string;
  className?: string;
}) {
  const now = useNow(1_000, job.status === "running" || job.status === "queued");
  const state = followState(job, presence, now);
  const actions = useJobActions();
  return (
    <div
      data-follow={state.kind}
      className={cn("flex min-w-0 items-center gap-1.5 text-footnote", className)}
      aria-live="polite"
    >
      <span className="flex size-3.5 shrink-0 items-center justify-center">
        <FollowIcon state={state} />
      </span>
      <span
        className={cn(
          "shrink-0 font-medium",
          state.kind === "stuck" ? "text-danger" : state.kind === "done" ? "text-fg-2" : "text-fg",
        )}
      >
        {prefix ? `${prefix} · ${state.label}` : state.label}
      </span>
      {state.detail && (
        <span
          className={cn("min-w-0 truncate", state.kind === "stuck" ? "text-danger" : "text-fg-2")}
          title={state.detail}
        >
          {state.detail}
        </span>
      )}
      {state.kind === "running" && state.since !== null && (
        <span className="shrink-0 text-fg-3 tabular-nums">{formatDuration(now - state.since)}</span>
      )}
      {state.kind === "stuck" && state.retryable && actions.available && (
        <button
          type="button"
          disabled={actions.busy}
          onClick={() => void actions.retry(job)}
          className="ml-1 flex shrink-0 items-center gap-1 rounded-full px-1.5 py-0.5 font-medium text-accent-text hover:bg-control disabled:opacity-50"
        >
          <IconRetry size={11} strokeWidth={2} />
          Yeniden dene
        </button>
      )}
      {state.kind === "stuck" && state.cancellable && actions.available && (
        <button
          type="button"
          disabled={actions.busy}
          onClick={() => void actions.cancel(job)}
          className="ml-1 shrink-0 rounded-full px-1.5 py-0.5 font-medium text-fg-2 hover:bg-control hover:text-fg disabled:opacity-50"
        >
          Durdur
        </button>
      )}
    </div>
  );
}

/**
 * The latest design job of each post (generation, render, canvas edit): from the live job feed,
 * else (only when `load`) one request for the post's recent jobs — older jobs left the feed.
 */
export function usePostJob(contentId: string, load: boolean): Job | null {
  const { jobs } = useJobsSnapshot();
  const live = latestPostJob(jobs, contentId);
  const api = useContext(ApiContext);
  const fetched = useQuery({
    queryKey: ["jobs", "content", contentId],
    queryFn: async () =>
      api ? latestPostJob((await api.jobs.list({ contentId, limit: 10 })).items, contentId) : null,
    enabled: load && !live && api !== null,
    staleTime: 60_000,
  });
  return live ?? fetched.data ?? null;
}

/**
 * A failed (or stalled) product's one line under its frame: why, short, and "Yeniden dene" (a
 * failed job, or `onRetry`: the plan's own retry) or "Durdur" (no progress).
 */
export function StuckLine({
  job,
  presence,
  detail,
  onRetry,
}: {
  job: Job | null;
  presence: WorkerPresence | null;
  /** Why, when the job is not at hand (a plan's record of it). */
  detail?: string | null;
  onRetry?: (() => void) | undefined;
}) {
  const now = useNow(5_000, job?.status === "running");
  const state = job ? followState(job, presence, now) : null;
  const actions = useJobActions();
  const why = (state?.kind === "stuck" ? state.detail : null) ?? detail ?? "Üretilemedi";
  const retry =
    onRetry ??
    (state?.kind === "stuck" && state.retryable && actions.available && job
      ? () => void actions.retry(job)
      : null);
  const stop =
    !onRetry && state?.kind === "stuck" && state.cancellable && actions.available && job
      ? () => void actions.cancel(job)
      : null;
  return (
    <div data-follow="stuck" className="flex min-w-0 items-center gap-1.5 text-footnote">
      <span className="min-w-0 truncate text-danger" title={why}>
        {why}
      </span>
      {retry && (
        <button
          type="button"
          disabled={actions.busy}
          onClick={retry}
          className="shrink-0 font-medium text-accent-text hover:underline disabled:opacity-50"
        >
          Yeniden dene
        </button>
      )}
      {stop && (
        <button
          type="button"
          disabled={actions.busy}
          onClick={stop}
          className="shrink-0 font-medium text-fg-2 hover:text-fg hover:underline disabled:opacity-50"
        >
          Durdur
        </button>
      )}
    </div>
  );
}

const FOLLOW_FOLD: Record<FollowState["kind"], FoldState> = {
  running: "running",
  queued: "waiting",
  stuck: "error",
  done: "complete",
  cancelled: "none",
};

/**
 * The turn's jobs that make no post or picture (2026-12-10, Burak: "İşler yalnız postu / görseli
 * olmayan işler için"): one row each, its mark and its name; a row opens into what the job does
 * and, while it waits or failed, why (with "Yeniden dene").
 */
export function OtherJobs({ jobs }: { jobs: readonly Job[] }) {
  const { presence } = useJobsSnapshot();
  const active = jobs.some((j) => !isTerminalJobStatus(j.status));
  const now = useNow(1_000, active);
  if (jobs.length === 0) return null;
  return (
    <section aria-label="İşler" data-testid="turn-jobs" className="my-3">
      <FoldList label="İşler">
        {jobs.map((job) => (
          <FoldListItem key={job.id}>
            <OtherJobRow job={job} state={followState(job, presence, now)} presence={presence} />
          </FoldListItem>
        ))}
      </FoldList>
    </section>
  );
}

function OtherJobRow({
  job,
  state,
  presence,
}: {
  job: Job;
  state: FollowState;
  presence: WorkerPresence | null;
}) {
  const [open, setOpen] = useState(false);
  return (
    <div data-job={job.id} data-follow={state.kind}>
      <FoldRow
        state={FOLLOW_FOLD[state.kind] ?? "done"}
        title={chatJobName(job)}
        open={open}
        onToggle={() => setOpen(!open)}
        strong
      >
        <FoldBody className="gap-1">
          <p className="text-footnote text-fg-2">{jobPurpose(job)}</p>
          {(state.kind === "queued" || state.kind === "stuck") && (
            <FollowLine job={job} presence={presence} />
          )}
        </FoldBody>
      </FoldRow>
    </div>
  );
}
