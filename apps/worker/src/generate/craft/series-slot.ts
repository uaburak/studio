/**
 * S4 / S5 (docs/PLAN-2026-11-25-seri-instagram.md): a new post's place in the brand's series and
 * what it must be, for the design calls and the judge.
 *
 * - The profile: the stored one (`brand.series_profile`), else — a brand whose profile was never
 *   computed — one built now from the series posts the design already loaded (no vision), and a
 *   recompute is asked for.
 * - The place: the post's plan date (or its schedule) among the brand's feed posts, else after
 *   the last one; posts of the same batch take consecutive places (S5): the plan's other items in
 *   the same gap (by date, then plan order), or — without a plan — the drafts made within
 *   `BATCH_WINDOW_MS` of it, in the order they were made.
 * - The requirement (`<series_slot>`): the ground class (with the brand's colour for it), the
 *   family and whether that family shows the app screen in a phone frame — a hard requirement in
 *   every engine's brief; the judge counts a break as P0.
 */
import {
  type BrandSeriesProfile,
  type ContentType,
  isFeedType,
  type Plan,
  SERIES_GROUND_LABEL,
  type SeriesGround,
  type SeriesProfileData,
  type SeriesSettings,
  type SeriesSlot,
  seriesSlot,
} from "@studio/contract";
import type { StudioApi } from "../../api.ts";
import { asData } from "../../prompt-data.ts";
import type { SeriesPost } from "./references.ts";
import { computeSeriesProfile, type RawSeriesPost } from "./series-profile-build.ts";

/** Drafts made this close to the post count as its batch (no plan). */
export const BATCH_WINDOW_MS = 30 * 60_000;

const GROUND_EN: Record<SeriesGround, string> = {
  dark: "DARK",
  light: "LIGHT",
  colour: "COLOURED",
  photo: "PHOTO",
};

export interface SeriesSlotContext {
  slot: SeriesSlot;
  profile: SeriesProfileData;
  settings: SeriesSettings;
  /** The batch peers placed before this post. */
  before: number;
  /** Where the profile came from. */
  source: "stored" | "built";
}

/**
 * How many posts of the same batch come before this one in its gap of the feed (S5). `items`:
 * the batch (plan items or drafts) with their date (null: none) and order; `mine` among them.
 */
export function batchBefore(
  profile: SeriesProfileData,
  items: readonly { contentId: string; date: string | null; order: number }[],
  mine: { contentId: string; date: string | null; order: number },
): number {
  const inFeed = new Set(profile.posts.map((p) => p.contentId));
  const day = (d: string | null) => (d ? (d.length === 10 ? `${d}T23:59:59.999Z` : d) : null);
  const myAt = day(mine.date);
  const feedAt = profile.posts.map((p) => p.at).sort();
  // The gap this post falls in: after the last feed post at or before it (or the end).
  const gapStart = myAt ? (feedAt.filter((a) => a <= myAt).at(-1) ?? "") : (feedAt.at(-1) ?? "");
  const sortKey = (i: { date: string | null; order: number }) =>
    [day(i.date) ?? "￿", i.order] as const;
  const [mineAt, mineOrder] = sortKey(mine);
  return items.filter((i) => {
    if (i.contentId === mine.contentId || inFeed.has(i.contentId)) return false;
    const [at, order] = sortKey(i);
    if (at < mineAt || (at === mineAt && order < mineOrder)) return at === "￿" || at > gapStart;
    return false;
  }).length;
}

