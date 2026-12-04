import {
  CLOUD_WORKER_FEATURES,
  effectiveRequirements,
  isCanvasRunner,
  workerMeets,
} from "@studio/contract";
import { asc, desc, eq } from "drizzle-orm";
import type { Db } from "../db/client.ts";
import { jobs } from "../db/schema.ts";

/*
 * Wake-on-demand for the cloud worker (apps/cloud-worker, Aşama 4).
 *
 * RETIRED 2026-12-04 (cost; apps/cloud-worker/README.md): wrangler.cloud.jsonc has no
 * `CLOUD_WORKER` binding, so `wakeCloudWorkerIfNeeded` returns "no-binding" at its first line and
 * does nothing (no D1 read, no request). The code stays for a possible return.
 *
 * The cloud worker is a container that runs only while there is work for it. The Hub wakes it
 * (`POST /wake` through the optional `CLOUD_WORKER` service binding) when a queued job waits that
 * NO connected worker can take — the Mac is off, or lacks nothing but is not there — and that the
 * cloud worker COULD take (its job types and features). Everything else stays as it was:
 *
 * - no binding (local mode, tests, a cloud API deployed before the cloud worker): nothing happens,
 *   not even a D1 read;
 * - a cloud worker already connected: nothing (it is dispatched to directly; if it cannot take a
 *   job, waking it again would not help either);
 * - a wake at most once a minute for new jobs (a chat turn queues several at once), except when a
 *   worker just left (its jobs may need someone now, and the container may have been exiting
 *   while the last wake came);
 * - the cloud worker's job types are learned from its last `hello` (DO storage); before it ever
 *   connected, any type counts (the first wake teaches the Hub). Its features are the contract's
 *   `CLOUD_WORKER_FEATURES` unless it announced others.
 *
 * The container side (apps/cloud-worker) caps starts per hour, so a job the cloud worker turns
 * down after all can never make it start over and over. An idle day costs no request here: the
 * hook runs only on a new job, a worker leaving, or a lease running out.
 */

/** DO storage: the cloud worker's last `hello` (job types and features). */
export const CLOUD_PROFILE_KEY = "cloudWorkerProfile";
/** DO storage: when the Hub last asked the cloud worker to wake (ms). */
export const CLOUD_WAKE_AT_KEY = "cloudWakeAt";
/** New jobs within this long of the last wake do not send another one. */
export const CLOUD_WAKE_DEBOUNCE_MS = 60_000;
/** Most queued rows looked at for one decision. */
const WAKE_SCAN_LIMIT = 100;

export type CloudWakeReason = "job" | "worker-gone" | "requeued";

/** What the Hub knows about a connected worker (its socket attachment). */
export interface WakeWorker {
  workerId?: string | undefined;
  capabilities?: string[] | undefined;
  features?: string[] | undefined;
  draining?: boolean | undefined;
}

export interface CloudProfile {
  capabilities: string[];
  features: string[];
}

export interface WakeJob {
  id: string;
  type: string;
  requirements: string[] | null;
}

/** A cloud worker: announced features, none of them `host:mac`, and not the canvas runner. */
export function isCloudWorker(w: WakeWorker): boolean {
  if (isCanvasRunner(w.capabilities ?? [])) return false;
  return w.features !== undefined && !w.features.includes("host:mac");
}

/** Whether a worker with these types / features may take the job, given the pool it is in. */
function mayTake(
  job: WakeJob,
  worker: { capabilities?: string[] | undefined; features?: string[] | undefined },
  pool: ReadonlyArray<{ capabilities?: string[] | undefined; features?: string[] | undefined }>,
): boolean {
  if (!(worker.capabilities ?? []).includes(job.type)) return false;
  const effective = effectiveRequirements(
    job.requirements,
    pool.filter((w) => (w.capabilities ?? []).includes(job.type)).map((w) => w.features),
  );
  return effective !== null && workerMeets(worker.features, effective);
}

/**
 * The queued jobs that justify waking the cloud worker: no connected (non-draining) worker may
 * take them, and the cloud worker could. `cloud` is its last `hello`; null when it never
 * connected (then its job types are unknown and any type counts).
 */
