// The supervisor only notices a child that EXITS. This watchdog notices one that runs but no
// longer answers: while the host runs, every `pollMs` it asks the API's `/api/health` (it must
// answer with this host's instance id) and, when the API is fine, whether the worker is
// connected to it (the health's `worker` component, i.e. the hub's presence). After a long,
// unbroken stretch without an answer it restarts that one child through its supervisor.
//
// No false alarms: a stretch counts only while the child's process stays the same (a fresh
// launch starts the clock again), needs both a minimum time and a minimum number of failed
// checks, and starts over when the time between two checks jumps (the Mac slept, the clock was
// set). The worker is judged only while the API answers. Time is injected for tests.
import type { ServicePhase } from "../../shared/ipc.ts";

export type WatchedService = "api" | "worker";

export interface WatchdogPolicy {
  /** Time between checks. */
  pollMs: number;
  /** How long the API may stay unanswered before it is restarted. */
  apiUnhealthyMs: number;
  /** How long the worker may stay disconnected (API fine) before it is restarted. */
  workerUnhealthyMs: number;
  /** Failed checks in a row needed as well (so one long gap never counts as a stretch). */
  minFailures: number;
  /** A gap between two checks above this means sleep or a clock change: start over. */
  jumpMs: number;
  /**
   * The API is this Mac's own child and may be restarted (local mode). Cloud mode: false, the
   * API is remote; an unanswered check only means the worker is not judged this time.
   */
  restartApi: boolean;
}

/**
 * One look a minute (it was every 30 s): the API's health answer asks the hub for the worker's
 * presence and reads the database, and the watchdog only acts after minutes anyway. It always
 * probes this Mac's own API (127.0.0.1, the children it supervises), never a remote one; a minute
 * keeps it cheap wherever the API's data lives. The restart times stay the same (2 / 3 min).
 */
export const DEFAULT_WATCHDOG_POLICY: WatchdogPolicy = {
  pollMs: 60_000,
  apiUnhealthyMs: 2 * 60_000,
  workerUnhealthyMs: 3 * 60_000,
  minFailures: 3,
  jumpMs: 150_000,
  restartApi: true,
};

/**
 * Cloud mode (only the worker runs here): one look every 5 minutes at the cloud (each request is
 * paid for), never a restart of the remote API, and the worker restarted only after it has
 * stayed disconnected for 15 minutes (three looks in a row).
 */
export const CLOUD_WATCHDOG_POLICY: WatchdogPolicy = {
  pollMs: 5 * 60_000,
  apiUnhealthyMs: Number.POSITIVE_INFINITY,
  workerUnhealthyMs: 15 * 60_000,
  minFailures: 3,
  jumpMs: 7.5 * 60_000,
  restartApi: false,
};

export interface ProbeResult {
  /** The API answered `/api/health` with this host's instance id. */
  apiOk: boolean;
  /** The worker as the API sees it; "unknown" when the answer did not say. */
  worker: "ok" | "down" | "unknown";
}

export interface WatchdogTarget {
  /** False while the host is not running (starting, stopped, backup / restore). */
  active(): boolean;
  phase(service: WatchedService): ServicePhase | undefined;
  probe(): Promise<ProbeResult>;
  restart(service: WatchedService, reason: string): Promise<void>;
  log(message: string): void;
}

interface Watch {
  pid: number | null;
  failures: number;
  since: number | null;
}

const fresh = (pid: number | null = null): Watch => ({ pid, failures: 0, since: null });

export class HealthWatchdog {
  readonly policy: WatchdogPolicy;
  private lastCheck: number | null = null;
  private busy = false;
  private watches: Record<WatchedService, Watch> = { api: fresh(), worker: fresh() };
  restarts: { service: WatchedService; at: number }[] = [];

  constructor(
    private readonly target: WatchdogTarget,
    private readonly now: () => number,
    policy: Partial<WatchdogPolicy> = {},
  ) {
    this.policy = { ...DEFAULT_WATCHDOG_POLICY, ...policy };
  }

  /** Forget every stretch (after a pause: backup, restart of the host). */
  reset(): void {
    this.lastCheck = null;
    this.watches = { api: fresh(), worker: fresh() };
  }

  /** One check. Overlapping calls are dropped. */
  async check(): Promise<void> {
    if (this.busy) return;
    this.busy = true;
    try {
      await this.checkOnce();
    } finally {
      this.busy = false;
    }
  }

  private jumped(from: number, to: number): boolean {
    return to < from || to - from > this.policy.jumpMs;
  }

  private async checkOnce(): Promise<void> {
    if (!this.target.active()) {
      this.reset();
      return;
    }
    const started = this.now();
    if (this.lastCheck !== null && this.jumped(this.lastCheck, started)) {
      this.target.log(
        `bekçi: iki kontrol arası ${Math.round((started - this.lastCheck) / 1000)} sn (uyku ya da saat değişti); sayaçlar sıfırlandı`,
      );
      this.reset();
      this.lastCheck = started;
      return;
    }
    this.lastCheck = started;
    const result = await this.target.probe();
    const now = this.now();
    // The check itself spanned a sleep: its answer says nothing about the children.
    if (this.jumped(started, now) || !this.target.active()) {
      this.reset();
      this.lastCheck = now;
      return;
    }
    if (
      this.policy.restartApi &&
      (await this.judge("api", !result.apiOk, this.policy.apiUnhealthyMs, now))
    ) {
      this.watches.worker = fresh();
      return;
    }
    if (!result.apiOk) {
      // The worker cannot reach a silent API: nothing to say about it now.
      this.watches.worker = fresh(this.watches.worker.pid);
      return;
    }
    if (result.worker === "unknown") return;
    await this.judge("worker", result.worker === "down", this.policy.workerUnhealthyMs, now);
  }

  /** Counts one check for `service`; true when it was restarted. */
  private async judge(
    service: WatchedService,
    failed: boolean,
    limitMs: number,
    now: number,
  ): Promise<boolean> {
    const phase = this.target.phase(service);
    if (phase?.kind !== "running") {
      // Not running (restarting, failed, stopped): the supervisor deals with it.
      this.watches[service] = fresh();
      return false;
    }
    let watch = this.watches[service];
    if (watch.pid !== phase.pid) {
      // A new process: its own start-up time, its own stretch.
      watch = fresh(phase.pid);
      this.watches[service] = watch;
    }
    if (!failed) {
      watch.failures = 0;
      watch.since = null;
      return false;
    }
    watch.failures += 1;
    watch.since ??= now;
    if (watch.failures < this.policy.minFailures || now - watch.since < limitMs) return false;
    const seconds = Math.round((now - watch.since) / 1000);
    const reason =
      service === "api"
        ? `API ${seconds} sn boyunca /api/health'e yanıt vermedi (${watch.failures} kontrol)`
        : `worker ${seconds} sn boyunca API'ye bağlı görünmedi (${watch.failures} kontrol)`;
    this.target.log(`bekçi: ${reason}; yeniden başlatılıyor`);
    this.watches[service] = fresh();
    this.restarts.push({ service, at: now });
    try {
      await this.target.restart(service, reason);
    } catch (error) {
      this.target.log(`bekçi: ${service} yeniden başlatılamadı: ${(error as Error).message}`);
    }
    return true;
  }
}
