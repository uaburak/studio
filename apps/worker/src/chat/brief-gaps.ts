/**
 * Brief eksikleri: before a post, a Reel or a plan's items are generated, the chat tools read the
 * brief with cheap, deterministic rules for what the design would otherwise have to INVENT — the
 * subject, which product, a price / discount rate, a campaign's date or terms, a phone / web
 * address / code to print — and ask for the missing ones on ONE question card (at most four short
 * questions), then generate with the answers written into the brief.
 *
 * Never asked: what the brand profile (facts), the kit notes, the product catalogue or the
 * conversation already says (a value found there is written into the brief instead, so the design
 * sees it); what the brief already resolved (`[Sahibin cevabı · …]`, `[Sohbetten · …]`,
 * `[Varsayım · …]` lines); product labels (the product picture pipeline reads them itself).
 * The owner dislikes questions: only real invention risks count, and at most one card per turn —
 * without a card, a missing price / date / contact becomes a safe assumption ("do not print it"),
 * a missing subject or product leaves the item waiting for the information.
 */

export type BriefGapKind = "topic" | "product" | "price" | "date" | "contact";

/** Turkish chip of each kind (≤ 12 characters, the question card's header). */
export const BRIEF_GAP_LABELS: Record<BriefGapKind, string> = {
  topic: "Konu",
  product: "Ürün",
  price: "Fiyat",
  date: "Tarih",
  contact: "İletişim",
};

/** Kinds that cannot be assumed away: without the answer the item waits. */
export const BLOCKING_GAPS: ReadonlySet<BriefGapKind> = new Set(["topic", "product"]);

/** One post (or plan item) to read. */
export interface BriefItem {
  /** "post", or the plan item's id. */
  key: string;
  /** Plan item position (1-based): names it in the question ids. */
  position?: number | undefined;
  title: string;
  brief: string;
  imageBrief?: string | null | undefined;
  instructions?: string | null | undefined;
  pillar?: string | null | undefined;
  hook?: string | null | undefined;
  productIds: readonly string[];
  contentType: string;
}

export interface BriefCatalogProduct {
  id: string;
  name: string;
  slug?: string | null;
  category?: string | null;
  description?: string | null;
  tags?: readonly string[];
}

export interface BriefContext {
  /** The brand's products (null: not loaded — product gaps are not judged). */
  catalog: readonly BriefCatalogProduct[] | null;
  /** The brand profile's facts and the kit notes, as text. */
  brandText: string;
  /** The owner's recent messages and the answers they gave, as text (newest last). */
  history: string;
  brandName?: string | undefined;
}

export interface BriefGap {
  kind: BriefGapKind;
  itemKey: string;
  /** Contact: which pieces are missing ("telefon", "web adresi"). */
  details?: string[];
}

/** A line written into an item's brief (a value found elsewhere, an answer, an assumption). */
export interface BriefLine {
  itemKey: string;
  kind: BriefGapKind;
  line: string;
}

// --- text helpers -----------------------------------------------------------------------------------

const lower = (s: string) => s.toLocaleLowerCase("tr-TR");

/** Lines written by this gate: never read as the brief's own intent. */
const MARKER_LINE = /^\s*\[(?:Sahibin cevabı|Sohbetten|Marka bilgisi|Varsayım) · ([^\]]+)\]/u;
const MARKER_ANY = /\[(?:Sahibin cevabı|Sohbetten|Marka bilgisi|Varsayım) · ([^\]]+)\]/gu;

/** Kinds an item's text already resolved (`[… · Fiyat]` lines). */
export function resolvedKinds(text: string): Set<BriefGapKind> {
  const out = new Set<BriefGapKind>();
  const byLabel = new Map(
    (Object.entries(BRIEF_GAP_LABELS) as [BriefGapKind, string][]).map(([k, v]) => [v, k]),
  );
  for (const m of text.matchAll(MARKER_ANY)) {
    const kind = byLabel.get((m[1] ?? "").trim());
    if (kind) out.add(kind);
  }
  return out;
}

function itemText(item: BriefItem): string {
  return [item.title, item.brief, item.imageBrief, item.instructions, item.hook, item.pillar]
    .filter((s): s is string => typeof s === "string" && s.trim().length > 0)
    .join("\n");
}

