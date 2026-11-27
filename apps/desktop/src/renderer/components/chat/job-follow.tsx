// The chat's view of background jobs (lib/job-follow.ts): the follow-up line an approval, a
// consent card, a step or a post card shows ("Devam ediyor" / "Sırada bekliyor" / "Takıldı" with
// "Yeniden dene"), a job's details (engine, where it runs, its timeline, duration, attempts, the
// error, the version, links), and the conversation's active jobs above the composer.
import type { Job, WorkerPresence } from "@studio/contract";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useContext, useState } from "react";
import { invalidatePosts } from "../../features/posts/data.ts";
import { openPostDetail } from "../../features/posts/store.ts";
import { ApiContext, describeError } from "../../lib/api.ts";
import { formatDuration } from "../../lib/format.ts";
import {
  type FollowState,
  followState,
  followSummary,
  type JobLogEntry,
  jobDuration,
  jobEngine,
  jobPlace,
  jobTimeline,
  jobVersion,
  latestPostJob,
  shortDuration,
} from "../../lib/job-follow.ts";
import { jobTitle } from "../../lib/usage.ts";
import { useAppStore } from "../../state/app-store.ts";
import { useJobsSnapshot } from "../../state/studio.tsx";
import { cn, Spinner } from "../ui/controls.tsx";
import { IconAlert, IconCheck, IconChevronRight, IconClock, IconRetry } from "../ui/icons.tsx";
import { useNow } from "./blocks-clock.ts";

/** The icon of a follow-up state: spinner, clock, warning, check. */
export function FollowIcon({ state, size = 12 }: { state: FollowState; size?: number }) {
  switch (state.kind) {
    case "running":
      return <Spinner size={size} />;
    case "queued":
      return <IconClock size={size + 1} strokeWidth={1.75} className="text-fg-3" />;
    case "stuck":
      return <IconAlert size={size + 1} strokeWidth={1.75} className="text-danger" />;
    case "done":
      return <IconCheck size={size + 1} strokeWidth={2} className="text-success" />;
    default:
      return <IconCheck size={size + 1} strokeWidth={2} className="text-fg-3" />;
  }
}

/** "Yeniden dene" (failed job) / "Durdur" (no progress) for a stuck job. */
function useJobActions() {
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
        `“${jobTitle(job)}” yeniden kuyruğa alındı.`,
      ),
    cancel: (job: Job) =>
      run(() => api?.jobs.cancel(job.id) ?? Promise.resolve(), `“${jobTitle(job)}” durduruluyor.`),
  };
}

/**
 * One line: what happens to `job` now. `prefix` names the job ("Görsel yerleştiriliyor"); the
 * line ticks while the job runs (stall detection, elapsed time).
 */
