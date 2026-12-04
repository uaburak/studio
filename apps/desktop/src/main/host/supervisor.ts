// Keeps one child process running (port of StudioMac/Host/ServiceSupervisor.swift): launches
// it, relaunches it with exponential backoff when it exits, gives up after too many quick
// crashes ("failed") and tries again from there every few minutes (growing pauses), restarts it
// on request (the health watchdog) and stops it on request. Time and processes are injected
// for tests.
import type { ServicePhase } from "../../shared/ipc.ts";
import type { ProcessLauncher, ProcessSpec, RunningProcess } from "./process.ts";

export interface SupervisorPolicy {
  baseDelayMs: number;
  maxDelayMs: number;
  /** A run at least this long resets the crash counter. */
  stableAfterMs: number;
  /** Consecutive quick crashes before giving up (until `start` again). */
  maxQuickFailures: number;
  stopGraceMs: number;
  /**
   * After "failed": the first automatic retry comes after this pause, each next one after twice
   * the previous, at most `failedRetryMaxMs`. 0: stay failed until `start` again.
   */
  failedRetryBaseMs: number;
  failedRetryMaxMs: number;
}

export const DEFAULT_POLICY: SupervisorPolicy = {
  baseDelayMs: 1_000,
  maxDelayMs: 30_000,
  stableAfterMs: 60_000,
  maxQuickFailures: 8,
  stopGraceMs: 8_000,
  failedRetryBaseMs: 2 * 60_000,
  failedRetryMaxMs: 30 * 60_000,
};

/** Pause before automatic retry number `round` (1-based) out of "failed"; null: no retries. */
export function failedRetryDelay(policy: SupervisorPolicy, round: number): number | null {
  if (policy.failedRetryBaseMs <= 0) return null;
  const max = Math.max(policy.failedRetryMaxMs, policy.failedRetryBaseMs);
  let delay = policy.failedRetryBaseMs;
  for (let i = 1; i < round && delay < max; i++) delay *= 2;
  return Math.min(delay, max);
}

/** Delay before relaunch number `failures` (1-based): base, 2x, 4x, … capped. */
export function backoffDelay(policy: SupervisorPolicy, failures: number): number {
  let delay = policy.baseDelayMs;
  for (let i = 1; i < Math.max(failures, 1); i++) {
    delay *= 2;
    if (delay >= policy.maxDelayMs) return policy.maxDelayMs;
  }
  return Math.min(delay, policy.maxDelayMs);
}

export interface SupervisorDeps {
  policy?: Partial<SupervisorPolicy>;
  /** Resolves after `ms`, or early when `signal` aborts. */
  sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
  now?: () => number;
}

function defaultSleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) return resolve();
    const timer = setTimeout(resolve, ms);
    signal.addEventListener(
      "abort",
      () => {
        clearTimeout(timer);
        resolve();
      },
      { once: true },
    );
  });
}

export class ServiceSupervisor {
  readonly policy: SupervisorPolicy;
  private readonly sleep: (ms: number, signal: AbortSignal) => Promise<void>;
  private readonly now: () => number;
  private phaseValue: ServicePhase = { kind: "idle" };
  private loop: Promise<void> | undefined;
  private current: RunningProcess | undefined;
  private stopping = false;
  /** The current child is being ended by `restart` (not a crash). */
  private restartRequested = false;
  private sleepAbort = new AbortController();
  launches = 0;
  onChange: ((phase: ServicePhase) => void) | undefined;

  constructor(
    readonly name: string,
    private readonly makeSpec: () => ProcessSpec,
    private readonly launcher: ProcessLauncher,
    deps: SupervisorDeps = {},
  ) {
    this.policy = { ...DEFAULT_POLICY, ...deps.policy };
    this.sleep = deps.sleep ?? defaultSleep;
    this.now = deps.now ?? Date.now;
  }

  get phase(): ServicePhase {
    return this.phaseValue;
  }

  private setPhase(phase: ServicePhase): void {
    if (JSON.stringify(phase) === JSON.stringify(this.phaseValue)) return;
    this.phaseValue = phase;
    this.onChange?.(phase);
  }

  get isActive(): boolean {
    return this.loop !== undefined;
  }

  /** The child running now (none between a crash and its relaunch, or once stopped). */
  get process(): RunningProcess | undefined {
    return this.stopping ? undefined : this.current;
  }

  start(): void {
    if (this.loop) return;
    this.stopping = false;
    this.sleepAbort = new AbortController();
    this.loop = this.run().finally(() => {
      this.loop = undefined;
    });
  }

  /**
   * Terminate the child (SIGTERM, then SIGKILL after the grace period — the policy's, or
   * `graceMs` when the whole host stops under one deadline); no relaunch.
   */
  async stop(graceMs = this.policy.stopGraceMs): Promise<void> {
    this.stopping = true;
    this.sleepAbort.abort();
    const loop = this.loop;
    if (this.current) await this.current.terminate(graceMs);
    await loop;
    this.loop = undefined;
    this.setPhase({ kind: "stopped" });
  }

  /**
   * The app is dying right now (a repeated Ctrl-C, the last moment of a quit): `signal` to the
   * child's whole process group, synchronously, and no relaunch. `stop()` is the graceful way.
   */
  killNow(signal: NodeJS.Signals = "SIGKILL"): void {
    this.stopping = true;
    this.sleepAbort.abort();
    this.current?.signalGroup?.(signal);
  }

  /**
   * End the running child (SIGTERM, SIGKILL after the grace period) and let the loop launch a
   * new one — for a child that runs but no longer answers. Not counted as a crash. Resolves once
   * the old child is gone; does nothing while no child runs.
   */
  async restart(): Promise<void> {
    const process = this.current;
    if (!process || this.stopping) return;
    this.restartRequested = true;
    await process.terminate(this.policy.stopGraceMs);
  }

  private async run(): Promise<void> {
    let quickFailures = 0;
    let failedRounds = 0;
    /** After "failed": pause, then start over — or end the loop when retries are off. */
    const retryAfterFailure = async (): Promise<boolean> => {
      failedRounds += 1;
      const pause = failedRetryDelay(this.policy, failedRounds);
      if (pause === null) return false;
      await this.sleep(pause, this.sleepAbort.signal);
      quickFailures = 0;
      return !this.stopping;
    };
    while (!this.stopping) {
      const started = this.now();
      let process: RunningProcess;
      try {
        process = this.launcher.launch(this.makeSpec());
      } catch (error) {
        this.setPhase({ kind: "failed", message: (error as Error).message });
        if (await retryAfterFailure()) continue;
        break;
      }
      this.current = process;
      this.launches += 1;
      this.setPhase({ kind: "running", pid: process.pid });
      const status = await process.waitForExit();
      this.current = undefined;
      if (this.stopping) break;
      const requested = this.restartRequested;
      this.restartRequested = false;

      if (this.now() - started >= this.policy.stableAfterMs) {
        quickFailures = 0;
        failedRounds = 0;
      }
      if (!requested) quickFailures += 1;
      if (quickFailures > this.policy.maxQuickFailures) {
        this.setPhase({
          kind: "failed",
          message: `${this.name} art arda ${quickFailures - 1} kez kapandı (son çıkış kodu ${status}).`,
        });
        if (await retryAfterFailure()) continue;
        break;
      }
      const delayMs = backoffDelay(this.policy, Math.max(quickFailures, 1));
      this.setPhase({ kind: "restarting", exitStatus: status, delayMs });
      await this.sleep(delayMs, this.sleepAbort.signal);
    }
    if (this.phaseValue.kind !== "failed" && this.stopping) this.setPhase({ kind: "stopped" });
  }
}
