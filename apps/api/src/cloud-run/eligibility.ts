import { CLOUD_API_FEATURES, effectiveRequirements, workerMeets } from "@studio/contract";

/*
 * Which queued jobs the cloud API runs itself (src/cloud-run).
 *
 * Since 2026-12-04 (docs/raporlar/2026-12-04/MAC-ONCELIKLI-PLAN.md, Aşama 1) the cloud makes
 * nothing: every production job waits for the Mac. While no connected worker can take a job (the
 * Mac is off), the API's own runner does only:
 *
 * - `chat.turn`: the chat agent with the owner's Gemini API key (never a turn pinned to Claude,
 *   Codex or Antigravity: their requirements are Mac-only features). It talks and reads; a post
 *   or Reels the owner asks for is queued for the Mac (cloud-run/chat.ts).
 *
 * Everything else waits for the Mac exactly as before, with a waiting reason on the job and a
 * notice in its conversation (hub.ts `markWaiting`): every `content.generate` (HTML posts too),
 * Reels (`host:mac`), Wecra and the code engine, templates, conversions, product scene pictures,
 * revisions, device frames, Apple Vision, renders, media / statistics jobs. While any connected
 * worker could take a job, this module is never asked: the Mac keeps everything it does today.
 */

/** The job types the API's runner knows. */
export const CLOUD_API_JOB_TYPES = ["chat.turn"] as const;

export interface CloudRunContext {
  /** A Gemini API key is stored in the API's vault (Ayarlar → Yapay zekâ). */
  geminiReady: boolean;
}

export type CloudVerdict = { ok: true } | { ok: false; why: "type" | "requirements" | "no-key" };

export interface CloudJobRow {
  type: string;
  payload: Record<string, unknown> | null;
  requirements: string[] | null;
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
  if (!ctx.geminiReady) return { ok: false, why: "no-key" };
  return { ok: true };
}
