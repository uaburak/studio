import { homedir, hostname } from "node:os";
import path from "node:path";
import { DEFAULT_LIGHT_CONCURRENCY } from "@studio/contract";
import { z } from "zod";

/** Worker configuration, read from environment variables (see .env.example). */
const ConfigSchema = z.object({
  STUDIO_HUB_URL: z.url({ protocol: /^wss?$/ }).default("ws://127.0.0.1:8787/api/hub"),
  /** Shared secret for the hub (must equal WORKER_TOKEN on the API side). */
  STUDIO_WORKER_TOKEN: z.string().min(1).optional(),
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
  STUDIO_LOG_LEVEL: z.enum(["debug", "info", "warn", "error"]).default("info"),
});

export interface WorkerConfig {
  hubUrl: string;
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
  logLevel: "debug" | "info" | "warn" | "error";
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
  return {
    hubUrl: c.STUDIO_HUB_URL,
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
    pingIntervalMs: c.STUDIO_PING_INTERVAL_S * 1000,
    logLevel: c.STUDIO_LOG_LEVEL,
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
