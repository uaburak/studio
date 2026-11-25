import { z } from "zod";
import { buildCaptionVoice, type CaptionVoicePost, CaptionVoiceProfile } from "./caption-voice.ts";
import { EntityId, Timestamp } from "./common.ts";
import { ContentStatus, ContentType } from "./content.ts";
import type { InsightMetrics } from "./insights.ts";
import { normalizeTurkish, topicWords } from "./similarity.ts";

/*
 * The brand's series profile (docs/PLAN-2026-11-25-seri-instagram.md, Faz S): what a brand's
 * earlier posts look like one by one and in order, so a new post continues the series.
 *
 * - S1 `SeriesPostFeatures`: one fixed record per feed post (ground class, colours, layout,
 *   device frame, photo or graphic, text density, category, publish order). The worker measures
 *   it (canvas facts, HTML / SVG / code measurements, the render's pixels, a vision pass for
 *   image-only posts) and keeps it per version.
 * - S2 `SeriesFamily`: posts grouped by explainable features — the kind (device frame / photo /
 *   graphic) and the headline's form and place — with their share, examples, rules and topics.
 * - S3 `SeriesRhythmRule`: only reliable temporal patterns become rules (thresholds below):
 *   alternation (A-B-A-B), short cycles (A-B-C) of the ground class, the family or the device
 *   frame, and category → family mappings.
 * - S4 / S5 `seriesSlot`: where a new post falls in the brand's feed (its scheduled / plan date,
 *   else after the last post; posts of the same batch take consecutive places) and what that place
 *   expects (ground, family, device frame).
 *
 * Everything here is pure (no I/O): the API, the worker and the apps share it.
 */

export const SERIES_PROFILE_VERSION = 1;

/** Feed posts the rhythm reads (newest last): older posts do not decide today's rhythm. */
export const SERIES_RHYTHM_WINDOW = 36;
/** A temporal rule needs at least this many checked pairs (alternation: 7 posts in a row). */
export const SERIES_MIN_CHECKED = 6;
/** ... and this share of them must follow it. */
export const SERIES_MIN_CONFIDENCE = 0.85;
/** A category → family rule needs this many posts of the category ... */
export const SERIES_MIN_CATEGORY_POSTS = 3;
/** ... and this share of them in one family. */
export const SERIES_MIN_CATEGORY_SHARE = 0.8;
/** A family needs this many posts; smaller groups join the nearest family of the same kind. */
export const SERIES_MIN_FAMILY_POSTS = 3;
/** A family's ground is a rule of its own when this share of its posts has it. */
export const SERIES_MIN_FAMILY_GROUND_SHARE = 0.85;
/** Most posts kept in a profile. */
export const SERIES_MAX_POSTS = 400;

