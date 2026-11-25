/**
 * The series profile from a brand's posts (Faz S1–S3), shared by the `brand.series_profile` job
 * (posts read through the API) and the offline Gituar check (`scripts/series-profile.ts`, posts
 * read from a copy of the live data):
 *
 * 1. each feed post's cover is measured — canvas facts and code records directly, HTML / SVG
 *    slides rendered once (series-measure.ts, when a renderer is given);
 * 2. a post whose cover could not be measured (an image-only post: a manual image, an Instagram
 *    import) is read from its render's pixels (ground, colours: free) and, when a vision reader
 *    is given, by the vision model (device frame, photo, headline, text amount, badge);
 * 3. the categories found in plans and titles let the badges and captions name the others'
 *    category (a second, pure pass);
 * 4. `buildSeriesProfile` (@studio/contract) groups the families and finds the rhythm.
 *
 * `previous`: the features of the last stored profile; a post whose version did not change keeps
 * its vision read (one vision call per version, ever).
 */
import {
  buildSeriesProfile,
  type CaptionVoiceProfile,
  type ContentStatus,
  type ContentType,
  guessSeriesCategory,
  type InsightMetrics,
  isFeedType,
  type SeriesPostFeatures,
  type SeriesProfileData,
  seriesCaptionVoice,
  seriesCategories,
} from "@studio/contract";
import { type CanvasFacts, readCanvas } from "@studio/design-kit/canvas";
import { readCodeRecord } from "../code/document.ts";
import type { SeriesSlide } from "./series.ts";
import { slideFromCanvas } from "./series.ts";
import {
  type ImageStats,
  imageStats,
  type PostFeatureInput,
  postFeatures,
  type SeriesVisionRead,
} from "./series-features.ts";
import {
  measureSeriesPosts,
  type SeriesMeasureDeps,
  slideFromCodeRecord,
} from "./series-measure.ts";

/** One post as the profile reads it. */
export interface RawSeriesPost {
  contentId: string;
  version: number;
  title: string;
  type: ContentType;
  status: ContentStatus;
  /** Publish / schedule time, else approval / last change (ISO). */
  at: string;
  dated: boolean;
  caption: string | null;
  pillar: string | null;
  archetype: string | null;
  /** The current version's slides, cover first. */
  slides: { html: string; width: number; height: number; renderedAssetId: string | null }[];
}

export interface SeriesBuildDeps {
  /** The cover render's bytes (null: not readable). */
  image(assetId: string): Promise<Uint8Array | null>;
  /** The vision read of an image-only cover (absent / null: not read). */
  vision?:
    | ((bytes: Uint8Array, post: RawSeriesPost) => Promise<SeriesVisionRead | null>)
    | undefined;
  /** Renders HTML / SVG covers (absent: those posts are read from their pixels). */
  measure?: Omit<SeriesMeasureDeps, "renderPosts"> | undefined;
  /** The last stored profile's posts (vision reads are kept per version). */
  previous?: readonly SeriesPostFeatures[] | undefined;
  /** Most vision reads in one run (cost). */
  maxVision?: number | undefined;
  log?: ((line: string) => void) | undefined;
  signal?: AbortSignal | undefined;
}

export interface SeriesBuildResult {
  profile: SeriesProfileData;
  /** Vision calls made in this run. */
  visionCalls: number;
  /** Posts measured from their design, read from pixels, kept from the last profile. */
  measured: number;
  pixels: number;
  reused: number;
}

/** Most vision reads per run by default (an Instagram import reads the rest on the next run). */
export const MAX_VISION_PER_RUN = 40;
/** HTML / SVG covers rendered at once. */
const RENDER_CHUNK = 4;

function coverFacts(html: string): CanvasFacts | null {
  const c = readCanvas(html);
  return c.kind === "facts" ? c.facts : null;
}

/** The cover measured without rendering (canvas facts, code record), or null. */
export function coverSlide(
  post: RawSeriesPost,
): { slide: SeriesSlide; facts: CanvasFacts | null } | null {
  const cover = post.slides[0];
  if (!cover) return null;
  const facts = coverFacts(cover.html);
  if (facts) return { slide: slideFromCanvas(facts), facts };
  const record = readCodeRecord(cover.html);
  if (record) return { slide: slideFromCodeRecord(record, cover), facts: null };
  return null;
}

/** A slide that is only a picture (`<img>` filling the artboard): an image-only post. */
export function isImageOnlySlide(html: string): boolean {
  if (coverFacts(html)) return false;
  const imgs = html.match(/<img\b/gi)?.length ?? 0;
  const layers = html.match(/data-layer=/gi)?.length ?? 0;
  return imgs === 1 && layers <= 1;
}

