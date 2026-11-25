/**
 * The one door to Claude for every job on this Mac:
 * - at most `concurrency` calls at a time (default 1), plus `reservedSlots` (default 0) that only
 *   `interactive` and `light` calls may use: a batch of long design calls (`heavy`, 5–10 minutes
 *   each) can never hold every slot while the owner's chat turn waits;
 * - waiting calls are served by priority class (`hooks.priority`: interactive > light > heavy;
 *   unset is heavy), FIFO within a class — a chat turn, a check's model pass or a comment
 *   suggestion never queues behind a row of design loops (C-07);
 * - a usage limit parks *all* calls until the window resets (the job keeps its
 *   lease through heartbeats and is never failed for it), then the call is retried;
 * - what a parked call does follows the owner's choice (S7, `limitChoice`): `wait` keeps it
 *   parked; `gemini` hands it back at once (a `ClaudeUsageLimitError`) when its caller can go on
 *   with Gemini (`hooks.fallback`); `ask` keeps it parked until the owner answers — a later
 *   `gemini` answer wakes it (`wake()`);
 * - transient errors (overloaded, 5xx, network) are retried a few times with backoff;
 * - a chat turn waiting for the owner or for other jobs (`options.waits`) gives its slot back
 *   meanwhile and takes it again before the model goes on (U6);
 * - a call made by a tool of a running agent call while that agent waits for the tool's answer
 *   (the Wecra loop's `finish_design` judge) runs on the agent's own slot (`hooks.slot` /
 *   `hooks.within`, a `GateSlot`): it never waits for a second slot the agent itself is
 *   keeping busy (with one slot, or two agents finishing at once, that wait never ends).
 */
import type { Logger } from "../log.ts";
import { silentLogger } from "../log.ts";
import { ClaudeError, ClaudeUsageLimitError } from "./errors.ts";
import type { ClaudeCallOptions, ClaudeCallResult, ClaudeRunner } from "./runner.ts";

/** What a call does at the usage limit: the owner's answer, else the mode (S7). */
export type LimitChoice = "ask" | "gemini" | "wait";

export interface ParkInfo {
  until: Date;
  reason: string;
  source: ClaudeUsageLimitError["resetSource"];
  /** The choice that holds for this call now (`ask`: waiting for the owner's answer). */
  choice: LimitChoice;
  /** The caller could go on with Gemini (`hooks.fallback`). */
  canFallback: boolean;
}

/**
 * An agent call's slot that a call made by one of its tools may run on (see the top). The agent
 * call holds it (`hooks.slot`); the tool's call names it (`hooks.within`).
 */
export class GateSlot {
  /** The agent call holds its slot now. */
  held = false;
  /** A call runs on it now (one at a time; another one takes a slot of its own). */
  lent = false;
}

/**
 * A call's priority class at the gate (C-07). `interactive`: the owner is waiting on it live (a
 * chat turn). `light`: one short pass a light job is waiting on (a check's model pass, post
 * details, a comment suggestion, a skill draft). `heavy`: everything else — design loops and
 * generation; the default, so a caller that says nothing never jumps the queue.
 */
export type GatePriority = "interactive" | "light" | "heavy";

const PRIORITY_RANK: Record<GatePriority, number> = { interactive: 0, light: 1, heavy: 2 };

interface Waiter {
  priority: GatePriority;
  /** FIFO within a class; a call taking its slot back (`front`) gets a negative order. */
  order: number;
  resolve: () => void;
  reject: (e: unknown) => void;
}

export interface GateHooks {
  /** Priority class (see `GatePriority`); default `heavy`. */
  priority?: GatePriority;
  /** The call waits for a usage-limit reset (called once per park, again when the choice changes). */
  onPark?: (info: ParkInfo) => void | Promise<void>;
  /** The park is over and the call is being retried. */
  onResume?: () => void | Promise<void>;
  /** Waiting for a free slot (another call is running). */
  onQueued?: (position: number) => void;
  /**
   * The caller can go on with Gemini: when the choice is `gemini` the gate throws the
   * `ClaudeUsageLimitError` instead of parking.
   */
  fallback?: boolean;
  /** This call's own answer (a chat's consent card), before the worker-wide one. */
  choice?: () => "gemini" | "wait" | null;
  /** This (agent) call's slot, lent to the calls its tools make (`within`). */
  slot?: GateSlot;
  /** Run on this agent call's slot while it holds it (the call is made by one of its tools). */
  within?: GateSlot;
}

