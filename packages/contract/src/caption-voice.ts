import { z } from "zod";
import { EntityId, Timestamp } from "./common.ts";
import { engagementRate, type InsightMetrics, interactionScore } from "./insights.ts";
import { normalizeTurkish } from "./similarity.ts";

/*
 * The brand's caption voice (docs/PLAN-2026-11-25-seri-instagram.md, Faz I3): how the brand's
 * published (imported from Instagram or made in Studio) posts write their captions — the length,
 * the opening, emoji, hashtags, calls to action, the address form (sen / siz), the language, the
 * structure (lists, questions, paragraphs, a story), recurring sign-off lines and mentions —
 * overall, per series family and per category, each with 3–5 exemplary captions (the
 * best-performing ones when statistics exist, else the newest typical ones).
 *
 * Deterministic statistics only (pure, no I/O): the worker's `brand.series_profile` job stores the
 * result in the series profile (`SeriesProfileData.voice`) and may add one model summary in
 * Turkish (`summary`, cached by `hash`). The generator turns the slot's family / category voice
 * into a `<caption_voice>` block (`captionVoiceBlock`) and checks the written caption against it
 * (`captionToneIssues`).
 */

export const CAPTION_VOICE_VERSION = 1;
/** A group (family, category) gets its own voice from this many captioned posts. */
export const CAPTION_VOICE_MIN_POSTS = 3;
/** Exemplars kept per group (categories keep fewer). */
export const CAPTION_VOICE_EXEMPLARS = 5;
export const CAPTION_VOICE_CATEGORY_EXEMPLARS = 3;
/** Characters of an exemplar caption kept. */
export const CAPTION_VOICE_EXEMPLAR_CHARS = 700;
/** Categories with their own voice at most. */
export const CAPTION_VOICE_MAX_CATEGORIES = 12;

const Count = z.number().int().min(0);
const Share = z.number().min(0).max(1);
const Quartiles = z.object({
  median: z.number().min(0),
  q1: z.number().min(0),
  q3: z.number().min(0),
});

export const CaptionAddress = z.enum(["sen", "siz"]);
export type CaptionAddress = z.infer<typeof CaptionAddress>;

export const CaptionOpening = z.enum([
  "question",
  "exclamation",
  "emoji",
  "mention",
  "quote",
  "statement",
]);
export type CaptionOpening = z.infer<typeof CaptionOpening>;

export const HashtagPlacement = z.enum(["end", "inline", "mixed", "none"]);
export type HashtagPlacement = z.infer<typeof HashtagPlacement>;

export const CaptionVoiceExemplar = z.object({
  contentId: EntityId,
  title: z.string().max(300),
  caption: z.string().max(CAPTION_VOICE_EXEMPLAR_CHARS + 1),
  at: Timestamp,
  familyId: z.string().max(64).nullable(),
  category: z.string().max(80).nullable(),
  /** What ranked it: the engagement rate, the interaction score, or nothing (newest). */
  metric: z.enum(["rate", "interactions"]).nullable(),
  score: z.number().min(0).nullable(),
});
export type CaptionVoiceExemplar = z.infer<typeof CaptionVoiceExemplar>;

/** The measured voice of a group of captions. */
export const CaptionVoiceStats = z
  .object({
    /** Posts in the group, and those with a caption (the rest is left out of the numbers). */
    posts: Count,
    captioned: Count,
    /** The caption's text without the trailing hashtag block, in characters. */
    length: Quartiles,
    words: z.number().min(0),
    lines: z.number().min(0),
    emoji: z.object({
      /** Posts with at least one emoji. */
      share: Share,
      perPost: z.number().min(0),
      top: z.array(z.object({ emoji: z.string().max(16), count: Count })).max(8),
      /** Where they are, of the posts with emoji: opening the caption, ending lines, inside. */
      start: Share,
      lineEnd: Share,
      inline: Share,
    }),
    hashtags: z.object({
      share: Share,
      count: Quartiles,
      max: Count,
      placement: HashtagPlacement,
      top: z.array(z.object({ tag: z.string().max(80), count: Count })).max(12),
      /** Tags in at least 60% of the posts with hashtags (the brand's own). */
      fixed: z.array(z.string().max(80)).max(6),
    }),
    mentions: Share,
    cta: z.object({
      share: Share,
      top: z.array(z.object({ label: z.string().max(60), count: Count })).max(5),
    }),
    address: z.object({
      sen: Count,
      siz: Count,
      none: Count,
      dominant: z.enum(["sen", "siz", "mixed"]).nullable(),
    }),
    languages: z.array(z.object({ lang: z.string().max(8), share: Share })).max(4),
    structure: z.object({
      questions: Share,
      exclamations: Share,
      lists: Share,
      paragraphs: Share,
      story: Share,
    }),
    openings: z.array(z.object({ kind: CaptionOpening, share: Share })).max(6),
    signoffs: z.array(z.object({ text: z.string().max(120), count: Count })).max(3),
    exemplars: z.array(CaptionVoiceExemplar).max(CAPTION_VOICE_EXEMPLARS),
    /** Captioned posts per series family (a turned-off family's share decides whether it is used). */
    familyMix: z
      .array(z.object({ key: z.string().max(64), count: Count }))
      .max(12)
      .optional(),
    /** The voice in Turkish lines (`captionVoiceLines`), for the apps. */
    text: z.array(z.string().max(400)).max(12).optional(),
  })
  .meta({ id: "CaptionVoiceStats" });
export type CaptionVoiceStats = z.infer<typeof CaptionVoiceStats>;

export const CaptionVoiceGroup = z.object({
  /** The family id or the category key. */
  key: z.string().max(80),
  label: z.string().max(120),
  voice: CaptionVoiceStats,
});
export type CaptionVoiceGroup = z.infer<typeof CaptionVoiceGroup>;

