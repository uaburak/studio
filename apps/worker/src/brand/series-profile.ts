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
 *
 * The caption voice (Faz I3, brand/caption-voice.ts) is recomputed with it: the posts' captions
 * per family and category, the published posts' numbers (exemplars: the best-performing ones) and
 * one cheap Turkish summary per changed voice (budget-aware; kept while the voice is unchanged).
 * After an Instagram import into a brand without any profile and with an empty kit, a first
 * `brand.analyze` is queued (I4): its profile stays a draft for the owner to approve.
 */
import {
  ApiError,
  type Content,
  type ContentStatus,
  isFeedType,
  type Schedule,
  type SeriesPostFeatures,
  type SeriesProfileData,
  SeriesProfilePayload,
} from "@studio/contract";
import type { AgentDeps } from "../agent.ts";
import { geminiUsageSink } from "../ai/usage-recorder.ts";
import { checkModelCaller, type ModelCaller } from "../checks/model.ts";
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
  profileCaptionVoice,
  type RawSeriesPost,
} from "../generate/craft/series-profile-build.ts";
import { defineHandler, type JobContext } from "../registry.ts";
import { readPostMetrics, summarizeCaptionVoice } from "./caption-voice.ts";

export interface SeriesProfileDeps extends AgentDeps {
  /** The shared Chromium renderer (HTML / SVG covers); absent: they are read from pixels. */
  renderer?: () => unknown;
  /** How long a job waits for the rest of a burst (default 5 s; tests 0). */
  seriesSettleMs?: number;
  /**
   * Test seam: the caption voice summary's caller (default: Gemini Flash-Lite with a key, else
   * Claude Haiku when signed in; `null`: no summary).
   */
  voiceSummaryCaller?: ModelCaller | null;
}

/** Image-only published posts (an Instagram import) a first brand analysis needs (I4). */
export const MIN_IMPORTED_FOR_DRAFT = 3;

/**
 * I4: after an import, a brand that has no profile at all (no draft either) and an empty kit gets
 * one `brand.analyze` (never auto-approved): its first profile, learned from the imported posts,
 * waits for the owner. Null when not needed, already queued, or the API refused; never throws but
 * for aborts.
 */
export async function queueDraftProfileAfterImport(
  deps: Pick<AgentDeps, "api">,
  brandId: string,
  profile: Pick<SeriesProfileData, "posts">,
  signal: AbortSignal,
): Promise<string | null> {
  const imported = profile.posts.filter(
    (p) => p.source === "image" && p.status === "published",
  ).length;
  if (imported < MIN_IMPORTED_FOR_DRAFT) return null;
  const init = { signal };
  try {
    const profiles = await deps.api.client.brandProfiles.list(brandId, { limit: 1 }, init);
    if (profiles.items.length > 0) return null;
    try {
      const kit = await deps.api.client.brandKits.get(brandId, init);
      const filled =
        kit.samples.length + kit.logos.length + kit.fonts.length + kit.palette.length > 0;
      if (filled) return null;
    } catch (error) {
      if (!(error instanceof ApiError && error.status === 404)) throw error;
    }
    for (const status of ["queued", "running"] as const) {
      const waiting = await deps.api.client.jobs.list(
        { brandId, type: "brand.analyze", status, limit: 1 },
        init,
      );
      if (waiting.items.length > 0) return null;
    }
    const job = await deps.api.client.jobs.create(
      {
        type: "brand.analyze",
        brandId,
        payload: {
          includeApprovedContentFeedback: true,
          autoApprove: false,
          notes:
            "İlk marka profili taslağı: Instagram'dan çekilen paylaşımlardan (görseller ve açıklamalar) öğrenildi; sahibinin onayını bekler.",
        },
        priority: -20,
      },
      init,
    );
    return job.id;
  } catch (error) {
    signal.throwIfAborted();
    void error;
    return null;
  }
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
      // One short look at one picture: ahead of design calls at the gate (C-07).
      { priority: "light" },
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
      let previousVoice: SeriesProfileData["voice"] = null;
      try {
        const stored = (await deps.api.client.brandSeries.get(brandId, { signal })).profile;
        previous = stored?.posts ?? [];
        previousVoice = stored?.voice ?? null;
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
      // I3: the caption voice of the same posts (their numbers rank the exemplars).
      ctx.progress(0.8, "Açıklama tonu çıkarılıyor");
      const metrics = await readPostMetrics(deps.api, built.profile, signal);
      let voice = profileCaptionVoice(built.profile, posts, metrics);
      let voiceCalled = false;
      if (voice) {
        const brandName = await deps.api.client.brands
          .get(brandId, { signal })
          .then((b) => b.name)
          .catch(() => "");
        const summarized = await summarizeCaptionVoice({
          voice,
          previous: previousVoice,
          caller:
            deps.voiceSummaryCaller !== undefined
              ? deps.voiceSummaryCaller
              : checkModelCaller(deps, ctx.jobId),
          brandName,
          label: `caption-voice-${brandId.slice(-8)}`,
          signal,
          log: (l) => ctx.log(l),
        });
        voice = summarized.voice;
        voiceCalled = summarized.called;
      }
      const profile: SeriesProfileData = { ...built.profile, voice };
      ctx.progress(0.9, "Seri profili kaydediliyor");
      await deps.api.client.brandSeries.put(brandId, { profile }, { signal });
      const draftJob =
        payload.reason === "import"
          ? await queueDraftProfileAfterImport(deps, brandId, profile, signal)
          : null;
      return {
        reason: payload.reason,
        posts: profile.stats.posts,
        measured: built.measured,
        pixels: built.pixels,
        visionCalls: built.visionCalls,
        visionReused: built.reused,
        families: profile.families.map((f) => ({ id: f.id, name: f.name, count: f.count })),
        rhythm: profile.rhythm.map((r) => ({ id: r.id, confidence: r.confidence })),
        voice: voice
          ? {
              captioned: voice.overall?.captioned ?? 0,
              families: voice.families.map((f) => f.key),
              categories: voice.categories.map((c) => c.label),
              withMetrics: metrics.size,
              summary: Boolean(voice.summary && voice.summary.hash === voice.hash),
              summaryCall: voiceCalled,
            }
          : null,
        ...(draftJob ? { draftProfileJobId: draftJob } : {}),
      };
    },
  });
}