export async function computeSeriesProfile(
  posts: readonly RawSeriesPost[],
  deps: SeriesBuildDeps,
  now: Date = new Date(),
): Promise<SeriesBuildResult> {
  const feed = posts.filter((p) => isFeedType(p.type) && p.slides.length > 0);
  const previous = new Map((deps.previous ?? []).map((p) => [`${p.contentId}@${p.version}`, p]));

  // 1. Covers measured without rendering; HTML / SVG ones rendered (chunks) when possible.
  const measured = new Map<string, { slide: SeriesSlide; facts: CanvasFacts | null }>();
  const toRender: RawSeriesPost[] = [];
  for (const p of feed) {
    const direct = coverSlide(p);
    if (direct) measured.set(p.contentId, direct);
    else if (deps.measure?.renderer && !isImageOnlySlide(p.slides[0]?.html ?? "")) toRender.push(p);
  }
  for (let i = 0; i < toRender.length; i += RENDER_CHUNK) {
    const chunk = toRender.slice(i, i + RENDER_CHUNK);
    const res = await measureSeriesPosts(
      chunk.map((p) => {
        const cover = p.slides[0] as RawSeriesPost["slides"][number];
        return {
          contentId: p.contentId,
          version: p.version,
          title: p.title,
          facts: [null],
          slides: [{ html: cover.html, width: cover.width, height: cover.height }],
        };
      }),
      { ...(deps.measure as SeriesMeasureDeps), renderPosts: chunk.length },
    );
    for (const [j, source] of res.sources.entries()) {
      const slide = source.slides?.[0];
      const p = chunk[j];
      if (slide && p) measured.set(p.contentId, { slide, facts: null });
    }
  }

  // 2. Pixels (and vision) for the rest.
  const inputs: PostFeatureInput[] = [];
  let visionCalls = 0;
  let pixels = 0;
  let reused = 0;
  const maxVision = deps.maxVision ?? MAX_VISION_PER_RUN;
  for (const p of feed) {
    deps.signal?.throwIfAborted();
    const m = measured.get(p.contentId) ?? null;
    const base: PostFeatureInput = {
      contentId: p.contentId,
      version: p.version,
      title: p.title,
      type: p.type,
      status: p.status,
      at: p.at,
      dated: p.dated,
      slides: p.slides.length,
      thumbnailAssetId: p.slides[0]?.renderedAssetId ?? null,
      archetype: p.archetype,
      pillar: p.pillar,
      caption: p.caption,
      measured: m?.slide ?? null,
      facts: m?.facts ?? null,
    };
    const asset = p.slides[0]?.renderedAssetId ?? null;
    // Canvas covers have their composited ground; others without a ground colour need pixels.
    const needsPixels = !m || (!m.facts && !m.slide.frame.background);
    let stats: ImageStats | null = null;
    if (needsPixels && asset) {
      const bytes = await deps.image(asset);
      if (bytes) {
        stats = await imageStats(bytes);
        if (stats) pixels++;
        if (!m) {
          const before = previous.get(`${p.contentId}@${p.version}`);
          if (before?.vision) {
            reused++;
            base.vision = {
              ground: before.ground ?? "light",
              device: before.device?.present ?? false,
              deviceModel: before.device?.model ?? null,
              photo: before.photo ?? false,
              headlineForm: before.headline?.form ?? null,
              headlinePlace: before.headline?.place ?? null,
              textAmount: before.textDensity ?? "medium",
              badge: null,
            };
          } else if (deps.vision && visionCalls < maxVision) {
            visionCalls++;
            try {
              base.vision = await deps.vision(bytes, p);
            } catch (error) {
              deps.signal?.throwIfAborted();
              deps.log?.(
                `series: vision read of ${p.contentId} failed: ${(error as Error).message}`,
              );
            }
          }
        }
      }
    }
    if (stats) base.image = stats;
    // A measured slide without a ground colour (an HTML gradient) takes the pixels' ground.
    inputs.push(base);
  }

  // 3. Categories: plans and titles first, then badges and captions name the others'.
  const first = inputs.map((i) => postFeatures(i));
  const categories = seriesCategories(
    first.map((f, i) => ({
      category: f.categorySource === "plan" || f.categorySource === "title" ? f.category : null,
      title: f.title,
      caption: inputs[i]?.caption ?? null,
    })),
  );
  const features = inputs.map((i) => {
    let f = postFeatures({ ...i, categories });
    // A measured cover without a ground colour: the render's edge decides.
    if (!f.ground && i.image) {
      const again = postFeatures({ ...i, measured: null, facts: null, categories });
      f = { ...f, ground: again.ground, groundColor: again.groundColor };
    }
    if (!f.category && i.caption) {
      const guess = guessSeriesCategory(categories, { text: `${i.title} ${i.caption}` });
      if (guess) f = { ...f, category: guess, categorySource: "caption" };
    }
    return f;
  });
  const captions = new Map(
    feed.flatMap((p) => (p.caption ? [[p.contentId, p.caption] as [string, string]] : [])),
  );
  const profile = buildSeriesProfile(features, { now, captions });
  return {
    profile,
    visionCalls,
    measured: measured.size,
    pixels,
    reused,
  };
}

/**
 * I3: the caption voice of a computed profile — its posts' captions (from the raw posts) with
 * their family, category and statistics (`metrics`: content id → the post's numbers).
 */
export function profileCaptionVoice(
  profile: SeriesProfileData,
  posts: readonly Pick<RawSeriesPost, "contentId" | "caption">[],
  metrics: ReadonlyMap<string, InsightMetrics> = new Map(),
): CaptionVoiceProfile | null {
  const captions = new Map(
    posts.flatMap((p) => (p.caption?.trim() ? [[p.contentId, p.caption] as [string, string]] : [])),
  );
  return seriesCaptionVoice(profile, captions, metrics);
}