export function FollowLine({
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

const clock = (at: number | null) =>
  at === null
    ? ""
    : new Date(at).toLocaleTimeString("tr-TR", {
        hour: "2-digit",
        minute: "2-digit",
        second: "2-digit",
      });

/** A job in full: engine, where, state, timeline, duration, attempts, error, version, links. */
export function JobDetails({
  job,
  log,
  presence,
}: {
  job: Job;
  log: readonly JobLogEntry[];
  presence: WorkerPresence | null;
}) {
  const now = useNow(1_000, job.status === "running");
  const engine = jobEngine(job);
  const place = jobPlace(job, presence);
  const duration = jobDuration(job, now);
  const version = jobVersion(job);
  const facts = [
    engine ? `Motor: ${engine}` : null,
    place ? `Çalıştığı yer: ${place}` : null,
    duration !== null ? `Süre: ${shortDuration(duration)}` : null,
    (job.attempts ?? 0) > 1 ? `Deneme: ${job.attempts}/${job.maxAttempts ?? "?"}` : null,
    version ? `Sürüm: v${version}` : null,
  ].filter((f): f is string => f !== null);
  return (
    <div data-testid="job-details" className="flex flex-col gap-1.5 py-1">
      <div className="flex min-w-0 items-center gap-1.5 text-footnote">
        <span className="min-w-0 truncate font-medium text-fg">{jobTitle(job)}</span>
        {job.contentId && (
          <button
            type="button"
            onClick={() => openPostDetail(job.contentId as string)}
            className="flex shrink-0 items-center gap-0.5 text-accent-text hover:underline"
          >
            Postu aç
            <IconChevronRight size={10} strokeWidth={2} />
          </button>
        )}
      </div>
      <FollowLine job={job} presence={presence} />
      {facts.length > 0 && <div className="text-footnote text-fg-3">{facts.join(" · ")}</div>}
      <ol
        aria-label="İşin adımları"
        className="flex flex-col gap-0.5 border-l border-hairline pl-2.5"
      >
        {jobTimeline(job, log).map((row) => (
          <li key={row.key} className="flex min-w-0 items-baseline gap-2 text-footnote">
            <span
              className={cn(
                "min-w-0 flex-1 truncate",
                row.tone === "danger"
                  ? "text-danger"
                  : row.tone === "success"
                    ? "text-fg"
                    : "text-fg-2",
              )}
            >
              {row.label}
            </span>
            <span className="shrink-0 text-fg-3 tabular-nums">{clock(row.at)}</span>
          </li>
        ))}
      </ol>
      {job.status === "failed" && job.error && (
        <p className="selectable text-footnote whitespace-pre-wrap text-danger">{job.error}</p>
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

/** The details of one post's job inside a step (loads it when it is not in the live feed). */
export function PostJobDetails({ contentId }: { contentId: string }) {
  const job = usePostJob(contentId, true);
  const { presence, logs } = useJobsSnapshot();
  if (!job) {
    return (
      <div className="flex items-center gap-1.5 py-1 text-footnote text-fg-3">
        İş bilgisi yok ·
        <button
          type="button"
          onClick={() => openPostDetail(contentId)}
          className="text-accent-text hover:underline"
        >
          Postu aç
        </button>
      </div>
    );
  }
  return <JobDetails job={job} log={logs?.[job.id] ?? []} presence={presence} />;
}

/** Rows the active jobs area shows before "+n iş daha". */
export const ACTIVE_JOBS_SHOWN = 4;

/**
 * The conversation's waiting and running jobs above the composer: one header ("2 iş · 1 sürüyor
 * · 1 sırada", collapsible) and a compact row per job — title, engine, state, progress, elapsed.
 * A row brings its post card into view (or opens the post). Gone when nothing waits or runs.
 */
export function ActiveJobs({
  jobs,
  presence,
  onOpen,
}: {
  jobs: readonly Job[];
  presence: WorkerPresence | null;
  onOpen(job: Job): void;
}) {
  const [open, setOpen] = useState(true);
  const now = useNow(1_000, jobs.length > 0);
  if (jobs.length === 0) return null;
  const states = jobs.map((job) => followState(job, presence, now));
  const shown = jobs.slice(0, ACTIVE_JOBS_SHOWN);
  return (
    <section
      aria-label="Süren işler"
      data-testid="active-jobs"
      className="glass mb-2 animate-fade-in rounded-[14px] px-3 py-1.5"
    >
      <button
        type="button"
        aria-expanded={open}
        onClick={() => setOpen((o) => !o)}
        className="flex w-full min-w-0 items-center gap-2 py-0.5 text-left text-footnote text-fg-2 hover:text-fg"
      >
        <span className="flex size-3.5 shrink-0 items-center justify-center">
          {states.some((s) => s.kind === "running") ? (
            <Spinner size={11} />
          ) : states.some((s) => s.kind === "stuck") ? (
            <IconAlert size={12} strokeWidth={1.75} className="text-danger" />
          ) : (
            <IconClock size={12} strokeWidth={1.75} className="text-fg-3" />
          )}
        </span>
        <span className="font-medium text-fg">{jobs.length} iş</span>
        <span className="min-w-0 truncate">{followSummary(states)}</span>
        <span className="flex-1" />
        <IconChevronRight
          size={12}
          strokeWidth={1.75}
          className={cn(
            "shrink-0 transition-transform duration-200 ease-snap",
            open && "-rotate-90",
          )}
        />
      </button>
      {open && (
        <ul className="flex flex-col pb-0.5">
          {shown.map((job, i) => {
            const state = states[i] as FollowState;
            const engine = jobEngine(job);
            const percent =
              state.kind === "running" && state.progress !== null
                ? Math.round(state.progress * 100)
                : null;
            return (
              <li key={job.id}>
                <button
                  type="button"
                  data-job={job.id}
                  data-follow={state.kind}
                  onClick={() => onOpen(job)}
                  className="flex h-7 w-full min-w-0 items-center gap-2 rounded-[8px] px-1 text-left text-footnote hover:bg-control"
                >
                  <span className="flex size-3.5 shrink-0 items-center justify-center">
                    <FollowIcon state={state} size={11} />
                  </span>
                  <span className="max-w-[40%] min-w-0 shrink-0 truncate text-fg">
                    {jobTitle(job)}
                  </span>
                  {engine && <span className="shrink-0 text-fg-3">{engine}</span>}
                  <span
                    className={cn(
                      "min-w-0 flex-1 truncate",
                      state.kind === "stuck" ? "text-danger" : "text-fg-2",
                    )}
                  >
                    {state.label}
                    {state.detail ? ` · ${state.detail}` : ""}
                  </span>
                  {percent !== null && (
                    <span className="shrink-0 text-fg-3 tabular-nums">%{percent}</span>
                  )}
                  {state.kind === "running" && state.since !== null && (
                    <span className="shrink-0 text-fg-3 tabular-nums">
                      {formatDuration(now - state.since)}
                    </span>
                  )}
                </button>
              </li>
            );
          })}
          {jobs.length > shown.length && (
            <li className="px-1 py-0.5 text-footnote text-fg-3">
              +{jobs.length - shown.length} iş daha
            </li>
          )}
        </ul>
      )}
    </section>
  );
}
