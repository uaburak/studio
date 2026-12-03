/**
 * Background schedule loop (`PLAN.md` §4 & §8, P3).
 *
 * - Cloud mode (a cloud publisher is configured in Ayarlar → Yayın, or in the worker's
 *   environment): every pending schedule is pushed to the cloud publisher as an order
 *   (media uploaded, token sealed there) so it publishes while the Mac is off; moved
 *   schedules are pushed again, cancelled ones are cancelled there, and order status
 *   (`publishing` / `published` with permalink / `failed` with reason) is pulled back
 *   into the local schedules and publish logs. Each round is reported to the API.
 * - Local mode: due schedules (`scheduledAt <= now`) are published by this worker
 *   with `@studio/publishers`; the Mac must be on at that time. Schedules already handed
 *   to the cloud publisher are never published here, and one whose time passed more than
 *   the maximum lateness ago is marked missed instead (the API's claim decides).
 * - Both modes: a local publish whose worker stopped mid-way (claim not refreshed for a
 *   while) is resumed from its saved state, which reconciles before publishing anything.
 * - Unknown publishing path (the cloud publisher is set but its token is unreadable):
 *   nothing is published; the round reports the error.
 * - The cloud API publishes itself (`apiPublishes` in the config, cloud mode with direct
 *   publishing): the loop does nothing but read the config again now and then.
 *
 * Timing (the API is billed per request once it runs on Cloudflare, so the loop sleeps until
 * there is something to do instead of polling every few seconds):
 * - a round runs when the next schedule comes due (local mode: the API's `nextAt`; cloud mode:
 *   the earliest pending schedule), at most `maxIntervalMs` (5 min) apart as a safety net, at
 *   least `intervalMs` (30 s) apart while there is follow-up work (a due item still pending, a
 *   cloud order whose outcome is awaited, a failed push or pull to retry);
 * - at once when the hub says so (`hub.notify`: `schedules` when a schedule is created, moved,
 *   cancelled or published now; `publishing` when the publishing settings changed or the app
 *   asked for a sync), which also makes the config be read again;
 * - the config is otherwise read again at most every `configMaxAgeMs` (5 min);
 * - a cloud round reports to the API only when its result changed, or every `reportEveryMs`
 *   (9 min) so the status stays fresh; stale local claims are looked for every 5 min.
 * Publishing on time does not depend on the poll: a due schedule wakes the loop itself, and the
 * lateness limit is the API's claim (unchanged).
 */
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { bindCloudUrl, cloudState, pushKey, resolveCloudPublisherConfig } from "./cloud-state.ts";
import {
  cancelCloudOrders,
  publishScheduleLocally,
  pushScheduleToCloudPublisher,
  reportDelivery,
  ScheduleNotPublished,
  type SchedulePublishDeps,
  syncCloudPublisherOutcomes,
} from "./handler.ts";

interface PersistedCloudSyncState {
  pushedVersions: Record<string, string>;
  reportedStates: Record<string, string>;
  updatedSince?: string;
  /** The cloud publisher the rest is about (absent from older state files). */
  cloudUrl?: string;
}

export interface SchedulePollerOptions {
  /** Longest sleep between rounds when nothing is due or awaited (default 5 min). */
  maxIntervalMs?: number;
  /** The publishing config is read again at least this often (default 5 min). */
  configMaxAgeMs?: number;
  /** After a cloud order came due, its outcome is followed at the short interval this long (10 min). */
  followUpMs?: number;
  /** Delay of the first round after `start` (default 5 s). */
  firstRoundDelayMs?: number;
  /** A cloud round whose result did not change is still reported this often (default 9 min). */
  reportEveryMs?: number;
  /** Stale local publishes are looked for at least this often (default 5 min). */
  staleEveryMs?: number;
}

export const POLLER_DEFAULTS = {
  maxIntervalMs: 5 * 60_000,
  configMaxAgeMs: 5 * 60_000,
  followUpMs: 10 * 60_000,
  firstRoundDelayMs: 5_000,
  reportEveryMs: 9 * 60_000,
  staleEveryMs: 5 * 60_000,
} as const;

/** A hub nudge is acted on this soon (several nudges in a row make one round). */
const NOTIFY_DELAY_MS = 250;
/** Never sleep less than this between rounds (a clock skew must not make a busy loop). */
const MIN_SLEEP_MS = 1_000;
/** A cloud order is looked at this long after its time (the cloud publisher publishes at it). */
const CLOUD_OUTCOME_GRACE_MS = 5_000;

