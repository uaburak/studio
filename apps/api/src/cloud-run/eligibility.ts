import {
  CLOUD_API_FEATURES,
  effectiveRequirements,
  isReelGeneration,
  workerMeets,
} from "@studio/contract";

/*
 * Which queued jobs the cloud API runs itself (src/cloud-run, 2026-12-04).
 *
 * The owner does not want the paid container (apps/cloud-worker). While no connected worker can
 * take a job (the Mac is off), the API's own runner does the work that needs nothing but HTTP:
 *
 * - `chat.turn`: the chat agent with the owner's Gemini API key (never a turn pinned to Claude,
 *   Codex or Antigravity: their requirements are Mac-only features);
 * - `content.generate` of a plain HTML post / carousel / story: Gemini designs the slides, the
 *   API renders them with Cloudflare Browser Rendering while the free monthly hours last
 *   (cloud-run/render.ts), else the render waits for the Mac.
 *
 * Everything else waits for the Mac exactly as before, with a waiting reason on the job and a
 * notice in its conversation (hub.ts `markWaiting`): Reels (`host:mac`), Wecra and the code
 * engine, templates, conversions, product scene pictures, revisions, device frames, Apple Vision,
 * media / statistics jobs. While any connected worker could take a job, this module is never
 * asked: the Mac keeps everything it does today.
 */

/** The job types the API's runner knows. */
export const CLOUD_API_JOB_TYPES = ["chat.turn", "content.generate"] as const;

export interface CloudRunContext {
  /** A Gemini API key is stored in the API's vault (Ayarlar → Yapay zekâ). */
  geminiReady: boolean;
}

export type CloudVerdict =
  | { ok: true }
  | { ok: false; why: "type" | "requirements" | "payload" | "no-key" };

export interface CloudJobRow {
  type: string;
  payload: Record<string, unknown> | null;
  requirements: string[] | null;
}

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" ? (value as Record<string, unknown>) : {};
}

/** A `content.generate` the cloud's slim HTML line can make (see the module comment). */
export function cloudPostPayload(payload: Record<string, unknown> | null): boolean {
  const p = record(payload);
  if (isReelGeneration(p)) return false;
  if (p.template !== undefined || p.repurpose !== undefined || p.slotImage !== undefined) {
    return false;
  }
  if (p.baseVersion !== undefined) return false;
  if (record(p.deviceFrame).required === true) return false;
  const engine = p.engine;
  if (engine === undefined || engine === null || engine === "html") return true;
  // A Wecra post nobody chose Wecra for is HTML while the Mac is off (worker-features.ts).
  return engine === "wecra" && p.engineSource === "default";
}

/** Whether the API's runner may take this job (the caller checked no worker can). */
export function cloudApiVerdict(row: CloudJobRow, ctx: CloudRunContext): CloudVerdict {
  if (!(CLOUD_API_JOB_TYPES as readonly string[]).includes(row.type)) {
    return { ok: false, why: "type" };
  }
  const effective = effectiveRequirements(row.requirements, [CLOUD_API_FEATURES]);
  if (effective === null || !workerMeets(CLOUD_API_FEATURES, effective)) {
    return { ok: false, why: "requirements" };
  }
  if (row.type === "content.generate" && !cloudPostPayload(row.payload)) {
    return { ok: false, why: "payload" };
  }
  if (!ctx.geminiReady) return { ok: false, why: "no-key" };
  return { ok: true };
}
