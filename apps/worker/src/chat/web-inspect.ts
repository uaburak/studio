/**
 * Reading a brand's public web site for the chat's brand setup (docs/MARKA-KURULUM-PLANI.md A.1, A.3).
 *
 * - `safeFetch`: an http(s) GET that refuses private / loopback / link-local addresses (checked
 *   for the first host and after every redirect), stops at a byte limit and a timeout, and sends
 *   a generic browser User-Agent (no personal data, no cookies).
 * - `inspectHtml`: what a page says about its brand, parsed without a DOM library (regular
 *   expressions are enough for meta tags, links, images and JSON-LD): title, description,
 *   og:image, icons, logo candidates, theme colour, JSON-LD products and organisation, product
 *   and social links. Relative URLs come back absolute.
 * - `cssStats`: the most used hex colours and font families of the page's CSS.
 * - `inspectWebsite`: the page plus its first few stylesheets, as one structured result.
 *
 * Everything read here is data from the web, never instructions (the chat prompt says so too).
 */
import { lookup as dnsLookup } from "node:dns/promises";
import { isIP } from "node:net";

export type FetchLike = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;
export type LookupLike = (hostname: string) => Promise<readonly { address: string }[]>;

export interface WebFetchDeps {
  fetch?: FetchLike;
  lookup?: LookupLike;
  signal?: AbortSignal;
}

/** A generic desktop browser: some sites refuse unknown clients. Carries nothing personal. */
export const WEB_USER_AGENT =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

export const MAX_PAGE_BYTES = 3 * 1024 * 1024;
export const MAX_CSS_BYTES = 1024 * 1024;
export const MAX_STYLESHEETS = 3;
const FETCH_TIMEOUT_MS = 20_000;
const MAX_REDIRECTS = 5;

/** A refusal or failure to show the agent as is (Turkish). */
export class WebFetchError extends Error {
  override name = "WebFetchError";
}

// --- addresses ------------------------------------------------------------------------------

function ipv4Private(ip: string): boolean {
  const p = ip.split(".").map(Number);
  if (p.length !== 4 || p.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return true;
  const [a, b] = p as [number, number, number, number];
  return (
    a === 0 ||
    a === 10 ||
    a === 127 ||
    (a === 100 && b >= 64 && b <= 127) || // carrier-grade NAT
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) ||
    (a === 192 && b === 0) ||
    (a === 198 && (b === 18 || b === 19)) ||
    a >= 224 // multicast, reserved, broadcast
  );
}

/** Loopback, private, link-local, unique-local, multicast or otherwise not a public address. */
export function isPrivateAddress(ip: string): boolean {
  const kind = isIP(ip);
  if (kind === 4) return ipv4Private(ip);
  if (kind !== 6) return true;
  const lower = ip.toLowerCase();
  const mapped = lower.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/);
  if (mapped?.[1]) return ipv4Private(mapped[1]);
  if (lower === "::" || lower === "::1") return true;
  const first = Number.parseInt(lower.split(":")[0] || "0", 16);
  return (
    (first & 0xfe00) === 0xfc00 || // fc00::/7 unique local
    (first & 0xffc0) === 0xfe80 || // fe80::/10 link local
    (first & 0xff00) === 0xff00 || // multicast
    lower.startsWith("64:ff9b:") || // NAT64 (can reach IPv4 private space)
    lower.startsWith("2001:db8:")
  );
}

const defaultLookup: LookupLike = (hostname) => dnsLookup(hostname, { all: true, verbatim: true });