/** The item's text without the gate's own lines (what the brief itself asks for). */
function ownText(item: BriefItem): string {
  return itemText(item)
    .split("\n")
    .filter((l) => !MARKER_LINE.test(l))
    .join("\n");
}

const NEGATION =
  /^[^.!?\n]{0,32}?(?<![\p{L}])(?:yok|değil|yazma|yazmayın|yazılmasın|kullanma|kullanmayın|kullanılmasın|olmasın|olmadan|içermesin|içermeyen|verme|belirtme|koyma|ekleme|eklemeyin|gerek yok|istemiyoruz)(?![\p{L}])/u;

/** First match of `intent` in `text` that is not negated right after ("kampanya dili yok"). */
function intentIn(text: string, intent: RegExp): string | null {
  const re = new RegExp(
    intent.source,
    intent.flags.includes("g") ? intent.flags : `${intent.flags}g`,
  );
  for (const m of lower(text).matchAll(re)) {
    const word = m[0];
    if (/(?:sız|siz|suz|süz)$/u.test(word)) continue;
    const after = lower(text).slice((m.index ?? 0) + word.length);
    if (NEGATION.test(after)) continue;
    return word.trim();
  }
  return null;
}

/** Sentences of `text` with a value (and, when given, the intent word too). */
function sentencesWith(text: string, value: RegExp, intent?: RegExp): string[] {
  return text
    .split(/(?<=[.!?])\s+|\n+/u)
    .map((s) => s.trim())
    .filter(
      (s) =>
        s.length > 0 &&
        !MARKER_LINE.test(s) &&
        !s.startsWith("Soru:") &&
        value.test(lower(s)) &&
        (!intent || intent.test(lower(s))),
    );
}

const clip = (s: string, max: number) => (s.length <= max ? s : `${s.slice(0, max - 1)}…`);

// --- the rules ----------------------------------------------------------------------------------------

/** Words that say nothing about the subject (and short function words). */
const GENERIC = new Set(
  [
    "bir",
    "için",
    "ile",
    "yap",
    "yapın",
    "yapalım",
    "yeni",
    "kare",
    "tane",
    "adet",
    "ve",
    "veya",
    "ya",
    "da",
    "de",
    "bu",
    "şu",
    "ki",
    "mi",
    "gibi",
    "olsun",
    "lütfen",
    "güzel",
    "hoş",
    "bize",
    "bana",
    "istiyorum",
    "isterim",
    "genel",
    "kısa",
    "uzun",
    "şık",
    "modern",
    "sade",
    "bugün",
    "yarın",
    "hafta",
    "ay",
    "wecra",
    "html",
    "svg",
    "kod",
    "motor",
    "motoru",
    "varyant",
  ].map(lower),
);
const GENERIC_STEMS = [
  "post",
  "gönderi",
  "paylaş",
  "içerik",
  "hazırla",
  "oluştur",
  "tasarı",
  "tasarla",
  "görsel",
  "story",
  "hikay",
  "hikây",
  "carousel",
  "karusel",
  "reel",
  "instagram",
  "facebook",
  "linkedin",
  "marka",
  "sosyal",
  "medya",
  "slayt",
  "üret",
  "ocak",
  "şubat",
  "mart",
  "nisan",
  "mayıs",
  "haziran",
  "temmuz",
  "ağustos",
  "eylül",
  "ekim",
  "kasım",
  "aralık",
  "pazartesi",
  "salı",
  "çarşamba",
  "perşembe",
  "cuma",
  "cumartesi",
  "pazar",
].map(lower);

/** Words of a text that say something about the subject. */
export function subjectWords(text: string, brandName?: string): string[] {
  const brand = new Set(
    lower(brandName ?? "")
      .split(/[^\p{L}\p{N}]+/u)
      .filter(Boolean),
  );
  const out = new Set<string>();
  for (const w of lower(text).split(/[^\p{L}\p{N}]+/u)) {
    if (w.length < 3 || /^\d+$/.test(w) || GENERIC.has(w) || brand.has(w)) continue;
    // "Instagram" lower-cases to "ınstagram" in Turkish: compare the dotted form too.
    const dotted = w.replace(/ı/g, "i");
    if (GENERIC_STEMS.some((s) => w.startsWith(s) || dotted.startsWith(s))) continue;
    out.add(w);
  }
  return [...out];
}