export class SchedulePoller {
  private timer: ReturnType<typeof setTimeout> | undefined;
  private controller: AbortController | undefined;
  private ticking: Promise<void> | undefined;
  private loaded = false;
  private updatedSince: string | undefined;
  /** The cloud publisher `updatedSince` belongs to. */
  private cloudUrl: string | undefined;
  private readonly stateFile: string;
  private started = false;
  /** Shortest sleep while there is follow-up work (`start(intervalMs)`, default 30 s). */
  private intervalMs = 30_000;
  /** Sleep before the next round, decided by the last round. */
  private nextDelayMs: number | undefined;
  /** A nudge came while a round ran: run another one right after it. */
  private rerun = false;
  /** Until then a cloud order that came due is followed at the short interval. */
  private followUntil = 0;
  private lastReport: { key: string; at: number } | null = null;
  private lastStaleCheck = Number.NEGATIVE_INFINITY;
  private readonly o: Required<SchedulePollerOptions>;

  constructor(
    private readonly deps: SchedulePublishDeps,
    options: SchedulePollerOptions = {},
  ) {
    this.stateFile = path.join(deps.stateDir, "schedule-sync.json");
    this.o = { ...POLLER_DEFAULTS, ...options };
  }

  private now(): number {
    return this.deps.now ? this.deps.now().getTime() : Date.now();
  }

  private get pushedVersions(): Map<string, string> {
    return cloudState(this.deps).pushed;
  }

  private get reportedStates(): Map<string, string> {
    return cloudState(this.deps).reported;
  }

  start(intervalMs: number): void {
    if (this.started || intervalMs <= 0) return;
    this.started = true;
    this.intervalMs = intervalMs;
    this.controller = new AbortController();
    this.schedule(this.o.firstRoundDelayMs);
  }