export interface ClaudeGateOptions {
  runner: ClaudeRunner;
  concurrency?: number;
  /**
   * Slots on top of `concurrency` that `heavy` calls never take (default 0); `interactive` and
   * `light` calls may use any free slot. Heavy calls hold at most `concurrency` slots.
   */
  reservedSlots?: number;
  /** Retries for transient errors (default 3) and their base delay (default 20 s, doubled each time). */
  transientRetries?: number;
  transientDelayMs?: number;
  /** Extra wait after the announced reset time (default 60 s). */
  resetSlackMs?: number;
  /** Longest single sleep, so a sleeping Mac re-checks the clock (default 60 s). */
  maxSleepChunkMs?: number;
  /** The owner's choice at the limit (S7); default `wait`. */
  limitChoice?: () => LimitChoice;
  logger?: Logger;
  now?: () => number;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
}

export interface GateStatus {
  running: number;
  queued: number;
  parkedUntil: Date | null;
  parkReason: string | null;
  /** Calls waiting for the limit to reset (or for the owner's answer). */
  parked: number;
}

export class ClaudeGate {
  private readonly concurrency: number;
  private readonly reserved: number;
  private running = 0;
  private runningHeavy = 0;
  private order = 0;
  /** Sorted: priority class, then FIFO. */
  private readonly waiters: Waiter[] = [];
  private parkedUntil = 0;
  private parkReason: string | null = null;
  private parkSource: ParkInfo["source"] = "fallback";
  private parkedCalls = 0;
  private wakers = new Set<() => void>();
  private readonly statusListeners = new Set<(status: GateStatus) => void>();
  private readonly logger: Logger;
  private readonly now: () => number;
  private readonly sleep: (ms: number, signal?: AbortSignal) => Promise<void>;
  /** Calls made through the gate (attempts that reached the CLI). */
  callCount = 0;

  constructor(private readonly options: ClaudeGateOptions) {
    this.concurrency = Math.max(1, options.concurrency ?? 1);
    this.reserved = Math.max(0, options.reservedSlots ?? 0);
    this.logger = options.logger ?? silentLogger;
    this.now = options.now ?? Date.now;
    this.sleep = options.sleep ?? abortableSleep;
  }

  status(): GateStatus {
    const parked = this.parkedUntil > this.now();
    return {
      running: this.running,
      queued: this.waiters.length,
      parkedUntil: parked ? new Date(this.parkedUntil) : null,
      parkReason: parked ? this.parkReason : null,
      parked: this.parkedCalls,
    };
  }

  /** Park state changes (a call parks or resumes, a park starts). */
  onStatus(fn: (status: GateStatus) => void): () => void {
    this.statusListeners.add(fn);
    return () => {
      this.statusListeners.delete(fn);
    };
  }

  /** Park every call until `until` (e.g. a limit seen by the self-test). */
  park(until: Date, reason: string, source: ParkInfo["source"] = "fallback"): void {
    if (until.getTime() <= this.parkedUntil) return;
    this.parkedUntil = until.getTime();
    this.parkReason = reason;
    this.parkSource = source;
    this.logger.warn(`claude: parked until ${until.toISOString()} (${reason})`);
    this.emitStatus();
  }

  /** The owner's choice changed: parked calls look at it again now. */
  wake(): void {
    const wakers = [...this.wakers];
    this.wakers.clear();
    for (const fn of wakers) fn();
  }

  /** The choice that holds for a call now. */
  private choiceFor(hooks: GateHooks): LimitChoice {
    return hooks.choice?.() ?? this.options.limitChoice?.() ?? "wait";
  }

  private limitError(): ClaudeUsageLimitError {
    return new ClaudeUsageLimitError(
      this.parkReason ?? "usage limit",
      new Date(this.parkedUntil),
      this.parkSource,
    );
  }

