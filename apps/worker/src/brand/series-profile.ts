/**
 * `brand.series_profile` (Faz S, docs/PLAN-2026-11-25-seri-instagram.md): recompute the brand's
 * series profile from its approved / scheduled / publishing / published feed posts and store it
 * (`PUT /api/brands/{id}/series-profile`). The API queues it once per brand after approvals,
 * schedules and imports (a burst makes one job); the handler waits a few seconds first so the
 * rest of a burst lands in this run (the debounce).
 *
 * Reads through the API: the posts and their current versions, the schedules (feed order and
 * times), the plans' pillars (categories); the covers' renders for image-only posts. HTML / SVG
 * covers are rendered once per version (series-measure.ts' cache). Vision (image-only posts not
 * read before): Gemini Flash when a key is set, else Claude Sonnet at low effort when signed in,
 * else none (the pixels still give the ground). At most `MAX_VISION_PER_RUN` reads per run; a
 * version read once is never read again (the stored profile keeps it).
 */
import {
  type Content,
  type ContentStatus,
  isFeedType,
  type Schedule,
  type SeriesPostFeatures,
  SeriesProfilePayload,
} from "@studio/contract";
import type { AgentDeps } from "../agent.ts";
import { geminiUsageSink } from "../ai/usage-recorder.ts";
import { callGeminiJson, getGeminiApiKey } from "../gemini/json-call.ts";
import { resolveGeminiModelId } from "../gemini/models.ts";
import {
  parseVisionRead,
  SERIES_VISION_SCHEMA,
  SERIES_VISION_SYSTEM,
  type SeriesVisionRead,
  visionContent,
} from "../generate/craft/series-features.ts";
import {
  computeSeriesProfile,
  type RawSeriesPost,
} from "../generate/craft/series-profile-build.ts";
import { defineHandler, type JobContext } from "../registry.ts";

export interface SeriesProfileDeps extends AgentDeps {
  /** The shared Chromium renderer (HTML / SVG covers); absent: they are read from pixels. */
  renderer?: () => unknown;
  /** How long a job waits for the rest of a burst (default 5 s; tests 0). */
  seriesSettleMs?: number;
}

const SERIES_STATUSES: ContentStatus[] = ["approved", "scheduled", "publishing", "published"];
const PAGE = 100;
const MAX_PAGES = 20;

async function allPages<T>(
  page: (cursor: string | undefined) => Promise<{ items: T[]; nextCursor: string | null }>,
): Promise<T[]> {
  const out: T[] = [];
  let cursor: string | undefined;
  for (let i = 0; i < MAX_PAGES; i++) {
    const res = await page(cursor);
    out.push(...res.items);
    if (!res.nextCursor) break;
    cursor = res.nextCursor;
  }
  return out;
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const t = setTimeout(resolve, ms);
    signal.addEventListener(
      "abort",
      () => {
        clearTimeout(t);
        reject(signal.reason);
      },
      { once: true },
    );
  });
}

/** The vision reader for image-only covers (null: no model available). */
export function seriesVisionReader(
  deps: SeriesProfileDeps,
  jobId: string,
  signal: AbortSignal,
): ((bytes: Uint8Array) => Promise<SeriesVisionRead | null>) | null {
  const apiKey = getGeminiApiKey(deps.settings);
  if (apiKey) {
    const modelId = resolveGeminiModelId("gemini-flash", deps.settings.geminiModels);
    return async (bytes) => {
      const content = await visionContent(bytes);
      if (!content) return null;
      const res = await callGeminiJson({
        apiKey,
        modelId,
        system: SERIES_VISION_SYSTEM,
        content,
        schema: SERIES_VISION_SCHEMA,
        effort: "low",
        signal,
        ...(deps.geminiFetch ? { fetch: deps.geminiFetch } : {}),
        onUsage: geminiUsageSink(deps.aiUsage, { kind: "brand", jobId }),
      });
      return parseVisionRead(res.output);
    };
  }
  if (deps.health().state !== "ok") return null;
  return async (bytes) => {
    const content = await visionContent(bytes);
    if (!content) return null;
    const res = await deps.gate.call(
      {
        label: `series-vision-${jobId.slice(-8)}`,
        system: SERIES_VISION_SYSTEM,
        content,
        schema: SERIES_VISION_SCHEMA,
        model: "sonnet",
        effort: "low",
        timeoutMs: Math.min(deps.settings.claudeTimeoutMs, 120_000),
        signal,
      },
      {},
    );
    return parseVisionRead(res.output);
  };
}

