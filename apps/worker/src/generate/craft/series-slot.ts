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
  assignSeriesFamily,
  type BrandSeriesProfile,
  type ContentType,
  isFeedType,
  type Plan,
  SERIES_GROUND_LABEL,
  type SeriesFamily,
  type SeriesFamilyKind,
  type SeriesGround,
  type SeriesHeadlineForm,
  type SeriesPlace,
  type SeriesProfileData,
  type SeriesSettings,
  type SeriesSlot,
  type SeriesTextDensity,
  seriesKind,
  seriesSlot,
} from "@studio/contract";
import type { CanvasFacts } from "@studio/design-kit/canvas";
import type { StudioApi } from "../../api.ts";
import { asData } from "../../prompt-data.ts";
import type { SeriesPost } from "./references.ts";
import type { SeriesSlide } from "./series.ts";
import {
  type CategoryModel,
  inferSeriesCategory,
  type SeriesCategoryInference,
} from "./series-category.ts";
import { slideFeatures } from "./series-features.ts";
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
  /** The post's category as inferred before the design (null: none known). */
  category?: SeriesCategoryInference | null | undefined;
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

/** Draft statuses a batch is read from (the generator and the offline report alike). */
export const BATCH_STATUSES = ["draft", "in_review"] as const;

/** A post that may be a batch peer (a content as the API or the database gives it). */
export interface BatchCandidate {
  id: string;
  type: string;
  status: string;
  createdAt: string;
  deletedAt?: string | null | undefined;
}

/**
 * S5 without a plan: how many drafts of the post's batch come before it — feed drafts (not
 * deleted, `BATCH_STATUSES`) made within `BATCH_WINDOW_MS` of it, in the order they were made.
 * The one rule the generator (`loadSeriesSlot`) and the offline report
 * (scripts/series-profile.ts) share.
 */
export function draftBatchBefore(
  profile: SeriesProfileData,
  drafts: readonly BatchCandidate[],
  me: { id: string; createdAt: string },
): number {
  const t = Date.parse(me.createdAt);
  const statuses = new Set<string>(BATCH_STATUSES);
  const batch = drafts
    .filter(
      (c) =>
        isFeedType(c.type) &&
        statuses.has(c.status) &&
        !c.deletedAt &&
        Math.abs(Date.parse(c.createdAt) - t) <= BATCH_WINDOW_MS,
    )
    .sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id))
    .map((c, order) => ({ contentId: c.id, date: null, order }));
  const mine = batch.find((b) => b.contentId === me.id) ?? {
    contentId: me.id,
    date: null,
    order: batch.length,
  };
  return batchBefore(profile, batch, mine);
}

/** A plan item as the batch reads it. */
export interface BatchPlanItem {
  contentId: string | null;
  contentType: string;
  status: string;
  date: string | null;
  position: number;
}

/**
 * S5 with a plan: how many of the plan's feed items come before the post in its gap (null: the
 * post is not one of the plan's items).
 */
export function planBatchBefore(
  profile: SeriesProfileData,
  planItems: readonly BatchPlanItem[],
  contentId: string,
): number | null {
  const items = planItems
    .filter((i) => i.contentId && isFeedType(i.contentType) && i.status !== "skipped")
    .map((i) => ({ contentId: i.contentId as string, date: i.date, order: i.position }));
  const mine = items.find((i) => i.contentId === contentId);
  return mine ? batchBefore(profile, items, mine) : null;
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
    const before = planBatchBefore(input.profile, plan.items, input.contentId);
    if (before !== null) return before;
  }
  if (input.date) return 0;
  const me = await input.api.client.contents.get(input.contentId, init);
  const drafts = [];
  for (const status of BATCH_STATUSES) {
    const page = await input.api.client.contents.list(
      { brandId: input.brandId, status, limit: 100 },
      init,
    );
    drafts.push(...page.items);
  }
  return draftBatchBefore(input.profile, drafts, { id: me.id, createdAt: me.createdAt });
}

/**
 * The slot of a post once its batch place and category are known: the one call the generator
 * and the offline report make (a post already in the feed — a redesign — keeps its own place).
 * `category`: as inferred before the design (series-category.ts, which also covers the
 * contract's word guess); null leaves the slot without a category rule — no second, weaker guess
 * from the text.
 */