  async call(options: ClaudeCallOptions, hooks: GateHooks = {}): Promise<ClaudeCallResult> {
    const signal = options.signal;
    let transientFailures = 0;
    for (;;) {
      await this.waitWhileParked(signal, hooks);
      const host = hooks.within;
      // A tool's call while its agent waits for the answer: on the agent's slot.
      const borrowed = !!host && host.held && !host.lent;
      const priority = hooks.priority ?? "heavy";
      if (borrowed) host.lent = true;
      else await this.acquire(signal, priority, hooks.onQueued);
      const slot = { held: false };
      // This call's slot, seen by its tools' calls too (`hooks.slot`).
      const hold = (held: boolean) => {
        slot.held = held;
        if (hooks.slot && !borrowed) hooks.slot.held = held;
      };
      hold(!borrowed);
      const callDone = new AbortController();
      let reacquiring: Promise<void> | undefined;
      // A chat turn waiting on the owner / other jobs frees its slot meanwhile (U6).
      const unsubscribe = borrowed
        ? undefined
        : options.waits?.on({
            start: () => {
              if (!slot.held) return;
              hold(false);
              this.release(priority);
            },
            end: () => {
              if (slot.held || signal?.aborted || callDone.signal.aborted) return;
              reacquiring ??= (async () => {
                const endSignal = signal
                  ? AbortSignal.any([signal, callDone.signal])
                  : callDone.signal;
                try {
                  // It had the slot before: it goes first, so the model is not kept waiting behind a
                  // queue of generation calls (only behind the ones running now).
                  await this.acquire(endSignal, priority, undefined, true);
                  if (callDone.signal.aborted || signal?.aborted) {
                    this.release(priority);
                    return;
                  }
                  hold(true);
                } catch (err) {
                  if (callDone.signal.aborted && !signal?.aborted) return;
                  throw err;
                } finally {
                  reacquiring = undefined;
                }
              })();
              return reacquiring;
            },
          });
      let result: ClaudeCallResult;
      try {
        // The park may have started while this call waited for its slot.
        if (this.parkedUntil > this.now()) continue;
        this.callCount++;
        result = await this.options.runner(options);
      } catch (error) {
        if (signal?.aborted) throw signal.reason ?? error;
        if (error instanceof ClaudeUsageLimitError) {
          this.park(error.resetsAt, error.message, error.resetSource);
          // An agent turn that already wrote or called tools is not repeated blindly.
          if (error.details?.partial) throw error;
          continue;
        }
        if (error instanceof ClaudeError && error.code === "transient" && !error.details?.partial) {
          transientFailures++;
          if (transientFailures > (this.options.transientRetries ?? 3)) throw error;
          const delay = (this.options.transientDelayMs ?? 20_000) * 2 ** (transientFailures - 1);
          this.logger.warn(`claude: ${error.message}; retrying in ${Math.round(delay / 1000)} s`);
          await this.sleep(delay, signal);
          continue;
        }
        throw error;
      } finally {
        callDone.abort();
        unsubscribe?.();
        if (borrowed && host) host.lent = false;
        else if (slot.held) {
          hold(false);
          this.release(priority);
        }
      }
      const u = result.usage;
      const five = result.rateLimit?.unifiedWindows?.five_hour?.utilization;
      this.logger.info(
        `claude ${options.label}: ${Math.round(u.wallMs / 1000)} s, in ${u.inputTokens}+${u.cacheReadTokens}r+${u.cacheWriteTokens}w, out ${u.outputTokens} tokens, ~$${u.costUsd.toFixed(3)} list${five !== undefined ? `, 5h window ${Math.round(five * 100)}%` : ""}`,
      );
      return result;
    }
  }