const Hex = z.string().regex(/^#[0-9A-F]{6}$/);

/** The ground of a post's cover: dark, light, a colour, or a photo. */
export const SeriesGround = z
  .enum(["dark", "light", "colour", "photo"])
  .meta({ id: "SeriesGround" });
export type SeriesGround = z.infer<typeof SeriesGround>;

export const SERIES_GROUND_LABEL: Record<SeriesGround, string> = {
  dark: "koyu",
  light: "açık",
  colour: "renkli",
  photo: "fotoğraf",
};

/** Where a post's features were read from. */
export const SeriesFeatureSource = z
  .enum(["canvas", "html", "svg", "code", "image"])
  .meta({ id: "SeriesFeatureSource" });
export type SeriesFeatureSource = z.infer<typeof SeriesFeatureSource>;

export const SeriesTextDensity = z
  .enum(["low", "medium", "high"])
  .meta({ id: "SeriesTextDensity" });
export type SeriesTextDensity = z.infer<typeof SeriesTextDensity>;

/** The headline's form (one line or a stack of lines) and place (thirds of the slide). */
export const SeriesHeadlineForm = z.enum(["single", "stack"]);
export type SeriesHeadlineForm = z.infer<typeof SeriesHeadlineForm>;
export const SeriesPlace = z.enum(["top", "middle", "bottom"]);
export type SeriesPlace = z.infer<typeof SeriesPlace>;

export const SeriesFamilyKind = z
  .enum(["device", "photo", "graphic"])
  .meta({ id: "SeriesFamilyKind" });
export type SeriesFamilyKind = z.infer<typeof SeriesFamilyKind>;

export const SERIES_KIND_LABEL: Record<SeriesFamilyKind, string> = {
  device: "Telefon çerçeveli",
  photo: "Fotoğraflı",
  graphic: "Grafik",
};

/** S1: one feed post as the series sees it (its cover slide; the slide count of the whole). */
export const SeriesPostFeatures = z
  .object({
    contentId: EntityId,
    version: z.number().int().min(1),
    title: z.string().max(300),
    type: ContentType,
    status: ContentStatus,
    /** When it is (was) out: its publish / schedule time, else its approval or last change. */
    at: Timestamp,
    /** `at` is a real publish / schedule time (false: approval or last change). */
    dated: z.boolean(),
    source: SeriesFeatureSource,
    /** The cover's ground class (null: not known). */
    ground: SeriesGround.nullable(),
    groundColor: Hex.nullable(),
    /** Dominant colours (ground first). */
    colors: z.array(Hex).max(6),
    /** A device frame (phone mockup) on the cover; `null`: not known (image not read). */
    device: z.object({ present: z.boolean(), model: z.string().max(60).nullable() }).nullable(),
    /** Photo-led (a photo fills a large part) rather than graphic; `null`: not known. */
    photo: z.boolean().nullable(),
    textDensity: SeriesTextDensity.nullable(),
    textChars: z.number().int().min(0).nullable(),
    headline: z.object({ form: SeriesHeadlineForm, place: SeriesPlace }).nullable(),
    /** The post's category ("Özellik", "Bu haftanın şarkısı" …) as the owner writes it. */
    category: z.string().max(80).nullable(),
    categorySource: z.enum(["plan", "title", "badge", "caption"]).nullable(),
    archetype: z.string().max(60).nullable(),
    slides: z.number().int().min(1),
    /** The cover's render (thumbnails, references). */
    thumbnailAssetId: EntityId.nullable(),
    /** A vision model read part of it (an image-only post). */
    vision: z.boolean(),
    /** Its family (S2; null: none fits). */
    family: z.string().max(64).nullable(),
  })
  .meta({ id: "SeriesPostFeatures" });
export type SeriesPostFeatures = z.infer<typeof SeriesPostFeatures>;

const Count = z.number().int().min(0);

/** S2: a style family. */
export const SeriesFamily = z
  .object({
    /** Stable across recomputes (built from the features), so the owner's switches stick. */
    id: z.string().max(64),
    name: z.string().max(120),
    kind: SeriesFamilyKind,
    headline: z.object({ form: SeriesHeadlineForm, place: SeriesPlace }).nullable(),
    count: Count,
    share: z.number().min(0).max(1),
    examples: z
      .array(
        z.object({ contentId: EntityId, title: z.string(), thumbnailAssetId: EntityId.nullable() }),
      )
      .max(6),
    topics: z.array(z.object({ category: z.string(), count: Count })).max(8),
    grounds: z.array(z.object({ ground: SeriesGround, count: Count })).max(4),
    device: z.object({ count: Count, model: z.string().nullable() }),
    textDensity: SeriesTextDensity.nullable(),
    /** What the family keeps, one Turkish line each (for the owner). */
    rules: z.array(z.string().max(300)).max(8),
  })
  .meta({ id: "SeriesFamily" });
export type SeriesFamily = z.infer<typeof SeriesFamily>;

export const SeriesRhythmAttribute = z.enum(["ground", "family", "device"]);
export type SeriesRhythmAttribute = z.infer<typeof SeriesRhythmAttribute>;

/** S3: a reliable pattern of the brand's feed. */
export const SeriesRhythmRule = z
  .object({
    id: z.string().max(80),
    kind: z.enum(["alternate", "cycle", "category"]),
    attribute: SeriesRhythmAttribute,
    /**
     * alternate / cycle: the repeating values in feed order, ending with the latest post's
     * (`["dark", "light"]`; device: "yes" / "no"); category: the family's id.
     */
    sequence: z.array(z.string().max(64)).min(1).max(6),
    /** category rules: the category. */
    category: z.string().max(80).nullable(),
    /** Pairs (or posts) that followed it, of those checked. */
    matches: Count,
    checked: Count,
    confidence: z.number().min(0).max(1),
    /** For the owner (Turkish). */
    text: z.string().max(400),
  })
  .meta({ id: "SeriesRhythmRule" });
export type SeriesRhythmRule = z.infer<typeof SeriesRhythmRule>;

export const SeriesCategory = z.object({
  /** `normalizeTurkish` of the label (matching key). */
  key: z.string().max(80),
  label: z.string().max(80),
  count: Count,
  /** Words its posts' titles and captions use most (category guess for a new post). */
  words: z.array(z.string().max(40)).max(40),
});
export type SeriesCategory = z.infer<typeof SeriesCategory>;

/** The computed profile (written by the worker's `brand.series_profile` job). */
export const SeriesProfileData = z
  .object({
    v: z.literal(SERIES_PROFILE_VERSION),
    computedAt: Timestamp,
    /** Feed posts (post / carousel) in feed order, oldest first; stories and reels are left out. */
    posts: z.array(SeriesPostFeatures).max(SERIES_MAX_POSTS),
    families: z.array(SeriesFamily).max(12),
    rhythm: z.array(SeriesRhythmRule).max(16),
    categories: z.array(SeriesCategory).max(24),
    stats: z.object({
      posts: Count,
      /** Read from the design itself (canvas facts, HTML / SVG / code measurements). */
      measured: Count,
      /** Read by the vision model (image-only posts). */
      vision: Count,
      /** Posts whose ground is not known. */
      unknown: Count,
    }),
    /**
     * The caption voice of these posts (Faz I3: overall, per family, per category, exemplars);
     * absent / null: not computed (an older profile) or no post has a caption.
     */
    voice: CaptionVoiceProfile.nullable().optional(),
  })
  .meta({ id: "SeriesProfileData" });
export type SeriesProfileData = z.infer<typeof SeriesProfileData>;

/** The owner's corrections (Marka → Seri). */
export const SeriesSettings = z
  .object({
    /** Families new posts must not use (they are also never expected). */
    disabledFamilies: z.array(z.string().max(64)).max(12).default([]),
    /**
     * `auto`: the learned rhythm; `off`: no temporal rule (category rules stay);
     * `custom`: the ground follows `customGrounds` in a loop instead of the learned rhythm.
     */
    rhythm: z.enum(["auto", "off", "custom"]).default("auto"),
    customGrounds: z.array(SeriesGround).max(4).default([]),
  })
  .meta({ id: "SeriesSettings" });
export type SeriesSettings = z.output<typeof SeriesSettings>;
export type SeriesSettingsPut = z.input<typeof SeriesSettings>;

export const DEFAULT_SERIES_SETTINGS: SeriesSettings = {
  disabledFamilies: [],
  rhythm: "auto",
  customGrounds: [],
};

const SlotNeighbour = z.object({
  contentId: EntityId,
  title: z.string(),
  ground: SeriesGround.nullable(),
  family: z.string().nullable(),
  at: Timestamp,
});

/** S4: what the next post's place in the feed expects. */
export const SeriesSlot = z
  .object({
    /** 1-based place in the brand's feed (posts and carousels). */
    position: z.number().int().min(1),
    at: z.string().nullable(),
    previous: SlotNeighbour.nullable(),
    next: SlotNeighbour.nullable(),
    category: z.string().nullable(),
    ground: z
      .object({
        value: SeriesGround,
        color: Hex.nullable(),
        confidence: z.number().min(0).max(1),
        reason: z.string(),
        rule: z.string().nullable(),
      })
      .nullable(),
    family: z
      .object({
        id: z.string(),
        name: z.string(),
        kind: SeriesFamilyKind,
        device: z.boolean(),
        deviceModel: z.string().nullable(),
        confidence: z.number().min(0).max(1),
        reason: z.string(),
        rule: z.string().nullable(),
      })
      .nullable(),
  })
  .meta({ id: "SeriesSlot" });
export type SeriesSlot = z.infer<typeof SeriesSlot>;

/** `GET /api/brands/{brandId}/series-profile`. */
export const BrandSeriesProfile = z
  .object({
    brandId: EntityId,
    /** null: never computed. */
    profile: SeriesProfileData.nullable(),
    settings: SeriesSettings,
    /** Where the next undated post falls and what it expects (with the settings applied). */
    next: SeriesSlot.nullable(),
    updatedAt: Timestamp.nullable(),
  })
  .meta({ id: "BrandSeriesProfile" });
export type BrandSeriesProfile = z.infer<typeof BrandSeriesProfile>;

/** `PUT /api/brands/{brandId}/series-profile` (the worker's job). */
export const SeriesProfilePut = z
  .object({ profile: SeriesProfileData })
  .meta({ id: "SeriesProfilePut" });
export type SeriesProfilePut = z.infer<typeof SeriesProfilePut>;

/** `brand.series_profile` job payload. */
export const SeriesProfilePayload = z
  .object({
    reason: z.enum(["approval", "schedule", "import", "manual", "generate"]).default("manual"),
  })
  .meta({ id: "SeriesProfilePayload" });
export type SeriesProfilePayload = z.infer<typeof SeriesProfilePayload>;

// --- helpers ---------------------------------------------------------------------------------------

/** Feed posts (the grid): posts and carousels. */
export function isFeedType(type: string): boolean {
  return type === "post" || type === "carousel";
}

function countBy<T>(items: readonly T[]): Map<T, number> {
  const m = new Map<T, number>();
  for (const i of items) m.set(i, (m.get(i) ?? 0) + 1);
  return m;
}

function topOf<T>(m: Map<T, number>): [T, number] | null {
  let best: [T, number] | null = null;
  for (const e of m) if (!best || e[1] > best[1]) best = e;
  return best;
}

/** `normalizeTurkish` of a category label (the matching key). */
export function seriesCategoryKey(label: string): string {
  return normalizeTurkish(label).trim();
}

/** Feed order: by time, then by id (ids are time-ordered). */
export function seriesOrder<T extends { at: string; contentId: string }>(posts: readonly T[]): T[] {
  return [...posts].sort((a, b) =>
    a.at === b.at ? a.contentId.localeCompare(b.contentId) : a.at.localeCompare(b.at),
  );
}

const PLACE_INDEX: Record<SeriesPlace, number> = { top: 0, middle: 1, bottom: 2 };
const PLACE_LABEL: Record<SeriesPlace, string> = {
  top: "üstte",
  middle: "ortada",
  bottom: "altta",
};
const FORM_LABEL: Record<SeriesHeadlineForm, string> = {
  single: "tek satır başlık",
  stack: "çok satırlı başlık",
};
const DENSITY_LABEL: Record<SeriesTextDensity, string> = {
  low: "az yazı",
  medium: "orta yoğunlukta yazı",
  high: "yoğun yazı",
};

/** The family kind of a post (null: not known). */
export function seriesKind(
  p: Pick<SeriesPostFeatures, "device" | "photo">,
): SeriesFamilyKind | null {
  if (p.device?.present) return "device";
  if (p.device === null || p.photo === null) return null;
  return p.photo ? "photo" : "graphic";
}

// --- S2 families -------------------------------------------------------------------------------------

interface Group {
  kind: SeriesFamilyKind;
  form: SeriesHeadlineForm | null;
  place: SeriesPlace | null;
  posts: SeriesPostFeatures[];
}

function groupDistance(a: Group, b: Group): number {
  const form = a.form && b.form ? (a.form === b.form ? 0 : 1) : 0.5;
  const place =
    a.place && b.place ? Math.abs(PLACE_INDEX[a.place] - PLACE_INDEX[b.place]) * 0.75 : 0.5;
  return form + place;
}

function familyName(
  kind: SeriesFamilyKind,
  headline: { form: SeriesHeadlineForm; place: SeriesPlace } | null,
  topics: { category: string; count: number }[],
  count: number,
  ambiguous: boolean,
): string {
  const base = SERIES_KIND_LABEL[kind];
  const top = topics[0];
  if (top && top.count >= 2 && top.count / count >= 0.6) return `${base} · ${top.category}`;
  if (!ambiguous || !headline) return base;
  return `${base} · ${FORM_LABEL[headline.form]}`;
}

/**
 * S2: groups the posts into families. A post's group is its kind (device frame / photo / graphic)
 * and its headline's form and place; groups smaller than `SERIES_MIN_FAMILY_POSTS` join the nearest
 * group of the same kind (a kind with one group keeps it whatever its size, from 2 posts). Posts
 * whose kind is not known, or a kind with a single post, get no family. Deterministic; the ids are
 * built from the features, so they stay the same across recomputes.
 */
export function seriesFamilies(posts: readonly SeriesPostFeatures[]): {
  families: SeriesFamily[];
  familyOf: Map<string, string>;
} {
  const groups = new Map<string, Group>();
  for (const p of posts) {
    const kind = seriesKind(p);
    if (!kind) continue;
    const form = p.headline?.form ?? null;
    const place = p.headline?.place ?? null;
    const key = `${kind}|${form ?? ""}|${place ?? ""}`;
    const g = groups.get(key) ?? { kind, form, place, posts: [] };
    g.posts.push(p);
    groups.set(key, g);
  }
  const byKind = new Map<SeriesFamilyKind, Group[]>();
  for (const g of groups.values()) byKind.set(g.kind, [...(byKind.get(g.kind) ?? []), g]);

  const merged: Group[] = [];
  for (const [kind, list] of byKind) {
    const sorted = [...list].sort((a, b) => b.posts.length - a.posts.length);
    const big = sorted.filter((g) => g.posts.length >= SERIES_MIN_FAMILY_POSTS && g.form);
    if (big.length === 0) {
      const all = sorted.flatMap((g) => g.posts);
      if (all.length >= 2) {
        const lead = sorted[0] as Group;
        merged.push({ kind, form: lead.form, place: lead.place, posts: all });
      }
      continue;
    }
    const keep = big.map((g) => ({ ...g, posts: [...g.posts] }));
    for (const g of sorted) {
      if (big.includes(g)) continue;
      let best = keep[0] as Group;
      for (const k of keep) if (groupDistance(g, k) < groupDistance(g, best)) best = k;
      best.posts.push(...g.posts);
    }
    merged.push(...keep);
  }

  const total = posts.length || 1;
  const kinds = countBy(merged.map((g) => g.kind));
  const families: SeriesFamily[] = [];
  const familyOf = new Map<string, string>();
  for (const g of merged.sort((a, b) => b.posts.length - a.posts.length)) {
    const ambiguous = (kinds.get(g.kind) ?? 0) > 1;
    const headline = g.form && g.place ? { form: g.form, place: g.place } : null;
    const id = ambiguous && headline ? `${g.kind}-${headline.form}-${headline.place}` : g.kind;
    const topicsMap = new Map<string, { label: string; count: number }>();
    for (const p of g.posts) {
      if (!p.category) continue;
      const key = seriesCategoryKey(p.category);
      const e = topicsMap.get(key) ?? { label: p.category, count: 0 };
      e.count++;
      topicsMap.set(key, e);
    }
    const topics = [...topicsMap.values()]
      .sort((a, b) => b.count - a.count)
      .slice(0, 8)
      .map((t) => ({ category: t.label, count: t.count }));
    const grounds = [...countBy(g.posts.flatMap((p) => (p.ground ? [p.ground] : [])))]
      .sort((a, b) => b[1] - a[1])
      .map(([ground, count]) => ({ ground, count }));
    const devices = g.posts.filter((p) => p.device?.present);
    const model = topOf(countBy(devices.flatMap((p) => (p.device?.model ? [p.device.model] : []))));
    const density = topOf(countBy(g.posts.flatMap((p) => (p.textDensity ? [p.textDensity] : []))));
    const newest = seriesOrder(g.posts).reverse();
    const family: SeriesFamily = {
      id,
      name: familyName(g.kind, headline, topics, g.posts.length, ambiguous),
      kind: g.kind,
      headline,
      count: g.posts.length,
      share: Math.round((g.posts.length / total) * 1000) / 1000,
      examples: newest.slice(0, 6).map((p) => ({
        contentId: p.contentId,
        title: p.title,
        thumbnailAssetId: p.thumbnailAssetId,
      })),
      topics,
      grounds,
      device: { count: devices.length, model: model?.[0] ?? null },
      textDensity: density?.[0] ?? null,
      rules: [],
    };
    family.rules = familyRules(family);
    families.push(family);
    for (const p of g.posts) familyOf.set(p.contentId, id);
  }
  return { families, familyOf };
}

/**
 * The family a post outside the profile (a draft) belongs to: the nearest family of its kind
 * (headline form and place), or null when no family has its kind.
 */
export function assignSeriesFamily(
  post: Pick<SeriesPostFeatures, "device" | "photo" | "headline">,
  families: readonly SeriesFamily[],
): string | null {
  const kind = seriesKind(post);
  if (!kind) return null;
  const mine: Group = {
    kind,
    form: post.headline?.form ?? null,
    place: post.headline?.place ?? null,
    posts: [],
  };
  let best: { id: string; d: number } | null = null;
  for (const f of families) {
    if (f.kind !== kind) continue;
    const d = groupDistance(mine, {
      kind,
      form: f.headline?.form ?? null,
      place: f.headline?.place ?? null,
      posts: [],
    });
    if (!best || d < best.d) best = { id: f.id, d };
  }
  return best?.id ?? null;
}

/** What a family keeps, for the owner (Turkish). */
export function familyRules(f: SeriesFamily): string[] {
  const rules: string[] = [];
  if (f.grounds.length) {
    const known = f.grounds.reduce((a, g) => a + g.count, 0);
    const [first] = f.grounds;
    rules.push(
      first && first.count / known >= SERIES_MIN_FAMILY_GROUND_SHARE
        ? `Zemin hep ${SERIES_GROUND_LABEL[first.ground]} (${first.count}/${known})`
        : `Zemin: ${f.grounds.map((g) => `${SERIES_GROUND_LABEL[g.ground]} ${g.count}`).join(", ")}`,
    );
  }
  if (f.kind === "device")
    rules.push(
      `Uygulama ekranı telefon çerçevesinde${f.device.model ? ` (${f.device.model})` : ""} (${f.device.count}/${f.count})`,
    );
  if (f.kind === "photo") rules.push("Büyük bir fotoğraf tasarımı taşıyor");
  if (f.headline)
    rules.push(
      `${FORM_LABEL[f.headline.form][0]?.toLocaleUpperCase("tr-TR")}${FORM_LABEL[f.headline.form].slice(1)}, ${PLACE_LABEL[f.headline.place]}`,
    );
  if (f.textDensity) rules.push(`Genelde ${DENSITY_LABEL[f.textDensity]}`);
  if (f.topics.length)
    rules.push(`Konular: ${f.topics.map((t) => `${t.category} ${t.count}`).join(", ")}`);
  return rules;
}

// --- S3 rhythm --------------------------------------------------------------------------------------

type Value = string | null;

function attributeValue(p: SeriesPostFeatures, attribute: SeriesRhythmAttribute): Value {
  if (attribute === "ground") return p.ground;
  if (attribute === "family") return p.family;
  return p.device ? (p.device.present ? "yes" : "no") : null;
}

/**
 * The smallest period k (2..4) the values repeat with: x[i] = x[i-k] for at least
 * `SERIES_MIN_CONFIDENCE` of the checked pairs (both known), at least
 * max(`SERIES_MIN_CHECKED`, 2k + 2) pairs, and at least two different values in the period.
 * Unknown values are skipped (they neither follow nor break the pattern).
 */
export function detectCycle(
  values: readonly Value[],
): { period: number; sequence: string[]; matches: number; checked: number } | null {
  for (let k = 2; k <= 4; k++) {
    let checked = 0;
    let matches = 0;
    for (let i = k; i < values.length; i++) {
      const a = values[i];
      const b = values[i - k];
      if (a == null || b == null) continue;
      checked++;
      if (a === b) matches++;
    }
    if (checked < Math.max(SERIES_MIN_CHECKED, 2 * k + 2)) continue;
    if (matches / checked < SERIES_MIN_CONFIDENCE) continue;
    // The period's values: the most common value at each phase, ending with the latest post.
    const n = values.length;
    const sequence: string[] = [];
    for (let phase = k - 1; phase >= 0; phase--) {
      const at: string[] = [];
      for (let i = n - 1 - phase; i >= 0; i -= k) {
        const v = values[i];
        if (v != null) at.push(v);
      }
      const top = topOf(countBy(at));
      if (!top) break;
      sequence.push(top[0]);
    }
    if (sequence.length !== k || new Set(sequence).size < 2) continue;
    // A smaller period that divides k and passed would have returned already.
    return { period: k, sequence, matches, checked };
  }
  return null;
}

function valueLabel(
  attribute: SeriesRhythmAttribute,
  value: string,
  families: readonly SeriesFamily[],
): string {
  if (attribute === "ground") return SERIES_GROUND_LABEL[value as SeriesGround] ?? value;
  if (attribute === "device") return value === "yes" ? "telefon çerçeveli" : "çerçevesiz";
  return families.find((f) => f.id === value)?.name ?? value;
}

/** S3: the reliable patterns of the feed (see the thresholds at the top). */
export function seriesRhythm(
  posts: readonly SeriesPostFeatures[],
  families: readonly SeriesFamily[],
): SeriesRhythmRule[] {
  const feed = seriesOrder(posts.filter((p) => isFeedType(p.type))).slice(-SERIES_RHYTHM_WINDOW);
  const rules: SeriesRhythmRule[] = [];
  for (const attribute of ["ground", "family", "device"] as const) {
    const values = feed.map((p) => attributeValue(p, attribute));
    const cycle = detectCycle(values);
    if (!cycle) continue;
    const labels = cycle.sequence.map((v) => valueLabel(attribute, v, families));
    const what = attribute === "ground" ? "Zemin" : attribute === "family" ? "Tarz" : "Çerçeve";
    const text =
      cycle.period === 2
        ? `${what} sırayla değişiyor: ${labels.join(", ")}, ${labels.join(", ")}… (uyum ${cycle.matches}/${cycle.checked})`
        : `${what} ${cycle.period}'lü döngüde: ${labels.join(" → ")} (uyum ${cycle.matches}/${cycle.checked})`;
    rules.push({
      id: `${attribute}-${cycle.period === 2 ? "alternate" : `cycle${cycle.period}`}`,
      kind: cycle.period === 2 ? "alternate" : "cycle",
      attribute,
      sequence: cycle.sequence,
      category: null,
      matches: cycle.matches,
      checked: cycle.checked,
      confidence: Math.round((cycle.matches / cycle.checked) * 1000) / 1000,
      text,
    });
  }
  // Category → family: a category whose posts (almost) always use one family.
  const byCategory = new Map<string, { label: string; families: string[] }>();
  for (const p of posts) {
    if (!p.category || !p.family) continue;
    const key = seriesCategoryKey(p.category);
    const e = byCategory.get(key) ?? { label: p.category, families: [] };
    e.families.push(p.family);
    byCategory.set(key, e);
  }
  for (const [key, e] of [...byCategory].sort(
    (a, b) => b[1].families.length - a[1].families.length,
  )) {
    if (e.families.length < SERIES_MIN_CATEGORY_POSTS) continue;
    const top = topOf(countBy(e.families));
    if (!top || top[1] / e.families.length < SERIES_MIN_CATEGORY_SHARE) continue;
    const name = families.find((f) => f.id === top[0])?.name ?? top[0];
    rules.push({
      id: `category-${key.replace(/\s+/g, "-").slice(0, 60)}`,
      kind: "category",
      attribute: "family",
      sequence: [top[0]],
      category: e.label,
      matches: top[1],
      checked: e.families.length,
      confidence: Math.round((top[1] / e.families.length) * 1000) / 1000,
      text: `“${e.label}” postları “${name}” ailesinde (uyum ${top[1]}/${e.families.length})`,
    });
  }
  return rules.slice(0, 16);
}

// --- categories ---------------------------------------------------------------------------------------

/** The brand's categories with their most used words (from titles and captions). */
export function seriesCategories(
  posts: readonly { category: string | null; title: string; caption?: string | null }[],
): SeriesCategory[] {
  const byKey = new Map<string, { labels: string[]; words: string[] }>();
  for (const p of posts) {
    if (!p.category) continue;
    const key = seriesCategoryKey(p.category);
    if (!key) continue;
    const e = byKey.get(key) ?? { labels: [], words: [] };
    e.labels.push(p.category);
    const own = new Set(key.split(" "));
    e.words.push(
      ...new Set(topicWords(`${p.title} ${p.caption ?? ""}`).filter((w) => !own.has(w))),
    );
    byKey.set(key, e);
  }
  return [...byKey]
    .map(([key, e]) => ({
      key,
      label: topOf(countBy(e.labels))?.[0] ?? key,
      count: e.labels.length,
      words: [...countBy(e.words)]
        .filter(([, n]) => n >= 2 || e.labels.length < 3)
        .sort((a, b) => b[1] - a[1])
        .slice(0, 40)
        .map(([w]) => w),
    }))
    .sort((a, b) => b.count - a.count)
    .slice(0, 24);
}

/**
 * The category of a new post: one of the brand's categories named in `label` (a plan pillar) or
 * in the text, else the one whose words the text shares most (at least two words). Null: none.
 */
export function guessSeriesCategory(
  categories: readonly SeriesCategory[],
  input: { label?: string | null; text?: string | null },
): string | null {
  const label = input.label ? seriesCategoryKey(input.label) : "";
  if (label) {
    const exact = categories.find((c) => c.key === label);
    if (exact) return exact.label;
    // "İlham / Pro": the first of the brand's categories it names.
    const named = categories.find((c) => ` ${label} `.includes(` ${c.key} `));
    if (named) return named.label;
  }
  const text = ` ${normalizeTurkish(input.text ?? "")} `;
  const named = [...categories]
    .sort((a, b) => b.key.length - a.key.length)
    .find((c) => c.key.length >= 4 && text.includes(` ${c.key} `));
  if (named) return named.label;
  const words = new Set(topicWords(input.text ?? ""));
  let best: { label: string; score: number } | null = null;
  let second = 0;
  for (const c of categories) {
    const score = c.words.filter((w) => words.has(w)).length;
    if (!best || score > best.score) {
      second = best?.score ?? 0;
      best = { label: c.label, score };
    } else if (score > second) second = score;
  }
  return best && best.score >= 2 && best.score > second ? best.label : null;
}

// --- the profile -------------------------------------------------------------------------------------

/**
 * S1–S3: the profile from the posts' features (any order; stories and reels are left out).
 * `captions` (content id → caption) only feed the category words.
 */
export function buildSeriesProfile(
  input: readonly SeriesPostFeatures[],
  options: { now: Date; captions?: ReadonlyMap<string, string> },
): SeriesProfileData {
  const feed = seriesOrder(input.filter((p) => isFeedType(p.type))).slice(-SERIES_MAX_POSTS);
  const { families, familyOf } = seriesFamilies(feed);
  const posts = feed.map((p) => ({ ...p, family: familyOf.get(p.contentId) ?? null }));
  const rhythm = seriesRhythm(posts, families);
  const categories = seriesCategories(
    posts.map((p) => ({
      category: p.category,
      title: p.title,
      caption: options.captions?.get(p.contentId) ?? null,
    })),
  );
  return {
    v: SERIES_PROFILE_VERSION,
    computedAt: options.now.toISOString(),
    posts,
    families,
    rhythm,
    categories,
    stats: {
      posts: posts.length,
      measured: posts.filter((p) => p.source !== "image").length,
      vision: posts.filter((p) => p.vision).length,
      unknown: posts.filter((p) => !p.ground).length,
    },
  };
}

/**
 * I3: the caption voice of a profile's posts — each with its family and category, its caption
 * (`captions`: content id → caption) and its statistics (`metrics`, when read).
 */
export function seriesCaptionVoice(
  profile: Pick<SeriesProfileData, "posts" | "families">,
  captions: ReadonlyMap<string, string>,
  metrics: ReadonlyMap<string, InsightMetrics> = new Map(),
): CaptionVoiceProfile | null {
  const posts: CaptionVoicePost[] = profile.posts.map((p) => ({
    contentId: p.contentId,
    title: p.title,
    caption: captions.get(p.contentId) ?? null,
    at: p.at,
    familyId: p.family,
    category: p.category,
    metrics: metrics.get(p.contentId) ?? null,
  }));
  return buildCaptionVoice(posts, {
    families: profile.families.map((f) => ({ id: f.id, name: f.name })),
  });
}

// --- S4 / S5 the slot ------------------------------------------------------------------------------------

export interface SeriesSlotTarget {
  /** The post being made (left out of the feed when it is in it already). */
  contentId?: string | null;
  type: string;
  /** Its scheduled time or plan date (`YYYY-MM-DD`: the end of that day); null: after the last post. */
  at?: string | null;
  /** Posts of the same batch placed before it (S5), not in the profile. */
  before?: number;
  /** Its category as the plan names it (a pillar), else guessed from `text`. */
  category?: string | null;
  /** Title and brief (category guess). */
  text?: string | null;
}

function slotTime(at: string | null | undefined): string | null {
  if (!at) return null;
  return /^\d{4}-\d{2}-\d{2}$/.test(at) ? `${at}T23:59:59.999Z` : at;
}

/** The rules in effect with the owner's settings. */
export function effectiveRhythm(
  profile: SeriesProfileData,
  settings: SeriesSettings = DEFAULT_SERIES_SETTINGS,
): SeriesRhythmRule[] {
  const off = new Set(settings.disabledFamilies);
  let rules = profile.rhythm.filter(
    (r) => r.attribute !== "family" || !r.sequence.some((f) => off.has(f)),
  );
  if (settings.rhythm === "off") rules = rules.filter((r) => r.kind === "category");
  if (settings.rhythm === "custom") {
    rules = rules.filter((r) => r.kind === "category" || r.attribute !== "ground");
    if (settings.customGrounds.length >= 2)
      rules.unshift({
        id: "ground-custom",
        kind: settings.customGrounds.length === 2 ? "alternate" : "cycle",
        attribute: "ground",
        sequence: [...settings.customGrounds],
        category: null,
        matches: 0,
        checked: 0,
        confidence: 1,
        text: `Zemin sahibin seçtiği sırayla: ${settings.customGrounds.map((g) => SERIES_GROUND_LABEL[g]).join(" → ")}`,
      });
  }
  return rules;
}

/**
 * The value a cycle expects at `pos`, the feed's values known before `start` and the slots from
 * `start` on following the cycle themselves. Custom (owner) cycles anchor on the latest post with
 * one of their values.
 */
function expectedAt(
  rule: SeriesRhythmRule,
  values: readonly Value[],
  start: number,
  pos: number,
): string | null {
  const k = rule.sequence.length;
  if (rule.id === "ground-custom") {
    for (let i = Math.min(start, values.length) - 1; i >= 0; i--) {
      const v = values[i];
      const at = v == null ? -1 : rule.sequence.indexOf(v);
      if (at >= 0) return rule.sequence[(at + (pos - i)) % k] ?? null;
    }
    return rule.sequence[0] ?? null;
  }
  const memo = new Map<number, string | null>();
  const at = (i: number): string | null => {
    if (i < 0) return null;
    if (i < start) {
      const v = values[i] ?? null;
      if (v != null) return v;
    }
    if (memo.has(i)) return memo.get(i) ?? null;
    const v = at(i - k);
    memo.set(i, v);
    return v;
  };
  const v = at(pos);
  if (v != null) return v;
  // Not enough known history at that phase: follow the latest known post in the sequence.
  for (let i = Math.min(start, values.length) - 1; i >= 0; i--) {
    const known = values[i];
    const idx = known == null ? -1 : rule.sequence.indexOf(known);
    if (idx >= 0) return rule.sequence[(idx + (pos - i)) % k] ?? null;
  }
  return null;
}

/**
 * S4 / S5: where a new feed post falls and what its place expects. Null for stories and reels, or
 * a profile without feed posts.
 */
export function seriesSlot(
  profile: SeriesProfileData,
  target: SeriesSlotTarget,
  settings: SeriesSettings = DEFAULT_SERIES_SETTINGS,
): SeriesSlot | null {
  if (!isFeedType(target.type)) return null;
  const feed = seriesOrder(
    profile.posts.filter((p) => isFeedType(p.type) && p.contentId !== target.contentId),
  );
  if (feed.length === 0) return null;
  const at = slotTime(target.at);
  const start = at ? feed.filter((p) => p.at <= at).length : feed.length;
  const pos = start + Math.max(0, target.before ?? 0);
  const off = new Set(settings.disabledFamilies);
  const families = profile.families.filter((f) => !off.has(f.id));
  const rules = effectiveRhythm(profile, settings);
  const neighbour = (p: SeriesPostFeatures | undefined) =>
    p
      ? { contentId: p.contentId, title: p.title, ground: p.ground, family: p.family, at: p.at }
      : null;

  // Family: the category's family first, else the family rhythm.
  const category = guessSeriesCategory(profile.categories, {
    label: target.category ?? null,
    text: target.text ?? null,
  });
  let family: SeriesSlot["family"] = null;
  const familyById = (id: string) => families.find((f) => f.id === id);
  const catRule = category
    ? rules.find(
        (r) =>
          r.kind === "category" &&
          r.category &&
          seriesCategoryKey(r.category) === seriesCategoryKey(category),
      )
    : undefined;
  const catFamily = catRule ? familyById(catRule.sequence[0] ?? "") : undefined;
  if (catRule && catFamily) {
    family = {
      id: catFamily.id,
      name: catFamily.name,
      kind: catFamily.kind,
      device: catFamily.kind === "device",
      deviceModel: catFamily.device.model,
      confidence: catRule.confidence,
      reason: catRule.text,
      rule: catRule.id,
    };
  } else {
    const famRule = rules.find((r) => r.attribute === "family" && r.kind !== "category");
    if (famRule) {
      const id = expectedAt(
        famRule,
        feed.map((p) => p.family),
        start,
        pos,
      );
      const f = id ? familyById(id) : undefined;
      if (f)
        family = {
          id: f.id,
          name: f.name,
          kind: f.kind,
          device: f.kind === "device",
          deviceModel: f.device.model,
          confidence: famRule.confidence,
          reason: famRule.text,
          rule: famRule.id,
        };
    }
  }

  // Ground: the ground rhythm, else the family's own ground.
  let ground: SeriesSlot["ground"] = null;
  const groundRule = rules.find((r) => r.attribute === "ground");
  const colorOf = (g: SeriesGround) =>
    topOf(
      countBy(
        profile.posts.flatMap((p) => (p.ground === g && p.groundColor ? [p.groundColor] : [])),
      ),
    )?.[0] ?? null;
  if (groundRule) {
    const value = expectedAt(
      groundRule,
      feed.map((p) => p.ground),
      start,
      pos,
    ) as SeriesGround | null;
    if (value)
      ground = {
        value,
        color: colorOf(value),
        confidence: groundRule.confidence,
        reason: groundRule.text,
        rule: groundRule.id,
      };
  }
  if (!ground && family) {
    const f = familyById(family.id);
    const known = f?.grounds.reduce((a, g) => a + g.count, 0) ?? 0;
    const top = f?.grounds[0];
    if (
      f &&
      top &&
      known >= SERIES_MIN_FAMILY_POSTS &&
      top.count / known >= SERIES_MIN_FAMILY_GROUND_SHARE
    )
      ground = {
        value: top.ground,
        color: colorOf(top.ground),
        confidence: Math.round((top.count / known) * 1000) / 1000,
        reason: `“${f.name}” ailesinin zemini hep ${SERIES_GROUND_LABEL[top.ground]} (${top.count}/${known})`,
        rule: null,
      };
  }
  return {
    position: pos + 1,
    at: target.at ?? null,
    previous: neighbour(feed[start - 1]),
    next: neighbour(feed[start]),
    category,
    ground,
    family,
  };
}

/** Whether a post's features break its slot (S7 report, the checks). */
export function seriesSlotBreaks(
  slot: SeriesSlot,
  post: Pick<SeriesPostFeatures, "ground" | "device" | "family">,
): string[] {
  const out: string[] = [];
  if (slot.ground && post.ground && post.ground !== slot.ground.value)
    out.push(
      `zemin ${SERIES_GROUND_LABEL[post.ground]}, beklenen ${SERIES_GROUND_LABEL[slot.ground.value]}`,
    );
  if (slot.family?.device && post.device && !post.device.present)
    out.push("telefon çerçevesi yok, aile çerçeveli");
  if (slot.family && !slot.family.device && post.device?.present)
    out.push("telefon çerçevesi var, aile çerçevesiz");
  if (slot.family && post.family && post.family !== slot.family.id && !slot.family.device)
    out.push(`aile farklı (beklenen “${slot.family.name}”)`);
  return out;
}
