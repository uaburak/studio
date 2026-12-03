/*
 * The wake / start / stop rules of the on-demand cloud worker container, kept apart from the
 * Durable Object (index.ts) so they are plain code and tested without the Workers runtime.
 *
 * Life of a container:
 * 1. The API's Hub sees a queued job that no connected worker can take and the cloud worker could
 *    (apps/api/src/hub/cloud-wake.ts) and calls `POST /wake` through a service binding.
 * 2. `wake()` starts the container (Linux image of apps/worker, `STUDIO_WORKER_PROFILE=cloud`)
 *    with the worker's settings as environment variables. The worker connects to the Hub, takes
 *    the job(s), and after `STUDIO_IDLE_EXIT_S` without work exits by itself: the container stops
 *    and billing stops with it.
 * 3. Backstops: a session lasts at most `maxSessionMs` from its start, however many wakes come
 *    (the inactivity timeout is set to what is left of it, never renewed past it; a wake after it
 *    stops the container in order with SIGTERM); at most `maxStartsPerHour` starts happen in an
 *    hour (more wait for the hour to pass) and `maxStartsPerDay` in a day (more are refused): a
 *    crash loop, a hung worker or a job the worker turns down after all cannot run up a bill.
 *    (Before 2026-12-04 every wake renewed the full timeout: a worker that never went idle and
 *    kept being woken could run without end.)
 *
 * A wake while the container runs is either a worker still starting (it will connect and take
 * the job) or one just exiting (it will not). For the second case the wake is remembered and
 * re-checked a few times with the Durable Object's alarm: once the old container is gone a new
 * one starts.
 */

/** The parts of `ctx.container` used here. */
export interface ContainerPort {
  readonly running: boolean;
  start(options: { env: Record<string, string>; enableInternet: boolean }): void;
  setInactivityTimeout(durationMs: number): Promise<void>;
  /** Send a signal to the container's main process (15 = SIGTERM: the worker exits in order). */
  signal(signo: number): void;
}

const SIGTERM = 15;

/** The parts of `ctx.storage` used here. */
export interface StoragePort {
  get<T>(key: string): Promise<T | undefined>;
  put<T>(key: string, value: T): Promise<void>;
  delete(key: string): Promise<boolean>;
  setAlarm(scheduledTime: number): Promise<void>;
}

export interface HostSettings {
  /** The container's environment (`containerEnv`). */
  env: Record<string, string>;
  /** Inactivity timeout: longest a container lives without a new wake (ms; max 6 h). */
  maxSessionMs: number;
  /** Most container starts in a rolling hour (past it the wake waits for the hour to pass)… */
  maxStartsPerHour: number;
  /** …and in a rolling day (past it wakes are refused until the day passes). */
  maxStartsPerDay: number;
  /** A wake that came while the container ran is re-checked this often (ms)… */
  recheckMs: number;
  /** …this many times. */
  maxRechecks: number;
}

export type WakeOutcome =
  | { action: "started"; startsLastHour: number }
  | { action: "running"; recheck: boolean }
  | { action: "session-over"; sessionMs: number }
  | { action: "throttled"; limit: "hour" | "day"; retryAfterMs: number; willRetry: boolean }
  | { action: "misconfigured"; missing: string[] };

export interface HostStatus {
  running: boolean;
  startsLastHour: number;
  startsLastDay: number;
  lastStartAt: number | null;
  lastWake: { at: number; reason: string } | null;
  pendingWake: boolean;
}

const STARTS_KEY = "starts";
const PENDING_KEY = "pendingWake";
const LAST_WAKE_KEY = "lastWake";
/** The start time of the session last stopped for running past `maxSessionMs`. */
const STOPPED_KEY = "stoppedSession";
const HOUR_MS = 60 * 60_000;
const DAY_MS = 24 * HOUR_MS;
/** Cloudflare's ceiling for `setInactivityTimeout` (6 h). */
export const MAX_INACTIVITY_MS = 6 * HOUR_MS;

interface PendingWake {
  since: number;
  rechecks: number;
}

/** Settings the container cannot work without. */
export const REQUIRED_CONTAINER_ENV = ["STUDIO_API_URL", "STUDIO_WORKER_TOKEN"] as const;