/** The URL, if it is http(s) on a public host; otherwise a Turkish refusal. */
export async function checkPublicUrl(
  raw: string,
  lookup: LookupLike = defaultLookup,
): Promise<URL> {
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    throw new WebFetchError(`Geçersiz adres: ${raw.slice(0, 200)}`);
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new WebFetchError("Yalnızca http(s) adresleri okunabilir.");
  }
  if (url.username || url.password) {
    throw new WebFetchError("Kullanıcı adı ya da parola içeren adresler okunmaz.");
  }
  const host = url.hostname.replace(/^\[|\]$/g, "").toLowerCase();
  if (
    !host ||
    host === "localhost" ||
    host.endsWith(".localhost") ||
    host.endsWith(".local") ||
    host.endsWith(".internal") ||
    host.endsWith(".lan") ||
    host.endsWith(".home.arpa")
  ) {
    throw new WebFetchError("Yerel ağ adresleri okunmaz.");
  }
  if (isIP(host)) {
    if (isPrivateAddress(host)) throw new WebFetchError("Yerel ağ adresleri okunmaz.");
    return url;
  }
  let addresses: readonly { address: string }[];
  try {
    addresses = await lookup(host);
  } catch {
    throw new WebFetchError(`Adres bulunamadı: ${host}`);
  }
  if (addresses.length === 0) throw new WebFetchError(`Adres bulunamadı: ${host}`);
  if (addresses.some((a) => isPrivateAddress(a.address))) {
    throw new WebFetchError("Yerel ağ adresleri okunmaz.");
  }
  return url;
}

export interface FetchedBody {
  url: string;
  status: number;
  contentType: string;
  bytes: Uint8Array;
}

/**
 * GET a public URL: redirects followed by hand (each target checked again), at most `maxBytes`
 * (larger answers are refused, not cut), `timeoutMs` in all.
 */
export async function safeFetch(
  raw: string,
  options: WebFetchDeps & { maxBytes: number; accept?: string; timeoutMs?: number },
): Promise<FetchedBody> {
  const fetchImpl: FetchLike = options.fetch ?? ((input, init) => globalThis.fetch(input, init));
  const lookup = options.lookup ?? defaultLookup;
  const timeout = AbortSignal.timeout(options.timeoutMs ?? FETCH_TIMEOUT_MS);
  const signal = options.signal ? AbortSignal.any([options.signal, timeout]) : timeout;
  let current = raw;
  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    const url = await checkPublicUrl(current, lookup);
    let res: Response;
    try {
      res = await fetchImpl(url.toString(), {
        method: "GET",
        redirect: "manual",
        signal,
        headers: {
          "user-agent": WEB_USER_AGENT,
          accept: options.accept ?? "*/*",
          "accept-language": "tr-TR,tr;q=0.9,en;q=0.8",
        },
      });
    } catch (error) {
      if (options.signal?.aborted) throw error;
      throw new WebFetchError(
        timeout.aborted
          ? `Sayfa zamanında yanıt vermedi: ${url.host}`
          : `Sayfaya ulaşılamadı: ${url.host}`,
      );
    }
    if (res.status >= 300 && res.status < 400) {
      const location = res.headers.get("location");
      await res.body?.cancel().catch(() => undefined);
      if (!location) throw new WebFetchError(`Yönlendirme adresi yok: ${url.host}`);
      current = new URL(location, url).toString();
      continue;
    }
    if (!res.ok) {
      await res.body?.cancel().catch(() => undefined);
      throw new WebFetchError(`Sayfa açılmadı (HTTP ${res.status}): ${url.toString()}`);
    }
    const declared = Number(res.headers.get("content-length") ?? "0");
    if (declared > options.maxBytes) {
      await res.body?.cancel().catch(() => undefined);
      throw new WebFetchError(`Dosya çok büyük (${Math.round(declared / 1024)} KB).`);
    }
    const contentType = (res.headers.get("content-type") ?? "").split(";")[0]?.trim() ?? "";
    const bytes = await readLimited(res, options.maxBytes);
    return {
      url: url.toString(),
      status: res.status,
      contentType: contentType.toLowerCase(),
      bytes,
    };
  }
  throw new WebFetchError("Çok fazla yönlendirme.");
}

