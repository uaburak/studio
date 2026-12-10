// What happens to a background job the chat started (pure values, tested without views): the
// follow-up state an approval, a step or a post card shows ("Devam ediyor", "Sırada bekliyor",
// "Takıldı"), where it runs, its engine, its timeline, and the jobs of one conversation.
import {
  GENERATION_ENGINE_LABELS,
  type GenerationEngine,
  isRetryableJob,
  isTerminalJobStatus,
  type Job,
  WAITING_MESSAGE_PREFIX,
  type WorkerPresence,
} from "@studio/contract";
import { conversationIdOf } from "../../shared/notices.ts";
import type { TranscriptItem } from "./transcript.ts";

/** A running job that reported nothing for this long reads as stuck ("Takıldı"). */
export const STALL_MS = 5 * 60_000;

/** Job types that make or change a post's design (the post card's and the steps' jobs). */
export const POST_JOB_TYPES: ReadonlySet<string> = new Set([
  "content.generate",
  "content.render",
  "canvas.apply",
  "canvas.create",
  "image.generate",
]);

export type FollowState =
  | {
      kind: "running";
      label: "Devam ediyor";
      detail: string;
      progress: number | null;
      since: number | null;
    }
  | { kind: "queued"; label: "Sırada bekliyor"; detail: string }
  | {
      kind: "stuck";
      label: "Takıldı";
      detail: string;
      /** "Yeniden dene" (`POST /api/jobs/{id}/retry`) can queue it again. */
      retryable: boolean;
      /** Still running (no progress): it can be stopped. */
      cancellable: boolean;
    }
  | { kind: "done"; label: "Bitti"; detail: string | null }
  | { kind: "cancelled"; label: "Durduruldu"; detail: string | null };

const ms = (iso: string | undefined | null) => (iso ? Date.parse(iso) : Number.NaN);

/** "Mac'teki Studio açılınca üretilecek (Wecra motoru)": the Hub's waiting reason without
 *  its "Bekliyor:" prefix, else null. */
export function waitingReason(job: Pick<Job, "progressMessage">): string | null {
  const message = job.progressMessage;
  if (!message?.startsWith(WAITING_MESSAGE_PREFIX)) return null;
  return message.slice(WAITING_MESSAGE_PREFIX.length).trim() || null;
}

/** Some connected (not draining) worker runs this job type. */
export function canRunNow(type: string, presence: WorkerPresence | null | undefined): boolean {
  return (presence?.workers ?? []).some((w) => !w.draining && w.capabilities.includes(type));
}