async function batchOf(input: {
  api: StudioApi;
  brandId: string;
  contentId: string;
  planId?: string | null | undefined;
  date: string | null;
  profile: SeriesProfileData;
  signal: AbortSignal;
}): Promise<number> {
  const init = { signal: input.signal };
  if (input.planId) {
    const plan: Plan = await input.api.client.plans.get(input.planId, init);
    const items = plan.items
      .filter((i) => i.contentId && isFeedType(i.contentType) && i.status !== "skipped")
      .map((i) => ({ contentId: i.contentId as string, date: i.date, order: i.position }));
    const mine = items.find((i) => i.contentId === input.contentId);
    if (mine) return batchBefore(input.profile, items, mine);
  }
  if (input.date) return 0;
  const me = await input.api.client.contents.get(input.contentId, init);
  const t = Date.parse(me.createdAt);
  const drafts = [];
  for (const status of ["draft", "in_review"] as const) {
    const page = await input.api.client.contents.list(
      { brandId: input.brandId, status, limit: 100 },
      init,
    );
    drafts.push(...page.items);
  }
  const batch = drafts
    .filter(
      (c) =>
        isFeedType(c.type) &&
        Math.abs(Date.parse(c.createdAt) - t) <= BATCH_WINDOW_MS &&
        !c.deletedAt,
    )
    .sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id))
    .map((c, order) => ({ contentId: c.id, date: null, order }));
  const mine = batch.find((b) => b.contentId === input.contentId) ?? {
    contentId: input.contentId,
    date: null,
    order: batch.length,
  };
  return batchBefore(input.profile, batch, mine);
}

/**
 * Slots already found for a job (by its signal, then the post): the generate handler finds the
 * slot before the engine (a series-driven device frame, series-device.ts) and the engine's craft
 * session reuses it instead of reading the series again.
 */
const remembered = new WeakMap<AbortSignal, Map<string, SeriesSlotContext>>();

export function rememberSeriesSlot(
  signal: AbortSignal,
  contentId: string,
  ctx: SeriesSlotContext,
): void {
  const byPost = remembered.get(signal) ?? new Map<string, SeriesSlotContext>();
  byPost.set(contentId, ctx);
  remembered.set(signal, byPost);
}

/** The design's own posts as raw series posts (the fallback profile). */
function rawFromSeries(posts: readonly SeriesPost[]): RawSeriesPost[] {
  return posts.map((p) => ({
    contentId: p.contentId,
    version: p.version,
    title: p.title,
    type: p.type,
    status: p.status,
    at: p.updatedAt,
    dated: false,
    caption: null,
    pillar: null,
    archetype: p.design?.archetype ?? null,
    slides: (p.slides ?? []).map((s, i) => ({ ...s, renderedAssetId: p.renders[i] ?? null })),
  }));
}

/**
 * The post's slot, or null (a story / reel, no feed posts, or the series could not be read).
 * Never throws but for aborts.
 */
export async function loadSeriesSlot(input: {
  api: StudioApi;
  brandId: string;
  contentId: string;
  contentType: ContentType;
  title: string;
  brief: string;
  date?: string | null | undefined;
  pillar?: string | null | undefined;
  planId?: string | null | undefined;
  /** The series posts the design loaded (fallback profile). */
  posts: readonly SeriesPost[];
  imageMaxBytes: number;
  signal: AbortSignal;
  log?: ((line: string) => void) | undefined;
  /** Only the stored profile (no fallback, no recompute asked for): null without one. */
  storedOnly?: boolean | undefined;
}): Promise<SeriesSlotContext | null> {
  if (!isFeedType(input.contentType)) return null;
  const { api, signal } = input;
  const known = remembered.get(signal)?.get(input.contentId);
  if (known) return known;
  try {
    let stored: BrandSeriesProfile | null = null;
    try {
      stored = await api.client.brandSeries.get(input.brandId, { signal });
    } catch (error) {
      signal.throwIfAborted();
      input.log?.(`series profile unavailable: ${(error as Error).message}`);
    }
    let profile = stored?.profile ?? null;
    let source: SeriesSlotContext["source"] = "stored";
    if (!profile && input.storedOnly) return null;
    if (!profile) {
      source = "built";
      try {
        void api.client.brandSeries.refresh(input.brandId).catch(() => undefined);
      } catch {
        // An older API without the route: the fallback below still works.
      }
      if (input.posts.length === 0) return null;
      profile = (
        await computeSeriesProfile(rawFromSeries(input.posts), {
          image: async (assetId) => {
            try {
              return (await api.downloadAsset(assetId, { maxBytes: input.imageMaxBytes, signal }))
                .bytes;
            } catch {
              signal.throwIfAborted();
              return null;
            }
          },
          signal,
        })
      ).profile;
    }
    const settings = stored?.settings ?? {
      disabledFamilies: [],
      rhythm: "auto",
      customGrounds: [],
    };
    let before = 0;
    try {
      if (!profile.posts.some((p) => p.contentId === input.contentId))
        before = await batchOf({
          api,
          brandId: input.brandId,
          contentId: input.contentId,
          planId: input.planId,
          date: input.date ?? null,
          profile,
          signal,
        });
    } catch (error) {
      signal.throwIfAborted();
      input.log?.(`series batch unknown: ${(error as Error).message}`);
    }
    // A post already in the feed (redesigned) keeps its own place.
    const own = profile.posts.find((p) => p.contentId === input.contentId);
    const slot = seriesSlot(
      profile,
      {
        contentId: input.contentId,
        type: input.contentType,
        at: input.date ?? own?.at ?? null,
        before,
        category: input.pillar ?? null,
        text: `${input.title} ${input.brief}`,
      },
      settings,
    );
    return slot ? { slot, profile, settings, before, source } : null;
  } catch (error) {
    signal.throwIfAborted();
    input.log?.(`series slot skipped: ${(error as Error).message}`);
    return null;
  }
}

