// Fonts an HTML / SVG slide names that the renderer does not have (E14, the HTML engine's side of
// E9): such a text is drawn — and would be published — in the next family of its stack (or the
// generic). Wecra finds these with its own text engine (wecra/missing-fonts.ts); the HTML and SVG
// canvases draw the stored markup in a sandboxed frame exactly as the worker's renderer does
// (html/slide-document.ts: brand.css inlined, `font-src 'self'`), so what is available there is:
//
//   - the families brand.css declares with @font-face (the brand's files, under the role's family
//     — and `<family> Fallback` for a role marked `system`);
//   - @font-face rules in the slide's own CSS whose files come from the app (`/brand/…`,
//     `/media/…`, relative) or name an installed face with `local()`; a remote URL is refused by
//     the policy, so it does not count;
//   - the fonts installed on this Mac (the fonts bridge's list: `studio.fonts.list`);
//   - the CSS generic families.
//
// Google Fonts are not among them: Wecra's text engine downloads a catalog family on first use,
// but the HTML renderer loads no fonts from the network.
//
// The check reads the slide's markup only — its `<style>` blocks, `style` attributes and SVG
// `font-family` attributes — and resolves `var(--…)` with the custom properties of brand.css and
// the slide; brand.css's own rules count for `html` / `body` (every text that names no family).
// A stack is missing when its first family is unavailable (a role's `<family> Fallback` right after
// it stands in, as brand.css means it to). It warns; nothing is blocked (saving, approving).
//
// No font file is read here (brand WOFF2 files are decoded in the main process when bytes are
// needed: main/woff2.ts) — only the names in CSS.
import type { InstalledFonts } from "../../../../shared/fonts.ts";

/** "Eksik font: X. Mac'e yükleyin ya da marka kitine ekleyin." (null: none missing). */
export function missingFontMessage(families: readonly string[]): string | null {
  if (families.length === 0) return null;
  return `Eksik font: ${families.join(", ")}. Mac'e yükleyin ya da marka kitine ekleyin.`;
}

/** The HTML / SVG canvases' warning: the fonts and what happens to their texts. */
export function documentMissingFontMessage(families: readonly string[]): string | null {
  const base = missingFontMessage(families);
  return base ? `${base} Bu yazılar yedek yazı tipiyle çizilir.` : null;
}

const GENERIC = new Set([
  "serif",
  "sans-serif",
  "monospace",
  "cursive",
  "fantasy",
  "system-ui",
  "ui-serif",
  "ui-sans-serif",
  "ui-monospace",
  "ui-rounded",
  "emoji",
  "math",
  "fangsong",
  "-apple-system",
  "blinkmacsystemfont",
  "inherit",
  "initial",
  "unset",
  "revert",
  "revert-layer",
]);

/** `font` shorthand system values (no family named). */
const SYSTEM_FONT =
  /^(caption|icon|menu|message-box|small-caption|status-bar|inherit|initial|unset|revert|revert-layer)$/i;

const key = (family: string) => family.replace(/\s+/g, " ").trim().toLowerCase();

/**
 * The names this Mac's fonts answer to (lower case): families, PostScript names and full names.
 * Null when the list is not this Mac's (outside the app: a sample) — nothing is reported then.
 */
export function installedFontNames(list: InstalledFonts | null | undefined): Set<string> | null {
  if (!list || list.source === "sample" || list.families.length === 0) return null;
  const out = new Set<string>();
  for (const f of list.families) {
    out.add(key(f.family));
    for (const s of f.styles) {
      out.add(key(s.postscriptName));
      out.add(key(`${f.family} ${s.name}`));
    }
  }
  return out;
}

// --- CSS reading -------------------------------------------------------------------------------------

function decodeEntities(text: string): string {
  return text.replace(
    /&(quot|apos|amp|lt|gt|#(\d+)|#x([0-9a-f]+));/gi,
    (all, name: string, dec?: string, hex?: string) => {
      if (dec) return String.fromCodePoint(Number(dec));
      if (hex) return String.fromCodePoint(Number.parseInt(hex, 16));
      switch (name.toLowerCase()) {
        case "quot":
          return '"';
        case "apos":
          return "'";
        case "amp":
          return "&";
        case "lt":
          return "<";
        case "gt":
          return ">";
        default:
          return all;
      }
    },
  );
}

/** Splits on `sep` outside quotes and parentheses. */
function splitTop(text: string, sep: string): string[] {
  const out: string[] = [];
  let depth = 0;
  let quote: string | null = null;
  let start = 0;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (quote) {
      if (ch === "\\") i++;
      else if (ch === quote) quote = null;
    } else if (ch === '"' || ch === "'") quote = ch;
    else if (ch === "(") depth++;
    else if (ch === ")") depth = Math.max(0, depth - 1);
    else if (ch === sep && depth === 0) {
      out.push(text.slice(start, i));
      start = i + 1;
    }
  }
  out.push(text.slice(start));
  return out;
}

