import { homedir, hostname } from "node:os";
import path from "node:path";
import { DEFAULT_LIGHT_CONCURRENCY } from "@studio/contract";
import { z } from "zod";

/** Worker configuration, read from environment variables (see .env.example). */
const ConfigSchema = z.object({
  /**
   * The hub's WebSocket (`ws://` locally, `wss://` for a remote API). Unset: derived from
   * STUDIO_API_URL (`https://x` → `wss://x/api/hub`), else the local API.
   */
  STUDIO_HUB_URL: z.url({ protocol: /^wss?$/ }).optional(),
  /** The API's base address (`http://127.0.0.1:8787` locally, `https://…` in the cloud). */
  STUDIO_API_URL: z.url({ protocol: /^https?$/ }).optional(),
  /**
   * The worker's token: the shared WORKER_TOKEN of the local API, or a worker's own `swt_…`
   * token (cloud mode, `POST /api/workers/tokens`). Sent as `Authorization: Bearer` to the hub
   * socket and every HTTP call.
   */
  STUDIO_WORKER_TOKEN: z.string().min(1).optional(),
  /**
   * `mac` (default): the owner's Mac, everything as before. `cloud`: a Linux container without
   * the Mac's tools (no Claude Code / Gemini CLI / Codex / Antigravity, no Wecra canvas, no Apple
   * Vision, no `say`, no `sandbox-exec`); AI only through API keys.
   */
  STUDIO_WORKER_PROFILE: z.enum(["mac", "cloud"]).default("mac"),
  /** `hello.preference` (default: 10 for `mac`, 0 for `cloud`): the highest gets jobs first. */
  STUDIO_WORKER_PREFERENCE: z.coerce.number().int().min(-1000).max(1000).optional(),
  STUDIO_WORKER_ID: z.string().min(1).max(128).optional(),
  // Default 3: a chat turn holds one slot while the post/reel jobs it starts run in the others.
  STUDIO_CONCURRENCY: z.coerce.number().int().min(1).max(16).default(3),
  // Slots reserved for light jobs (checks, syncs, publishing, chat turns; contract job.ts
  // `JOB_TYPE_LANES`) on top of STUDIO_CONCURRENCY, which then counts heavy jobs only. 0: no lanes.
  STUDIO_LIGHT_CONCURRENCY: z.coerce
    .number()
    .int()
    .min(0)
    .max(16)
    .default(DEFAULT_LIGHT_CONCURRENCY),
  STUDIO_HEARTBEAT_INTERVAL_S: z.coerce.number().positive().default(15),
  /**
   * Longest a job may run, in minutes (C-16; runner.ts `DEFAULT_JOB_MAX_RUNTIME_MS`, 120). The
   * time Claude is parked at a usage limit and the time the Mac sleeps do not count. 0: no limit.
   */
  STUDIO_JOB_MAX_RUNTIME_MIN: z.coerce.number().min(0).optional(),
  /** Per-type maximum in minutes: `chat.turn=90,instagram.import_history=480` (0: no limit). */
  STUDIO_JOB_MAX_RUNTIME: z
    .string()
    .regex(/^\s*[a-z_.]+\s*=\s*\d+(\.\d+)?\s*(,\s*[a-z_.]+\s*=\s*\d+(\.\d+)?\s*)*$/, {
      message: "use type=minutes pairs, e.g. chat.turn=90,instagram.import_history=480",
    })
    .optional(),
  STUDIO_SHUTDOWN_TIMEOUT_S: z.coerce.number().positive().default(10),
  STUDIO_STATE_DIR: z.string().min(1).optional(),
  STUDIO_RECONNECT_BASE_MS: z.coerce.number().int().positive().default(500),
  STUDIO_RECONNECT_MAX_MS: z.coerce.number().int().positive().default(30_000),
  STUDIO_RECONNECT_JITTER: z.coerce.number().min(0).max(1).default(0.2),
  STUDIO_PING_INTERVAL_S: z.coerce.number().positive().default(25),
  /**
   * No frame from the hub for this long (it answers every ping) = a half-open connection: close
   * it and reconnect. Default: two ping intervals plus 10 s. 0 turns the check off.
   */
  STUDIO_PONG_TIMEOUT_S: z.coerce.number().min(0).optional(),
  /** Wait at least this long before retrying after a refused token or a TLS error (default 60). */
  STUDIO_AUTH_RETRY_S: z.coerce.number().positive().default(60),
  STUDIO_LOG_LEVEL: z.enum(["debug", "info", "warn", "error"]).default("info"),
  /**
   * Exit after this many seconds without work (no running job, no unacknowledged result); 0 or
   * unset: never. Set by apps/cloud-worker when it starts the woken-on-demand container (idle-exit.ts).
   */
  STUDIO_IDLE_EXIT_S: z.coerce.number().min(0).max(86_400).optional(),
});

export type WorkerProfile = "mac" | "cloud";

/** `hello.preference` by profile: jobs go to the Mac while it is on. */
export const DEFAULT_PREFERENCE: Record<WorkerProfile, number> = { mac: 10, cloud: 0 };

