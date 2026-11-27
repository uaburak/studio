// Every job live (GET /api/jobs/stream): the background jobs pane and worker presence (usage
// ring, Mac status). Notifications for finished work come from the main process (A8), which
// follows the same stream also while the window is closed.
import type {
  ApiClient,
  ApprovalRequest,
  Job,
  JobStreamMessage,
  JobWatch,
  JobWatchStatus,
  WorkerPresence,
} from "@studio/contract";
import { describeError } from "../lib/api.ts";
import type { JobLogEntry } from "../lib/job-follow.ts";

export interface JobsSnapshot {
  jobs: Job[];
  presence: WorkerPresence | null;
  status: JobWatchStatus;
  /**
   * The progress each job reported while the app watched (state changes and progress messages,
   * oldest first, in memory only): the chat's step details show them as the job's steps.
   */
  logs?: Readonly<Record<string, readonly JobLogEntry[]>>;
}

/** Progress lines kept per job. */
export const JOB_LOG_LIMIT = 40;

/** What the job stream follows (`JobsController.setScope`). */
export type JobsScope = { kind: "all" } | { kind: "brand"; brandId: string } | { kind: "none" };

function sameScope(a: JobsScope, b: JobsScope): boolean {
  if (a.kind !== b.kind) return false;
  return a.kind !== "brand" || a.brandId === (b as { brandId: string }).brandId;
}

function logEntry(job: Job): JobLogEntry {
  const at = Date.parse(job.updatedAt);
  return {
    at: Number.isNaN(at) ? Date.now() : at,
    status: job.status,
    message: job.progressMessage ?? null,
    progress: job.progress ?? null,
  };
}

/** `log` with `job`'s state added when its status or message changed. */
export function appendJobLog(
  log: readonly JobLogEntry[] | undefined,
  job: Job,
): readonly JobLogEntry[] {
  const last = log?.[log.length - 1];
  const entry = logEntry(job);
  if (last && last.status === entry.status && last.message === entry.message) {
    return log ?? [];
  }
  return [...(log ?? []), entry].slice(-JOB_LOG_LIMIT);
}

export class JobsController {
  private snapshotValue: JobsSnapshot = {
    jobs: [],
    presence: null,
    status: "connecting",
    logs: {},
  };
  private listeners = new Set<() => void>();
  private watch: JobWatch | undefined;
  private approvalListeners = new Set<(approval: ApprovalRequest) => void>();
  private snapshotListeners = new Set<() => void>();
  private changeListeners = new Set<(topics: string[], brandId: string | null) => void>();
  /** Called for every job that changed (after the first snapshot). */
  onJobChange: ((job: Job, previous: Job | undefined) => void) | undefined;

  constructor(private readonly client: ApiClient) {}

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  getSnapshot = (): JobsSnapshot => this.snapshotValue;

  /** `approval.updated`: an approval request was created or decided (any brand). */
  onApproval = (listener: (approval: ApprovalRequest) => void): (() => void) => {
    this.approvalListeners.add(listener);
    return () => this.approvalListeners.delete(listener);
  };

  /**
   * `studio.changed`: something the app lists changed (conversations, schedules, comments …);
   * refetch it (state/live-refresh.ts).
   */
  onChange = (listener: (topics: string[], brandId: string | null) => void): (() => void) => {
    this.changeListeners.add(listener);
    return () => this.changeListeners.delete(listener);
  };

  /** `jobs.snapshot`: initial connect or WebSocket reconnect snapshot arrived. */
  onSnapshot = (listener: () => void): (() => void) => {
    this.snapshotListeners.add(listener);
    return () => this.snapshotListeners.delete(listener);
  };

  private set(next: Partial<JobsSnapshot>): void {
    this.snapshotValue = { ...this.snapshotValue, ...next };
    for (const l of this.listeners) l();
  }

  /**
   * What the stream follows: every job (the owner), one brand's (an Admin: the API asks for a
   * `brandId`) or nothing (a customer, or an account not known yet).
   */
  private scope: JobsScope = { kind: "all" };
  /** `start()` was asked (the host is up): a new scope reconnects at once. */
  private wanted = false;

  /** Follow another scope; reconnects when the stream runs. */
  setScope(scope: JobsScope): void {
    if (sameScope(scope, this.scope)) return;
    this.scope = scope;
    const running = this.wanted;
    this.closeWatch();
    // Another account's jobs never stay on screen.
    this.set({ jobs: [], presence: null, logs: {} });
    if (running) this.start();
  }

  start(): void {
    this.wanted = true;
    if (this.watch) return;
    if (this.scope.kind === "none") {
      this.set({ status: "closed" });
      return;
    }
    this.watch = this.client.jobs.watch(
      this.scope.kind === "brand" ? { brandId: this.scope.brandId } : {},
      {
        onMessage: (message) => this.apply(message),
        onStatus: (status) => this.set({ status }),
      },
    );
  }

  stop(): void {
    this.wanted = false;
    this.closeWatch();
  }

  private closeWatch(): void {
    this.watch?.close();
    this.watch = undefined;
  }

  apply(message: JobStreamMessage): void {
    switch (message.type) {
      case "jobs.snapshot": {
        const previous = this.snapshotValue.logs ?? {};
        const logs: Record<string, readonly JobLogEntry[]> = {};
        for (const job of message.jobs) logs[job.id] = appendJobLog(previous[job.id], job);
        this.set({ jobs: message.jobs, presence: message.presence, logs });
        for (const l of this.snapshotListeners) l();
        return;
      }
      case "job.updated": {
        const jobs = this.snapshotValue.jobs;
        const previous = jobs.find((j) => j.id === message.job.id);
        const next = previous
          ? jobs.map((j) => (j.id === message.job.id ? message.job : j))
          : [message.job, ...jobs];
        const kept = next.slice(0, 200);
        const previousLogs = this.snapshotValue.logs ?? {};
        const logs: Record<string, readonly JobLogEntry[]> = {};
        for (const job of kept) {
          const old = previousLogs[job.id];
          logs[job.id] = job.id === message.job.id ? appendJobLog(old, job) : (old ?? []);
        }
        this.set({ jobs: kept, logs });
        this.onJobChange?.(message.job, previous);
        return;
      }
      case "presence":
        this.set({ presence: message.presence });
        return;
      case "approval.updated":
        for (const l of this.approvalListeners) l(message.approval);
        return;
      case "studio.changed":
        for (const l of this.changeListeners) l(message.topics, message.brandId ?? null);
        return;
      default:
        return;
    }
  }

  /**
   * A job an action just queued (the approval's render, a retry): shown at once, before the
   * stream brings it. A job the stream already brought is left as it is (it may be newer).
   */
  remember(job: Job): void {
    if (this.snapshotValue.jobs.some((j) => j.id === job.id)) return;
    this.apply({ type: "job.updated", job });
  }

  /** Called with the reason when a cancel (the stop button) failed. */
  onCancelError: ((message: string) => void) | undefined;

  /** Stop a job. Never rejects: a failure goes to `onCancelError` (a toast). */
  async cancel(id: string): Promise<boolean> {
    try {
      const job = await this.client.jobs.cancel(id);
      this.apply({ type: "job.updated", job });
      return true;
    } catch (error) {
      this.onCancelError?.(`İş durdurulamadı: ${describeError(error)}`);
      return false;
    }
  }
}