/** The family's reference posts (newest first) for the design call. */
export function familyExamples(
  ctx: SeriesSlotContext,
  max = 2,
): { contentId: string; title: string; assetId: string }[] {
  const id = ctx.slot.family?.id;
  if (!id) return [];
  const family = ctx.profile.families.find((f) => f.id === id);
  return (family?.examples ?? [])
    .flatMap((e) =>
      e.thumbnailAssetId
        ? [{ contentId: e.contentId, title: e.title, assetId: e.thumbnailAssetId }]
        : [],
    )
    .slice(0, max);
}

/** The `<series_slot>` block: the hard requirement of this post's place (English, data quoted). */
export function seriesSlotBlock(ctx: SeriesSlotContext): string | null {
  const { slot, profile } = ctx;
  if (!slot.ground && !slot.family) return null;
  const lines: string[] = [];
  const prev = slot.previous;
  lines.push(
    `This post is #${slot.position} in the brand's feed${prev ? `, right after "${asData(prev.title.slice(0, 80))}" (${prev.ground ? `${SERIES_GROUND_LABEL[prev.ground]} / ${prev.ground}` : "ground unknown"} ground)` : ""}${ctx.before ? `; ${ctx.before} post(s) of the same batch come before it` : ""}${slot.category ? `; category "${asData(slot.category)}"` : ""}.`,
  );
  if (slot.ground) {
    const g = slot.ground;
    lines.push(
      `- Ground: ${GROUND_EN[g.value]}${g.color ? ` (the brand's ${g.value} ground is ${g.color})` : ""}. Why: ${asData(g.reason)} (confidence ${g.confidence}). The whole background of the cover must read as ${g.value}; ${g.value === "dark" ? "light text on it" : g.value === "light" ? "dark text on it" : "keep the text readable on it"}. Inner slides of a carousel follow the cover's ground.`,
    );
  }
  if (slot.family) {
    const f = slot.family;
    const family = profile.families.find((x) => x.id === f.id);
    const rules = family?.rules.map((r) => asData(r)).join("; ") ?? "";
    lines.push(
      `- Family: "${asData(f.name)}" (${family?.count ?? "?"} earlier posts; ${rules}). Why: ${asData(f.reason)} (confidence ${f.confidence}). Build it the way this family's reference posts are built (they are attached first and marked as this family).`,
    );
    if (f.device)
      lines.push(
        `- Device frame: this family shows the app's screen inside a phone frame${f.deviceModel ? ` (${asData(f.deviceModel)})` : ""}, large, as its reference posts do. Put the product's screen in a phone mockup the same way (a picture of the app's screen with the phone's rounded frame around it; when no screenshot is available, build the screen from the brand's UI elements inside the phone frame). A post of this family without the phone is wrong.`,
      );
    else if (family?.kind !== "device" && profile.families.some((x) => x.kind === "device"))
      lines.push("- No phone frame: this family does not use one.");
  }
  lines.push(
    "These are hard requirements learned from the brand's earlier posts: the judge treats a break as P0. They decide the ground, the family's layout and the device frame; the brief decides the content.",
  );
  return ["<series_slot>", ...lines, "</series_slot>"].join("\n");
}