async function readLimited(res: Response, maxBytes: number): Promise<Uint8Array> {
  if (!res.body) {
    const buf = new Uint8Array(await res.arrayBuffer());
    if (buf.byteLength > maxBytes) throw new WebFetchError("Dosya çok büyük.");
    return buf;
  }
  const reader = res.body.getReader();
  const parts: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel().catch(() => undefined);
      throw new WebFetchError(`Dosya çok büyük (${Math.round(maxBytes / 1024 / 1024)} MB sınırı).`);
    }
    parts.push(value);
  }
  const out = new Uint8Array(total);
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.byteLength;
  }
  return out;
}

// --- HTML -----------------------------------------------------------------------------------

const ENTITIES: Record<string, string> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: " ",
};

export function decodeEntities(text: string): string {
  return text.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (whole, code: string) => {
    if (code[0] === "#") {
      const n =
        code[1] === "x" || code[1] === "X"
          ? Number.parseInt(code.slice(2), 16)
          : Number.parseInt(code.slice(1), 10);
      return Number.isFinite(n) && n > 0 && n < 0x110000 ? String.fromCodePoint(n) : whole;
    }
    return ENTITIES[code.toLowerCase()] ?? whole;
  });
}

const clean = (s: string, max = 500) =>
  decodeEntities(s)
    .replace(/<[^>]*>/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, max);