/** A post about one product of the brand ("ürün tanıtımı", "ürünümüz"; not "ürünlerimiz"). */
const PRODUCT_INTENT =
  /(?<![\p{L}])(?:ürün tanıtım\p{L}*|ürün post\p{L}*|yeni ürün\p{L}*|lansman\p{L}*|ürün(?:ü|ümüz|ümüzü|ümüzün|ümüze|ün|e|de|den)?(?![\p{L}]))/u;
const PRICE_INTENT =
  /(?<![\p{L}])(?:fiyat\p{L}*|indirim\p{L}*|ücret\p{L}*|taksit\p{L}*|kampanya fiyat\p{L}*)/u;
const PRICE_VALUE =
  /\d[\d.,]*\s*(?:%|tl|₺|lira|usd|dolar|\$|€|euro)(?![\p{L}])|(?:%|yüzde)\s*\d+|[₺$€]\s*\d|ücretsiz|bedava/u;
const DATE_INTENT =
  /(?<![\p{L}])(?:kampanya\p{L}*|indirim\p{L}*|etkinli\p{L}*|webinar\p{L}*|seminer\p{L}*|fuar\p{L}*|lansman\p{L}*|açılış\p{L}*|çekiliş\p{L}*|konser\p{L}*|canlı yayın\p{L}*|atölye\p{L}*|son gün\p{L}*|sınırlı süre\p{L}*|kayıtlar\p{L}*)/u;
const MONTHS = "ocak|şubat|mart|nisan|mayıs|haziran|temmuz|ağustos|eylül|ekim|kasım|aralık";
const DATE_VALUE = new RegExp(
  [
    "(?<!\\d)\\d{1,2}[./-]\\d{1,2}(?:[./-]\\d{2,4})?(?!\\d)",
    "\\d{4}-\\d{2}-\\d{2}",
    `(?<![\\p{L}])(?:${MONTHS})(?![\\p{L}])`,
    "(?<![\\p{L}])(?:bugün|yarın|bu hafta|hafta ?sonu|bu ay|ay sonu|yıl sonu|yılbaşı|yeni yıl|stoklarla sınırlı|süresiz|her gün|her hafta)",
    "(?<![\\p{L}])(?:pazartesi|salı|çarşamba|perşembe|cuma|cumartesi|pazar)(?![\\p{L}])",
    "(?<![\\p{L}])(?:black friday|kara cuma|bayram\\p{L}*|ramazan|kandil\\p{L}*|(?!son )\\p{L}+ günü)",
    "(?<!\\d)\\d{1,2}:\\d{2}(?!\\d)",
  ].join("|"),
  "u",
);

interface ContactRule {
  name: string;
  intent: RegExp;
  value: RegExp;
  /** The intent does not count near these words ("bio'daki link"). */
  except?: RegExp;
}

const CONTACT_RULES: readonly ContactRule[] = [
  {
    name: "telefon",
    intent:
      /(?<![\p{L}])(?:telefon\p{L}*|whatsapp\p{L}*|çağrı merkez\p{L}*|numara(?:mız|mızı|sı|yı))/u,
    value: /(?:\+?90[\s-]?)?\(?0?\d{3}\)?[\s-]?\d{3}[\s-]?\d{2}[\s-]?\d{2}|444[\s-]?\d[\s-]?\d{3}/u,
  },
  {
    name: "web adresi",
    // Not "link" / "bağlantı": an Instagram caption has no links ("link bio'da" is a CTA).
    intent:
      /(?<![\p{L}])(?:web ?site\p{L}*|internet site\p{L}*|site(?:miz|mizi|mizden|mizde|mize)|web adres\p{L}*)/u,
    value:
      /https?:\/\/\S+|www\.\S+|(?<![\p{L}\p{N}@.])[a-z0-9-]+\.(?:com\.tr|net\.tr|org\.tr|com|net|org|tr|io|co|app|store|shop)(?![\p{L}])/u,
    except: /bio|profil/u,
  },
  {
    name: "e-posta",
    intent: /(?<![\p{L}])(?:e-?posta\p{L}*|e-?mail\p{L}*|mail adres\p{L}*)/u,
    value: /[\w.+-]+@[\w-]+\.[\w.]+/u,
  },
  {
    name: "adres",
    intent:
      /(?<![\p{L}])(?<!web |site |mail |posta )adres(?:imiz|imize|imizi|imizde|i|e)?(?![\p{L}])/u,
    value:
      /(?<![\p{L}])(?:mah\.|mahalle\p{L}*|cad\.|cadde\p{L}*|sok\.|sokak\p{L}*|bulvar\p{L}*|no ?:|kat ?:)|(?<!\d)\d{5}(?!\d)/u,
  },
  {
    name: "kod",
    intent:
      /(?<![\p{L}])(?:kupon\p{L}*|indirim kod\p{L}*|promosyon kod\p{L}*|kod(?:u|unu|uyla|la) (?:kullan|gir|ile))/u,
    // A code is written in capitals ("KASIM20"); read on the original text.
    value:
      /(?<![\p{L}\p{N}])(?=[\p{Lu}\p{N}]*\p{Lu})(?=[\p{Lu}\p{N}]*\p{N})[\p{Lu}\p{N}]{4,}(?![\p{L}\p{N}])/u,
  },
];