/** The brand's feed posts as the profile reads them (newest versions, times, pillars). */
export async function readSeriesPosts(
  deps: Pick<AgentDeps, "api">,
  brandId: string,
  signal: AbortSignal,
): Promise<RawSeriesPost[]> {
  const init = { signal };
  const client = deps.api.client;
  const contents: Content[] = [];
  for (const status of SERIES_STATUSES)
    contents.push(
      ...(await allPages((cursor) =>
        client.contents.list({ brandId, status, limit: PAGE, ...(cursor ? { cursor } : {}) }, init),
      )),
    );
  const schedules: Schedule[] = await allPages((cursor) =>
    client.schedules.list({ brandId, limit: PAGE, ...(cursor ? { cursor } : {}) }, init),
  ).catch(() => []);
  const times = new Map<string, string>();
  for (const s of schedules) {
    if (s.status === "cancelled") continue;
    const at = s.publishedAt ?? s.scheduledAt;
    const prev = times.get(s.contentId);
    if (!prev || at < prev) times.set(s.contentId, at);
  }
  const pillars = new Map<string, string>();
  const plans = await allPages((cursor) =>
    client.plans.list({ brandId, limit: PAGE, ...(cursor ? { cursor } : {}) }, init),
  ).catch(() => []);
  for (const plan of plans)
    for (const item of plan.items ?? [])
      if (item.contentId && item.pillar) pillars.set(item.contentId, item.pillar);

  const posts: RawSeriesPost[] = [];
  for (const c of contents) {
    if (!isFeedType(c.type) || !c.currentVersion || c.deletedAt) continue;
    signal.throwIfAborted();
    try {
      const v = await client.contents.versions.get(c.id, c.currentVersion.version, init);
      const scheduled = times.get(c.id) ?? null;
      posts.push({
        contentId: c.id,
        version: v.version,
        title: c.title,
        type: c.type,
        status: c.status,
        at: scheduled ?? c.approval?.approvedAt ?? c.updatedAt,
        dated: Boolean(scheduled),
        caption: c.caption || null,
        pillar: pillars.get(c.id) ?? null,
        archetype: v.design?.archetype ?? null,
        slides: v.slides.map((s) => ({
          html: s.html,
          width: s.width,
          height: s.height,
          renderedAssetId: s.renderedAssetId ?? null,
        })),
      });
    } catch (error) {
      signal.throwIfAborted();
      // A post that cannot be read is left out of this run.
      void error;
    }
  }
  return posts;
}

export function createSeriesProfileHandler(deps: SeriesProfileDeps) {
  return defineHandler({
    payload: SeriesProfilePayload,
    run: async (payload, ctx: JobContext) => {
      const brandId = ctx.job.brandId;
      if (!brandId) throw new Error("brand.series_profile işi için brandId gerekli.");
      const { signal } = ctx;
      await sleep(deps.seriesSettleMs ?? 5_000, signal);
      ctx.progress(0.05, "Markanın postları okunuyor");
      const posts = await readSeriesPosts(deps, brandId, signal);
      let previous: SeriesPostFeatures[] = [];
      try {
        previous =
          (await deps.api.client.brandSeries.get(brandId, { signal })).profile?.posts ?? [];
      } catch {
        previous = [];
      }
      ctx.progress(0.25, `${posts.length} post ölçülüyor`);
      const vision = seriesVisionReader(deps, ctx.jobId, signal);
      const built = await computeSeriesProfile(
        posts,
        {
          image: async (assetId) => {
            try {
              return (
                await deps.api.downloadAsset(assetId, {
                  maxBytes: deps.settings.imageMaxBytes,
                  signal,
                })
              ).bytes;
            } catch {
              signal.throwIfAborted();
              return null;
            }
          },
          ...(vision ? { vision: (bytes: Uint8Array) => vision(bytes) } : {}),
          ...(deps.renderer
            ? { measure: { renderer: deps.renderer, signal, log: (l: string) => ctx.log(l) } }
            : {}),
          previous,
          log: (l) => ctx.log(l),
          signal,
        },
        new Date(),
      );
      ctx.progress(0.9, "Seri profili kaydediliyor");
      await deps.api.client.brandSeries.put(brandId, { profile: built.profile }, { signal });
      const { profile } = built;
      return {
        reason: payload.reason,
        posts: profile.stats.posts,
        measured: built.measured,
        pixels: built.pixels,
        visionCalls: built.visionCalls,
        visionReused: built.reused,
        families: profile.families.map((f) => ({ id: f.id, name: f.name, count: f.count })),
        rhythm: profile.rhythm.map((r) => ({ id: r.id, confidence: r.confidence })),
      };
    },
  });
}