/** The Worker's bindings this file reads (vars and secrets; see wrangler.jsonc). */
export interface HostEnvVars {
  STUDIO_API_URL?: string;
  STUDIO_WORKER_TOKEN?: string;
  STUDIO_WORKER_ID?: string;
  STUDIO_IDLE_EXIT_S?: string;
  STUDIO_LOG_LEVEL?: string;
  STUDIO_CONCURRENCY?: string;
  ELEVENLABS_API_KEY?: string;
  GEMINI_API_KEY?: string;
  MAX_SESSION_MIN?: string;
  MAX_STARTS_PER_HOUR?: string;
  MAX_STARTS_PER_DAY?: string;
}

/** Passed to the container as they are, when set. */
const PASSED_THROUGH = [
  "STUDIO_API_URL",
  "STUDIO_WORKER_TOKEN",
  "STUDIO_WORKER_ID",
  "STUDIO_LOG_LEVEL",
  "STUDIO_CONCURRENCY",
  "ELEVENLABS_API_KEY",
  "GEMINI_API_KEY",
] as const satisfies readonly (keyof HostEnvVars)[];

/** Default idle exit of the worker in the container (5 minutes). */
export const DEFAULT_IDLE_EXIT_S = 300;

/** The container's environment from the Worker's vars and secrets (never an empty value). */
export function containerEnv(vars: HostEnvVars): Record<string, string> {
  const env: Record<string, string> = {
    STUDIO_WORKER_PROFILE: "cloud",
    STUDIO_WORKER_ID: "cloud-1",
    STUDIO_IDLE_EXIT_S: String(positiveInt(vars.STUDIO_IDLE_EXIT_S) ?? DEFAULT_IDLE_EXIT_S),
  };
  for (const key of PASSED_THROUGH) {
    const value = vars[key]?.trim();
    if (value) env[key] = value;
  }
  return env;
}

/** Host settings from the Worker's vars (defaults: 3 h session, 6 starts an hour, 48 a day). */
export function hostSettings(vars: HostEnvVars): HostSettings {
  const sessionMin = positiveInt(vars.MAX_SESSION_MIN) ?? 180;
  return {
    env: containerEnv(vars),
    maxSessionMs: Math.min(sessionMin * 60_000, MAX_INACTIVITY_MS),
    maxStartsPerHour: positiveInt(vars.MAX_STARTS_PER_HOUR) ?? 6,
    maxStartsPerDay: positiveInt(vars.MAX_STARTS_PER_DAY) ?? 48,
    recheckMs: 15_000,
    maxRechecks: 8,
  };
}

function positiveInt(raw: string | undefined): number | undefined {
  if (raw === undefined || raw.trim() === "") return undefined;
  const n = Number(raw);
  return Number.isInteger(n) && n > 0 ? n : undefined;
}

export class CloudWorkerHostCore {
  constructor(
    private readonly container: ContainerPort,
    private readonly storage: StoragePort,
    private readonly settings: HostSettings,
    private readonly now: () => number = Date.now,
  ) {}

  async wake(reason: string): Promise<WakeOutcome> {
    const now = this.now();
    await this.storage.put(LAST_WAKE_KEY, { at: now, reason: reason.slice(0, 64) });
    const missing = REQUIRED_CONTAINER_ENV.filter((key) => !this.settings.env[key]);
    if (missing.length > 0) return { action: "misconfigured", missing };
    if (this.container.running) {
      // Keep it alive for what is left of its session (never past `maxSessionMs` from its start)
      // and look again shortly, in case the worker inside was already exiting.
      const left = await this.sessionLeftMs(now);
      if (left <= 0) {
        // Over its session (a worker that never goes idle): stop it in order; the re-check
        // starts a fresh one once it is gone (the start limits apply).
        await this.stopOnce(now);
      } else {
        await this.container.setInactivityTimeout(left);
      }
      const pending = await this.storage.get<PendingWake>(PENDING_KEY);
      if (!pending) {
        await this.storage.put<PendingWake>(PENDING_KEY, { since: now, rechecks: 0 });
        await this.storage.setAlarm(now + this.settings.recheckMs);
      }
      return left <= 0
        ? { action: "session-over", sessionMs: this.settings.maxSessionMs - left }
        : { action: "running", recheck: true };
    }
    return this.start(now);
  }