/** A catalogue product named in a text (by name or @slug). */
export function namedProducts(
  catalog: readonly BriefCatalogProduct[],
  text: string,
): BriefCatalogProduct[] {
  const t = lower(text);
  return catalog.filter((p) => {
    const name = lower(p.name).trim();
    if (name.length >= 3 && t.includes(name)) return true;
    const slug = lower(p.slug ?? "").trim();
    return (
      slug.length >= 3 &&
      new RegExp(`(?<![\\p{L}\\p{N}-])@?${escapeRegExp(slug)}(?![\\p{L}\\p{N}-])`, "u").test(t)
    );
  });
}

const escapeRegExp = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** Does the item read as a post about one (unnamed) product? */
export function hasProductIntent(item: BriefItem): boolean {
  if (item.productIds.length > 0) return false;
  if (lower(item.pillar ?? "").includes("ürün")) return true;
  return intentIn(ownText(item), PRODUCT_INTENT) !== null;
}

/** Products that fit an item best (shared words with name, category, tags, description). */
export function rankProducts(
  catalog: readonly BriefCatalogProduct[],
  item: BriefItem,
): { product: BriefCatalogProduct; score: number }[] {
  const words = new Set(subjectWords(itemText(item)));
  return catalog
    .map((product) => {
      const own = subjectWords(
        [product.name, product.category, product.description, ...(product.tags ?? [])]
          .filter(Boolean)
          .join(" "),
      );
      return { product, score: own.filter((w) => words.has(w)).length };
    })
    .sort((a, b) => b.score - a.score);
}

export interface BriefAnalysis {
  /** What only the owner can say. */
  gaps: BriefGap[];
  /** Values found in the conversation or the brand's information, to write into the brief. */
  found: BriefLine[];
}

/**
 * The gaps of each item and the values found elsewhere. Deterministic, no model, no network: the
 * same input gives the same answer.
 */