export interface WorkerConfig {
  hubUrl: string;
  /** The API's base address when set (STUDIO_API_URL); else derived from `hubUrl`. */
  apiUrl?: string | undefined;
  /**
   * `mac` / `cloud` (STUDIO_WORKER_PROFILE). Unset (tests, embedders): the Mac's behaviour,
   * and `hello` carries neither `features` nor `preference` (as before).
   */
  profile?: WorkerProfile;
  /** `hello.preference`. */
  preference?: number;
  /** Undefined when not configured; the hub then refuses the connection (main.ts exits early). */
  token: string | undefined;
  workerId: string;
  /** Heavy slots (all slots when `lightConcurrency` is 0). */
  concurrency: number;
  /** Slots reserved for light jobs on top of `concurrency`; 0 turns lanes off. */
  lightConcurrency: number;
  heartbeatIntervalMs: number;
  /** Maximum run time per job (runner.ts); unset fields keep the runner's defaults. */
  maxRuntime?: { defaultMs?: number; byType?: Record<string, number> };
  shutdownTimeoutMs: number;
  /** Where the result outbox is kept between runs. */
  stateDir: string;
  backoff: { baseMs: number; maxMs: number; jitter: number };
  pingIntervalMs: number;
  /** Half-open detection (connection.ts); 0 or unset: off. */
  pongTimeoutMs?: number;
  /** Least wait after a refused token / TLS error (connection.ts). */
  authRetryMs?: number;
  logLevel: "debug" | "info" | "warn" | "error";
  /** Exit after this long without work (ms; idle-exit.ts); 0 / unset: never. */
  idleExitMs?: number;
}

/** `https://x/` → `wss://x/api/hub`. */
export function hubUrlFromApiUrl(apiUrl: string): string {
  return `${apiUrl.replace(/\/+$/, "").replace(/^http/i, "ws")}/api/hub`;
}

export const DEFAULT_STATE_DIR = path.join(homedir(), ".studio", "worker");

export function loadConfig(env: NodeJS.ProcessEnv = process.env): WorkerConfig {
  // Treat empty strings as "unset" so `FOO=` in a .env file falls back to defaults.
  const cleaned = Object.fromEntries(Object.entries(env).filter(([, v]) => v !== ""));
  const parsed = ConfigSchema.safeParse(cleaned);
  if (!parsed.success) {
    throw new Error(`Invalid worker configuration:\n${z.prettifyError(parsed.error)}`);
  }
  const c = parsed.data;
  const hubUrl =
    c.STUDIO_HUB_URL ??
    (c.STUDIO_API_URL ? hubUrlFromApiUrl(c.STUDIO_API_URL) : "ws://127.0.0.1:8787/api/hub");
  const pingIntervalMs = c.STUDIO_PING_INTERVAL_S * 1000;
  return {
    hubUrl,
    ...(c.STUDIO_API_URL ? { apiUrl: c.STUDIO_API_URL.replace(/\/+$/, "") } : {}),
    profile: c.STUDIO_WORKER_PROFILE,
    preference: c.STUDIO_WORKER_PREFERENCE ?? DEFAULT_PREFERENCE[c.STUDIO_WORKER_PROFILE],
    token: c.STUDIO_WORKER_TOKEN,
    workerId: c.STUDIO_WORKER_ID ?? hostname(),
    concurrency: c.STUDIO_CONCURRENCY,
    lightConcurrency: c.STUDIO_LIGHT_CONCURRENCY,
    heartbeatIntervalMs: c.STUDIO_HEARTBEAT_INTERVAL_S * 1000,
    maxRuntime: {
      ...(c.STUDIO_JOB_MAX_RUNTIME_MIN !== undefined
        ? { defaultMs: c.STUDIO_JOB_MAX_RUNTIME_MIN * 60_000 }
        : {}),
      ...(c.STUDIO_JOB_MAX_RUNTIME ? { byType: parseRuntimeList(c.STUDIO_JOB_MAX_RUNTIME) } : {}),
    },
    shutdownTimeoutMs: c.STUDIO_SHUTDOWN_TIMEOUT_S * 1000,
    stateDir: c.STUDIO_STATE_DIR ?? DEFAULT_STATE_DIR,
    backoff: {
      baseMs: c.STUDIO_RECONNECT_BASE_MS,
      maxMs: Math.max(c.STUDIO_RECONNECT_MAX_MS, c.STUDIO_RECONNECT_BASE_MS),
      jitter: c.STUDIO_RECONNECT_JITTER,
    },
    pingIntervalMs,
    pongTimeoutMs:
      c.STUDIO_PONG_TIMEOUT_S !== undefined
        ? c.STUDIO_PONG_TIMEOUT_S * 1000
        : pingIntervalMs * 2 + 10_000,
    authRetryMs: c.STUDIO_AUTH_RETRY_S * 1000,
    logLevel: c.STUDIO_LOG_LEVEL,
    ...(c.STUDIO_IDLE_EXIT_S ? { idleExitMs: c.STUDIO_IDLE_EXIT_S * 1000 } : {}),
  };
}

/** `chat.turn=90, instagram.import_history=480` → ms per type (validated by the schema). */
function parseRuntimeList(raw: string): Record<string, number> {
  const out: Record<string, number> = {};
  for (const pair of raw.split(",")) {
    const [type, minutes] = pair.split("=").map((s) => s.trim());
    if (type && minutes) out[type] = Number(minutes) * 60_000;
  }
  return out;
}
