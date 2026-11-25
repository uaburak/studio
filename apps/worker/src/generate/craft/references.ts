/**
 * Reference images for the design calls ("show the model the brand's series"):
 *
 * 1. The brand's own posts — the series new posts continue (docs/DENETIM-2026-11-25.md, K4):
 *    Studio posts the owner approved, scheduled or published, newest first, at most
 *    `MAX_BRAND_REFERENCES` images; posts of the same type come first (a carousel for a carousel)
 *    and a carousel brings its inner slides too; the brand kit's sample posts fill what is left.
 *    The candidates (lists, versions, image bytes) are cached per brand for a short while, so the
 *    variants of one request and a batch of plan items do not fetch them again.
 * 2. A curated set per archetype, from folders the owner fills by hand (never downloaded):
 *    `<state dir>/references/<archetype>/*.png|jpg|jpeg|webp` (the Mac app's worker folder:
 *    `~/Library/Application Support/Studio/worker/references/…`), `STUDIO_REFERENCES_DIR`, and
 *    the repo's `agent/references/<archetype>/` (development). Empty or missing folders are fine.
 *
 * Besides the images, the series gives the design calls the last posts' design directions
 * (archetypes, so the next one rotates within the series) and the posts' slides — canvas facts,
 * HTML, SVG and code slides — that series-measure.ts / series.ts turn into measured series rules.
 */
import { existsSync } from "node:fs";
import { readdir, readFile, stat } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  ApiError,
  type ContentType,
  DEFAULT_SERIES_CONSISTENCY,
  type SeriesConsistency,
  type VersionDesign,
} from "@studio/contract";
import { type CanvasFacts, readCanvas } from "@studio/design-kit/canvas";
import type { StudioApi } from "../../api.ts";
import type { ClaudeContentBlock } from "../../claude/runner.ts";
import { prepareModelImage } from "../../media.ts";
import { asData } from "../../prompt-data.ts";

export interface ReferenceImage {
  kind: "brand-sample" | "brand-post" | "curated";
  /** Short label for the prompt ("The brand's published post …"). */
  label: string;
  /** Asset id or file path (traceability). */
  source: string;
  bytes: Uint8Array;
}

/** Most brand images attached to a design call (posts first, kit samples last). */
export const MAX_BRAND_REFERENCES = 6;
/** Most images one carousel brings when a carousel is designed (cover + inner slides). */
export const MAX_SLIDES_PER_CAROUSEL = 3;
/** Most curated references per archetype. */
export const MAX_CURATED_REFERENCES = 2;
/** Brand posts whose versions are read (references, recent directions, canvas facts). */
export const MAX_SERIES_POSTS = 10;
/** How long a brand's candidates are reused (one batch of jobs). */
export const SERIES_CACHE_TTL_MS = 3 * 60_000;
const MAX_FILE_BYTES = 12 * 1024 * 1024;
const IMAGE_FILE = /\.(png|jpe?g|webp)$/i;
const POST_STATUSES = ["published", "scheduled", "approved"] as const;
type PostStatus = (typeof POST_STATUSES)[number];