export function analyzeBriefs(items: readonly BriefItem[], ctx: BriefContext): BriefAnalysis {
  const gaps: BriefGap[] = [];
  const found: BriefLine[] = [];
  const single = items.length === 1;
  for (const item of items) {
    const all = itemText(item);
    const own = ownText(item);
    const resolved = resolvedKinds(all);
    const named = ctx.catalog ? namedProducts(ctx.catalog, all) : [];
    const take = (kind: BriefGapKind, marker: string, sentences: string[]) => {
      const line = sentences.slice(-2).join(" ");
      found.push({
        itemKey: item.key,
        kind,
        line: `[${marker} · ${BRIEF_GAP_LABELS[kind]}] ${clip(line, 400)}`,
      });
    };

    // Subject: nothing in the brief but generic words ("Yeni post hazırla"), and no product.
    // One real word ("Bor", "Hasat") is a subject: the design works from it.
    if (!resolved.has("topic") && item.productIds.length === 0 && named.length === 0) {
      if (subjectWords(own, ctx.brandName).length === 0) {
        const said = single ? latestSubject(ctx.history, ctx.brandName) : null;
        if (said) take("topic", "Sohbetten", [said]);
        else gaps.push({ kind: "topic", itemKey: item.key });
      }
    }

    // Product: a post about one product, none attached or named, and the brand has several.
    if (
      !resolved.has("product") &&
      ctx.catalog &&
      ctx.catalog.length >= 2 &&
      named.length === 0 &&
      hasProductIntent(item)
    ) {
      const inChat = single ? namedProducts(ctx.catalog, lastLines(ctx.history, 6)) : [];
      if (inChat.length === 1 && inChat[0]) take("product", "Sohbetten", [inChat[0].name]);
      else gaps.push({ kind: "product", itemKey: item.key });
    }

    // Price / discount rate.
    if (!resolved.has("price") && intentIn(own, PRICE_INTENT) && !PRICE_VALUE.test(lower(all))) {
      const chat = sentencesWith(ctx.history, PRICE_VALUE, PRICE_INTENT);
      const brand = sentencesWith(ctx.brandText, PRICE_VALUE, PRICE_INTENT);
      if (chat.length) take("price", "Sohbetten", chat);
      else if (brand.length) take("price", "Marka bilgisi", brand);
      else gaps.push({ kind: "price", itemKey: item.key });
    }

    // A campaign's / an event's date or terms.
    if (!resolved.has("date") && intentIn(own, DATE_INTENT) && !DATE_VALUE.test(lower(all))) {
      const chat = sentencesWith(ctx.history, DATE_VALUE, DATE_INTENT);
      if (chat.length) take("date", "Sohbetten", chat);
      else gaps.push({ kind: "date", itemKey: item.key });
    }

    // Contact details / a code to print.
    if (!resolved.has("contact")) {
      const missing: string[] = [];
      const fromChat: string[] = [];
      const fromBrand: string[] = [];
      for (const rule of CONTACT_RULES) {
        const word = intentIn(own, rule.intent);
        if (!word) continue;
        if (rule.except) {
          const at = lower(own).indexOf(word);
          const near = lower(own).slice(Math.max(0, at - 25), at + word.length + 25);
          if (rule.except.test(near)) continue;
        }
        const has = (t: string) => rule.value.test(rule.name === "kod" ? t : lower(t));
        if (has(all)) continue;
        const known = (t: string) =>
          t.split(/\n+/u).filter((l) => !MARKER_LINE.test(l) && !l.startsWith("Soru:") && has(l));
        const chat = known(ctx.history);
        const brand = known(ctx.brandText);
        if (chat.length) fromChat.push(...chat.slice(-1));
        else if (brand.length) fromBrand.push(...brand.slice(-1));
        else missing.push(rule.name);
      }
      if (fromChat.length) take("contact", "Sohbetten", fromChat);
      if (fromBrand.length) take("contact", "Marka bilgisi", fromBrand);
      if (missing.length) gaps.push({ kind: "contact", itemKey: item.key, details: missing });
    }
  }
  return { gaps, found };
}

function lastLines(text: string, n: number): string {
  return text.split(/\n+/u).slice(-n).join("\n");
}

/** The newest owner line of the conversation that says what the post is about. */
function latestSubject(history: string, brandName?: string): string | null {
  const lines = history
    .split(/\n+/u)
    .map((l) => l.trim())
    .filter(Boolean)
    .reverse()
    .slice(0, 6);
  for (const l of lines)
    if (!l.startsWith("Soru:") && subjectWords(l, brandName).length >= 3) return l;
  return null;
}

// --- questions ------------------------------------------------------------------------------------------

export interface BriefQuestionOption {
  id: string;
  label: string;
  description?: string;
  recommended?: boolean;
  /** Product questions: the product the option picks (null: none). */
  productId?: string | null;
}

export interface BriefQuestion {
  /** The kinds one answer covers (price and date of one campaign are asked together). */
  kinds: BriefGapKind[];
  itemKeys: string[];
  header: string;
  prompt: string;
  /** Empty: a free-text answer. */
  options: BriefQuestionOption[];
  /** Plan item position (one item), for the question id. */
  position?: number | undefined;
  details?: string[];
}