export function cloudWakeCandidates(
  rows: readonly WakeJob[],
  connected: readonly WakeWorker[],
  cloud: CloudProfile | null,
): WakeJob[] {
  const pool = connected.filter((w) => w.workerId && !w.draining);
  const cloudFeatures = cloud?.features ?? [...CLOUD_WORKER_FEATURES];
  return rows.filter((job) => {
    if (pool.some((w) => mayTake(job, w, pool))) return false;
    if (cloud && !cloud.capabilities.includes(job.type)) return false;
    const effective = effectiveRequirements(job.requirements, [cloudFeatures]);
    return effective !== null && workerMeets(cloudFeatures, effective);
  });
}

/**
 * The optional `CLOUD_WORKER` service binding (wrangler.cloud.jsonc → `services`, added when the
 * cloud worker is deployed; apps/cloud-worker/README.md). Read loosely on purpose: it is not
 * declared in Env, so adding it to the wrangler config (and its generated types) needs no code
 * change here.
 */
export function cloudWorkerBinding(env: object): Fetcher | undefined {
  const binding = (env as { CLOUD_WORKER?: unknown }).CLOUD_WORKER;
  return binding && typeof (binding as Fetcher).fetch === "function"
    ? (binding as Fetcher)
    : undefined;
}

interface WakeStorage {
  get<T>(key: string): Promise<T | undefined>;
  put<T>(key: string, value: T): Promise<void>;
}

/** On a cloud worker's `hello`: remember what it runs, for the next wake decision. */
export async function rememberCloudWorker(storage: WakeStorage, w: WakeWorker): Promise<void> {
  if (!isCloudWorker(w)) return;
  const profile: CloudProfile = { capabilities: w.capabilities ?? [], features: w.features ?? [] };
  await storage.put(CLOUD_PROFILE_KEY, profile);
}

export interface WakeDeps {
  /** The `CLOUD_WORKER` service binding (apps/cloud-worker); absent: wake-on-demand is off. */
  binding: Fetcher | undefined;
  storage: WakeStorage;
  /** Reads the queued jobs (only called when a wake is possible). */
  queued: () => Promise<WakeJob[]>;
  connected: readonly WakeWorker[];
  reason: CloudWakeReason;
  now?: number;
}

export type WakeDecision =
  | {
      woke: false;
      why: "no-binding" | "cloud-connected" | "debounced" | "nothing-for-cloud" | "error";
    }
  | { woke: true; jobs: number; status: number | null };

/** Decide, and wake the cloud worker when a queued job needs it. Never throws. */
export async function wakeCloudWorkerIfNeeded(deps: WakeDeps): Promise<WakeDecision> {
  if (!deps.binding) return { woke: false, why: "no-binding" };
  if (deps.connected.some((w) => w.workerId && isCloudWorker(w))) {
    return { woke: false, why: "cloud-connected" };
  }
  const now = deps.now ?? Date.now();
  try {
    if (deps.reason === "job") {
      const last = await deps.storage.get<number>(CLOUD_WAKE_AT_KEY);
      if (last !== undefined && now - last < CLOUD_WAKE_DEBOUNCE_MS) {
        return { woke: false, why: "debounced" };
      }
    }
    const profile = (await deps.storage.get<CloudProfile>(CLOUD_PROFILE_KEY)) ?? null;
    const candidates = cloudWakeCandidates(await deps.queued(), deps.connected, profile);
    if (candidates.length === 0) return { woke: false, why: "nothing-for-cloud" };
    await deps.storage.put(CLOUD_WAKE_AT_KEY, now);
    let status: number | null = null;
    try {
      const res = await deps.binding.fetch("https://cloud-worker/wake", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ reason: deps.reason, jobs: candidates.length }),
        signal: AbortSignal.timeout(5_000),
      });
      status = res.status;
      await res.body?.cancel().catch(() => undefined);
      if (!res.ok) console.warn(`hub: cloud worker wake answered HTTP ${res.status}`);
    } catch (error) {
      console.warn("hub: cloud worker wake failed", error);
    }
    return { woke: true, jobs: candidates.length, status };
  } catch (error) {
    console.warn("hub: cloud worker wake check failed", error);
    return { woke: false, why: "error" };
  }
}

/** The queued jobs, most urgent first (the wake decision reads at most `WAKE_SCAN_LIMIT`). */
export async function queuedForWake(db: Db): Promise<WakeJob[]> {
  return db
    .select({ id: jobs.id, type: jobs.type, requirements: jobs.requirements })
    .from(jobs)
    .where(eq(jobs.status, "queued"))
    .orderBy(desc(jobs.priority), asc(jobs.id))
    .limit(WAKE_SCAN_LIMIT);
}
