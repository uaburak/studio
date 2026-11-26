/**
 * Idle exit for the woken-on-demand cloud worker (apps/cloud-worker, `STUDIO_IDLE_EXIT_S`).
 *
 * The cloud container is started by the API's Hub only when a job waits that no connected worker
 * can take (the Mac is off). It must not run, and must not be billed, once that work is done: when
 * the worker has had nothing to do for `idleMs` (no running job, no result waiting for the hub's
 * acknowledgement) it shuts down in order and the process exits, which stops the container.
 *
 * The clock starts at `start()`, so a container woken for a job it then never gets (the Mac came
 * back and took it) still exits after `idleMs`. The check is a local timer: it sends nothing.
 */
export interface IdleExitOptions {
  /** Idle this long (ms) → `onIdle`. */
  idleMs: number;
  /** True while there is work (running jobs, unacknowledged results). */
  busy: () => boolean;
  /** Called once, with how long the worker was idle (ms). */
  onIdle: (idleForMs: number) => void;
  /** How often to look (default: a quarter of `idleMs`, between 1 s and 15 s). */
  checkEveryMs?: number;
  now?: () => number;
}

export class IdleExit {
  private readonly now: () => number;
  private lastBusyAt: number;
  private timer: ReturnType<typeof setInterval> | undefined;
  private fired = false;

  constructor(private readonly options: IdleExitOptions) {
    this.now = options.now ?? Date.now;
    this.lastBusyAt = this.now();
  }

  /** The check interval actually used (ms). */
  get checkEveryMs(): number {
    return this.options.checkEveryMs ?? Math.min(15_000, Math.max(1_000, this.options.idleMs / 4));
  }

  start(): void {
    if (this.timer) return;
    this.lastBusyAt = this.now();
    this.timer = setInterval(() => this.check(), this.checkEveryMs);
    this.timer.unref?.();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
  }

  /**
   * Look once: refreshes the clock while busy, fires `onIdle` (once) when idle long enough.
   * Returns whether it fired now.
   */
  check(): boolean {
    if (this.fired) return false;
    const now = this.now();
    if (this.options.busy()) {
      this.lastBusyAt = now;
      return false;
    }
    const idleFor = now - this.lastBusyAt;
    if (idleFor < this.options.idleMs) return false;
    this.fired = true;
    this.stop();
    this.options.onIdle(idleFor);
    return true;
  }
}