const titleList = (titles: string[]) => {
  const shown = titles.slice(0, 3).map((t) => `“${clip(t, 60)}”`);
  return titles.length > 3
    ? `${shown.join(", ")} ve ${titles.length - 3} post daha`
    : shown.join(", ");
};

/**
 * The card's questions (at most `max`): a product, then the subject, per item; a campaign's price
 * and date, then contact details, once for all the items that miss them. What does not fit is in
 * `overflow` (assumed, or the item waits).
 */
export function briefQuestions(
  gaps: readonly BriefGap[],
  items: readonly BriefItem[],
  catalog: readonly BriefCatalogProduct[],
  max = 4,
): { questions: BriefQuestion[]; overflow: BriefGap[] } {
  const byKey = new Map(items.map((i) => [i.key, i]));
  const questions: BriefQuestion[] = [];
  const overflow: BriefGap[] = [];
  const single = items.length === 1;
  const name = (key: string) => byKey.get(key)?.title ?? "";
  const lead = (keys: string[]) =>
    single ? `“${clip(name(keys[0] ?? ""), 60)}”` : `Şu postlarda ${titleList(keys.map(name))}`;
  const push = (q: BriefQuestion, gs: BriefGap[]) => {
    if (questions.length < max) questions.push(q);
    else overflow.push(...gs);
  };

  for (const g of gaps.filter((x) => x.kind === "product")) {
    const item = byKey.get(g.itemKey);
    if (!item) continue;
    const ranked = rankProducts(catalog, item).slice(0, 3);
    const options: BriefQuestionOption[] = ranked.map((r, i) => ({
      id: `urun-${i + 1}`,
      label: clip(r.product.name, 200),
      ...(r.product.category ? { description: clip(r.product.category, 200) } : {}),
      ...(i === 0 && r.score > 0 ? { recommended: true } : {}),
      productId: r.product.id,
    }));
    options.push({
      id: "genel",
      label: "Belirli bir ürün yok",
      description: "Genel post; ürün adı ve özelliği yazılmaz",
      productId: null,
    });
    push(
      {
        kinds: ["product"],
        itemKeys: [g.itemKey],
        header: BRIEF_GAP_LABELS.product,
        prompt: `“${clip(item.title, 60)}” hangi ürünü anlatsın?`,
        options,
        position: item.position,
      },
      [g],
    );
  }
  for (const g of gaps.filter((x) => x.kind === "topic")) {
    const item = byKey.get(g.itemKey);
    if (!item) continue;
    push(
      {
        kinds: ["topic"],
        itemKeys: [g.itemKey],
        header: BRIEF_GAP_LABELS.topic,
        prompt: `“${clip(item.title, 60)}” neyi anlatsın? Ana mesajı kısaca yazın.`,
        options: [],
        position: item.position,
      },
      [g],
    );
  }
  // One campaign question: its price and its date for every item that misses either.
  const price = gaps.filter((x) => x.kind === "price");
  const date = gaps.filter((x) => x.kind === "date");
  if (price.length || date.length) {
    const keys = [...new Set([...price, ...date].map((g) => g.itemKey))];
    const kinds: BriefGapKind[] = [
      ...(price.length ? (["price"] as const) : []),
      ...(date.length ? (["date"] as const) : []),
    ];
    const what =
      kinds.length === 2
        ? "fiyat ya da indirim oranı ve kampanyanın tarihi / koşulu ne olsun? Boş geçerseniz postta rakam ve tarih yazılmaz."
        : kinds[0] === "price"
          ? "fiyat ya da indirim oranı ne olsun? Boş geçerseniz postta rakam yazılmaz."
          : "kampanyanın ya da etkinliğin tarihi / koşulu ne olsun? Boş geçerseniz postta tarih yazılmaz.";
    push(
      {
        kinds,
        itemKeys: keys,
        header: kinds.length === 2 ? "Kampanya" : BRIEF_GAP_LABELS[kinds[0] ?? "price"],
        prompt: `${lead(keys)}: ${what}`,
        options: [],
        position: single ? byKey.get(keys[0] ?? "")?.position : undefined,
      },
      [...price, ...date],
    );
  }
  const contact = gaps.filter((x) => x.kind === "contact");
  if (contact.length) {
    const keys = [...new Set(contact.map((g) => g.itemKey))];
    const details = [...new Set(contact.flatMap((g) => g.details ?? []))];
    push(
      {
        kinds: ["contact"],
        itemKeys: keys,
        header: BRIEF_GAP_LABELS.contact,
        prompt: `${lead(keys)}: ${details.join(", ")} bilgisi yok. Postta geçecek bilgiyi yazın; boş geçerseniz yazılmaz.`,
        options: [],
        position: single ? byKey.get(keys[0] ?? "")?.position : undefined,
        details,
      },
      contact,
    );
  }
  return { questions, overflow };
}

