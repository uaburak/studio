// The paid picture jobs the Mac starts by hand (`image.edit`, `image.layers`): what the post
// editor's AI bridge (features/post-editor/wecra/ai-bridge.ts) and the chat viewer's "Alanı
// düzelt" (features/area-fix) share — temporary uploads, following a job, cancelling it, the
// files' clean-up, the price label and the Turkish error sentences (docs/URETIM-RESIM.md
// "Alanı düzelt").
//
// A temporary file (`temporaryAssetName`: `gecici-…`, contract `isTemporaryAsset`) is never in
// Medya and is gone for good when deleted ("Bir görsel = tek dosya").

import { type ApiClient, ApiError, type Job, temporaryAssetName } from "@studio/contract";

/** What a run needs of the API. */
export type ImageJobApi = Pick<ApiClient, "assets" | "jobs">;

export const IMAGE_JOB_POLL_MS = 400;
/** Failed reads of the job in a row before the wait gives up (the API restarting is a blip). */
export const MAX_POLL_MISSES = 5;

export const IMAGE_JOB_TIMEOUT = "İş zamanında bitmedi; Mac'teki işçi çalışıyor mu?";
export const IMAGE_JOB_BUDGET =
  "Yapay zekâ bütçesi doldu; yeni ücretli iş başlatılmadı. Bütçeyi Ayarlar → Yapay zekâ'dan artırınca yeniden deneyin.";
export const IMAGE_JOB_QUEUED = "Sırada bekliyor…";

/** "≈ 0,045 $", "≈ 0,14 $": a run's estimate, Turkish decimals. */
export function aiPriceLabel(usd: number): string {
  const digits = usd < 0.1 ? 3 : 2;
  return `≈ ${Math.max(0.001, usd).toFixed(digits).replace(".", ",")} $`;
}

/** A failed request as Studio says it (Turkish; the budget's 409 in the API's own words). */
export function imageJobErrorMessage(error: unknown, fallback: string): string {
  if (error instanceof ApiError) {
    if (error.code === "brand_budget_exhausted" || error.code === "ai_budget_exhausted") {
      return error.message.trim() || IMAGE_JOB_BUDGET;
    }
    if (error.status === undefined || error.status >= 500) {
      return `${fallback} Studio'ya ulaşılamadı; birazdan yeniden deneyin.`;
    }
    return error.message.trim() ? `${fallback} ${error.message.trim()}` : fallback;
  }
  const text = error instanceof Error ? error.message.trim() : "";
  return text ? `${fallback} ${text}` : fallback;
}

/** Uploads a picture as a temporary file of the brand; answers its id. */
export async function uploadTemporaryImage(
  api: ImageJobApi,
  brandId: string,
  file: Blob,
  name: string,
): Promise<string> {
  const asset = await api.assets.upload({
    brandId,
    kind: "image",
    source: "generated",
    file,
    filename: temporaryAssetName(name),
  });
  return asset.id;
}

/** Deletes files (each once; a failure is left to the Hub's hourly clean-up). */
export async function deleteFiles(api: ImageJobApi, ids: readonly string[]): Promise<void> {
  for (const id of new Set(ids)) await api.assets.delete(id).catch(() => undefined);
}

export type FollowResult =
  /** The job ended (succeeded, failed or cancelled): its last state. */
  | { kind: "ended"; job: Job }
  /** The run was cancelled while waiting. */
  | { kind: "cancelled" }
  /** The wait ran out (the job is still running): its last state. */
  | { kind: "timeout"; job: Job };

export interface FollowOptions {
  timeoutMs: number;
  pollMs?: number;
  sleep?: (ms: number) => Promise<void>;
  /** Asked before and after every wait: true stops following (`cancelled`). */
  cancelled?: () => boolean;
  /** The job's state as a line ("Sırada bekliyor…", its `progressMessage`), on every change. */
  onStatus?: (text: string) => void;
  now?: () => number;
}

export const isEnded = (job: Job) =>
  job.status === "succeeded" || job.status === "failed" || job.status === "cancelled";

const defaultSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/**
 * Follows a job until it ends, the run is cancelled or the wait runs out. A few failed reads in a
 * row are a blip; `MAX_POLL_MISSES` of them throw the last error.
 */
export async function followJob(
  api: ImageJobApi,
  job: Job,
  options: FollowOptions,
): Promise<FollowResult> {
  const sleep = options.sleep ?? defaultSleep;
  const now = options.now ?? Date.now;
  const pollMs = options.pollMs ?? IMAGE_JOB_POLL_MS;
  const cancelled = options.cancelled ?? (() => false);
  const deadline = now() + options.timeoutMs;
  let current = job;
  let misses = 0;
  let said = "";
  for (;;) {
    if (cancelled()) return { kind: "cancelled" };
    const line =
      current.status === "queued" ? IMAGE_JOB_QUEUED : (current.progressMessage?.trim() ?? "");
    if (line && line !== said) {
      said = line;
      options.onStatus?.(line);
    }
    if (isEnded(current)) return { kind: "ended", job: current };
    if (now() >= deadline) return { kind: "timeout", job: current };
    await sleep(pollMs);
    if (cancelled()) return { kind: "cancelled" };
    try {
      current = await api.jobs.get(current.id);
      misses = 0;
    } catch (error) {
      if (++misses >= MAX_POLL_MISSES) throw error;
    }
  }
}

/** Cancels a job; answers its state afterwards (null: it could not be read). */
export async function cancelJob(api: ImageJobApi, jobId: string): Promise<Job | null> {
  await api.jobs.cancel(jobId).catch(() => undefined);
  return api.jobs.get(jobId).catch(() => null);
}

/** Every file a finished picture job made (`assetId`, `layers[].assetId`). */
export function jobOutputFiles(job: Job): string[] {
  const out = job.output as { assetId?: unknown; layers?: { assetId?: unknown }[] } | undefined;
  const ids: string[] = [];
  if (typeof out?.assetId === "string") ids.push(out.assetId);
  for (const layer of Array.isArray(out?.layers) ? out.layers : []) {
    if (typeof layer?.assetId === "string") ids.push(layer.assetId);
  }
  return ids;
}