interface Decl {
  name: string;
  value: string;
}

function declarations(block: string): Decl[] {
  const out: Decl[] = [];
  for (const part of splitTop(block, ";")) {
    const colon = part.indexOf(":");
    if (colon < 0) continue;
    const name = part.slice(0, colon).trim();
    const value = part
      .slice(colon + 1)
      .replace(/!important\s*$/i, "")
      .trim();
    if (name && value) out.push({ name: name.startsWith("--") ? name : name.toLowerCase(), value });
  }
  return out;
}

interface Rule {
  selector: string;
  decls: Decl[];
}

/** The rules of a stylesheet (one level of @media / @supports nesting is read through). */
function rules(css: string): Rule[] {
  const text = css.replace(/\/\*[\s\S]*?\*\//g, "");
  const out: Rule[] = [];
  for (const m of text.matchAll(/([^{}]*)\{([^{}]*)\}/g)) {
    out.push({ selector: (m[1] ?? "").trim(), decls: declarations(m[2] ?? "") });
  }
  return out;
}

interface Face {
  family: string;
  /** Its files can load in the renderer (or a `local()` names an installed face). */
  loads: (installed: ReadonlySet<string>) => boolean;
}

function unquote(name: string): string {
  return name
    .trim()
    .replace(/^(["'])([\s\S]*)\1$/, "$2")
    .replace(/\s+/g, " ")
    .trim();
}

function face(decls: readonly Decl[], trusted: boolean): Face | null {
  const family = decls.find((d) => d.name === "font-family");
  if (!family) return null;
  const src = decls.find((d) => d.name === "src")?.value ?? "";
  const urls = [...src.matchAll(/url\(\s*(["']?)([^"')]*)\1\s*\)/gi)].map((m) => m[2] ?? "");
  const locals = [...src.matchAll(/local\(\s*(["']?)([^"')]*)\1\s*\)/gi)].map((m) =>
    key(m[2] ?? ""),
  );
  const appFile = urls.some((u) => u.trim() !== "" && !/^(https?:)?\/\//i.test(u.trim()));
  return {
    family: unquote(family.value),
    loads: (installed) => trusted || appFile || locals.some((l) => installed.has(l)),
  };
}

/** The `font-family` list of a `font` shorthand (null: none named). */
function shorthandFamilies(value: string): string | null {
  if (SYSTEM_FONT.test(value.trim())) return null;
  const m = value.match(
    /(?:^|\s)(?:[\d.]+(?:px|pt|pc|em|rem|ex|ch|%|vw|vh|vmin|vmax|cm|mm|in|q|lh)|xx-small|x-small|small|medium|large|x-large|xx-large|xxx-large|smaller|larger|(?:calc|clamp|min|max|var)\([^()]*(?:\([^()]*\)[^()]*)*\))(?:\s*\/\s*\S+)?\s+(.+)$/i,
  );
  return m?.[1]?.trim() || null;
}

/** The custom properties a list of declarations sets. */
function addVars(decls: readonly Decl[], vars: Map<string, string>): void {
  for (const d of decls) if (d.name.startsWith("--")) vars.set(d.name, d.value);
}

const VAR_RE = /var\(\s*(--[\w-]+)\s*(?:,\s*((?:[^()]|\([^()]*\))*))?\)/g;

function resolveVars(value: string, vars: ReadonlyMap<string, string>): string | null {
  let out = value;
  for (let depth = 0; depth < 8 && out.includes("var("); depth++) {
    let unknown = false;
    out = out.replace(VAR_RE, (_all, name: string, fallback?: string) => {
      const v = vars.get(name) ?? fallback?.trim();
      if (v === undefined) unknown = true;
      return v ?? "";
    });
    if (unknown) return null;
  }
  return out.includes("var(") ? null : out;
}

/** The families a resolved `font-family` value lists, in order. */
export function parseFamilies(value: string): string[] {
  return splitTop(value, ",")
    .map(unquote)
    .filter((f) => f !== "");
}

// --- the slide's markup ------------------------------------------------------------------------------

interface MarkupCss {
  /** `<style>` blocks. */
  sheets: string[];
  /** `style` attributes' declarations, and SVG `font-family` attributes as declarations. */
  inline: Decl[][];
}

function readMarkup(markup: string): MarkupCss {
  const sheets: string[] = [];
  for (const m of markup.matchAll(/<style\b[^>]*>([\s\S]*?)<\/style\s*>/gi)) {
    sheets.push(decodeCdata(m[1] ?? ""));
  }
  const withoutStyles = markup.replace(/<style\b[^>]*>[\s\S]*?<\/style\s*>/gi, "");
  const inline: Decl[][] = [];
  for (const m of withoutStyles.matchAll(/\sstyle\s*=\s*(?:"([^"]*)"|'([^']*)')/gi)) {
    inline.push(declarations(decodeEntities(m[1] ?? m[2] ?? "")));
  }
  for (const m of withoutStyles.matchAll(/\sfont-family\s*=\s*(?:"([^"]*)"|'([^']*)')/gi)) {
    inline.push([{ name: "font-family", value: decodeEntities(m[1] ?? m[2] ?? "").trim() }]);
  }
  return { sheets, inline };
}

function decodeCdata(text: string): string {
  return text.replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1");
}

/** A family value a declaration uses (`font-family`, or a `font` shorthand). */
interface FamilyUse {
  value: string;
  shorthand: boolean;
}

function familyValues(decls: readonly Decl[]): FamilyUse[] {
  const out: FamilyUse[] = [];
  for (const d of decls) {
    if (d.name === "font-family") out.push({ value: d.value, shorthand: false });
    else if (d.name === "font") out.push({ value: d.value, shorthand: true });
  }
  return out;
}

const ROOT_SELECTOR = /(^|,)\s*(html|body|:root)\s*(?=,|$)/i;

export interface MissingFontsInput {
  /** Each slide's markup (HTML, or SVG), as stored or as edited. */
  slides: readonly string[];
  /** brand.css (the kit's). */
  brandCss: string;
  /** `installedFontNames` (null: unknown — nothing is reported). */
  installed: ReadonlySet<string> | null;
}

/** The families the slides name that the renderer does not have (each once, in slide order). */
export function documentMissingFonts(input: MissingFontsInput): string[] {
  const { installed } = input;
  if (!installed) return [];
  const brandVars = new Map<string, string>();
  const brandFaces: Face[] = [];
  const rootUses: FamilyUse[] = [];
  for (const r of rules(input.brandCss)) {
    if (/^@font-face\b/i.test(r.selector)) {
      const f = face(r.decls, true);
      if (f) brandFaces.push(f);
      continue;
    }
    addVars(r.decls, brandVars);
    if (ROOT_SELECTOR.test(r.selector)) rootUses.push(...familyValues(r.decls));
  }

  const out: string[] = [];
  const seen = new Set<string>();
  for (const markup of input.slides) {
    const { sheets, inline } = readMarkup(markup);
    const vars = new Map(brandVars);
    const faces = [...brandFaces];
    const used: FamilyUse[] = [...rootUses];
    for (const sheet of sheets)
      for (const r of rules(sheet)) {
        if (/^@font-face\b/i.test(r.selector)) {
          const f = face(r.decls, false);
          if (f) faces.push(f);
          continue;
        }
        addVars(r.decls, vars);
        used.push(...familyValues(r.decls));
      }
    for (const decls of inline) {
      addVars(decls, vars);
      used.push(...familyValues(decls));
    }

    const available = new Set<string>();
    for (const f of faces) if (f.loads(installed)) available.add(key(f.family));
    const has = (family: string) => available.has(key(family)) || installed.has(key(family));

    for (const use of used) {
      const resolved = resolveVars(use.value, vars);
      if (resolved === null) continue;
      const list = use.shorthand ? shorthandFamilies(resolved) : resolved;
      if (!list) continue;
      const families = parseFamilies(list);
      const first = families[0];
      if (!first || GENERIC.has(key(first)) || has(first)) continue;
      const next = families[1];
      if (next && key(next) === `${key(first)} fallback` && has(next)) continue;
      if (seen.has(key(first))) continue;
      seen.add(key(first));
      out.push(first);
    }
  }
  return out;
}