/** `agent/references` above `from` (at most 8 levels), or null. */
export function findRepoReferencesDir(
  from = path.dirname(fileURLToPath(import.meta.url)),
): string | null {
  let dir = from;
  for (let i = 0; i < 8; i++) {
    const candidate = path.join(dir, "agent", "references");
    if (existsSync(candidate)) return candidate;
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return null;
}

/** The curated reference folders, the owner's first. */
export function curatedReferenceDirs(input: {
  stateDir: string;
  env?: NodeJS.ProcessEnv | undefined;
  repoDir?: string | null | undefined;
}): string[] {
  const dirs = [
    path.join(input.stateDir, "references"),
    input.env?.STUDIO_REFERENCES_DIR?.trim() || null,
    input.repoDir === undefined ? findRepoReferencesDir() : input.repoDir,
  ].filter((d): d is string => Boolean(d));
  return [...new Set(dirs)];
}

/** Up to `max` curated images for an archetype (file name order); missing folders are fine. */
export async function loadCuratedReferences(
  dirs: readonly string[],
  archetype: string,
  max = MAX_CURATED_REFERENCES,
): Promise<ReferenceImage[]> {
  if (!/^[a-z0-9-]+$/.test(archetype)) return [];
  const out: ReferenceImage[] = [];
  for (const dir of dirs) {
    const folder = path.join(dir, archetype);
    let names: string[];
    try {
      names = (await readdir(folder)).filter((n) => IMAGE_FILE.test(n) && !n.startsWith("."));
    } catch {
      continue;
    }
    for (const name of names.sort()) {
      if (out.length >= max) return out;
      const file = path.join(folder, name);
      try {
        const info = await stat(file);
        if (!info.isFile() || info.size > MAX_FILE_BYTES) continue;
        out.push({
          kind: "curated",
          label: `Curated reference for the ${archetype} archetype (${name})`,
          source: file,
          bytes: new Uint8Array(await readFile(file)),
        });
      } catch {
        // unreadable file: skip
      }
    }
  }
  return out;
}

// --- the brand's series ---------------------------------------------------------------------------

/** One of the brand's approved / scheduled / published posts, as the series sees it. */
export interface SeriesPost {
  contentId: string;
  title: string;
  type: ContentType;
  status: PostStatus;
  updatedAt: string;
  version: number;
  /** The design direction its version was built from (when Studio stored one). */
  design: VersionDesign | null;
  /** Each slide's render (asset id, null when not rendered). */
  renders: (string | null)[];
  /** Each slide's canvas facts (posts made or saved on Wecra's canvas; null otherwise). */
  facts: (CanvasFacts | null)[];
  /** The slides (HTML, size), measured for the series rules (series-measure.ts). */
  slides?: { html: string; width: number; height: number }[];
}

/** A recent post's design, newest first (what the next direction rotates away from). */
export interface RecentDesign {
  title: string;
  type: ContentType;
  direction: string | null;
  archetype: string | null;
}

export interface BrandSeries {
  references: ReferenceImage[];
  /** The last posts' directions (newest first; only those with a stored one). */
  recent: RecentDesign[];
  /** The posts read (newest first), with their canvas facts. */
  posts: SeriesPost[];
}

interface SeriesCandidates {
  posts: SeriesPost[];
  samples: { assetId: string; caption: string | null }[];
}

interface CacheEntry {
  at: number;
  candidates: Promise<SeriesCandidates>;
  bytes: Map<string, Promise<Uint8Array | null>>;
}

const cache = new Map<string, CacheEntry>();

/** Forget every cached series (tests; a brand's posts changed a lot). */
export function clearBrandSeriesCache(): void {
  cache.clear();
}

type ListItem = Awaited<ReturnType<StudioApi["client"]["contents"]["list"]>>["items"][number];

async function readCandidates(input: {
  api: StudioApi;
  brandId: string;
  signal: AbortSignal;
  log?: ((line: string) => void) | undefined;
}): Promise<SeriesCandidates> {
  const { api, signal } = input;
  let samples: SeriesCandidates["samples"] = [];
  try {
    const kit = await api.client.brandKits.get(input.brandId, { signal });
    samples = kit.samples.map((s) => ({ assetId: s.assetId, caption: s.caption?.trim() || null }));
  } catch (error) {
    signal.throwIfAborted();
    if (!(error instanceof ApiError && error.status === 404))
      input.log?.(`brand kit references unavailable: ${(error as Error).message}`);
  }
  const items: { item: ListItem; status: PostStatus }[] = [];
  for (const status of POST_STATUSES) {
    try {
      const page = await api.client.contents.list(
        { brandId: input.brandId, status, limit: 20 },
        { signal },
      );
      for (const item of page.items) items.push({ item, status });
    } catch (error) {
      signal.throwIfAborted();
      input.log?.(
        `brand posts (${status}) for references unavailable: ${(error as Error).message}`,
      );
    }
  }
  // Newest first, whatever the status (K4): the series as it is now.
  const sorted = items
    .filter(({ item }) => item.currentVersion && item.type !== "reel")
    .sort((a, b) => b.item.updatedAt.localeCompare(a.item.updatedAt))
    .slice(0, MAX_SERIES_POSTS);
  const posts: SeriesPost[] = [];
  for (const { item, status } of sorted) {
    try {
      const v = await api.client.contents.versions.get(
        item.id,
        (item.currentVersion as { version: number }).version,
        { signal },
      );
      posts.push({
        contentId: item.id,
        title: item.title,
        type: item.type,
        status,
        updatedAt: item.updatedAt,
        version: v.version,
        design: v.design ?? null,
        renders: v.slides.map((s) => s.renderedAssetId ?? null),
        facts: v.slides.map((s) => {
          const canvas = readCanvas(s.html);
          return canvas.kind === "facts" ? canvas.facts : null;
        }),
        slides: v.slides.map((s) => ({ html: s.html, width: s.width, height: s.height })),
      });
    } catch (error) {
      signal.throwIfAborted();
      input.log?.(`reference post ${item.id} skipped: ${(error as Error).message}`);
    }
  }
  return { posts, samples };
}

/** How long the shared reads may take (they are not tied to one job's signal). */
const SHARED_READ_TIMEOUT_MS = 120_000;

function entryFor(
  input: Omit<Parameters<typeof readCandidates>[0], "signal">,
  now: number,
): CacheEntry {
  const hit = cache.get(input.brandId);
  if (hit && now - hit.at < SERIES_CACHE_TTL_MS) return hit;
  // Read once for every job of the batch (with its own time limit: a job that ends must not end
  // the read the others wait for); a failed read is not kept.
  const entry: CacheEntry = {
    at: now,
    candidates: readCandidates({ ...input, signal: AbortSignal.timeout(SHARED_READ_TIMEOUT_MS) }),
    bytes: new Map(),
  };
  entry.candidates.catch(() => {
    if (cache.get(input.brandId) === entry) cache.delete(input.brandId);
  });
  cache.set(input.brandId, entry);
  for (const [key, e] of cache) if (now - e.at >= SERIES_CACHE_TTL_MS) cache.delete(key);
  return entry;
}

/** The order posts are shown in: the same type first (newest first within), then the rest. */
export function seriesOrder(posts: readonly SeriesPost[], type: ContentType): SeriesPost[] {
  const same = (p: SeriesPost) =>
    type === "carousel"
      ? p.type === "carousel"
      : type === "story"
        ? p.type === "story"
        : p.type === "post";
  return [...posts.filter(same), ...posts.filter((p) => !same(p))];
}

/**
 * Which slides of which posts become references (K4): newest first, the same type first; a
 * carousel brings its cover and, when a carousel is designed, inner slides (the second and the
 * closing one); inner slides of other carousels fill what is left. Pure (tests).
 */
export function pickSeriesSlides(
  posts: readonly SeriesPost[],
  type: ContentType,
  max: number,
): { post: SeriesPost; slide: number }[] {
  const out: { post: SeriesPost; slide: number }[] = [];
  const taken = new Set<string>();
  const add = (post: SeriesPost, slide: number) => {
    const key = `${post.contentId}:${slide}`;
    if (out.length >= max || taken.has(key) || !post.renders[slide]) return;
    taken.add(key);
    out.push({ post, slide });
  };
  const inner = (p: SeriesPost) => {
    const n = p.renders.length;
    return [...new Set([1, n - 1].filter((i) => i >= 1 && i < n))].slice(
      0,
      MAX_SLIDES_PER_CAROUSEL - 1,
    );
  };
  for (const post of seriesOrder(posts, type)) {
    add(post, 0);
    if (type === "carousel" && post.type === "carousel") for (const i of inner(post)) add(post, i);
  }
  for (const post of seriesOrder(posts, type))
    if (post.type === "carousel") for (const i of inner(post)) add(post, i);
  return out;
}

function postLabel(post: SeriesPost, slide: number): string {
  const n = post.renders.length;
  const where = n > 1 ? `, slide ${slide + 1} of ${n}` : "";
  return `The brand's ${post.status} ${post.type} "${post.title.slice(0, 80)}"${where}`;
}

/**
 * The brand's series for one design (see the top). Posts in `exclude` (the post being designed,
 * its variants) are skipped. Never throws but for aborts.
 */
export async function loadBrandSeries(input: {
  api: StudioApi;
  brandId: string;
  /** The type of the post being designed (same-type posts first). */
  contentType?: ContentType | undefined;
  exclude?: readonly string[];
  max?: number;
  maxBytes: number;
  signal: AbortSignal;
  log?: (line: string) => void;
  now?: number;
}): Promise<BrandSeries> {
  const max = input.max ?? MAX_BRAND_REFERENCES;
  const { api, signal } = input;
  signal.throwIfAborted();
  const entry = entryFor(
    { api, brandId: input.brandId, ...(input.log ? { log: input.log } : {}) },
    input.now ?? Date.now(),
  );
  let candidates: SeriesCandidates;
  try {
    candidates = await entry.candidates;
  } catch (error) {
    signal.throwIfAborted();
    input.log?.(`brand series unavailable: ${(error as Error).message}`);
    return { references: [], recent: [], posts: [] };
  }
  signal.throwIfAborted();
  const download = (assetId: string): Promise<Uint8Array | null> => {
    let p = entry.bytes.get(assetId);
    if (!p) {
      p = api
        .downloadAsset(assetId, {
          maxBytes: input.maxBytes,
          signal: AbortSignal.timeout(SHARED_READ_TIMEOUT_MS),
        })
        .then((r) => r.bytes)
        .catch((error: unknown) => {
          entry.bytes.delete(assetId);
          input.log?.(`reference ${assetId} could not be read: ${(error as Error).message}`);
          return null;
        });
      entry.bytes.set(assetId, p);
    }
    return p;
  };
  const exclude = new Set(input.exclude ?? []);
  const posts = candidates.posts.filter((p) => !exclude.has(p.contentId));
  const references: ReferenceImage[] = [];
  for (const { post, slide } of pickSeriesSlides(posts, input.contentType ?? "post", max)) {
    const assetId = post.renders[slide] as string;
    const bytes = await download(assetId);
    signal.throwIfAborted();
    if (!bytes) continue;
    references.push({ kind: "brand-post", label: postLabel(post, slide), source: assetId, bytes });
  }
  // The kit's sample posts (the owner's real posts outside Studio) fill what is left.
  for (const sample of candidates.samples) {
    if (references.length >= max) break;
    const bytes = await download(sample.assetId);
    signal.throwIfAborted();
    if (!bytes) continue;
    references.push({
      kind: "brand-sample",
      label: `The brand's own published post (brand kit sample)${sample.caption ? `, caption: "${sample.caption.slice(0, 160)}"` : ""}`,
      source: sample.assetId,
      bytes,
    });
  }
  const recent = posts
    .filter((p) => p.design && (p.design.archetype || p.design.direction))
    .slice(0, 6)
    .map((p) => ({
      title: p.title,
      type: p.type,
      direction: p.design?.direction ?? null,
      archetype: p.design?.archetype ?? null,
    }));
  return { references, recent, posts };
}

/** The brand's references only (see `loadBrandSeries`). */
export async function loadBrandReferences(
  input: Parameters<typeof loadBrandSeries>[0],
): Promise<ReferenceImage[]> {
  return (await loadBrandSeries(input)).references;
}

/** What a reference is for, by kind and the brand's series setting. */
export function referenceInstruction(
  kind: ReferenceImage["kind"],
  series: SeriesConsistency = DEFAULT_SERIES_CONSISTENCY,
): string {
  if (kind === "curated")
    return "Take its grammar (scale, proportion, hierarchy, texture) as the quality bar; never its content, copy or brand.";
  return series === "strict"
    ? "It is part of this brand's series: keep its grid and margins, type scale and faces, logo / sign-off position, colour usage and recurring elements; vary the content and the layout pattern for this post's type. Never repeat its copy."
    : "It shows this brand's level and feel: keep its colours and type and match or beat its quality; the layout may differ. Never repeat its copy.";
}

/** The references as prompt blocks (label + image), with what they are for. */
export async function referenceBlocks(
  refs: readonly ReferenceImage[],
  maxEdge: number,
  options: { series?: SeriesConsistency; rules?: string | null } = {},
): Promise<{ blocks: ClaudeContentBlock[]; names: string[] }> {
  const blocks: ClaudeContentBlock[] = [];
  const names: string[] = [];
  for (const [i, r] of refs.entries()) {
    const img = await prepareModelImage(r.bytes, { maxEdge, quality: 80 });
    if (!img) continue;
    const name = `reference-${i + 1}`;
    names.push(`${name} (${r.kind})`);
    blocks.push({
      type: "text",
      text: `${name}: ${asData(r.label)}. ${referenceInstruction(r.kind, options.series)}`,
    });
    blocks.push({ type: "image", mediaType: img.mediaType, data: img.data });
  }
  const rules = options.rules?.trim();
  if (rules) blocks.unshift({ type: "text", text: rules });
  return { blocks, names };
}