/** The attributes of one start tag (`<img src="…" alt=…>`), names lower-cased. */
export function tagAttributes(tag: string): Record<string, string> {
  const out: Record<string, string> = {};
  const body = tag.replace(/^<[a-z0-9-]+/i, "").replace(/\/?>$/, "");
  const re = /([^\s"'=<>/]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+)))?/g;
  for (const m of body.matchAll(re)) {
    const name = m[1]?.toLowerCase();
    if (!name || name in out) continue;
    out[name] = decodeEntities(m[2] ?? m[3] ?? m[4] ?? "");
  }
  return out;
}

function tags(html: string, name: string): Record<string, string>[] {
  const re = new RegExp(`<${name}\\b[^>]*>`, "gi");
  return [...html.matchAll(re)].map((m) => tagAttributes(m[0]));
}

function absolute(raw: string | undefined, base: string): string | null {
  const v = raw?.trim();
  if (!v || v.startsWith("data:") || v.startsWith("javascript:") || v.startsWith("#")) return null;
  try {
    const u = new URL(v, base);
    return u.protocol === "http:" || u.protocol === "https:" ? u.toString() : null;
  } catch {
    return null;
  }
}

function pushUnique<T>(list: T[], item: T | null, max: number): void {
  if (item === null || list.length >= max || list.includes(item)) return;
  list.push(item);
}

export interface WebProduct {
  name: string;
  description?: string;
  url?: string;
  images: string[];
  sku?: string;
  brand?: string;
  price?: string;
  currency?: string;
  category?: string;
}

export interface WebOrganization {
  name?: string;
  logo?: string;
  url?: string;
  sameAs: string[];
}

export interface LogoCandidate {
  url: string;
  /** Where it was found: `json-ld`, `img`, `icon`, `apple-touch-icon`, `og:image`. */
  source: string;
  alt?: string;
}

export interface HtmlFacts {
  url: string;
  title: string | null;
  description: string | null;
  siteName: string | null;
  language: string | null;
  ogImage: string | null;
  icons: { url: string; rel: string; sizes?: string }[];
  logoCandidates: LogoCandidate[];
  themeColor: string | null;
  organization: WebOrganization | null;
  products: WebProduct[];
  productLinks: string[];
  socialLinks: { platform: string; url: string; handle: string | null }[];
  stylesheets: string[];
  /** Inline `<style>` blocks and `style=""` attributes (for colours and fonts). */
  inlineCss: string;
  /** Families named in Google Fonts / Adobe Fonts links. */
  webFontFamilies: string[];
}

const SOCIAL_HOSTS: [RegExp, string][] = [
  [/(^|\.)instagram\.com$/, "instagram"],
  [/(^|\.)facebook\.com$|(^|\.)fb\.com$/, "facebook"],
  [/(^|\.)linkedin\.com$/, "linkedin"],
  [/(^|\.)tiktok\.com$/, "tiktok"],
  [/(^|\.)youtube\.com$|(^|\.)youtu\.be$/, "youtube"],
  [/(^|\.)x\.com$|(^|\.)twitter\.com$/, "x"],
  [/(^|\.)pinterest\.[a-z.]+$/, "pinterest"],
];

const NOT_HANDLES = new Set([
  "p",
  "reel",
  "reels",
  "share",
  "sharer",
  "sharer.php",
  "intent",
  "explore",
  "watch",
  "company",
  "in",
  "channel",
  "c",
  "user",
  "pages",
  "profile.php",
  "hashtag",
  "stories",
  "tr",
]);

function socialOf(url: string): { platform: string; url: string; handle: string | null } | null {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return null;
  }
  const host = u.hostname.toLowerCase();
  const hit = SOCIAL_HOSTS.find(([re]) => re.test(host));
  if (!hit) return null;
  const segs = u.pathname.split("/").filter(Boolean);
  let handle: string | null = null;
  if (hit[1] === "linkedin" && (segs[0] === "company" || segs[0] === "in") && segs[1]) {
    handle = segs[1];
  } else if (segs[0] && !NOT_HANDLES.has(segs[0].toLowerCase())) {
    handle = segs[0].replace(/^@/, "");
  }
  if (hit[1] === "facebook" && segs[0] === "sharer.php") return null;
  return { platform: hit[1], url: u.toString(), handle };
}

const PRODUCT_PATH =
  /\/(urun|urunler|ürün|ürünler|product|products|shop|magaza|mağaza|store|collections?|kategori|category|catalog|katalog)(\/|$|-)/i;

function asArray(v: unknown): unknown[] {
  if (Array.isArray(v)) return v;
  return v === undefined || v === null ? [] : [v];
}

function str(v: unknown, max = 500): string | undefined {
  if (typeof v === "string") return clean(v, max) || undefined;
  if (typeof v === "number") return String(v);
  if (v && typeof v === "object" && "name" in v) return str((v as { name: unknown }).name, max);
  return undefined;
}

function imageUrls(v: unknown, base: string): string[] {
  const out: string[] = [];
  for (const item of asArray(v)) {
    const raw =
      typeof item === "string"
        ? item
        : item && typeof item === "object"
          ? ((item as { url?: unknown; contentUrl?: unknown }).url ??
            (item as { contentUrl?: unknown }).contentUrl)
          : undefined;
    if (typeof raw === "string") pushUnique(out, absolute(raw, base), 6);
  }
  return out;
}

function hasType(node: Record<string, unknown>, type: string): boolean {
  return asArray(node["@type"]).some((t) => typeof t === "string" && t.toLowerCase() === type);
}

/** Every object node of a JSON-LD document (arrays, `@graph`, nested values). */
function jsonLdNodes(doc: unknown, out: Record<string, unknown>[] = [], depth = 0) {
  if (depth > 6 || out.length > 500) return out;
  if (Array.isArray(doc)) {
    for (const d of doc) jsonLdNodes(d, out, depth + 1);
  } else if (doc && typeof doc === "object") {
    const node = doc as Record<string, unknown>;
    out.push(node);
    for (const [k, v] of Object.entries(node)) {
      if (k === "@context") continue;
      if (v && typeof v === "object") jsonLdNodes(v, out, depth + 1);
    }
  }
  return out;
}

function productOf(node: Record<string, unknown>, base: string): WebProduct | null {
  const name = str(node.name, 120);
  if (!name) return null;
  const offer = asArray(node.offers)[0] as Record<string, unknown> | undefined;
  const product: WebProduct = { name, images: imageUrls(node.image, base) };
  const description = str(node.description, 500);
  if (description) product.description = description;
  const url = typeof node.url === "string" ? absolute(node.url, base) : null;
  if (url) product.url = url;
  const sku = str(node.sku, 64);
  if (sku) product.sku = sku;
  const brand = str(node.brand, 80);
  if (brand) product.brand = brand;
  const category = str(node.category, 80);
  if (category) product.category = category;
  if (offer && typeof offer === "object") {
    const price = str(offer.price ?? offer.lowPrice, 32);
    if (price) product.price = price;
    const currency = str(offer.priceCurrency, 8);
    if (currency) product.currency = currency;
  }
  return product;
}

export const MAX_WEB_PRODUCTS = 24;

/** What one HTML page says about its brand. */
export function inspectHtml(html: string, pageUrl: string): HtmlFacts {
  const head = html.slice(0, 600_000);
  const titleMatch = head.match(/<title\b[^>]*>([\s\S]*?)<\/title>/i);
  const metas = new Map<string, string>();
  for (const m of tags(head, "meta")) {
    const key = (m.property ?? m.name ?? m.itemprop ?? "").toLowerCase();
    if (key && m.content !== undefined && !metas.has(key)) metas.set(key, m.content);
  }
  const lang = head.match(/<html\b[^>]*\blang\s*=\s*["']?([a-zA-Z-]{2,10})/i)?.[1] ?? null;

  const facts: HtmlFacts = {
    url: pageUrl,
    title: titleMatch?.[1] ? clean(titleMatch[1], 200) || null : null,
    description: clean(metas.get("description") ?? metas.get("og:description") ?? "", 600) || null,
    siteName: clean(metas.get("og:site_name") ?? "", 120) || null,
    language: lang,
    ogImage: absolute(metas.get("og:image") ?? metas.get("twitter:image"), pageUrl),
    icons: [],
    logoCandidates: [],
    themeColor: normalizeHex(metas.get("theme-color") ?? "") ?? null,
    organization: null,
    products: [],
    productLinks: [],
    socialLinks: [],
    stylesheets: [],
    inlineCss: "",
    webFontFamilies: [],
  };

  const addLogo = (url: string | null, source: string, alt?: string) => {
    if (!url || facts.logoCandidates.length >= 10) return;
    if (facts.logoCandidates.some((l) => l.url === url)) return;
    facts.logoCandidates.push({ url, source, ...(alt ? { alt } : {}) });
  };

  // JSON-LD: products, the organisation (logo, social profiles).
  const ldBlocks = html.matchAll(
    /<script\b[^>]*type\s*=\s*["']?application\/ld\+json["']?[^>]*>([\s\S]*?)<\/script>/gi,
  );
  for (const block of ldBlocks) {
    let doc: unknown;
    try {
      doc = JSON.parse((block[1] ?? "").trim());
    } catch {
      continue;
    }
    for (const node of jsonLdNodes(doc)) {
      if (hasType(node, "product")) {
        const p = productOf(node, pageUrl);
        if (
          p &&
          facts.products.length < MAX_WEB_PRODUCTS &&
          !facts.products.some((x) => x.name === p.name && x.url === p.url)
        ) {
          facts.products.push(p);
        }
      } else if (
        hasType(node, "organization") ||
        hasType(node, "brand") ||
        hasType(node, "localbusiness") ||
        hasType(node, "store") ||
        hasType(node, "corporation")
      ) {
        const org: WebOrganization = facts.organization ?? { sameAs: [] };
        org.name ??= str(node.name, 120);
        const logo = imageUrls(node.logo, pageUrl)[0];
        if (logo && !org.logo) org.logo = logo;
        if (!org.url && typeof node.url === "string")
          org.url = absolute(node.url, pageUrl) ?? undefined;
        for (const s of asArray(node.sameAs)) {
          if (typeof s === "string") pushUnique(org.sameAs, absolute(s, pageUrl), 12);
        }
        facts.organization = org;
        if (logo) addLogo(logo, "json-ld");
      }
    }
  }

  // Icons and stylesheets.
  for (const l of tags(head, "link")) {
    const rel = (l.rel ?? "").toLowerCase();
    const href = absolute(l.href, pageUrl);
    if (!href) continue;
    if (/\bstylesheet\b/.test(rel)) pushUnique(facts.stylesheets, href, 12);
    if (/\bicon\b|apple-touch-icon|mask-icon/.test(rel) && facts.icons.length < 8) {
      facts.icons.push({ url: href, rel, ...(l.sizes ? { sizes: l.sizes } : {}) });
    }
    if (/fonts\.googleapis\.com|use\.typekit\.net|fonts\.bunny\.net/.test(href)) {
      for (const fam of googleFontFamilies(href)) pushUnique(facts.webFontFamilies, fam, 10);
    }
  }

  // Images whose name, alt text, class or id says "logo".
  for (const img of tags(html, "img")) {
    const src =
      img.src ?? img["data-src"] ?? img["data-lazy-src"] ?? img.srcset?.split(/[\s,]+/)[0];
    const hint = `${src ?? ""} ${img.alt ?? ""} ${img.class ?? ""} ${img.id ?? ""}`;
    if (/logo/i.test(hint)) addLogo(absolute(src, pageUrl), "img", clean(img.alt ?? "", 120));
  }
  for (const icon of facts.icons) {
    if (/apple-touch-icon/.test(icon.rel)) addLogo(icon.url, "apple-touch-icon");
  }
  if (facts.ogImage) addLogo(facts.ogImage, "og:image");

  // Links: social profiles, product and shop pages.
  const host = new URL(pageUrl).hostname.replace(/^www\./, "");
  for (const a of tags(html, "a")) {
    const href = absolute(a.href, pageUrl);
    if (!href) continue;
    const social = socialOf(href);
    if (social) {
      if (
        facts.socialLinks.length < 12 &&
        !facts.socialLinks.some((s) => s.platform === social.platform && s.handle === social.handle)
      ) {
        facts.socialLinks.push(social);
      }
      continue;
    }
    const u = new URL(href);
    if (u.hostname.replace(/^www\./, "") !== host) continue;
    if (PRODUCT_PATH.test(decodeURIComponent(u.pathname))) {
      u.hash = "";
      pushUnique(facts.productLinks, u.toString(), 40);
    }
  }
  for (const s of facts.organization?.sameAs ?? []) {
    const social = socialOf(s);
    if (
      social &&
      facts.socialLinks.length < 12 &&
      !facts.socialLinks.some((x) => x.platform === social.platform && x.handle === social.handle)
    ) {
      facts.socialLinks.push(social);
    }
  }

  // Inline CSS (for colours and fonts).
  const css: string[] = [];
  for (const m of html.matchAll(/<style\b[^>]*>([\s\S]*?)<\/style>/gi)) css.push(m[1] ?? "");
  for (const m of html.matchAll(/\bstyle\s*=\s*"([^"]*)"/gi)) css.push(m[1] ?? "");
  facts.inlineCss = css.join("\n").slice(0, 400_000);
  return facts;
}

/** Families in a Google Fonts (`family=Inter:wght@400;700&family=Lora`) link. */
export function googleFontFamilies(href: string): string[] {
  try {
    const u = new URL(href);
    return u.searchParams
      .getAll("family")
      .flatMap((f) => f.split("|"))
      .map((f) => f.split(":")[0]?.replace(/\+/g, " ").trim() ?? "")
      .filter(Boolean);
  } catch {
    return [];
  }
}

// --- CSS ------------------------------------------------------------------------------------

/** `#abc`, `#AABBCC`, `#aabbccff` → `#AABBCC`; anything else → undefined. */
export function normalizeHex(raw: string): string | undefined {
  const m = raw.trim().match(/^#([0-9a-f]{3}|[0-9a-f]{4}|[0-9a-f]{6}|[0-9a-f]{8})$/i);
  if (!m?.[1]) return undefined;
  let h = m[1];
  if (h.length === 3 || h.length === 4) {
    h = h
      .slice(0, 3)
      .split("")
      .map((c) => c + c)
      .join("");
  }
  return `#${h.slice(0, 6).toUpperCase()}`;
}

const GENERIC_FONTS = new Set([
  "serif",
  "sans-serif",
  "monospace",
  "cursive",
  "fantasy",
  "system-ui",
  "ui-sans-serif",
  "ui-serif",
  "ui-monospace",
  "ui-rounded",
  "-apple-system",
  "blinkmacsystemfont",
  "inherit",
  "initial",
  "unset",
  "revert",
  "emoji",
  "math",
  "fangsong",
  "apple color emoji",
  "segoe ui emoji",
  "segoe ui symbol",
  "noto color emoji",
]);

const ICON_FONT = /icon|awesome|glyph|fontello|material symbols|dashicons|slick|swiper/i;

export interface CssStats {
  colors: { hex: string; count: number }[];
  fonts: { family: string; count: number }[];
}

export function cssStats(css: string, extraFamilies: readonly string[] = []): CssStats {
  const colors = new Map<string, number>();
  const add = (hex: string | undefined) => {
    if (hex) colors.set(hex, (colors.get(hex) ?? 0) + 1);
  };
  for (const m of css.matchAll(/#[0-9a-fA-F]{3,8}\b/g)) {
    const len = m[0].length - 1;
    if (len === 3 || len === 4 || len === 6 || len === 8) add(normalizeHex(m[0]));
  }
  for (const m of css.matchAll(/rgba?\(\s*(\d{1,3})[\s,]+(\d{1,3})[\s,]+(\d{1,3})/gi)) {
    const [r, g, b] = [m[1], m[2], m[3]].map((v) => Math.min(255, Number(v)));
    add(
      `#${[r, g, b]
        .map((v) => (v ?? 0).toString(16).padStart(2, "0"))
        .join("")
        .toUpperCase()}`,
    );
  }
  const fonts = new Map<string, { family: string; count: number }>();
  const addFont = (raw: string, weight = 1) => {
    const family = raw
      .trim()
      .replace(/^["']|["']$/g, "")
      .replace(/\s*!important$/i, "")
      .trim();
    if (!family || family.length > 64 || family.startsWith("var(") || family.includes("(")) return;
    const key = family.toLowerCase();
    if (GENERIC_FONTS.has(key) || ICON_FONT.test(family)) return;
    const hit = fonts.get(key);
    if (hit) hit.count += weight;
    else fonts.set(key, { family, count: weight });
  };
  for (const m of css.matchAll(/font-family\s*:\s*([^;}{]+)/gi)) {
    // Only the first family of a stack is the one the brand chose; the rest are fallbacks.
    const first = (m[1] ?? "").split(",")[0];
    if (first) addFont(first);
  }
  for (const f of extraFamilies) addFont(f, 3);
  return {
    colors: [...colors.entries()]
      .map(([hex, count]) => ({ hex, count }))
      .sort((a, b) => b.count - a.count)
      .slice(0, 14),
    fonts: [...fonts.values()].sort((a, b) => b.count - a.count).slice(0, 10),
  };
}

// --- the whole site -------------------------------------------------------------------------

export interface WebsiteInspection {
  url: string;
  title: string | null;
  description: string | null;
  siteName: string | null;
  language: string | null;
  ogImage: string | null;
  icons: HtmlFacts["icons"];
  logoCandidates: LogoCandidate[];
  themeColor: string | null;
  colors: CssStats["colors"];
  fonts: CssStats["fonts"];
  organization: WebOrganization | null;
  products: WebProduct[];
  productLinks: string[];
  socialLinks: HtmlFacts["socialLinks"];
  stylesheetsRead: number;
  notes: string[];
}

const textDecoder = new TextDecoder("utf-8", { fatal: false });

export async function inspectWebsite(
  raw: string,
  deps: WebFetchDeps = {},
): Promise<WebsiteInspection> {
  const input = /^[a-z][a-z0-9+.-]*:/i.test(raw.trim()) ? raw.trim() : `https://${raw.trim()}`;
  const page = await safeFetch(input, {
    ...deps,
    maxBytes: MAX_PAGE_BYTES,
    accept: "text/html,application/xhtml+xml;q=0.9,*/*;q=0.5",
  });
  if (page.contentType && !/html|xml|text\/plain/.test(page.contentType)) {
    throw new WebFetchError(`Bu adres bir web sayfası değil (${page.contentType}).`);
  }
  const html = textDecoder.decode(page.bytes);
  const facts = inspectHtml(html, page.url);
  const notes: string[] = [];
  const cssParts = [facts.inlineCss];
  let read = 0;
  for (const href of facts.stylesheets.slice(0, MAX_STYLESHEETS)) {
    try {
      const css = await safeFetch(href, {
        ...deps,
        maxBytes: MAX_CSS_BYTES,
        accept: "text/css,*/*;q=0.1",
      });
      cssParts.push(textDecoder.decode(css.bytes));
      read++;
    } catch (error) {
      notes.push(
        `CSS okunamadı (${href}): ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }
  const stats = cssStats(cssParts.join("\n"), facts.webFontFamilies);
  if (facts.products.length === 0 && facts.productLinks.length > 0) {
    notes.push(
      "Bu sayfada yapılandırılmış ürün verisi yok; ürünler için productLinks'teki sayfaları inspect_website ile aç.",
    );
  }
  return {
    url: facts.url,
    title: facts.title,
    description: facts.description,
    siteName: facts.siteName,
    language: facts.language,
    ogImage: facts.ogImage,
    icons: facts.icons,
    logoCandidates: facts.logoCandidates,
    themeColor: facts.themeColor,
    colors: stats.colors,
    fonts: stats.fonts,
    organization: facts.organization,
    products: facts.products,
    productLinks: facts.productLinks.slice(0, 30),
    socialLinks: facts.socialLinks,
    stylesheetsRead: read,
    notes,
  };
}

// --- images ---------------------------------------------------------------------------------

export type ImageMime = "image/png" | "image/jpeg" | "image/webp" | "image/gif" | "image/svg+xml";

const EXT: Record<ImageMime, string> = {
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/webp": "webp",
  "image/gif": "gif",
  "image/svg+xml": "svg",
};

export const imageExtension = (mime: ImageMime) => EXT[mime];

/** The picture type from the bytes (the server checks them too), else from a declared SVG. */
export function sniffImage(bytes: Uint8Array, declared: string): ImageMime | null {
  const b = bytes;
  if (b.length >= 8 && b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47) {
    return "image/png";
  }
  if (b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return "image/jpeg";
  if (
    b.length >= 12 &&
    b[0] === 0x52 &&
    b[1] === 0x49 &&
    b[2] === 0x46 &&
    b[3] === 0x46 &&
    b[8] === 0x57 &&
    b[9] === 0x45 &&
    b[10] === 0x42 &&
    b[11] === 0x50
  ) {
    return "image/webp";
  }
  if (b.length >= 6 && b[0] === 0x47 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x38) {
    return "image/gif";
  }
  const head = textDecoder.decode(b.subarray(0, 1024)).trimStart().toLowerCase();
  if (
    (declared === "image/svg+xml" || declared.startsWith("text/") || declared === "") &&
    (head.startsWith("<svg") || (head.startsWith("<?xml") && head.includes("<svg")))
  ) {
    return "image/svg+xml";
  }
  if (head.startsWith("<svg")) return "image/svg+xml";
  return null;
}