export function resolveSeriesSlot(
  profile: SeriesProfileData,
  settings: SeriesSettings,
  target: {
    contentId: string;
    type: string;
    date?: string | null | undefined;
    before: number;
    category: string | null;
  },
): SeriesSlot | null {
  const own = profile.posts.find((p) => p.contentId === target.contentId);
  return seriesSlot(
    profile,
    {
      contentId: target.contentId,
      type: target.type,
      at: target.date ?? own?.at ?? null,
      before: target.before,
      category: target.category,
      text: null,
    },
    settings,
  );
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
  /** The post's caption (the category inference reads it too). */
  caption?: string | null | undefined;
  /** The cheap category call (series-category.ts); absent / null: the keyword guess. */
  categoryModel?: CategoryModel | null | undefined;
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
    // The category before the design (plan pillar, title, song pattern, model, keywords).
    const category = await inferSeriesCategory({
      profile,
      contentId: input.contentId,
      post: {
        title: input.title,
        brief: input.brief,
        caption: input.caption ?? null,
        pillar: input.pillar ?? null,
      },
      model: input.categoryModel ?? null,
      signal,
      log: input.log,
    });
    if (category)
      input.log?.(
        `series category "${category.category}" (${category.source}, ${category.confidence}): ${category.reason}`,
      );
    const slot = resolveSeriesSlot(profile, settings, {
      contentId: input.contentId,
      type: input.contentType,
      date: input.date ?? null,
      before,
      category: category?.category ?? input.pillar ?? null,
    });
    return slot ? { slot, profile, settings, before, source, category } : null;
  } catch (error) {
    signal.throwIfAborted();
    input.log?.(`series slot skipped: ${(error as Error).message}`);
    return null;
  }
}

/** Reference posts of an image-only family (photos from Instagram): its look is only in them. */
export const IMAGE_FAMILY_EXAMPLES = 4;

/** Whether most of a family's posts are image-only (an Instagram import: no design to measure). */
export function isImageOnlyFamily(profile: SeriesProfileData, familyId: string): boolean {
  const posts = profile.posts.filter((p) => p.family === familyId);
  return posts.length > 0 && posts.filter((p) => p.source === "image").length * 2 >= posts.length;
}

/**
 * The family's reference posts (newest first) for the design call: `max` of them, or
 * `IMAGE_FAMILY_EXAMPLES` for an image-only family (its pictures are all there is of its look).
 */
export function familyExamples(
  ctx: SeriesSlotContext,
  max = 2,
): { contentId: string; title: string; assetId: string }[] {
  const id = ctx.slot.family?.id;
  if (!id) return [];
  const family = ctx.profile.families.find((f) => f.id === id);
  const n = isImageOnlyFamily(ctx.profile, id) ? Math.max(max, IMAGE_FAMILY_EXAMPLES) : max;
  return (family?.examples ?? [])
    .flatMap((e) =>
      e.thumbnailAssetId
        ? [{ contentId: e.contentId, title: e.title, assetId: e.thumbnailAssetId }]
        : [],
    )
    .slice(0, n);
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
    if (family)
      lines.push(
        `- The family's defining features (measured on the cover after you finish; another family is P0): ${familyDefinition(family, profile.families)}`,
      );
    if (f.device)
      lines.push(
        `- Device frame: this family shows the app's screen inside a phone frame${f.deviceModel ? ` (${asData(f.deviceModel)})` : ""}, large, as its reference posts do. Put the product's screen in a phone mockup the same way (a picture of the app's screen with the phone's rounded frame around it; when no screenshot is available, build the screen from the brand's UI elements inside the phone frame). A post of this family without the phone is wrong.`,
      );
    else if (family?.kind !== "device" && profile.families.some((x) => x.kind === "device"))
      lines.push("- No phone frame: this family does not use one.");
  }
  if (slot.category)
    lines.push(
      `- Category: "${asData(slot.category)}". When the cover carries a category badge / eyebrow (as the brand's posts do), it reads exactly "${asData(slot.category)}" — never another of the brand's categories.`,
    );
  lines.push(
    "These are hard requirements learned from the brand's earlier posts: the judge treats a break as P0. They decide the ground, the family's layout and the device frame; the brief decides the content.",
  );
  return ["<series_slot>", ...lines, "</series_slot>"].join("\n");
}

const FORM_EN: Record<SeriesHeadlineForm, string> = {
  single: "ONE single line",
  stack: "a stack of several lines",
};
const PLACE_EN: Record<SeriesPlace, string> = {
  top: "top third",
  middle: "middle third",
  bottom: "bottom third",
};
const KIND_EN: Record<SeriesFamilyKind, string> = {
  device: "the app's screen in a phone frame, large",
  photo: "a large photo carries the design (it covers at least a third of the slide)",
  graphic: "a graphic post — type and shapes, NO phone frame, NO large photo",
};
const DENSITY_EN: Record<SeriesTextDensity, string> = {
  low: "little text (under ~80 characters)",
  medium: "a medium amount of text (~80–180 characters)",
  high: "much text (over ~180 characters)",
};

