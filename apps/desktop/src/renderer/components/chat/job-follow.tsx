// The chat's view of background jobs (lib/job-follow.ts): the follow-up line an approval, a
// consent card, a step or a post card shows ("Devam ediyor" / "Sırada bekliyor" / "Takıldı" with
// "Yeniden dene"), a job's details (engine, where it runs, its timeline, duration, attempts, the
// error, the version, links), and the conversation's active jobs above the composer.
import { isTerminalJobStatus, type Job, type WorkerPresence } from "@studio/contract";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useContext, useState } from "react";
import { invalidatePosts, useContent } from "../../features/posts/data.ts";
import { openPostDetail } from "../../features/posts/store.ts";
import { ApiContext, describeError } from "../../lib/api.ts";
import { formatDuration } from "../../lib/format.ts";
import {
  type FollowState,
  followState,
  type JobLogEntry,
  jobDuration,
  jobEngine,
  jobPlace,
  jobTimeline,
  jobVersion,
  latestPostJob,
  type PostProduction,
  postProductions,
  shortDuration,
} from "../../lib/job-follow.ts";
import { jobTitle } from "../../lib/usage.ts";
import { useAppStore } from "../../state/app-store.ts";
import { useJobsSnapshot } from "../../state/studio.tsx";
import { cn, Spinner } from "../ui/controls.tsx";
import { IconAlert, IconCheck, IconChevronRight, IconClock, IconRetry } from "../ui/icons.tsx";
import { useNow } from "./blocks-clock.ts";
import { FoldBody, FoldList, FoldListItem, FoldRow, type FoldState } from "./fold.tsx";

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
  bare = false,
}: {
  job: Job;
  log: readonly JobLogEntry[];
  presence: WorkerPresence | null;
  /** Inside a row that already names the job: no title line. */
  bare?: boolean;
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
        {!bare && <span className="min-w-0 truncate font-medium text-fg">{jobTitle(job)}</span>}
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

/**
 * A turn's jobs in the chat flow, under its last reply (2026-12-07, Burak: "Claude Code'daki gibi
 * olmalı"; 2026-12-10: "karmaşık olmayan şekilde üretime şahit olmak"): one row per post, saying
 * what is being done to it now ("Görsel üretiliyor") and "hazır" only when every job of the post
 * ended. It opens into the post's stages (Tasarım, Görsel, Yerleştirme, Kontroller), one line
 * each; the plumbing jobs and the step logs are not shown. Jobs of no post keep a row each.
 */
export function TurnJobs({ jobs }: { jobs: readonly Job[] }) {
  const { presence, logs } = useJobsSnapshot();
  const active = jobs.some((j) => !isTerminalJobStatus(j.status));
  const now = useNow(1_000, active);
  const { posts, others } = postProductions(jobs, presence, now);
  if (posts.length === 0 && others.length === 0) return null;
  return (
    <section aria-label="İşler" data-testid="turn-jobs" className="my-3">
      <FoldList label="İşler">
        {posts.map((post) => (
          <FoldListItem key={post.contentId}>
            <ProductionRow post={post} presence={presence} />
          </FoldListItem>
        ))}
        {others.map((job) => (
          <FoldListItem key={job.id}>
            <JobRow
              job={job}
              state={followState(job, presence, now)}
              log={logs?.[job.id] ?? []}
              presence={presence}
            />
          </FoldListItem>
        ))}
      </FoldList>
    </section>
  );
}

/** One post's production: its title, what happens now, and its stages when opened. */
function ProductionRow({
  post,
  presence,
}: {
  post: PostProduction;
  presence: WorkerPresence | null;
}) {
  const [open, setOpen] = useState(false);
  const content = useContent(post.contentId);
  const title = content.data?.title ?? jobTitle(post.first);
  return (
    <div data-job={post.first.id} data-follow={post.kind}>
      <FoldRow
        state={FOLLOW_FOLD[post.kind] ?? "done"}
        title={title}
        meta={post.line}
        open={open}
        onToggle={() => setOpen(!open)}
        strong
      >
        <FoldBody className="gap-1">
          <ol aria-label="İşin adımları" className="flex flex-col gap-1">
            {post.stages.map((stage) => (
              <li key={stage.key} className="flex min-w-0 flex-col gap-0.5">
                {stage.state.kind === "stuck" ? (
                  <FollowLine job={stage.job} presence={presence} prefix={stage.label} />
                ) : (
                  <div className="flex min-w-0 items-center gap-1.5 text-footnote">
                    <span className="flex size-3.5 shrink-0 items-center justify-center">
                      <FollowIcon state={stage.state} />
                    </span>
                    <span
                      className={cn(
                        "shrink-0",
                        stage.state.kind === "done" ? "text-fg-2" : "text-fg",
                      )}
                    >
                      {stage.label}
                    </span>
                    {stage.detail && (
                      <span className="min-w-0 truncate text-fg-3" title={stage.detail}>
                        · {stage.detail}
                      </span>
                    )}
                  </div>
                )}
              </li>
            ))}
          </ol>
          <button
            type="button"
            onClick={() => openPostDetail(post.contentId)}
            className="flex items-center gap-0.5 self-start text-footnote text-accent-text hover:underline"
          >
            Postu aç
            <IconChevronRight size={10} strokeWidth={2} />
          </button>
        </FoldBody>
      </FoldRow>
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

function JobRow({
  job,
  state,
  log,
  presence,
}: {
  job: Job;
  state: FollowState;
  log: readonly JobLogEntry[];
  presence: WorkerPresence | null;
}) {
  const [open, setOpen] = useState(false);
  const post = useContent(job.contentId ?? null);
  return (
    <div data-job={job.id} data-follow={state.kind}>
      <FoldRow
        state={FOLLOW_FOLD[state.kind] ?? "done"}
        title={jobTitle(job)}
        meta={post.data?.title && post.data.title !== jobTitle(job) ? post.data.title : null}
        open={open}
        onToggle={() => setOpen(!open)}
        strong
      >
        <FoldBody>
          <JobDetails job={job} log={log} presence={presence} bare />
        </FoldBody>
      </FoldRow>
    </div>
  );
}