/** The model's Turkish guidance (one call per `hash`; null: none made). */
export const CaptionVoiceSummary = z.object({
  hash: z.string().max(64),
  overall: z.string().max(3000),
  families: z.array(z.object({ key: z.string().max(80), text: z.string().max(1500) })).max(12),
  categories: z.array(z.object({ key: z.string().max(80), text: z.string().max(1000) })).max(12),
  model: z.string().max(80).nullable(),
  at: Timestamp,
});
export type CaptionVoiceSummary = z.infer<typeof CaptionVoiceSummary>;

/** The brand's caption voice (stored in the series profile). */
export const CaptionVoiceProfile = z
  .object({
    v: z.literal(CAPTION_VOICE_VERSION),
    /** Of the statistics and exemplars (the summary's cache key). */
    hash: z.string().max(64),
    overall: CaptionVoiceStats.nullable(),
    families: z.array(CaptionVoiceGroup).max(12),
    categories: z.array(CaptionVoiceGroup).max(CAPTION_VOICE_MAX_CATEGORIES),
    summary: CaptionVoiceSummary.nullable(),
  })
  .meta({ id: "CaptionVoiceProfile" });
export type CaptionVoiceProfile = z.infer<typeof CaptionVoiceProfile>;

// --- one caption ----------------------------------------------------------------------------------

