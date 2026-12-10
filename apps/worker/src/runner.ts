import type {
  HelloMessage,
  Job,
  JobResultMessage,
  ProtocolMessage,
  WorkerToHubMessage,
} from "@studio/contract";
import {
  jobHoldsSlotWhileWaiting,
  jobLane,
  laneHasRoom,
  MAX_ACTIVE_JOBS_IN_FRAME,
} from "@studio/contract";
import { type Logger, silentLogger } from "./log.ts";
import type { Outbox } from "./outbox.ts";
import { type JobContext, type JobRegistry, RetryableError } from "./registry.ts";

/** Abort reasons the runner uses; handlers only see an aborted signal. */
class AbortReason extends Error {
  constructor(readonly kind: "cancel" | "shutdown" | "timeout") {
    super(
      kind === "cancel"
        ? "job cancelled"
        : kind === "shutdown"
          ? "worker shutting down"
          : "job ran past its maximum run time",
    );
    this.name = "AbortError";
  }
}

/**
 * Longest a job may run (C-16), counted only while the worker is awake and Claude is not parked
 * at a usage limit (see `JobRunnerOptions.paused`). Far above every limit a normal job runs into:
 * a Claude call stops at STUDIO_CLAUDE_TIMEOUT_S (15 min), a chat turn's waits at 5–15 min each
 * (consent / question cards, `wait_jobs`), MCP tool calls at 30 min, a design loop is a few such
 * calls, ffmpeg stops at 15 min. Only a run that hangs past all of them gets here.
 */
export const DEFAULT_JOB_MAX_RUNTIME_MS = 2 * 60 * 60_000;
/** Per-type defaults above `DEFAULT_JOB_MAX_RUNTIME_MS`. */
export const DEFAULT_JOB_MAX_RUNTIME_BY_TYPE: Readonly<Record<string, number>> = {
  // Pages through a whole account and downloads every file, with Meta rate-limit waits of up to
  // 30 min each; it resumes where it stopped.
  "instagram.import_history": 6 * 60 * 60_000,
};

interface ActiveJob {
  job: Job;
  attempt: number | undefined;
  controller: AbortController;
  done: Promise<void>;
  /** Run time counted towards the maximum (C-16), and when it was last counted. */
  usedMs: number;
  countedAt: number;
}

export interface JobRunnerOptions {
  workerId: string;
  registry: JobRegistry;
  outbox: Outbox;
  /** Send to the hub; returns false when not connected (the frame is dropped). */
  send: (message: WorkerToHubMessage) => boolean;
  /**
   * Jobs run at the same time (announced to the hub in `hello`): heavy jobs only when
   * `lightConcurrency` > 0, every job otherwise.
   */
  concurrency: number;
  /**
   * Slots reserved for light jobs (contract job.ts `JOB_TYPE_LANES`) on top of `concurrency`,
   * announced in `hello` so the hub dispatches light jobs while the heavy slots are full.
   * 0 / unset: one shared pool of `concurrency` slots.
   */
  lightConcurrency?: number;
  /** Lease heartbeat for running jobs; also resends unacknowledged results. 0 disables the timer. */
  heartbeatIntervalMs: number;
  /** Resend a result the hub has not acknowledged after this long (default 30 s). */
  resendAfterMs?: number;
  /**
   * Maximum run time per job (C-16): `defaultMs` for every type (0 turns the limit off), `byType`
   * on top of it (0 turns it off for that type). Defaults: `DEFAULT_JOB_MAX_RUNTIME_MS` and
   * `DEFAULT_JOB_MAX_RUNTIME_BY_TYPE`. Past it the job's signal is aborted and it ends as a
   * retryable failure. Counted on the heartbeat timer, so it needs `heartbeatIntervalMs` > 0.
   */
  maxRuntime?: { defaultMs?: number; byType?: Readonly<Record<string, number>> };
  /** While true the run-time clock stands still (Claude parked at a usage limit). */
  paused?: () => boolean;
  /** A job started / finished here (the AI policy counts its paid calls against its brand). */
  onJobStart?: (job: Job) => void;
  onJobEnd?: (job: Job) => void;
  /** Clock (tests). */
  now?: () => number;
  logger?: Logger;
}