/** "4 dk" / "45 sn". */
export function shortDuration(msValue: number): string {
  const s = Math.max(0, Math.round(msValue / 1000));
  if (s < 60) return `${s} sn`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m} dk`;
  const h = Math.floor(m / 60);
  return `${h} sa ${m % 60} dk`;
}

/** The follow-up state of a job right now. */
export function followState(
  job: Job,
  presence: WorkerPresence | null | undefined,
  now: number,
): FollowState {
  switch (job.status) {
    case "queued": {
      const reason = waitingReason(job);
      if (reason) return { kind: "queued", label: "Sırada bekliyor", detail: reason };
      if (presence && !canRunNow(job.type, presence)) {
        return {
          kind: "queued",
          label: "Sırada bekliyor",
          detail: presence.online
            ? "Bu işi yapabilecek bir worker bağlanınca başlayacak"
            : "Mac açılınca başlayacak",
        };
      }
      return {
        kind: "queued",
        label: "Sırada bekliyor",
        detail: job.progressMessage || "Sırası gelince başlayacak",
      };
    }
    case "running": {
      const last = ms(job.updatedAt);
      if (job.cancelRequestedAt) {
        return {
          kind: "running",
          label: "Devam ediyor",
          detail: "Durduruluyor…",
          progress: job.progress ?? null,
          since: Number.isNaN(ms(job.startedAt)) ? null : ms(job.startedAt),
        };
      }
      if (!Number.isNaN(last) && now - last > STALL_MS) {
        return {
          kind: "stuck",
          label: "Takıldı",
          detail: `${shortDuration(now - last)} boyunca ilerleme yok${
            job.progressMessage ? ` · son adım: ${job.progressMessage}` : ""
          }`,
          retryable: false,
          cancellable: true,
        };
      }
      return {
        kind: "running",
        label: "Devam ediyor",
        detail: job.progressMessage || "Çalışıyor",
        progress: job.progress ?? null,
        since: Number.isNaN(ms(job.startedAt)) ? null : ms(job.startedAt),
      };
    }
    case "failed":
      return {
        kind: "stuck",
        label: "Takıldı",
        detail: job.error || "İş başarısız oldu",
        retryable: isRetryableJob(job),
        cancellable: false,
      };
    case "cancelled":
      return { kind: "cancelled", label: "Durduruldu", detail: job.error ?? null };
    case "succeeded": {
      const version = jobVersion(job);
      return { kind: "done", label: "Bitti", detail: version ? `v${version} hazır` : null };
    }
  }
}

/** The version a job produced (`output.version`), else null. */
export function jobVersion(job: Pick<Job, "output">): number | null {
  const v = job.output?.version;
  return typeof v === "number" && Number.isInteger(v) ? v : null;
}

/** The design engine a job uses ("Wecra", "HTML" …), else null (automatic / not a design). */
export function jobEngine(job: Pick<Job, "payload" | "output">): string | null {
  const raw = job.payload?.engine ?? job.output?.engine;
  if (typeof raw !== "string") return null;
  return GENERATION_ENGINE_LABELS[raw as GenerationEngine] ?? raw;
}

/** Where the job runs (or ran): the Mac, the cloud worker, or unknown (null). */
export function jobPlace(
  job: Pick<Job, "workerId">,
  presence: WorkerPresence | null | undefined,
): "Mac" | "Bulut worker" | null {
  if (!job.workerId) return null;
  const worker = presence?.workers.find((w) => w.workerId === job.workerId);
  if (worker) {
    // A worker without features is the Mac's own (older worker, the canvas runner).
    return !worker.features || worker.features.includes("host:mac") ? "Mac" : "Bulut worker";
  }
  return /cloud|bulut/i.test(job.workerId) ? "Bulut worker" : null;
}

/** One line of a job's progress as the stream reported it. */
export interface JobLogEntry {
  /** Epoch ms (the job's `updatedAt`). */
  at: number;
  status: Job["status"];
  message: string | null;
  progress: number | null;
}

export interface TimelineRow {
  key: string;
  label: string;
  at: number | null;
  tone: "neutral" | "running" | "success" | "danger";
}

/** Queued → started → the progress messages seen → done / failed / stopped. */
export function jobTimeline(job: Job, log: readonly JobLogEntry[] = []): TimelineRow[] {
  const rows: TimelineRow[] = [
    { key: "queued", label: "Kuyruğa alındı", at: ms(job.createdAt) || null, tone: "neutral" },
  ];
  if (job.startedAt) {
    rows.push({ key: "started", label: "Başladı", at: ms(job.startedAt), tone: "neutral" });
  }
  const seen = new Set<string>();
  for (const entry of log) {
    if (!entry.message || entry.status !== "running") continue;
    if (waitingReason({ progressMessage: entry.message })) continue;
    if (seen.has(entry.message)) continue;
    seen.add(entry.message);
    rows.push({
      key: `log-${entry.at}-${entry.message}`,
      label: entry.message,
      at: entry.at,
      tone: "running",
    });
  }
  if (
    job.status === "running" &&
    job.progressMessage &&
    !seen.has(job.progressMessage) &&
    !waitingReason(job)
  ) {
    rows.push({
      key: "now",
      label: job.progressMessage,
      at: ms(job.updatedAt) || null,
      tone: "running",
    });
  }
  if (isTerminalJobStatus(job.status)) {
    const at = ms(job.finishedAt ?? job.updatedAt) || null;
    rows.push(
      job.status === "succeeded"
        ? { key: "end", label: "Bitti", at, tone: "success" }
        : job.status === "failed"
          ? { key: "end", label: "Başarısız oldu", at, tone: "danger" }
          : { key: "end", label: "Durduruldu", at, tone: "neutral" },
    );
  }
  return rows;
}

/** How long it ran (start → end, or until now while running); null before it started. */
export function jobDuration(job: Job, now: number): number | null {
  const start = ms(job.startedAt);
  if (Number.isNaN(start)) return null;
  const end = isTerminalJobStatus(job.status) ? ms(job.finishedAt ?? job.updatedAt) : now;
  return Number.isNaN(end) ? null : Math.max(0, end - start);
}

const newestFirst = (a: Job, b: Job) => ms(b.createdAt) - ms(a.createdAt);

/** The post's latest design job (generation, render, canvas edit), else null. */
export function latestPostJob(jobs: readonly Job[], contentId: string): Job | null {
  return (
    jobs
      .filter((j) => j.contentId === contentId && POST_JOB_TYPES.has(j.type))
      .sort(newestFirst)[0] ?? null
  );
}

/** The jobs of a conversation: those it started (payload) and those of its posts; no chat turns. */
export function conversationJobs(
  jobs: readonly Job[],
  conversationId: string,
  contentIds: ReadonlySet<string>,
): Job[] {
  return jobs
    .filter(
      (j) =>
        j.type !== "chat.turn" &&
        (conversationIdOf(j) === conversationId ||
          (j.contentId !== undefined && contentIds.has(j.contentId))),
    )
    .sort(newestFirst);
}

/** The ones still waiting or running, oldest first (the order they were asked for). */
export function activeJobs(jobs: readonly Job[]): Job[] {
  return jobs.filter((j) => !isTerminalJobStatus(j.status)).sort((a, b) => -newestFirst(a, b));
}

/** The job that follows an approval's decision (the picture being placed), else null. */
export function approvalFollowJob(
  jobs: readonly Job[],
  approval: { contentId: string | null; decidedAt: string | null; status: string },
): Job | null {
  if (approval.status !== "approved" || !approval.contentId || !approval.decidedAt) return null;
  const decided = ms(approval.decidedAt) - 5_000;
  return (
    jobs
      .filter(
        (j) =>
          j.contentId === approval.contentId &&
          (j.type === "content.render" || j.type === "canvas.apply") &&
          ms(j.createdAt) >= decided,
      )
      .sort((a, b) => -newestFirst(a, b))[0] ?? null
  );
}

/** Totals over a set of jobs' states ("2 sürüyor · 1 sırada · 1 takıldı"). */
export function followSummary(states: readonly FollowState[]): string {
  const count = (k: FollowState["kind"]) => states.filter((s) => s.kind === k).length;
  const parts = [
    count("running") ? `${count("running")} sürüyor` : null,
    count("queued") ? `${count("queued")} sırada` : null,
    count("stuck") ? `${count("stuck")} takıldı` : null,
    count("done") ? `${count("done")} bitti` : null,
  ].filter(Boolean);
  return parts.join(" · ");
}

/** The post a job works on: its own `contentId`, or the post its picture is for. */
export function jobContentId(job: Job): string | null {
  if (job.contentId) return job.contentId;
  const approval = (job.payload as { approval?: { contentId?: unknown } } | undefined)?.approval;
  return typeof approval?.contentId === "string" ? approval.contentId : null;
}

/**
 * Each turn's jobs (queued after the owner's message, before the next one), keyed by the index of
 * the turn's last reply: the chat shows them under it, and they stay there once done. The posts of
 * an accepted plan are left out: its card's production board follows them.
 */
export function jobsByTurn(
  items: readonly TranscriptItem[],
  jobs: readonly Job[],
): Map<number, Job[]> {
  const users = items.flatMap((item, index) =>
    item.kind === "user" ? [{ index, at: ms(item.at) }] : [],
  );
  const out = new Map<number, Job[]>();
  users.forEach((user, k) => {
    const next = users[k + 1];
    const end = next ? next.at : Number.POSITIVE_INFINITY;
    const stop = next ? next.index : items.length;
    // The posts of a plan accepted in this turn: its card's board follows them here.
    const board = new Set<string>();
    let reply = -1;
    for (let j = user.index + 1; j < stop; j++) {
      const item = items[j];
      if (item?.kind !== "assistant") continue;
      reply = j;
      for (const block of item.blocks) {
        if (block.kind !== "plan" || block.plan?.status !== "accepted") continue;
        for (const planItem of block.plan.items)
          if (planItem.contentId) board.add(planItem.contentId);
      }
    }
    if (reply < 0 || Number.isNaN(user.at)) return;
    const turn = jobs
      .filter((job) => {
        const at = ms(job.createdAt);
        const post = jobContentId(job);
        return at >= user.at && at < end && !(post && board.has(post));
      })
      .sort((a, b) => -newestFirst(a, b));
    if (turn.length > 0) out.set(reply, turn);
  });
  return out;
}

// --- a post's production, as the chat tells it --------------------------------------------------

/** The stages a post goes through, in the owner's words; the other job types are plumbing. */
const STAGE_OF: Record<string, { key: string; label: string; doing: string }> = {
  "content.generate": { key: "design", label: "Tasarım", doing: "Tasarım hazırlanıyor" },
  "image.generate": { key: "picture", label: "Görsel", doing: "Görsel üretiliyor" },
  "canvas.apply": { key: "place", label: "Yerleştirme", doing: "Tasarım güncelleniyor" },
  "content.render": { key: "place", label: "Yerleştirme", doing: "Tasarım güncelleniyor" },
  "content.check": { key: "checks", label: "Kontroller", doing: "Kontrol ediliyor" },
  "content.details": { key: "details", label: "Açıklama", doing: "Açıklama yazılıyor" },
};

export interface ProductionStage {
  key: string;
  label: string;
  /** The stage's latest job (a retried picture, the checks run again). */
  job: Job;
  state: FollowState;
  /** Grey words after the label: what it does now, why it waits, "3 denemede". */
  detail: string | null;
}

export interface PostProduction {
  contentId: string;
  /** The oldest job of the post in this turn (the design's): the row's identity. */
  first: Job;
  stages: ProductionStage[];
  kind: FollowState["kind"];
  /** The closed row's grey words: the stage at work, else "hazır". */
  line: string;
}

/** The tries a picture took, when more than one ("3 denemede"). */
function triesOf(job: Job): string | null {
  const attempts = (job.output as { attempts?: unknown } | null | undefined)?.attempts;
  return Array.isArray(attempts) && attempts.length > 1 ? `${attempts.length} denemede` : null;
}

/**
 * A turn's jobs as productions: one per post (its design, picture, placing, checks as stages, the
 * latest job of each), then the jobs that belong to no post. Plumbing jobs (the canvas session,
 * reads) are left out.
 */
export function postProductions(
  jobs: readonly Job[],
  presence: WorkerPresence | null | undefined,
  now: number,
): { posts: PostProduction[]; others: Job[] } {
  const byPost = new Map<string, Job[]>();
  const others: Job[] = [];
  for (const job of [...jobs].sort((a, b) => -newestFirst(a, b))) {
    const post = jobContentId(job);
    if (!post) {
      others.push(job);
      continue;
    }
    if (!STAGE_OF[job.type]) continue;
    byPost.set(post, [...(byPost.get(post) ?? []), job]);
  }
  const posts: PostProduction[] = [];
  for (const [contentId, list] of byPost) {
    const stages: ProductionStage[] = [];
    for (const job of list) {
      const stage = STAGE_OF[job.type] as (typeof STAGE_OF)[string];
      const state = followState(job, presence, now);
      const detail =
        state.kind === "done"
          ? job.type === "image.generate"
            ? triesOf(job)
            : null
          : state.kind === "cancelled"
            ? "durduruldu"
            : (state.detail ?? null);
      const entry: ProductionStage = { key: stage.key, label: stage.label, job, state, detail };
      const at = stages.findIndex((s) => s.key === stage.key);
      // Oldest first: a later job of the same stage replaces it in place.
      if (at >= 0) stages[at] = entry;
      else stages.push(entry);
    }
    const stuck = stages.find((s) => s.state.kind === "stuck");
    const running = stages.find((s) => s.state.kind === "running");
    const queued = stages.find((s) => s.state.kind === "queued");
    const active = stuck ?? running ?? queued;
    const kind: FollowState["kind"] = active
      ? active.state.kind
      : stages.every((s) => s.state.kind === "cancelled")
        ? "cancelled"
        : "done";
    const line = stuck
      ? `${stuck.label.toLocaleLowerCase("tr-TR")} takıldı`
      : running
        ? (STAGE_OF[running.job.type]?.doing ?? running.label)
        : queued
          ? "sırada bekliyor"
          : kind === "cancelled"
            ? "durduruldu"
            : "hazır";
    posts.push({ contentId, first: list[0] as Job, stages, kind, line });
  }
  return { posts, others };
}

/** A post is being worked on right now: any of its jobs waits or runs (its picture's too). */
export function postWorking(jobs: readonly Job[], contentId: string): boolean {
  return jobs.some(
    (j) =>
      !isTerminalJobStatus(j.status) &&
      j.type !== "chat.turn" &&
      j.type !== "schedule.publish" &&
      jobContentId(j) === contentId,
  );
}