/**
 * What makes a family itself, in checkable words (English, for the brief and the judge): its
 * kind, its headline's form and place (what sets it apart from the brand's other families of the
 * same kind), its text amount.
 */
export function familyDefinition(family: SeriesFamily, all: readonly SeriesFamily[] = []): string {
  const parts = [`layout: ${KIND_EN[family.kind]}`];
  if (family.headline) {
    const { form, place } = family.headline;
    parts.push(
      `headline (the biggest text): ${FORM_EN[form]} in the ${PLACE_EN[place]} of the cover${
        form === "single"
          ? " — if it does not fit on one line, shorten it or set it smaller; never let it wrap onto a second line (secondary words go in a smaller line below)"
          : " — the headline breaks over two to four lines, stacked"
      }`,
    );
    const siblings = all.filter((f) => f.id !== family.id && f.kind === family.kind && f.headline);
    if (siblings.length)
      parts.push(
        `NOT ${siblings.map((f) => `"${asData(f.name)}" (${FORM_EN[f.headline?.form ?? "stack"]} in the ${PLACE_EN[f.headline?.place ?? "top"]})`).join(" or ")}`,
      );
  }
  if (family.textDensity) parts.push(DENSITY_EN[family.textDensity]);
  return `${parts.join("; ")}.`;
}

/**
 * The deterministic family check (P0s, English, for the fix passes): the cover as measured (the
 * series profile's own feature extractor, series-features.ts) is assigned to the brand's nearest
 * family the way the profile assigns a draft; when that is not the slot's family, the cover breaks
 * its place. A slot without a family, a phone-frame family (the device frame check covers it) or
 * a cover whose kind / headline cannot be read is never flagged.
 */
const FAMILY_ISSUE = "P0 series family";

/** Whether an issue line is the family check's (the engines' device frame gate leaves it out). */
export function isSeriesFamilyIssue(line: string): boolean {
  return line.startsWith(FAMILY_ISSUE);
}

export type SeriesFamilyCheck = (
  cover: SeriesSlide | null | undefined,
  options?: { facts?: CanvasFacts | null | undefined },
) => string[];

export function seriesFamilyIssues(
  ctx: Pick<SeriesSlotContext, "slot" | "profile" | "settings">,
  cover: SeriesSlide | null | undefined,
  options: { facts?: CanvasFacts | null | undefined } = {},
): string[] {
  const want = ctx.slot.family;
  if (!want || !cover) return [];
  const family = ctx.profile.families.find((f) => f.id === want.id);
  if (!family || family.kind === "device") return [];
  const off = new Set(ctx.settings.disabledFamilies);
  const families = ctx.profile.families.filter((f) => !off.has(f.id) || f.id === family.id);
  const f = slideFeatures(cover, { facts: options.facts ?? null });
  const post = {
    device: f.device,
    photo: f.photo || f.ground === "photo",
    headline: f.headline,
  };
  const kind = seriesKind(post);
  if (!kind) return [];
  const need = familyDefinition(family, ctx.profile.families);
  if (kind !== family.kind)
    return [
      `P0 series family: the cover is ${kind === "device" ? "a phone-frame post" : kind === "photo" ? "photo-led (a large photo)" : "a graphic post"}, but this post's place requires the family "${asData(family.name)}" — ${need} Rebuild the cover as that family's reference posts are built.`,
    ];
  if (!f.headline || !family.headline) return [];
  const got = assignSeriesFamily(post, families);
  if (!got || got === family.id) return [];
  const other = families.find((x) => x.id === got);
  const what: string[] = [];
  if (f.headline.form !== family.headline.form)
    what.push(
      f.headline.form === "stack"
        ? "the headline wraps onto several lines"
        : "the headline is a single line",
    );
  if (f.headline.place !== family.headline.place)
    what.push(`the headline sits in the ${PLACE_EN[f.headline.place]}`);
  return [
    `P0 series family: the cover reads as the family "${asData(other?.name ?? got)}"${what.length ? ` (${what.join(", ")})` : ""}, but this post's place requires "${asData(family.name)}" — ${need} Fix the headline${f.headline.form !== family.headline.form && family.headline.form === "single" ? " onto one line (shorter words or a smaller size, a wider box)" : ""} as the family's reference posts do.`,
  ];
}