/**
 * Executes dispatched jobs. Owns everything stateful on the worker side:
 * - acknowledges dispatches, runs handlers with an AbortSignal, forwards progress;
 * - keeps every result in the outbox until the hub sends `job.result.ack`
 *   (resent after reconnect and periodically), so none is lost or doubled;
 * - aborts on `job.cancel` and reports `cancelled`;
 * - aborts a job past its maximum run time and reports a retryable failure (C-16);
 * - on shutdown aborts running jobs and hands them back (`job.release`).
 * All I/O goes through `send`, so tests can drive it without a socket.
 */
export class JobRunner {
  private readonly active = new Map<string, ActiveJob>();
  private readonly lastSent = new Map<string, number>();
  private readonly logger: Logger;
  private timer: ReturnType<typeof setInterval> | undefined;
  private draining = false;

  private readonly now: () => number;

  constructor(private readonly options: JobRunnerOptions) {
    this.logger = options.logger ?? silentLogger;
    this.now = options.now ?? Date.now;
  }

  /** The maximum run time for a job type in ms; 0: no limit. */
  maxRuntimeMs(type: string): number {
    const defaultMs = this.options.maxRuntime?.defaultMs ?? DEFAULT_JOB_MAX_RUNTIME_MS;
    const own = this.options.maxRuntime?.byType?.[type];
    if (own !== undefined) return Math.max(0, own);
    // A default of 0 turns the limit off, built-in per-type ones included.
    if (defaultMs <= 0) return 0;
    return Math.max(DEFAULT_JOB_MAX_RUNTIME_BY_TYPE[type] ?? 0, defaultMs);
  }

  /** Extra `hello` fields: what this worker still holds and how much it can run. */
  helloFields(): Pick<HelloMessage, "concurrency" | "lightConcurrency" | "activeJobIds"> {
    const ids = new Set([...this.active.keys(), ...this.options.outbox.list().map((r) => r.jobId)]);
    const light = this.options.lightConcurrency ?? 0;
    return {
      concurrency: this.options.concurrency,
      ...(light > 0 ? { lightConcurrency: light } : {}),
      activeJobIds: [...ids].slice(0, MAX_ACTIVE_JOBS_IN_FRAME),
    };
  }

  /** Called right after `hello` went out on a fresh connection. */
  onConnected(): void {
    if (this.draining) this.options.send({ type: "worker.drain" });
    for (const result of this.options.outbox.list()) this.sendResult(result);
  }

  start(): void {
    if (this.timer || this.options.heartbeatIntervalMs <= 0) return;
    this.timer = setInterval(() => this.tick(), this.options.heartbeatIntervalMs);
  }

  stop(): void {
    clearInterval(this.timer);
    this.timer = undefined;
  }

  get activeJobIds(): string[] {
    return [...this.active.keys()];
  }

  /** Resolves when no job is running (tests, shutdown). */
  async idle(): Promise<void> {
    while (this.active.size > 0) {
      await Promise.allSettled([...this.active.values()].map((a) => a.done));
    }
  }

  handle(message: ProtocolMessage): void {
    switch (message.type) {
      case "ping":
        this.options.send({ type: "pong", ts: message.ts });
        return;
      case "job.dispatch":
        this.onDispatch(message.job, message.attempt);
        return;
      case "job.cancel":
        this.onCancel(message.jobId, message.reason);
        return;
      case "job.result.ack":
        this.lastSent.delete(message.jobId);
        void this.options.outbox
          .delete(message.jobId)
          .catch((error: unknown) => this.logger.error("could not update the outbox", error));
        return;
      case "pong":
        return;
      default:
        this.logger.debug(`ignoring unexpected message from hub: ${message.type}`);
    }
  }

