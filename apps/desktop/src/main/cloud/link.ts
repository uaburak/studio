// The cloud link's state in cloud mode (connected / unreachable / sign-in needed), for the status
// band and the watchdog. Every request costs money, so it does not poll: the watchdog asks it
// every 5 minutes while the worker runs (`check`), the page's own traffic tells it what happens
// (`note`), and only while the cloud is unreachable it looks again on its own, backing off from
// one minute to five.
import type { CloudLinkState, CloudStatus } from "../../shared/cloud-ipc.ts";
import type { CloudProbe } from "./account.ts";

export interface CloudLinkDeps {
  url: string;
  email: () => string;
  probe(): Promise<CloudProbe>;
  setTimer?: (fn: () => void, ms: number) => unknown;
  clearTimer?: (timer: unknown) => void;
  log?: (message: string) => void;
  /** First retry while unreachable; doubles up to `maxRetryMs`. */
  retryMs?: number;
  maxRetryMs?: number;
}

type Listener = (status: CloudStatus) => void;

export class CloudLink {
  private stateValue: CloudLinkState = "connecting";
  private detail: string | null = null;
  private listeners = new Set<Listener>();
  private timer: unknown = null;
  private retry: number;
  private checking: Promise<CloudProbe> | null = null;
  private stopped = false;
  /** This Mac's worker key had a hub socket at the last look (null: not known). */
  workerConnected: boolean | null = null;

  constructor(private readonly deps: CloudLinkDeps) {
    this.retry = deps.retryMs ?? 60_000;
  }

  get state(): CloudLinkState {
    return this.stateValue;
  }

  status(): CloudStatus {
    return {
      url: this.deps.url,
      state: this.stateValue,
      email: this.deps.email(),
      detail: this.detail,
    };
  }

  onChange(listener: Listener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private set(state: CloudLinkState, detail: string | null): void {
    const changed = state !== this.stateValue || detail !== this.detail;
    if (state !== this.stateValue) this.deps.log?.(`bulut: ${this.stateValue} → ${state}`);
    this.stateValue = state;
    this.detail = detail;
    if (state === "unreachable" || state === "connecting") this.scheduleRetry();
    else this.cancelRetry();
    if (state !== "unreachable") this.retry = this.deps.retryMs ?? 60_000;
    if (changed) {
      const status = this.status();
      for (const listener of this.listeners) listener(status);
    }
  }

  private scheduleRetry(): void {
    if (this.stopped || this.timer !== null) return;
    const set = this.deps.setTimer ?? ((fn: () => void, ms: number) => setTimeout(fn, ms).unref());
    const delay = this.retry;
    this.retry = Math.min(this.retry * 2, this.deps.maxRetryMs ?? 300_000);
    this.timer = set(() => {
      this.timer = null;
      void this.check();
    }, delay);
  }

  private cancelRetry(): void {
    if (this.timer === null) return;
    (this.deps.clearTimer ?? ((t: unknown) => clearTimeout(t as NodeJS.Timeout)))(this.timer);
    this.timer = null;
  }

  /** Look now (one request; overlapping calls share it). */
  check(): Promise<CloudProbe> {
    if (this.checking) return this.checking;
    const run = this.deps
      .probe()
      .catch(
        (error: unknown): CloudProbe => ({
          kind: "unreachable",
          detail: error instanceof Error ? error.message : String(error),
        }),
      )
      .then((result) => {
        this.apply(result);
        return result;
      })
      .finally(() => {
        this.checking = null;
      });
    this.checking = run;
    return run;
  }

  private apply(result: CloudProbe): void {
    if (this.stopped) return;
    if (result.kind === "connected") {
      this.workerConnected = result.workerConnected;
      this.set("connected", null);
    } else if (result.kind === "auth_required") {
      this.set("auth_required", "Oturum sona erdi ya da iptal edildi; yeniden giriş yap.");
    } else {
      this.set("unreachable", result.detail);
    }
  }

  /**
   * What the page's own traffic showed (protocol.ts): an answer means the cloud is reachable;
   * a network failure means it is not; a 401 is checked (`check`) before the sign-in is asked.
   */
  note(outcome: "ok" | "network" | "unauthorized"): void {
    if (this.stopped) return;
    if (outcome === "unauthorized") {
      if (this.stateValue !== "auth_required") void this.check();
      return;
    }
    if (outcome === "ok") {
      if (this.stateValue === "unreachable" || this.stateValue === "connecting") void this.check();
      return;
    }
    if (this.stateValue === "connected") void this.check();
  }

  /** Signed in again: look at once. */
  reset(): void {
    this.retry = this.deps.retryMs ?? 60_000;
    void this.check();
  }

  stop(): void {
    this.stopped = true;
    this.cancelRetry();
  }
}