// --- answers → brief lines -------------------------------------------------------------------------------

export interface BriefAnswer {
  optionIds: readonly string[];
  /** Labels of the chosen options. */
  labels: readonly string[];
  text: string | null;
  skipped?: boolean;
}

/** What not to print when a value was not given (the owner skipped, or no card was allowed). */
export function safeNote(kind: BriefGapKind, details?: readonly string[]): string {
  switch (kind) {
    case "topic":
      return "Verilmedi: brief'teki kadarıyla genel tut, yeni bir konu uydurma.";
    case "product":
      return "Belirli bir ürün yok: ürün adı ya da özelliği yazma.";
    case "price":
      return "Verilmedi: postta fiyat, indirim oranı ya da başka bir rakam yazma.";
    case "date":
      return "Verilmedi: postta tarih, süre ya da kampanya koşulu yazma.";
    case "contact":
      return `Verilmedi: ${details?.length ? details.join(", ") : "iletişim bilgisi"} yazma.`;
  }
}

/** Lines (and products) an answer adds to each of its items' briefs. */
export function answerLines(
  question: BriefQuestion,
  answer: BriefAnswer | null,
  catalog: readonly BriefCatalogProduct[],
): { lines: BriefLine[]; productIds: Map<string, string> } {
  const lines: BriefLine[] = [];
  const productIds = new Map<string, string>();
  const text = answer?.skipped ? "" : (answer?.text ?? "").trim();
  const add = (kind: BriefGapKind, body: string) => {
    for (const itemKey of question.itemKeys)
      lines.push({
        itemKey,
        kind,
        line: `[Sahibin cevabı · ${BRIEF_GAP_LABELS[kind]}] ${clip(body.replace(/\s+/g, " "), 600)}`,
      });
  };
  if (question.kinds.includes("product")) {
    const picked = question.options.find(
      (o) => answer && !answer.skipped && answer.optionIds.includes(o.id),
    );
    const byText = text ? namedProducts(catalog, text)[0] : undefined;
    const product =
      (picked?.productId ? catalog.find((p) => p.id === picked.productId) : undefined) ?? byText;
    if (product) {
      for (const k of question.itemKeys) productIds.set(k, product.id);
      add("product", product.name);
    } else if (text) add("product", text);
    else add("product", safeNote("product"));
    return { lines, productIds };
  }
  for (const kind of question.kinds) add(kind, text || safeNote(kind, question.details));
  return { lines, productIds };
}

/** The line of an assumption made without asking (no card in this turn). */
export function assumptionLine(gap: BriefGap): BriefLine {
  return {
    itemKey: gap.itemKey,
    kind: gap.kind,
    line: `[Varsayım · ${BRIEF_GAP_LABELS[gap.kind]}] ${safeNote(gap.kind, gap.details)}`,
  };
}

/** The brief with its new lines appended (each line once). */
export function withLines(brief: string, lines: readonly string[]): string {
  const fresh = lines.filter((l) => !brief.includes(l));
  if (fresh.length === 0) return brief;
  return `${brief.trimEnd()}${brief.trim() ? "\n\n" : ""}${fresh.join("\n")}`;
}

// --- the conversation ---------------------------------------------------------------------------------------

/** The parts of a message this gate reads (a structural subset of the contract's `Message`). */
export interface BriefMessage {
  role: string;
  authorKind?: string | null | undefined;
  parts: readonly (
    | { type: "text"; text: string }
    | {
        type: "question";
        questionId: string;
        prompt: string;
        options: readonly { id: string; label: string }[];
        answer: {
          optionIds: readonly string[];
          text: string | null;
          skipped?: boolean | undefined;
        } | null;
      }
    | { type: string }
  )[];
}