  /**
   * Graceful shutdown: stop taking work, abort running jobs and hand them
   * back, then give unacknowledged results a moment to reach the hub.
   */
  async shutdown(timeoutMs: number): Promise<void> {
    this.draining = true;
    this.options.send({ type: "worker.drain" });
    for (const entry of this.active.values()) entry.controller.abort(new AbortReason("shutdown"));
    const deadline = Date.now() + timeoutMs;
    await Promise.race([this.idle(), sleep(timeoutMs)]);
    if (this.active.size > 0) {
      this.logger.warn(
        `${this.active.size} job(s) did not stop in time; the hub requeues them when their lease expires`,
      );
    }
    while (this.options.outbox.size > 0 && Date.now() < deadline) await sleep(50);
    if (this.options.outbox.size > 0) {
      this.logger.warn(
        `${this.options.outbox.size} result(s) kept in the outbox for the next start`,
      );
    }
    this.stop();
  }

  // --- internals -------------------------------------------------------------------

  private onDispatch(job: Job, attempt: number | undefined): void {
    const ack = () =>
      this.options.send({ type: "job.ack", jobId: job.id, ...withAttempt(attempt) });
    const running = this.active.get(job.id);
    if (running) {
      // Duplicate dispatch: already running it (the hub requeued it — a lease that ran out while
      // the Mac slept — and gave it back to us). The run goes on under the hub's current attempt
      // number, so its progress is not dropped as stale; `resumed` tells the hub not to count
      // the re-dispatch as an attempt (C-10).
      if (attempt !== undefined) running.attempt = attempt;
      this.options.send({ type: "job.ack", jobId: job.id, ...withAttempt(attempt), resumed: true });
      return;
    }
    const finished = this.options.outbox.get(job.id);
    if (finished) {
      this.sendResult(finished); // done already, the hub just has not heard yet
      return;
    }
    if (this.draining || !this.hasRoomFor(job)) {
      this.options.send({
        type: "job.release",
        jobId: job.id,
        ...withAttempt(attempt),
        reason: this.draining ? "shutdown" : "busy",
      });
      return;
    }
    ack();
    this.run(job, attempt);
  }

  /** A free slot for this job's lane, counted as the hub counts (contract `laneHasRoom`). */
  private hasRoomFor(job: Job): boolean {
    let heavy = 0;
    let image = 0;
    for (const entry of this.active.values()) {
      const lane = jobLane(entry.job.type);
      if (lane === "heavy") heavy++;
      else if (lane === "image") image++;
    }
    return laneHasRoom(
      { concurrency: this.options.concurrency, light: this.options.lightConcurrency },
      { heavy, total: this.active.size, image },
      jobLane(job.type),
      jobHoldsSlotWhileWaiting(job.type),
    );
  }

  private onCancel(jobId: string, reason: string | undefined): void {
    const entry = this.active.get(jobId);
    if (entry) {
      this.logger.info(`job ${jobId} cancel requested${reason ? ` (${reason})` : ""}`);
      entry.controller.abort(new AbortReason("cancel"));
      return;
    }
    if (this.options.outbox.get(jobId)) return; // finished; the result is on its way
    // Not ours (any more): confirm so the hub can settle it.
    this.options.send({
      type: "job.result",
      jobId,
      status: "cancelled",
      error: "not running on this worker",
    });
  }