const EMOJI = /\p{Extended_Pictographic}(?:️|‍\p{Extended_Pictographic}️?)*/gu;
const HASHTAG = /(?<![\p{L}\p{N}_#])#[\p{L}\p{N}_]+/gu;
const MENTION = /(?<![\p{L}\p{N}_@.])@[\p{L}\p{N}_.]{2,}/gu;
const LIST_LINE = /^\s*(?:[-–•*▪▫◦→✅👉✨🔸🔹]|➡️?|✔️?|\d{1,2}[.)])\s*\S/u;

/** Words that address the reader as "sen" / "siz" (Turkish). */
const SEN_WORDS = new Set([
  "sen",
  "seni",
  "sana",
  "senin",
  "sende",
  "senden",
  "seninle",
  "kendin",
  "kendini",
  "kendine",
  "dene",
  "kaydet",
  "paylas",
  "indir",
  "kesfet",
  "katil",
  "izle",
  "dinle",
  "tikla",
  "soyle",
  "yaz",
  "birak",
  "etiketle",
  "unutma",
  "bak",
  "gel",
  "basla",
  "cal",
  "ogren",
]);
const SIZ_WORDS = new Set([
  "siz",
  "sizi",
  "size",
  "sizin",
  "sizde",
  "sizden",
  "sizinle",
  "sizler",
  "kendiniz",
  "kendinizi",
  "kendinize",
  "deneyin",
  "kaydedin",
  "paylasin",
  "indirin",
  "kesfedin",
  "katilin",
  "izleyin",
  "dinleyin",
  "tiklayin",
  "soyleyin",
  "yazin",
  "birakin",
  "etiketleyin",
  "unutmayin",
  "bakin",
  "gelin",
  "baslayin",
  "calin",
  "ogrenin",
  "edin",
]);
/** 2nd person verb endings after a folded (ASCII) Turkish word. */
const SEN_ENDING = /(?:ir|ar|er|ur|abil|ebil|acak|ecek|yor|mi|mu|di|du)s[iu]n$/;
const SIZ_ENDING = /(?:[iu]n[iu]z|s[iu]n[iu]z)$/;

const TR_STOP = new Set([
  "ve",
  "bir",
  "bu",
  "icin",
  "ile",
  "da",
  "de",
  "cok",
  "ne",
  "mi",
  "gibi",
  "daha",
  "her",
  "en",
  "ama",
  "sen",
  "siz",
  "olan",
  "kadar",
  "yeni",
]);
const EN_STOP = new Set([
  "the",
  "and",
  "to",
  "of",
  "in",
  "is",
  "for",
  "you",
  "with",
  "your",
  "this",
  "it",
  "on",
  "are",
  "our",
  "new",
  "now",
]);

/** Calls to action the voice reads (label, pattern on the lower-cased caption). */
const DM_LABEL = "dm / mesaj";
const CTA_PATTERNS: { label: string; re: RegExp }[] = [
  {
    label: "bio / profildeki bağlantı",
    re: /\b(?:bio|biyo|profil)\w*\s*(?:'?d[ae]ki)?\s*(?:link|bağlantı)|(?:link|bağlantı)\w*\s+(?:bio|profil)|link in bio/u,
  },
  { label: "kaydet", re: /\bkaydet\w*|\bsave (?:this|it|for)/u },
  { label: "paylaş / etiketle", re: /\bpaylaş\w*|\betiketle\w*|\btag (?:a|your)|\bshare\b/u },
  { label: "yorum yaz", re: /\byorum\w*\s*(?:yaz|yap|bırak|da)|\bcomment\b/u },
  { label: "takip et", re: /\btakip\s*(?:et|edin|ette)\w*|\bfollow\b/u },
  {
    label: "indir / dene",
    re: /\bindir\w*|\bdene(?:yin|yebilir|\b)|app ?store|google play|\bdownload\b|\btry\b/u,
  },
  // Not a bare "dm": that is also a chord (Dm, Dm'ye); an upper-case "DM" is read apart.
  { label: DM_LABEL, re: /\bdm\s+(?:at|gönder|kutu)|\bmesaj\w*\s*(?:at|gönder)|\bdirect\b/u },
  { label: "sipariş / satın al", re: /\bsipariş\w*|\bsatın al\w*|\bshop\b|\border\b/u },
  { label: "dinle / izle", re: /\bdinle(?:yin|\b)|\bizle(?:yin|\b)|\blisten\b|\bwatch\b/u },
];

export interface CaptionFeatures {
  /** The caption without its trailing hashtag block (trimmed). */
  body: string;
  chars: number;
  words: number;
  lines: number;
  paragraphs: number;
  emojis: string[];
  emojiStart: boolean;
  emojiLineEnd: boolean;
  emojiInline: boolean;
  hashtags: string[];
  hashtagPlacement: HashtagPlacement;
  mentions: number;
  questions: number;
  exclamations: number;
  list: boolean;
  story: boolean;
  ctas: string[];
  address: CaptionAddress | null;
  language: string | null;
  opening: CaptionOpening | null;
  /** The last line when it is short (a sign-off candidate). */
  lastLine: string | null;
}

/** The trailing block of hashtag-only lines, and the body before it. */
export function splitCaptionHashtags(caption: string): { body: string; tail: string } {
  const lines = caption.replace(/\r\n?/g, "\n").split("\n");
  let i = lines.length;
  while (i > 0) {
    const line = (lines[i - 1] as string).trim();
    if (line === "" || line === "." || /^(?:[.·•-]\s*)?(?:#[\p{L}\p{N}_]+[\s.,]*)+$/u.test(line))
      i--;
    else break;
  }
  // A last line that ends with hashtags after its words: those tags are the tail too.
  const body = lines.slice(0, i).join("\n");
  const tail = lines.slice(i).join("\n");
  const m = /(?:\s+#[\p{L}\p{N}_]+)+\s*$/u.exec(body);
  if (m && m.index > 0 && tail.trim() === "") {
    const head = body.slice(0, m.index);
    // Only when the tags follow the sentence (not one tag inside it).
    if ((m[0].match(HASHTAG)?.length ?? 0) >= 2) return { body: head.trim(), tail: m[0].trim() };
  }
  return { body: body.trim(), tail: tail.trim() };
}

function fold(word: string): string {
  return normalizeTurkish(word).replace(/\s+/g, "");
}

function addressOf(text: string): CaptionAddress | null {
  let sen = 0;
  let siz = 0;
  for (const raw of text.split(/[^\p{L}']+/u)) {
    if (!raw) continue;
    const w = fold(raw.replace(/'.*$/, ""));
    if (!w) continue;
    if (SIZ_WORDS.has(w)) siz++;
    else if (SEN_WORDS.has(w)) sen++;
    else if (w.length > 5 && SIZ_ENDING.test(w)) siz++;
    else if (w.length > 5 && SEN_ENDING.test(w)) sen++;
  }
  if (sen === 0 && siz === 0) return null;
  return siz >= sen ? "siz" : "sen";
}

function languageOf(text: string): string | null {
  const words = normalizeTurkish(text).split(" ").filter(Boolean);
  if (words.length < 3) return null;
  let tr = /[çğıöşüÇĞİÖŞÜ]/.test(text) ? 2 : 0;
  let en = 0;
  for (const w of words) {
    if (TR_STOP.has(w)) tr++;
    if (EN_STOP.has(w)) en++;
  }
  if (tr === 0 && en === 0) return null;
  return tr >= en ? "tr" : "en";
}

/** One caption's features. */
export function analyzeCaption(caption: string): CaptionFeatures {
  const text = caption.replace(/\r\n?/g, "\n");
  const { body, tail } = splitCaptionHashtags(text);
  const bodyTags = body.match(HASHTAG) ?? [];
  const tailTags = tail.match(HASHTAG) ?? [];
  const lines = body.split("\n").filter((l) => l.trim());
  const paragraphs = body.split(/\n\s*\n/).filter((p) => p.trim()).length;
  const emojis = body.match(EMOJI) ?? [];
  const first = lines[0]?.trim() ?? "";
  const emojiStart = Boolean(first && new RegExp(`^${EMOJI.source}`, "u").test(first));
  const emojiLineEnd = lines.some((l) => new RegExp(`${EMOJI.source}\\s*$`, "u").test(l.trim()));
  const emojiInline = lines.some((l) =>
    new RegExp(`\\p{L}[^\\n]*${EMOJI.source}[^\\n]*\\p{L}`, "u").test(l),
  );
  const listLines = lines.filter((l) => LIST_LINE.test(l)).length;
  const sentences = body.split(/[.!?…]+(?:\s|$)/).filter((s) => s.trim().length > 3).length;
  const lower = body.toLocaleLowerCase("tr-TR");
  const ctas = CTA_PATTERNS.filter((p) => p.re.test(lower)).map((p) => p.label);
  if (/\bDM\b/u.test(body) && !ctas.includes(DM_LABEL)) ctas.push(DM_LABEL);
  const firstSentence = /^[^.!?\n]*[.!?]?/.exec(first)?.[0] ?? first;
  let opening: CaptionOpening | null = null;
  if (first) {
    if (emojiStart) opening = "emoji";
    else if (/^@/.test(first)) opening = "mention";
    else if (/^["“«']/.test(first)) opening = "quote";
    else if (/\?\s*$/.test(firstSentence.trim())) opening = "question";
    else if (/!\s*$/.test(firstSentence.trim())) opening = "exclamation";
    else opening = "statement";
  }
  const last = lines.length > 1 ? (lines.at(-1) as string).trim() : "";
  const words = body.split(/\s+/).filter((w) => /[\p{L}\p{N}]/u.test(w)).length;
  return {
    body,
    chars: Array.from(body).length,
    words,
    lines: lines.length,
    paragraphs,
    emojis,
    emojiStart,
    emojiLineEnd,
    emojiInline,
    hashtags: [...bodyTags, ...tailTags],
    hashtagPlacement:
      bodyTags.length && tailTags.length
        ? "mixed"
        : bodyTags.length
          ? "inline"
          : tailTags.length
            ? "end"
            : "none",
    mentions: (body.match(MENTION) ?? []).length,
    questions: (body.match(/\?/g) ?? []).length,
    exclamations: (body.match(/!/g) ?? []).length,
    list: listLines >= 2,
    story: listLines < 2 && sentences >= 4 && Array.from(body).length >= 280,
    ctas,
    address: addressOf(body),
    language: languageOf(body),
    opening,
    lastLine: last && Array.from(last).length <= 80 && !/^#/.test(last) ? last : null,
  };
}

// --- a group of captions --------------------------------------------------------------------------

export interface CaptionVoicePost {
  contentId: string;
  title: string;
  caption: string | null;
  at: string;
  familyId: string | null;
  category: string | null;
  /** The post's latest statistics (absent: never read). */
  metrics?: InsightMetrics | null | undefined;
}

function quantile(sorted: readonly number[], q: number): number {
  if (sorted.length === 0) return 0;
  const pos = (sorted.length - 1) * q;
  const lo = Math.floor(pos);
  const hi = Math.ceil(pos);
  const a = sorted[lo] as number;
  const b = sorted[hi] as number;
  return a + (b - a) * (pos - lo);
}

function quartiles(values: readonly number[]): { median: number; q1: number; q3: number } {
  const s = [...values].sort((a, b) => a - b);
  const r = (n: number) => Math.round(n * 10) / 10;
  return { median: r(quantile(s, 0.5)), q1: r(quantile(s, 0.25)), q3: r(quantile(s, 0.75)) };
}

const share = (n: number, of: number) => (of > 0 ? Math.round((n / of) * 1000) / 1000 : 0);

function countBy<T>(items: readonly T[]): Map<T, number> {
  const m = new Map<T, number>();
  for (const i of items) m.set(i, (m.get(i) ?? 0) + 1);
  return m;
}

function topN<T>(m: Map<T, number>, n: number): [T, number][] {
  return [...m.entries()].sort((a, b) => b[1] - a[1]).slice(0, n);
}

function clip(text: string, max: number): string {
  const chars = Array.from(text);
  return chars.length <= max ? text : `${chars.slice(0, max).join("").trimEnd()}…`;
}

/**
 * The exemplars of a group: typical captions (length within the group's usual range), ranked by
 * the engagement rate when at least half of them have one, else by the interaction score when at
 * least half have one, else the newest first; identical captions once.
 */
export function pickCaptionExemplars(
  posts: readonly (CaptionVoicePost & { features: CaptionFeatures })[],
  max: number,
): CaptionVoiceExemplar[] {
  const usable = posts.filter((p) => p.features.chars >= 15);
  if (usable.length === 0) return [];
  const q = quartiles(usable.map((p) => p.features.chars));
  const typical = usable.filter(
    (p) => p.features.chars >= q.q1 * 0.5 && p.features.chars <= Math.max(q.q3 * 1.6, q.q3 + 120),
  );
  const atypical = usable.filter((p) => !typical.includes(p));
  const rates = usable.map((p) => (p.metrics ? engagementRate(p.metrics) : null));
  const inter = usable.map((p) => (p.metrics ? interactionScore(p.metrics) : null));
  const metric: "rate" | "interactions" | null =
    rates.filter((r) => r !== null).length * 2 >= usable.length
      ? "rate"
      : inter.filter((s) => s !== null && s > 0).length * 2 >= usable.length
        ? "interactions"
        : null;
  const scoreOf = new Map(
    usable.map((p, i) => [
      p,
      metric === "rate" ? rates[i] : metric === "interactions" ? inter[i] : null,
    ]),
  );
  const rank = (list: typeof usable) =>
    list
      .map((p) => ({ p, score: scoreOf.get(p) ?? null }))
      .sort((a, b) => {
        if (metric) {
          const sa = a.score ?? -1;
          const sb = b.score ?? -1;
          if (sa !== sb) return sb - sa;
        }
        return b.p.at.localeCompare(a.p.at) || a.p.contentId.localeCompare(b.p.contentId);
      });
  // Typical captions first; atypical ones only fill what is missing.
  const scored = [...rank(typical), ...rank(atypical)];
  const seen = new Set<string>();
  const out: CaptionVoiceExemplar[] = [];
  for (const { p, score } of scored) {
    const key = normalizeTurkish(p.features.body);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({
      contentId: p.contentId,
      title: p.title.slice(0, 300),
      caption: clip((p.caption ?? "").trim(), CAPTION_VOICE_EXEMPLAR_CHARS),
      at: p.at,
      familyId: p.familyId,
      category: p.category,
      metric: score === null || score === undefined ? null : metric,
      score: score === null || score === undefined ? null : Math.round(score * 10_000) / 10_000,
    });
    if (out.length >= max) break;
  }
  return out;
}

/** The voice of a group of posts (null: none of them has a caption). */
export function captionVoiceStats(
  posts: readonly CaptionVoicePost[],
  options: { exemplars?: number } = {},
): CaptionVoiceStats | null {
  const withF = posts
    .filter((p) => p.caption?.trim())
    .map((p) => ({ ...p, features: analyzeCaption(p.caption as string) }))
    .filter((p) => p.features.body || p.features.hashtags.length);
  const n = withF.length;
  if (n === 0) return null;
  const f = withF.map((p) => p.features);
  const withEmoji = f.filter((x) => x.emojis.length);
  const withTags = f.filter((x) => x.hashtags.length);
  const placements = countBy(withTags.map((x) => x.hashtagPlacement));
  const topPlacement = topN(placements, 1)[0];
  const placement: HashtagPlacement = !topPlacement
    ? "none"
    : topPlacement[1] / withTags.length >= 0.7
      ? topPlacement[0]
      : "mixed";
  const tagCounts = countBy(
    withTags.flatMap((x) => [...new Set(x.hashtags.map((t) => t.toLocaleLowerCase("tr-TR")))]),
  );
  const addressed = f.map((x) => x.address);
  const sen = addressed.filter((a) => a === "sen").length;
  const siz = addressed.filter((a) => a === "siz").length;
  const known = sen + siz;
  const dominant =
    known === 0
      ? null
      : sen / known >= 0.7
        ? "sen"
        : siz / known >= 0.7
          ? "siz"
          : ("mixed" as const);
  const langs = countBy(f.flatMap((x) => (x.language ? [x.language] : [])));
  const langKnown = [...langs.values()].reduce((a, b) => a + b, 0);
  const openings = countBy(f.flatMap((x) => (x.opening ? [x.opening] : [])));
  const lastLines = new Map<string, { text: string; count: number }>();
  for (const x of f) {
    if (!x.lastLine) continue;
    const key = normalizeTurkish(x.lastLine);
    if (!key) continue;
    const e = lastLines.get(key) ?? { text: x.lastLine, count: 0 };
    e.count++;
    lastLines.set(key, e);
  }
  const signoffs = [...lastLines.values()]
    .filter((e) => e.count >= 2 && e.count / n >= 0.25)
    .sort((a, b) => b.count - a.count)
    .slice(0, 3)
    .map((e) => ({ text: e.text.slice(0, 120), count: e.count }));
  const median = (values: number[]) => quartiles(values).median;
  const stats: CaptionVoiceStats = {
    posts: posts.length,
    captioned: n,
    length: quartiles(f.map((x) => x.chars)),
    words: median(f.map((x) => x.words)),
    lines: median(f.map((x) => x.lines)),
    emoji: {
      share: share(withEmoji.length, n),
      perPost: median(f.map((x) => x.emojis.length)),
      top: topN(countBy(f.flatMap((x) => x.emojis)), 8).map(([emoji, count]) => ({ emoji, count })),
      start: share(withEmoji.filter((x) => x.emojiStart).length, withEmoji.length),
      lineEnd: share(withEmoji.filter((x) => x.emojiLineEnd).length, withEmoji.length),
      inline: share(withEmoji.filter((x) => x.emojiInline).length, withEmoji.length),
    },
    hashtags: {
      share: share(withTags.length, n),
      count: quartiles(f.map((x) => x.hashtags.length)),
      max: Math.max(0, ...f.map((x) => x.hashtags.length)),
      placement,
      top: topN(tagCounts, 12).map(([tag, count]) => ({ tag: tag.slice(0, 80), count })),
      fixed:
        withTags.length >= 2
          ? topN(tagCounts, 6)
              .filter(([, c]) => c / withTags.length >= 0.6)
              .map(([t]) => t.slice(0, 80))
          : [],
    },
    mentions: share(f.filter((x) => x.mentions > 0).length, n),
    cta: {
      share: share(f.filter((x) => x.ctas.length).length, n),
      top: topN(countBy(f.flatMap((x) => x.ctas)), 5).map(([label, count]) => ({ label, count })),
    },
    address: { sen, siz, none: n - known, dominant },
    languages: topN(langs, 4).map(([lang, c]) => ({ lang, share: share(c, langKnown) })),
    structure: {
      questions: share(f.filter((x) => x.questions > 0).length, n),
      exclamations: share(f.filter((x) => x.exclamations > 0).length, n),
      lists: share(f.filter((x) => x.list).length, n),
      paragraphs: share(f.filter((x) => x.paragraphs > 1).length, n),
      story: share(f.filter((x) => x.story).length, n),
    },
    openings: topN(openings, 6).map(([kind, c]) => ({ kind, share: share(c, n) })),
    signoffs,
    exemplars: pickCaptionExemplars(withF, options.exemplars ?? CAPTION_VOICE_EXEMPLARS),
    familyMix: topN(countBy(withF.flatMap((p) => (p.familyId ? [p.familyId] : []))), 12).map(
      ([key, count]) => ({ key: key.slice(0, 64), count }),
    ),
  };
  // The Turkish lines travel with the numbers (the iPhone shows them as they are).
  return { ...stats, text: captionVoiceLines(stats) };
}

/** The share of a voice's captions that come from turned-off families. */
function offShare(v: CaptionVoiceStats, off: ReadonlySet<string>): number {
  if (off.size === 0 || v.captioned === 0) return 0;
  const n = (v.familyMix ?? []).filter((m) => off.has(m.key)).reduce((a, m) => a + m.count, 0);
  return n / v.captioned;
}

/** FNV-1a (two seeds, 16 hex digits): the voice's cache key. Pure, no crypto. */
export function voiceHash(text: string): string {
  let a = 0x811c9dc5;
  let b = 0x01000193 ^ 0x5bd1e995;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    a = Math.imul(a ^ c, 0x01000193) >>> 0;
    b = Math.imul(b ^ c, 0x01000193 + 0x1000) >>> 0;
  }
  return a.toString(16).padStart(8, "0") + b.toString(16).padStart(8, "0");
}

/** The category's matching key (as the series profile keys categories). */
function categoryKey(label: string): string {
  return normalizeTurkish(label).trim();
}

/**
 * The brand's caption voice: overall, per family and per category (groups with at least
 * `CAPTION_VOICE_MIN_POSTS` captioned posts). `families`: the series families' names (labels).
 * Null when no post has a caption. The summary is left null (the worker adds it).
 */
export function buildCaptionVoice(
  posts: readonly CaptionVoicePost[],
  options: { families?: readonly { id: string; name: string }[] } = {},
): CaptionVoiceProfile | null {
  const overall = captionVoiceStats(posts);
  if (!overall) return null;
  const captioned = (list: readonly CaptionVoicePost[]) =>
    list.filter((p) => p.caption?.trim()).length;
  const families: CaptionVoiceGroup[] = [];
  const byFamily = new Map<string, CaptionVoicePost[]>();
  for (const p of posts)
    if (p.familyId) byFamily.set(p.familyId, [...(byFamily.get(p.familyId) ?? []), p]);
  for (const [id, list] of byFamily) {
    if (captioned(list) < CAPTION_VOICE_MIN_POSTS) continue;
    const voice = captionVoiceStats(list);
    if (!voice) continue;
    const name = options.families?.find((f) => f.id === id)?.name ?? id;
    families.push({ key: id, label: name.slice(0, 120), voice });
  }
  families.sort((a, b) => b.voice.captioned - a.voice.captioned);
  const byCategory = new Map<string, { label: string; posts: CaptionVoicePost[] }>();
  for (const p of posts) {
    if (!p.category) continue;
    const key = categoryKey(p.category);
    if (!key) continue;
    const e = byCategory.get(key) ?? { label: p.category, posts: [] };
    e.posts.push(p);
    byCategory.set(key, e);
  }
  const categories: CaptionVoiceGroup[] = [];
  for (const [key, e] of byCategory) {
    if (captioned(e.posts) < CAPTION_VOICE_MIN_POSTS) continue;
    const voice = captionVoiceStats(e.posts, { exemplars: CAPTION_VOICE_CATEGORY_EXEMPLARS });
    if (voice) categories.push({ key: key.slice(0, 80), label: e.label.slice(0, 120), voice });
  }
  categories.sort((a, b) => b.voice.captioned - a.voice.captioned);
  const kept = {
    overall,
    families: families.slice(0, 12),
    categories: categories.slice(0, CAPTION_VOICE_MAX_CATEGORIES),
  };
  return {
    v: CAPTION_VOICE_VERSION,
    hash: voiceHash(JSON.stringify(kept)),
    ...kept,
    summary: null,
  };
}

// --- a post's target voice -------------------------------------------------------------------------

/** The voice one new post follows: its family's, else its category's, else the brand's. */
export interface CaptionVoiceTarget {
  scope: "family" | "category" | "overall";
  familyId: string | null;
  familyName: string | null;
  category: string | null;
  voice: CaptionVoiceStats;
  /** Exemplars of the family, then the category, then the brand (turned-off families left out). */
  exemplars: CaptionVoiceExemplar[];
  /** The model's Turkish guidance for this post (brand, family, category), when there is one. */
  guidance: string[];
}

/**
 * The voice a post of `familyId` / `category` follows. Turned-off families (`disabledFamilies`)
 * are never the voice, and their posts are never exemplars. Null: no voice learned.
 */
export function captionVoiceTarget(
  profile: CaptionVoiceProfile | null | undefined,
  input: { familyId?: string | null; category?: string | null },
  settings: { disabledFamilies?: readonly string[] } = {},
): CaptionVoiceTarget | null {
  if (!profile?.overall) return null;
  const off = new Set(settings.disabledFamilies ?? []);
  const familyId = input.familyId && !off.has(input.familyId) ? input.familyId : null;
  const family = familyId ? profile.families.find((f) => f.key === familyId) : undefined;
  const catKey = input.category ? categoryKey(input.category) : "";
  // A category (or the brand's whole voice) written mostly by turned-off families is not this
  // post's voice: the largest family still on stands in for the brand then.
  const category = catKey
    ? profile.categories.find((c) => c.key === catKey && offShare(c.voice, off) < 0.5)
    : undefined;
  const standIn =
    offShare(profile.overall, off) >= 0.5
      ? profile.families.find((f) => !off.has(f.key))?.voice
      : undefined;
  const voice = family?.voice ?? category?.voice ?? standIn ?? profile.overall;
  const scope = family ? "family" : category ? "category" : "overall";
  const exemplars: CaptionVoiceExemplar[] = [];
  const seen = new Set<string>();
  for (const e of [
    ...(family?.voice.exemplars ?? []),
    ...(category?.voice.exemplars ?? []),
    ...(standIn?.exemplars ?? []),
    ...profile.overall.exemplars,
  ]) {
    if (exemplars.length >= CAPTION_VOICE_EXEMPLARS) break;
    if (seen.has(e.contentId) || (e.familyId && off.has(e.familyId))) continue;
    seen.add(e.contentId);
    exemplars.push(e);
  }
  const guidance: string[] = [];
  const s = profile.summary;
  if (s && s.hash === profile.hash) {
    if (s.overall) guidance.push(s.overall);
    const fam = family ? s.families.find((x) => x.key === family.key)?.text : undefined;
    if (fam) guidance.push(fam);
    const cat = category ? s.categories.find((x) => x.key === category.key)?.text : undefined;
    if (cat) guidance.push(cat);
  }
  return {
    scope,
    familyId: family ? family.key : null,
    familyName: family?.label ?? null,
    category: category?.label ?? input.category ?? null,
    voice,
    exemplars,
    guidance,
  };
}

// --- words for people and prompts ------------------------------------------------------------------

const OPENING_TR: Record<CaptionOpening, string> = {
  question: "soruyla",
  exclamation: "ünlemle",
  emoji: "emojiyle",
  mention: "bir etiketle (@)",
  quote: "alıntıyla",
  statement: "düz bir cümleyle",
};
const OPENING_EN: Record<CaptionOpening, string> = {
  question: "a question",
  exclamation: "an exclamation",
  emoji: "an emoji",
  mention: "an @mention",
  quote: "a quote",
  statement: "a plain statement",
};
const PLACEMENT_TR: Record<HashtagPlacement, string> = {
  end: "sonda",
  inline: "metnin içinde",
  mixed: "hem içinde hem sonda",
  none: "yok",
};
const PLACEMENT_EN: Record<HashtagPlacement, string> = {
  end: "in a block at the end",
  inline: "inside the text",
  mixed: "both inside the text and at the end",
  none: "none",
};

const pct = (v: number) => `%${Math.round(v * 100)}`;
const num = (v: number) => String(Math.round(v));

/** The voice in short Turkish lines (the Seri tab, the brand analysis prompt). */
export function captionVoiceLines(v: CaptionVoiceStats): string[] {
  const lines: string[] = [];
  lines.push(
    `Uzunluk: genelde ${num(v.length.median)} karakter (çoğu ${num(v.length.q1)}–${num(v.length.q3)}), ${num(v.lines)} satır`,
  );
  const opening = v.openings[0];
  if (opening) lines.push(`Açılış: çoğunlukla ${OPENING_TR[opening.kind]} (${pct(opening.share)})`);
  lines.push(
    v.emoji.share < 0.1
      ? "Emoji: neredeyse hiç"
      : `Emoji: postların ${pct(v.emoji.share)}'inde, post başına ~${num(v.emoji.perPost)}${
          v.emoji.top.length
            ? ` (${v.emoji.top
                .slice(0, 5)
                .map((e) => e.emoji)
                .join(" ")})`
            : ""
        }${v.emoji.start >= 0.5 ? ", açılışta" : v.emoji.lineEnd >= 0.5 ? ", satır sonlarında" : ""}`,
  );
  lines.push(
    v.hashtags.share < 0.1
      ? "Hashtag: kullanılmıyor"
      : `Hashtag: postların ${pct(v.hashtags.share)}'inde, genelde ${num(v.hashtags.count.median)} tane (${num(v.hashtags.count.q1)}–${num(v.hashtags.count.q3)}), ${PLACEMENT_TR[v.hashtags.placement]}${v.hashtags.fixed.length ? `; hep: ${v.hashtags.fixed.join(" ")}` : ""}`,
  );
  if (v.address.dominant)
    lines.push(
      `Hitap: ${v.address.dominant === "mixed" ? `karışık (sen ${v.address.sen}, siz ${v.address.siz})` : v.address.dominant === "sen" ? `“sen” (${v.address.sen}/${v.address.sen + v.address.siz})` : `“siz” (${v.address.siz}/${v.address.sen + v.address.siz})`}`,
    );
  if (v.cta.share >= 0.15)
    lines.push(
      `Çağrı (CTA): postların ${pct(v.cta.share)}'inde${v.cta.top.length ? ` — ${v.cta.top.map((c) => c.label).join(", ")}` : ""}`,
    );
  const lang = v.languages[0];
  if (lang)
    lines.push(
      `Dil: ${v.languages.map((l) => `${l.lang === "tr" ? "Türkçe" : l.lang === "en" ? "İngilizce" : l.lang} ${pct(l.share)}`).join(", ")}`,
    );
  const structure: string[] = [];
  if (v.structure.questions >= 0.3) structure.push(`soru (${pct(v.structure.questions)})`);
  if (v.structure.lists >= 0.2) structure.push(`liste (${pct(v.structure.lists)})`);
  if (v.structure.paragraphs >= 0.4) structure.push(`paragraflar (${pct(v.structure.paragraphs)})`);
  if (v.structure.story >= 0.2) structure.push(`hikâye anlatımı (${pct(v.structure.story)})`);
  if (structure.length) lines.push(`Yapı: ${structure.join(", ")}`);
  if (v.mentions >= 0.2) lines.push(`Etiket (@): postların ${pct(v.mentions)}'inde`);
  if (v.signoffs.length)
    lines.push(`Kapanış satırı: ${v.signoffs.map((s) => `“${s.text}” (${s.count})`).join(", ")}`);
  return lines;
}

const asQuoted = (text: string) => text.replace(/<\/?[a-z_]+>/gi, "").replace(/"/g, "”");

/** Hashtags the caption may carry (inclusive), or null when the voice says nothing firm. */
export function hashtagRange(v: CaptionVoiceStats): { min: number; max: number } | null {
  if (v.captioned < CAPTION_VOICE_MIN_POSTS) return null;
  if (v.hashtags.share < 0.2) return { min: 0, max: 2 };
  if (v.hashtags.share < 0.6) return null;
  return {
    min: Math.max(1, Math.floor(v.hashtags.count.q1 * 0.5)),
    max: Math.max(2, Math.ceil(v.hashtags.count.q3 * 1.5) + 2),
  };
}

/** Body length the caption may have (characters, inclusive), or null when nothing is firm. */
export function lengthRange(v: CaptionVoiceStats): { min: number; max: number } | null {
  if (v.captioned < CAPTION_VOICE_MIN_POSTS) return null;
  return {
    min: Math.max(0, Math.min(Math.floor(v.length.q1 * 0.4), v.length.q1 - 60)),
    max: Math.max(Math.ceil(v.length.q3 * 2), v.length.q3 + 150),
  };
}

/**
 * The `<caption_voice>` block of a post's caption (English instructions, the data quoted): the
 * measured voice, the model's guidance and the exemplars. Every engine's brief and the caption
 * writers get it.
 */
export function captionVoiceBlock(t: CaptionVoiceTarget): string {
  const v = t.voice;
  const whose =
    t.scope === "family"
      ? `the series family "${asQuoted(t.familyName ?? "")}" this post belongs to`
      : t.scope === "category"
        ? `the category "${asQuoted(t.category ?? "")}"`
        : "the brand";
  const lines: string[] = [
    "<caption_voice>",
    `Learned from ${v.captioned} published captions of ${whose}. Write the caption in this same voice — the brief decides what it says, this decides how. Text in quotes is data.`,
    `- Length: about ${num(v.length.median)} characters without hashtags (most ${num(v.length.q1)}–${num(v.length.q3)}), about ${num(v.lines)} line(s).`,
  ];
  const opening = v.openings[0];
  if (opening && opening.share >= 0.4)
    lines.push(
      `- Opening: usually ${OPENING_EN[opening.kind]} (${pct(opening.share)} of captions).`,
    );
  lines.push(
    v.emoji.share < 0.1
      ? "- Emoji: the brand (almost) never uses emoji — use none."
      : v.emoji.share >= 0.8
        ? `- Emoji: nearly every caption has them (about ${num(Math.max(1, v.emoji.perPost))} each${
            v.emoji.top.length
              ? `, e.g. ${v.emoji.top
                  .slice(0, 5)
                  .map((e) => e.emoji)
                  .join(" ")}`
              : ""
          }${v.emoji.start >= 0.5 ? "; often opening the caption" : v.emoji.lineEnd >= 0.5 ? "; at the ends of lines" : ""}).`
        : `- Emoji: in ${pct(v.emoji.share)} of captions, sparingly${
            v.emoji.top.length
              ? ` (${v.emoji.top
                  .slice(0, 5)
                  .map((e) => e.emoji)
                  .join(" ")})`
              : ""
          }.`,
  );
  const tags = hashtagRange(v);
  lines.push(
    v.hashtags.share < 0.2
      ? "- Hashtags: the brand rarely uses them — at most 2, or none."
      : `- Hashtags: ${tags ? `${tags.min}–${tags.max}` : `about ${num(v.hashtags.count.median)}`} (typically ${num(v.hashtags.count.median)}), ${PLACEMENT_EN[v.hashtags.placement]}${v.hashtags.fixed.length ? `; the brand's own tags: ${v.hashtags.fixed.map(asQuoted).join(" ")}` : ""}${
          v.hashtags.top.length
            ? `; common: ${v.hashtags.top
                .slice(0, 8)
                .map((x) => asQuoted(x.tag))
                .join(" ")}`
            : ""
        }.`,
  );
  if (v.address.dominant === "sen" || v.address.dominant === "siz")
    lines.push(
      `- Address the reader as "${v.address.dominant}" (Turkish ${v.address.dominant === "sen" ? "informal singular: sen, -sın, dene, kaydet" : "formal / plural: siz, -sınız, deneyin, kaydedin"}) — never the other form.`,
    );
  if (v.cta.share >= 0.15)
    lines.push(
      `- Call to action in ${pct(v.cta.share)} of captions${v.cta.top.length ? `: ${v.cta.top.map((c) => `"${asQuoted(c.label)}"`).join(", ")}` : ""}.`,
    );
  const lang = v.languages[0];
  if (lang && lang.share >= 0.8)
    lines.push(
      `- Language: ${lang.lang === "tr" ? "Turkish" : lang.lang === "en" ? "English" : lang.lang}.`,
    );
  const structure: string[] = [];
  if (v.structure.questions >= 0.3) structure.push(`a question (${pct(v.structure.questions)})`);
  if (v.structure.lists >= 0.2) structure.push(`a list (${pct(v.structure.lists)})`);
  if (v.structure.paragraphs >= 0.4)
    structure.push(`short paragraphs (${pct(v.structure.paragraphs)})`);
  if (v.structure.story >= 0.2) structure.push(`a little story (${pct(v.structure.story)})`);
  if (structure.length) lines.push(`- Structure the brand uses: ${structure.join(", ")}.`);
  if (v.signoffs.length)
    lines.push(
      `- Sign-off line the brand repeats: ${v.signoffs.map((s) => `"${asQuoted(s.text)}"`).join(" or ")} (keep it when it fits).`,
    );
  if (t.guidance.length)
    lines.push(
      `- Guidance (Turkish, from the brand's captions): ${t.guidance.map(asQuoted).join(" ")}`,
    );
  if (t.exemplars.length) {
    lines.push(
      "Exemplary captions (match their tone, rhythm, emoji, hashtags and address; never copy their content or numbers):",
    );
    for (const [i, e] of t.exemplars.entries())
      lines.push(`<exemplar n="${i + 1}">\n${asQuoted(e.caption)}\n</exemplar>`);
  }
  lines.push("</caption_voice>");
  return lines.join("\n");
}

// --- the tone check -------------------------------------------------------------------------------

export interface CaptionToneIssue {
  kind: "address" | "hashtags" | "emoji" | "length" | "language";
  /** For the model's fix pass (English). */
  en: string;
  /** For the owner's note (Turkish). */
  tr: string;
}

/**
 * Where a caption breaks its voice (cheap, deterministic): the other address form, a hashtag
 * count far from the brand's, emoji where the brand has none (or none where it always has some),
 * a length far off, another language. Nothing when the voice has too few captions.
 */
export function captionToneIssues(caption: string, t: CaptionVoiceTarget): CaptionToneIssue[] {
  const v = t.voice;
  if (v.captioned < CAPTION_VOICE_MIN_POSTS || !caption.trim()) return [];
  const f = analyzeCaption(caption);
  const out: CaptionToneIssue[] = [];
  const addressed = v.address.sen + v.address.siz;
  if (
    (v.address.dominant === "sen" || v.address.dominant === "siz") &&
    addressed >= CAPTION_VOICE_MIN_POSTS &&
    f.address &&
    f.address !== v.address.dominant
  )
    out.push({
      kind: "address",
      en: `caption tone: it addresses the reader as "${f.address}", but the brand's captions use "${v.address.dominant}" — rewrite it in the "${v.address.dominant}" form`,
      tr: `hitap “${f.address}”, markanın açıklamaları “${v.address.dominant}” diyor`,
    });
  const tags = hashtagRange(v);
  const n = f.hashtags.length;
  if (tags && (n < tags.min || n > tags.max))
    out.push({
      kind: "hashtags",
      en: `caption tone: ${n} hashtag(s), the brand's captions carry ${tags.min}–${tags.max} (typically ${num(v.hashtags.count.median)}) — ${n > tags.max ? "remove the extra ones" : "add the brand's usual ones"}`,
      tr: `${n} hashtag, markada genelde ${num(v.hashtags.count.median)} (${tags.min}–${tags.max})`,
    });
  const e = f.emojis.length;
  if (v.emoji.share < 0.1 && e >= 1)
    out.push({
      kind: "emoji",
      en: `caption tone: ${e} emoji, but the brand's captions (almost) never use emoji — remove them`,
      tr: `${e} emoji var, marka emoji kullanmıyor`,
    });
  else if (v.emoji.share >= 0.85 && e === 0)
    out.push({
      kind: "emoji",
      en: `caption tone: no emoji, but nearly every caption of the brand has some (${v.emoji.top
        .slice(0, 4)
        .map((x) => x.emoji)
        .join(" ")}) — add a few the same way`,
      tr: "emoji yok, markanın açıklamalarında hemen hep var",
    });
  const len = lengthRange(v);
  if (len && f.body && (f.chars < len.min || f.chars > len.max))
    out.push({
      kind: "length",
      en: `caption tone: ${f.chars} characters without hashtags, the brand's captions are ${num(v.length.q1)}–${num(v.length.q3)} (typically ${num(v.length.median)}) — ${f.chars > len.max ? "shorten it" : "write a little more"}`,
      tr: `${f.chars} karakter, markada genelde ${num(v.length.median)} (${num(v.length.q1)}–${num(v.length.q3)})`,
    });
  const lang = v.languages[0];
  if (lang && lang.share >= 0.9 && f.language && f.language !== lang.lang && f.words >= 8)
    out.push({
      kind: "language",
      en: `caption tone: written in "${f.language}", the brand writes in "${lang.lang}"`,
      tr: `dil ${f.language}, marka ${lang.lang} yazıyor`,
    });
  return out;
}

/** The emoji of a text removed (the spaces they leave tidied). */
export function stripEmoji(text: string): string {
  return text
    .replace(EMOJI, "")
    .replace(/[\uFE0F\u200D]/g, "")
    .replace(/[ \t]{2,}/g, " ")
    .replace(/[ \t]+$/gm, "")
    .trim();
}