type QuestionLike = Extract<BriefMessage["parts"][number], { type: "question" }>;
const isQuestion = (p: BriefMessage["parts"][number]): p is QuestionLike =>
  p.type === "question" && "questionId" in p;

/**
 * The owner's recent messages and every answer they gave (`Soru: … → Cevap: …`), oldest first:
 * what "the conversation already says".
 */
export function briefHistory(messages: readonly BriefMessage[], limit = 12): string {
  const out: string[] = [];
  for (const m of messages.slice(-limit)) {
    for (const p of m.parts) {
      if (m.role === "user" && m.authorKind !== "client" && p.type === "text" && "text" in p)
        out.push(
          ...String(p.text)
            .split(/\n+/u)
            .map((l) => l.trim())
            .filter(Boolean),
        );
      if (isQuestion(p) && p.answer && !p.answer.skipped) {
        const labels = p.answer.optionIds.map(
          (id) => p.options.find((o) => o.id === id)?.label ?? id,
        );
        const said = [...labels, p.answer.text ?? ""].filter(Boolean).join(", ");
        if (said) out.push(`Soru: ${p.prompt.replace(/\s+/g, " ")} → Cevap: ${said}`);
      }
    }
  }
  return out.join("\n");
}

/** A brief question answered earlier (a card answered after its turn ended), newest first. */
export interface PriorBriefAnswer {
  kinds: BriefGapKind[];
  position: number | null;
  options: readonly { id: string; label: string }[];
  answer: BriefAnswer;
}

export function priorBriefAnswers(
  messages: readonly BriefMessage[],
  recent = 6,
): PriorBriefAnswer[] {
  const out: PriorBriefAnswer[] = [];
  for (const m of [...messages.slice(-recent)].reverse())
    for (const p of m.parts) {
      if (!isQuestion(p) || !p.answer) continue;
      const parsed = parseBriefQuestionId(p.questionId);
      if (!parsed) continue;
      out.push({
        ...parsed,
        options: p.options,
        answer: {
          optionIds: p.answer.optionIds,
          labels: p.answer.optionIds.map((id) => p.options.find((o) => o.id === id)?.label ?? id),
          text: p.answer.text,
          ...(p.answer.skipped ? { skipped: true } : {}),
        },
      });
    }
  return out;
}

/**
 * The earlier answer to a gap, if one was given (same kind; the same plan item when it named
 * one), as the question it answered.
 */
export function priorAnswerFor(
  gap: BriefGap,
  item: BriefItem | undefined,
  prior: readonly PriorBriefAnswer[],
  catalog: readonly BriefCatalogProduct[],
): { question: BriefQuestion; answer: BriefAnswer } | null {
  const hit = prior.find(
    (a) =>
      a.kinds.includes(gap.kind) &&
      (a.position === null || (item?.position !== undefined && a.position === item.position)),
  );
  if (!hit) return null;
  return {
    question: {
      kinds: hit.kinds.filter((k) => k === gap.kind),
      itemKeys: [gap.itemKey],
      header: BRIEF_GAP_LABELS[gap.kind],
      prompt: "",
      options: hit.options.map((o) => ({
        id: o.id,
        label: o.label,
        productId: namedProducts(catalog, o.label)[0]?.id ?? null,
      })),
      ...(gap.details ? { details: gap.details } : {}),
    },
    answer: hit.answer,
  };
}

// --- question ids -----------------------------------------------------------------------------------------

/** `brief-price.date-k3-<run>-<n>`: the kinds and the plan item a stored answer belongs to. */
export function briefQuestionId(question: BriefQuestion, suffix: string, n: number): string {
  const pos = question.position ? `-k${question.position}` : "";
  return `brief-${question.kinds.join(".")}${pos}-${suffix}-${n}`.slice(0, 64);
}

export function parseBriefQuestionId(
  id: string,
): { kinds: BriefGapKind[]; position: number | null } | null {
  const m = /^brief-([a-z.]+?)(?:-k(\d+))?-/.exec(id);
  if (!m?.[1]) return null;
  const kinds = m[1].split(".").filter((k): k is BriefGapKind => k in BRIEF_GAP_LABELS);
  if (kinds.length === 0) return null;
  return { kinds, position: m[2] ? Number(m[2]) : null };
}