  private run(job: Job, attempt: number | undefined): void {
    const controller = new AbortController();
    const { workerId, registry } = this.options;
    const log = (message: string, extra?: unknown) =>
      this.logger.info(`[job ${job.id}] ${message}`, extra);
    const entry: ActiveJob = {
      job,
      attempt,
      controller,
      done: Promise.resolve(),
      usedMs: 0,
      countedAt: this.now(),
    };
    const ctx: JobContext = {
      jobId: job.id,
      job,
      attempt,
      workerId,
      signal: controller.signal,
      progress: (value, message) => {
        if (controller.signal.aborted) return;
        this.options.send({
          type: "job.progress",
          jobId: job.id,
          progress: Math.min(1, Math.max(0, Number.isFinite(value) ? value : 0)),
          ...(message !== undefined ? { message: message.slice(0, 2000) } : {}),
          // The current attempt: a duplicate dispatch may have moved it on (C-10).
          ...withAttempt(entry.attempt),
        });
      },
      log,
    };

    this.logger.info(`job ${job.id} (${job.type}) started${attempt ? `, attempt ${attempt}` : ""}`);
    this.active.set(job.id, entry);
    this.options.onJobStart?.(job);

    entry.done = (async () => {
      let result: JobResultMessage;
      try {
        const output = await registry.run(job, ctx);
        result = { type: "job.result", jobId: job.id, status: "succeeded", output };
        this.logger.info(`job ${job.id} succeeded`);
      } catch (error) {
        const reason = controller.signal.reason;
        if (controller.signal.aborted && reason instanceof AbortReason) {
          if (reason.kind === "shutdown") {
            this.active.delete(job.id);
            const sent = this.options.send({
              type: "job.release",
              jobId: job.id,
              ...withAttempt(entry.attempt),
              reason: "shutdown",
            });
            this.logger.info(
              `job ${job.id} handed back${sent ? "" : " (not connected; the hub requeues it later)"}`,
            );
            return;
          }
          if (reason.kind === "timeout") {
            const minutes = Math.round(this.maxRuntimeMs(job.type) / 60_000);
            const message = `job ran longer than its maximum run time (${minutes} min); stopped`;
            result = {
              type: "job.result",
              jobId: job.id,
              status: "failed",
              error: message,
              retryable: true,
            };
            this.logger.warn(`job ${job.id} ${message}`);
          } else {
            result = { type: "job.result", jobId: job.id, status: "cancelled", error: "cancelled" };
            this.logger.info(`job ${job.id} cancelled`);
          }
        } else {
          const message = error instanceof Error ? error.message : String(error);
          result = {
            type: "job.result",
            jobId: job.id,
            status: "failed",
            error: message.slice(0, 10_000),
            ...(error instanceof RetryableError ? { retryable: true } : {}),
          };
          this.logger.warn(`job ${job.id} failed: ${message}`);
        }
      }
      const final = { ...result, ...withAttempt(entry.attempt) };
      // Into the outbox before it leaves: if the send is lost, it is resent.
      try {
        await this.options.outbox.put(final);
      } catch (error) {
        this.logger.error(`could not persist the result of ${job.id}`, error);
      }
      this.active.delete(job.id);
      this.sendResult(final);
    })().finally(() => this.options.onJobEnd?.(job));
  }

  private sendResult(result: JobResultMessage): void {
    if (this.options.send(result)) this.lastSent.set(result.jobId, Date.now());
  }

  /**
   * Count run time and stop jobs past their maximum (C-16). A gap longer than two heartbeats is
   * the Mac sleeping: only two heartbeats of it count. Nothing counts while `paused()`.
   */
  private countRuntime(): void {
    const now = this.now();
    const paused = this.options.paused?.() ?? false;
    const cap = 2 * Math.max(this.options.heartbeatIntervalMs, 1);
    for (const entry of this.active.values()) {
      const delta = Math.min(Math.max(0, now - entry.countedAt), cap);
      entry.countedAt = now;
      if (!paused) entry.usedMs += delta;
      const limit = this.maxRuntimeMs(entry.job.type);
      if (limit > 0 && entry.usedMs >= limit && !entry.controller.signal.aborted) {
        this.logger.warn(
          `job ${entry.job.id} (${entry.job.type}) ran ${Math.round(entry.usedMs / 60_000)} min, past its maximum; stopping it`,
        );
        entry.controller.abort(new AbortReason("timeout"));
      }
    }
  }

  private tick(): void {
    this.countRuntime();
    if (this.active.size > 0) {
      this.options.send({
        type: "job.heartbeat",
        jobIds: this.activeJobIds.slice(0, MAX_ACTIVE_JOBS_IN_FRAME),
      });
    }
    const resendAfter = this.options.resendAfterMs ?? 30_000;
    const now = Date.now();
    for (const result of this.options.outbox.list()) {
      if (now - (this.lastSent.get(result.jobId) ?? 0) >= resendAfter) this.sendResult(result);
    }
  }
}

function withAttempt(attempt: number | undefined): { attempt?: number } {
  return attempt !== undefined ? { attempt } : {};
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms).unref?.());
}