  /**
   * After the Durable Object restarted (a deploy, back into memory) with its container running:
   * the inactivity timeout is lost, so set what is left of the session again.
   */
  async restore(): Promise<void> {
    if (!this.container.running) return;
    const now = this.now();
    const left = await this.sessionLeftMs(now);
    if (left > 0) await this.container.setInactivityTimeout(left);
    else await this.stopOnce(now);
  }

  /**
   * SIGTERM once per session: the worker hands its jobs back and exits; a second signal would
   * make it exit at once (main.ts), so a wake during that shutdown sends none.
   */
  private async stopOnce(now: number): Promise<void> {
    const started = (await this.recentStarts(now)).at(-1) ?? 0;
    if ((await this.storage.get<number>(STOPPED_KEY)) === started) return;
    await this.storage.put(STOPPED_KEY, started);
    this.container.signal(SIGTERM);
  }

  /** What is left of the running session (ms; ≤ 0: over). Unknown start: a whole session. */
  private async sessionLeftMs(now: number): Promise<number> {
    const started = (await this.recentStarts(now)).at(-1);
    if (started === undefined) return this.settings.maxSessionMs;
    return Math.min(this.settings.maxSessionMs, started + this.settings.maxSessionMs - now);
  }

  /** The Durable Object's alarm: re-check a wake that came while the container ran. */
  async alarm(): Promise<WakeOutcome | null> {
    const pending = await this.storage.get<PendingWake>(PENDING_KEY);
    if (!pending) return null;
    const now = this.now();
    if (!this.container.running) {
      await this.storage.delete(PENDING_KEY);
      return this.start(now);
    }
    if (pending.rechecks + 1 >= this.settings.maxRechecks) {
      // Still running after all the checks: that worker is alive and takes the job itself.
      await this.storage.delete(PENDING_KEY);
      return { action: "running", recheck: false };
    }
    await this.storage.put<PendingWake>(PENDING_KEY, {
      ...pending,
      rechecks: pending.rechecks + 1,
    });
    await this.storage.setAlarm(now + this.settings.recheckMs);
    return { action: "running", recheck: true };
  }

  async status(): Promise<HostStatus> {
    const now = this.now();
    const starts = await this.recentStarts(now);
    return {
      running: this.container.running,
      startsLastHour: starts.filter((t) => now - t < HOUR_MS).length,
      startsLastDay: starts.length,
      lastStartAt: starts.at(-1) ?? null,
      lastWake: (await this.storage.get<{ at: number; reason: string }>(LAST_WAKE_KEY)) ?? null,
      pendingWake: (await this.storage.get<PendingWake>(PENDING_KEY)) !== undefined,
    };
  }

  private async recentStarts(now: number): Promise<number[]> {
    const all = (await this.storage.get<number[]>(STARTS_KEY)) ?? [];
    return all.filter((t) => now - t < DAY_MS);
  }

  private async start(now: number): Promise<WakeOutcome> {
    const day = await this.recentStarts(now);
    if (day.length >= this.settings.maxStartsPerDay) {
      // Something is wrong (a crash loop?): no more starts today, and no retry planned.
      await this.storage.delete(PENDING_KEY);
      const oldest = day[0] ?? now;
      return {
        action: "throttled",
        limit: "day",
        retryAfterMs: Math.max(0, oldest + DAY_MS - now),
        willRetry: false,
      };
    }
    const hour = day.filter((t) => now - t < HOUR_MS);
    if (hour.length >= this.settings.maxStartsPerHour) {
      // Start once the oldest start of the hour is an hour old (the alarm runs `alarm()`).
      const retryAfterMs = Math.max(1_000, (hour[0] ?? now) + HOUR_MS - now);
      await this.storage.put<PendingWake>(PENDING_KEY, { since: now, rechecks: 0 });
      await this.storage.setAlarm(now + retryAfterMs);
      return { action: "throttled", limit: "hour", retryAfterMs, willRetry: true };
    }
    this.container.start({ env: this.settings.env, enableInternet: true });
    await this.container.setInactivityTimeout(this.settings.maxSessionMs);
    const next = [...day, now];
    await this.storage.put(STARTS_KEY, next);
    await this.storage.delete(PENDING_KEY);
    return { action: "started", startsLastHour: hour.length + 1 };
  }
}