  private async waitWhileParked(signal: AbortSignal | undefined, hooks: GateHooks): Promise<void> {
    if (this.parkedUntil <= this.now()) return;
    const canFallback = hooks.fallback === true;
    let choice = this.choiceFor(hooks);
    // "Gemini'ye geç" (or the owner's answer): the caller goes on with Gemini at once.
    if (choice === "gemini" && canFallback) throw this.limitError();
    const info = (): ParkInfo => ({
      until: new Date(this.parkedUntil),
      reason: this.parkReason ?? "usage limit",
      source: this.parkSource,
      choice,
      canFallback,
    });
    this.parkedCalls++;
    this.emitStatus();
    try {
      await hooks.onPark?.(info());
      const slack = this.options.resetSlackMs ?? 60_000;
      const chunk = this.options.maxSleepChunkMs ?? 60_000;
      for (;;) {
        signal?.throwIfAborted();
        const remaining = this.parkedUntil + slack - this.now();
        if (remaining <= 0) break;
        await this.sleepOrWake(Math.min(remaining, chunk), signal);
        const next = this.choiceFor(hooks);
        if (next === "gemini" && canFallback) throw this.limitError();
        if (next !== choice) {
          choice = next;
          await hooks.onPark?.(info());
        }
      }
    } finally {
      this.parkedCalls = Math.max(0, this.parkedCalls - 1);
      this.emitStatus();
    }
    await hooks.onResume?.();
  }

  /** Sleep `ms`, or less when `wake()` is called. */
  private async sleepOrWake(ms: number, signal: AbortSignal | undefined): Promise<void> {
    const wake = new AbortController();
    const onWake = () => wake.abort();
    this.wakers.add(onWake);
    const onAbort = () => wake.abort(signal?.reason);
    signal?.addEventListener("abort", onAbort, { once: true });
    try {
      await this.sleep(ms, wake.signal);
    } catch (error) {
      if (signal?.aborted) throw signal.reason ?? error;
      // woken: look at the choice again
    } finally {
      this.wakers.delete(onWake);
      signal?.removeEventListener("abort", onAbort);
    }
  }

  private emitStatus(): void {
    if (this.statusListeners.size === 0) return;
    const status = this.status();
    for (const fn of this.statusListeners) {
      try {
        fn(status);
      } catch {
        // a listener's problem never breaks a call
      }
    }
  }

  /** A call of this class may start now (a free slot it is allowed to use). */
  private canStart(priority: GatePriority): boolean {
    if (this.running >= this.concurrency + this.reserved) return false;
    return priority !== "heavy" || this.runningHeavy < this.concurrency;
  }

  private take(priority: GatePriority): void {
    this.running++;
    if (priority === "heavy") this.runningHeavy++;
  }

  private acquire(
    signal: AbortSignal | undefined,
    priority: GatePriority,
    onQueued?: (position: number) => void,
    front = false,
  ): Promise<void> {
    signal?.throwIfAborted();
    // No waiter can start (`pump` runs after every release), so a free slot this call may use is
    // not taken from anyone ahead of it.
    if (this.canStart(priority)) {
      this.take(priority);
      return Promise.resolve();
    }
    return new Promise<void>((resolve, reject) => {
      const waiter: Waiter = {
        priority,
        order: front ? -++this.order : ++this.order,
        resolve: () => {
          signal?.removeEventListener("abort", onAbort);
          resolve();
        },
        reject,
      };
      const onAbort = () => {
        const index = this.waiters.indexOf(waiter);
        if (index !== -1) this.waiters.splice(index, 1);
        reject(signal?.reason);
      };
      signal?.addEventListener("abort", onAbort, { once: true });
      const rank = PRIORITY_RANK[priority];
      let at = this.waiters.findIndex(
        (w) =>
          PRIORITY_RANK[w.priority] > rank ||
          (PRIORITY_RANK[w.priority] === rank && w.order > waiter.order),
      );
      if (at === -1) at = this.waiters.length;
      this.waiters.splice(at, 0, waiter);
      onQueued?.(at + 1);
    });
  }

  private release(priority: GatePriority): void {
    this.running = Math.max(0, this.running - 1);
    if (priority === "heavy") this.runningHeavy = Math.max(0, this.runningHeavy - 1);
    this.pump();
  }

  /** Hand free slots to the waiters, best class first, FIFO within a class. */
  private pump(): void {
    for (let i = 0; i < this.waiters.length; ) {
      const waiter = this.waiters[i] as Waiter;
      if (!this.canStart(waiter.priority)) {
        i++;
        continue;
      }
      this.waiters.splice(i, 1);
      this.take(waiter.priority);
      waiter.resolve();
    }
  }
}

export function abortableSleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason);
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal?.reason);
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}