  async stop(): Promise<void> {
    this.started = false;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }
    this.controller?.abort();
    if (this.ticking) {
      await this.ticking.catch(() => undefined);
    }
  }

  /**
   * The hub's `hub.notify` (contract WORKER_NOTIFY_TOPICS): `publishing` reads the config again,
   * both run a round now. Unknown topics are ignored.
   */
  notify(topics: readonly string[]): void {
    const publishing = topics.includes("publishing");
    if (publishing) {
      const state = cloudState(this.deps);
      if (state.config) state.config = { ...state.config, at: Number.NEGATIVE_INFINITY };
    }
    if (publishing || topics.includes("schedules")) this.wake();
  }

  /** The sleep the last round chose before the next one (ms). For tests and logs. */
  get nextRoundInMs(): number | undefined {
    return this.nextDelayMs;
  }

  private wake(): void {
    if (!this.started) return;
    if (this.ticking) {
      this.rerun = true;
      return;
    }
    this.schedule(NOTIFY_DELAY_MS);
  }

  private schedule(delayMs: number): void {
    if (!this.started) return;
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => void this.runScheduled(), Math.max(0, delayMs));
    this.timer.unref?.();
  }

  private async runScheduled(): Promise<void> {
    this.timer = undefined;
    try {
      await this.tick();
    } catch (err) {
      this.deps.logger.warn(`schedule poller round failed: ${(err as Error).message}`);
      this.nextDelayMs = this.intervalMs;
    }
    if (!this.started) return;
    if (this.rerun) {
      this.rerun = false;
      this.schedule(NOTIFY_DELAY_MS);
      return;
    }
    this.schedule(this.nextDelayMs ?? this.intervalMs);
  }

  /** Sleep until `at` (ms), within the poller's bounds; `null`: nothing known, the safety net. */
  private sleepUntil(at: number | null): number {
    if (at === null) return this.o.maxIntervalMs;
    return Math.min(this.o.maxIntervalMs, Math.max(MIN_SLEEP_MS, at - this.now()));
  }

  /** Run one sync/publish cycle immediately (also callable directly in tests). */
  async tick(): Promise<void> {
    if (this.ticking) return this.ticking;
    const run = this.runTick();
    this.ticking = run;
    try {
      await run;
    } finally {
      if (this.ticking === run) this.ticking = undefined;
    }
  }

  private async loadState(): Promise<void> {
    if (this.loaded) return;
    this.loaded = true;
    try {
      const raw = JSON.parse(await readFile(this.stateFile, "utf8")) as PersistedCloudSyncState;
      const fileUrl = typeof raw.cloudUrl === "string" ? raw.cloudUrl : undefined;
      const current = cloudState(this.deps).url;
      // Saved for another cloud publisher than the one already in use: nothing in it applies.
      if (fileUrl && current !== null && current !== fileUrl) return;
      for (const [k, v] of Object.entries(raw.pushedVersions ?? {})) {
        if (!this.pushedVersions.has(k)) this.pushedVersions.set(k, v);
      }
      for (const [k, v] of Object.entries(raw.reportedStates ?? {})) {
        if (!this.reportedStates.has(k)) this.reportedStates.set(k, v);
      }
      if (typeof raw.updatedSince === "string") {
        this.updatedSince = raw.updatedSince;
      }
      if (fileUrl) {
        this.cloudUrl = fileUrl;
        if (current === null) bindCloudUrl(this.deps, fileUrl);
      }
    } catch {
      // Fresh state
    }
  }

  private async saveState(): Promise<void> {
    try {
      await mkdir(path.dirname(this.stateFile), { recursive: true });
      const data: PersistedCloudSyncState = {
        pushedVersions: Object.fromEntries(this.pushedVersions),
        reportedStates: Object.fromEntries(this.reportedStates),
        ...(this.updatedSince ? { updatedSince: this.updatedSince } : {}),
        ...(this.cloudUrl ? { cloudUrl: this.cloudUrl } : {}),
      };
      await writeFile(this.stateFile, JSON.stringify(data, null, 2));
    } catch {
      // Non-fatal persistence failure
    }
  }

  /**
   * The round's result to the API (the status screens and health show the last sync): when it
   * changed, or every `reportEveryMs` so "son eşitleme" stays recent. An unchanged quiet round
   * sends nothing.
   */
  private async report(ok: boolean, error: string | null, signal: AbortSignal): Promise<void> {
    const key = `${ok}:${error ?? ""}`;
    const now = this.now();
    if (this.lastReport?.key === key && now - this.lastReport.at < this.o.reportEveryMs) return;
    try {
      await this.deps.api.client.workerPublishing.report({ ok, error }, { signal });
      this.lastReport = { key, at: now };
    } catch {
      // Older API: nothing to report to.
    }
  }

  private async runTick(): Promise<void> {
    await this.loadState();
    const signal = this.controller?.signal ?? new AbortController().signal;
    if (signal.aborted) return;
    // Until this round says otherwise: try again after the short interval.
    this.nextDelayMs = this.intervalMs;

    const { cloud, unavailable, maxLatenessMs, apiPublishes } = await resolveCloudPublisherConfig(
      this.deps,
      { signal, maxAgeMs: this.o.configMaxAgeMs },
    );
    if (apiPublishes) {
      // The cloud API publishes every schedule itself: nothing to publish, push, pull or
      // cancel here. Only the config is read again (safety-net interval, or a `publishing` nudge).
      this.nextDelayMs = this.o.maxIntervalMs;
      return;
    }
    const lockSet = this.deps.inFlightSchedules;
    if (unavailable) {
      await this.report(false, unavailable, signal);
      return;
    }

    const resumed = await this.resumeStaleLocalPublishes(signal);
    if (signal.aborted) return;

    if (cloud) {
      // Another cloud publisher (its address changed in Ayarlar → Yayın): what was pushed to and
      // read from the old one says nothing about the new one.
      bindCloudUrl(this.deps, cloud.url);
      if (this.cloudUrl !== undefined && this.cloudUrl !== cloud.url) this.updatedSince = undefined;
      const urlChanged = this.cloudUrl !== cloud.url;
      this.cloudUrl = cloud.url;
      const before = JSON.stringify([...this.pushedVersions, ...this.reportedStates]);
      const errors: string[] = [];

      // 1. Pull order status back first: an order that failed or started there while the Mac
      //    did not know is written to the schedule before anything is pushed over it.
      let syncError: string | null = null;
      try {
        const synced = await syncCloudPublisherOutcomes({
          cloud,
          deps: this.deps,
          updatedSince: this.updatedSince,
          reportedStates: this.reportedStates,
          signal,
        });
        if (synced.synced > 0 || synced.latestUpdatedAt !== this.updatedSince) {
          this.updatedSince = synced.latestUpdatedAt;
        }
        if (synced.failedWrites > 0) {
          syncError = `${synced.failedWrites} bulut yayın sonucu Studio'ya yazılamadı; bir sonraki turda yeniden denenecek.`;
        }
      } catch (err) {
        syncError = (err as Error).message;
      }

      // 2. Push new and moved pending schedules.
      const pending = await this.deps.api.client.workerSchedules.due({ limit: 100 }, { signal });
      const roundAt = this.now();
      for (const sched of pending.items) {
        if (signal.aborted) return;
        if (lockSet?.has(sched.id)) continue;
        // `delivery = cloud` without `cloudSyncedAt`: the API says the cloud copy is stale
        // (the account was reconnected, so the order holds the old token): push it again.
        const stale = sched.delivery === "cloud" && !sched.cloudSyncedAt;
        if (this.pushedVersions.get(sched.id) === pushKey(sched) && !stale) {
          // Already there; make sure the calendar knows (e.g. after an app update).
          if (sched.delivery !== "cloud") {
            await reportDelivery(
              this.deps,
              sched.id,
              { delivery: "cloud", cloudSyncedAt: new Date().toISOString(), error: null },
              signal,
            );
          }
          continue;
        }
        lockSet?.add(sched.id);
        try {
          await pushScheduleToCloudPublisher({
            scheduleId: sched.id,
            cloud,
            deps: this.deps,
            signal,
          });
        } catch (err) {
          const message = (err as Error).message;
          if (err instanceof ScheduleNotPublished) {
            // Not a sync problem: it was too late to hand over (marked missed).
            this.deps.logger.warn(`schedule ${sched.id} not handed over: ${message}`);
            continue;
          }
          errors.push(message);
          this.deps.logger.warn(
            `could not push schedule ${sched.id} to cloud publisher: ${message}`,
          );
        } finally {
          lockSet?.delete(sched.id);
        }
      }

      // 3. Cancel orders whose schedules were cancelled here.
      try {
        await cancelCloudOrders({ cloud, deps: this.deps, signal });
      } catch (err) {
        errors.push((err as Error).message);
      }

      if (syncError) errors.unshift(syncError);
      await this.report(errors.length === 0, errors[0] ?? null, signal);

      // Next round: a pending order whose time came (not yet missed) is being published by the
      // cloud publisher; follow its outcome for a while at the short interval. Otherwise sleep
      // until the next order's time (plus a moment), at most the safety-net interval.
      let nextAt: number | null = null;
      for (const sched of pending.items) {
        const at = Date.parse(sched.scheduledAt);
        if (at <= roundAt) {
          if (roundAt - at <= maxLatenessMs) this.followUntil = roundAt + this.o.followUpMs;
        } else if (nextAt === null || at < nextAt) {
          nextAt = at;
        }
      }
      const retry = errors.length > 0 || pending.items.length >= 100 || resumed > 0;
      this.nextDelayMs =
        retry || roundAt < this.followUntil
          ? this.intervalMs
          : this.sleepUntil(nextAt === null ? null : nextAt + CLOUD_OUTCOME_GRACE_MS);
      if (
        urlChanged ||
        before !== JSON.stringify([...this.pushedVersions, ...this.reportedStates]) ||
        this.updatedSince
      ) {
        await this.saveState();
      }
      return;
    }

    // Local mode: publish schedules whose time has come (not the ones the cloud holds).
    const nowIso = (this.deps.now ?? (() => new Date()))().toISOString();
    const due = await this.deps.api.client.workerSchedules.due(
      { before: nowIso, mode: "local", limit: 50 },
      { signal },
    );

    for (const sched of due.items) {
      if (signal.aborted) return;
      if (Date.parse(sched.scheduledAt) > Date.parse(nowIso)) continue;
      await this.publishLocally(sched.id, signal);
    }

    // Next round: when the next schedule comes due (the API says; an older API does not, then
    // the short interval as before). A full page may hide more due ones: look again soon.
    if (due.items.length >= 50 || resumed > 0 || due.nextAt === undefined) {
      this.nextDelayMs = this.intervalMs;
    } else {
      this.nextDelayMs = this.sleepUntil(due.nextAt === null ? null : Date.parse(due.nextAt));
    }
  }

  /**
   * Local `publishing` claims whose worker stopped (crash, restart): resume them. Looked for on
   * the first round and then every `staleEveryMs` (a claim goes stale only after minutes).
   * Returns how many were found.
   */
  private async resumeStaleLocalPublishes(signal: AbortSignal): Promise<number> {
    const now = this.now();
    if (now - this.lastStaleCheck < this.o.staleEveryMs) return 0;
    let stale: { items: { id: string }[] };
    try {
      stale = await this.deps.api.client.workerSchedules.stale({ limit: 20 }, { signal });
    } catch {
      return 0; // older API or not reachable: the next round tries again
    }
    this.lastStaleCheck = now;
    for (const sched of stale.items) {
      if (signal.aborted) return stale.items.length;
      await this.publishLocally(sched.id, signal);
    }
    return stale.items.length;
  }

  private async publishLocally(scheduleId: string, signal: AbortSignal): Promise<void> {
    const lockSet = this.deps.inFlightSchedules;
    if (lockSet?.has(scheduleId)) return;
    lockSet?.add(scheduleId);
    try {
      const result = await publishScheduleLocally({
        scheduleId,
        attempt: 1,
        deps: this.deps,
        signal,
      });
      if (result.status === "skipped" && result.reason === "missed") {
        this.deps.logger.warn(`schedule ${scheduleId} missed: ${result.message}`);
      }
    } catch (err) {
      this.deps.logger.warn(
        `local publish of schedule ${scheduleId} failed: ${(err as Error).message}`,
      );
    } finally {
      lockSet?.delete(scheduleId);
    }
  }
}
