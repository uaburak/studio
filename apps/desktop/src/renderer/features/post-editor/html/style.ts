// A layer's inline `style` as the HTML editor writes it: declarations read and written as text, in
// their order, so everything the editor doesn't touch stays exactly as the design wrote it (no
// CSSOM round trip that would drop what it doesn't know). And the values the Design panel edits:
// colours, shadows, filter lists, translate.

export interface Declaration {
  name: string;
  value: string;
  important: boolean;
}

/** Splits `text` at `sep` outside quotes, parentheses and comments. */
function splitTop(text: string, sep: string): string[] {
  const out: string[] = [];
  let depth = 0;
  let quote: string | null = null;
  let start = 0;
  for (let i = 0; i < text.length; i++) {
    const c = text[i] as string;
    if (quote) {
      if (c === "\\") i++;
      else if (c === quote) quote = null;
      continue;
    }
    if (c === "/" && text[i + 1] === "*") {
      const end = text.indexOf("*/", i + 2);
      i = end === -1 ? text.length : end + 1;
      continue;
    }
    if (c === '"' || c === "'") quote = c;
    else if (c === "(") depth++;
    else if (c === ")") depth = Math.max(0, depth - 1);
    else if (c === sep && depth === 0) {
      out.push(text.slice(start, i));
      start = i + 1;
    }
  }
  out.push(text.slice(start));
  return out;
}

const stripComments = (s: string) => s.replace(/\/\*[\s\S]*?\*\//g, "");

/** The declarations of a `style` attribute, in order. */
export function parseStyle(text: string | null | undefined): Declaration[] {
  if (!text) return [];
  const out: Declaration[] = [];
  for (const part of splitTop(text, ";")) {
    const colon = part.indexOf(":");
    if (colon === -1) continue;
    const name = stripComments(part.slice(0, colon)).trim().toLowerCase();
    let value = part.slice(colon + 1).trim();
    if (!name || !value) continue;
    let important = false;
    const bang = /!\s*important\s*$/i.exec(value);
    if (bang) {
      important = true;
      value = value.slice(0, bang.index).trim();
    }
    out.push({ name, value, important });
  }
  return out;
}

export function serializeStyle(decls: readonly Declaration[]): string {
  return decls.map((d) => `${d.name}: ${d.value}${d.important ? " !important" : ""}`).join("; ");
}

/** The last value of `name` in `text` (null: not declared). */
export function getDeclaration(text: string | null | undefined, name: string): string | null {
  const list = parseStyle(text);
  for (let i = list.length - 1; i >= 0; i--)
    if (list[i]?.name === name) return list[i]?.value ?? null;
  return null;
}

/**
 * `text` with `name` set to `value` (null: removed). The first declaration of it keeps its place
 * (later duplicates go); a new one is added at the end.
 */
export function setDeclaration(
  text: string | null | undefined,
  name: string,
  value: string | null,
): string {
  const list = parseStyle(text);
  const out: Declaration[] = [];
  let done = false;
  for (const d of list) {
    if (d.name !== name) {
      out.push(d);
      continue;
    }
    if (done || value === null) continue;
    out.push({ name, value, important: d.important });
    done = true;
  }
  if (!done && value !== null) out.push({ name, value, important: false });
  return serializeStyle(out);
}

// --- values -------------------------------------------------------------------------------------

/** The function list of a `filter` / `backdrop-filter` value (`none` → []). */
export function parseFunctions(value: string | null | undefined): { fn: string; arg: string }[] {
  if (!value || value.trim() === "none") return [];
  const out: { fn: string; arg: string }[] = [];
  const re = /([a-z-]+)\(/gi;
  let m: RegExpExecArray | null = re.exec(value);
  while (m) {
    let depth = 1;
    let i = re.lastIndex;
    for (; i < value.length && depth > 0; i++) {
      if (value[i] === "(") depth++;
      else if (value[i] === ")") depth--;
    }
    out.push({ fn: (m[1] as string).toLowerCase(), arg: value.slice(re.lastIndex, i - 1).trim() });
    re.lastIndex = i;
    m = re.exec(value);
  }
  return out;
}

export function formatFunctions(list: readonly { fn: string; arg: string }[]): string | null {
  return list.length ? list.map((f) => `${f.fn}(${f.arg})`).join(" ") : null;
}

/** `filter` with function `fn` set to `arg` (null: removed), others kept in order. */
export function setFunction(value: string | null, fn: string, arg: string | null): string | null {
  const list = parseFunctions(value);
  const at = list.findIndex((f) => f.fn === fn);
  if (arg === null) {
    if (at !== -1) list.splice(at, 1);
  } else if (at === -1) list.push({ fn, arg });
  else list[at] = { fn, arg };
  return formatFunctions(list);
}

/** A number in px from "12px" / "12" (null: anything else). */
export function px(value: string | null | undefined): number | null {
  if (value == null) return null;
  const m = /^\s*(-?\d*\.?\d+)(px)?\s*$/i.exec(value);
  return m ? Number(m[1]) : null;
}

/** A filter amount as a percentage ("120%", "1.2" → 120). */
export function percent(value: string | null | undefined): number | null {
  if (value == null) return null;
  const m = /^\s*(-?\d*\.?\d+)\s*(%?)\s*$/.exec(value);
  if (!m) return null;
  return m[2] ? Number(m[1]) : Number(m[1]) * 100;
}

/** An angle in degrees ("12deg", "0.5turn", "1rad"). */
export function degrees(value: string | null | undefined): number | null {
  if (value == null || value.trim() === "none") return null;
  const m = /^\s*(-?\d*\.?\d+)\s*(deg|turn|rad|grad)?\s*$/i.exec(value);
  if (!m) return null;
  const n = Number(m[1]);
  switch ((m[2] ?? "deg").toLowerCase()) {
    case "turn":
      return n * 360;
    case "rad":
      return (n * 180) / Math.PI;
    case "grad":
      return n * 0.9;
    default:
      return n;
  }
}

/** The individual `translate` property's x / y in px (the editor writes px only). */
export function parseTranslate(value: string | null | undefined): { x: number; y: number } {
  if (!value || value.trim() === "none") return { x: 0, y: 0 };
  const [a, b] = value.trim().split(/\s+/);
  return { x: px(a) ?? 0, y: px(b ?? "0") ?? 0 };
}

export function formatTranslate(x: number, y: number): string | null {
  const r = (n: number) => Math.round(n * 100) / 100;
  if (Math.abs(x) < 0.005 && Math.abs(y) < 0.005) return null;
  return `${r(x)}px ${r(y)}px`;
}

const round = (n: number, digits = 2) => {
  const f = 10 ** digits;
  return Math.round(n * f) / f;
};

export { round };

// --- colours ------------------------------------------------------------------------------------------

export interface Rgba {
  r: number;
  g: number;
  b: number;
  a: number;
}

/** "#rgb", "#rrggbb(aa)", "rgb(…)" / "rgba(…)" (comma or space syntax) → channels; else null. */
export function parseColor(value: string | null | undefined): Rgba | null {
  if (!value) return null;
  const v = value.trim().toLowerCase();
  if (v === "transparent") return { r: 0, g: 0, b: 0, a: 0 };
  const hex = /^#([0-9a-f]{3,8})$/.exec(v);
  if (hex) {
    const h = hex[1] as string;
    const full =
      h.length === 3 || h.length === 4
        ? h
            .split("")
            .map((c) => c + c)
            .join("")
        : h;
    if (full.length !== 6 && full.length !== 8) return null;
    const n = (i: number) => Number.parseInt(full.slice(i, i + 2), 16);
    return { r: n(0), g: n(2), b: n(4), a: full.length === 8 ? n(6) / 255 : 1 };
  }
  const fn = /^rgba?\(([^)]*)\)$/.exec(v);
  if (fn) {
    const parts = (fn[1] as string)
      .replace(/\//g, " ")
      .split(/[\s,]+/)
      .filter(Boolean);
    if (parts.length < 3) return null;
    const ch = (s: string) => (s.endsWith("%") ? (Number(s.slice(0, -1)) / 100) * 255 : Number(s));
    const alpha = parts[3];
    const a =
      alpha === undefined
        ? 1
        : alpha.endsWith("%")
          ? Number(alpha.slice(0, -1)) / 100
          : Number(alpha);
    const out = {
      r: ch(parts[0] as string),
      g: ch(parts[1] as string),
      b: ch(parts[2] as string),
      a,
    };
    return [out.r, out.g, out.b, out.a].every(Number.isFinite) ? out : null;
  }
  return null;
}

const hex2 = (n: number) =>
  Math.max(0, Math.min(255, Math.round(n)))
    .toString(16)
    .padStart(2, "0")
    .toUpperCase();

export function toHex(c: Rgba): string {
  return `#${hex2(c.r)}${hex2(c.g)}${hex2(c.b)}`;
}

/** A colour as the editor writes it: "#RRGGBB", or `rgb(r g b / a)` when see-through. */
export function formatColor(c: Rgba): string {
  if (c.a >= 0.999) return toHex(c);
  return `rgb(${Math.round(c.r)} ${Math.round(c.g)} ${Math.round(c.b)} / ${round(c.a, 3)})`;
}

/** `var(--color-<token>)` → the token (null: not a brand colour reference). */
export function colorToken(value: string | null | undefined): string | null {
  const m = /^\s*var\(\s*--color-([a-z0-9_-]+)\s*\)\s*$/i.exec(value ?? "");
  return m ? (m[1] as string) : null;
}

/** `var(--font-<role>)` → the role. */
export function fontToken(value: string | null | undefined): string | null {
  const m = /^\s*var\(\s*--font-([a-z0-9_-]+)\s*\)\s*$/i.exec(value ?? "");
  return m ? (m[1] as string) : null;
}

/** The first family of a `font-family` list, unquoted. */
export function firstFamily(value: string | null | undefined): string | null {
  if (!value) return null;
  const first = splitTop(value, ",")[0]?.trim() ?? "";
  return first.replace(/^["']|["']$/g, "") || null;
}

/** A family as a `font-family` value with a generic fallback. */
export function familyValue(family: string): string {
  const generic = /^(serif|sans-serif|monospace|cursive|system-ui)$/i.test(family);
  if (generic) return family;
  return `"${family.replace(/["\\]/g, "")}", sans-serif`;
}

// --- shadows ---------------------------------------------------------------------------------------------

export interface Shadow {
  x: number;
  y: number;
  blur: number;
  spread: number;
  color: string;
  inset: boolean;
}

/** A `box-shadow` / `text-shadow` list (`none` → []); a shadow it can't read is kept as `raw`. */
export function parseShadows(value: string | null | undefined): (Shadow | { raw: string })[] {
  if (!value || value.trim() === "none") return [];
  return splitTop(value, ",").map((part) => {
    const raw = part.trim();
    const tokens = splitTop(raw, " ").filter(Boolean);
    const lengths: number[] = [];
    let color: string | null = null;
    let inset = false;
    for (const t of tokens) {
      if (t.toLowerCase() === "inset") inset = true;
      else if (px(t) !== null && color === null && lengths.length < 4)
        lengths.push(px(t) as number);
      else if (px(t) !== null && lengths.length < 4) lengths.push(px(t) as number);
      else color = t;
    }
    if (lengths.length < 2) return { raw };
    return {
      x: lengths[0] as number,
      y: lengths[1] as number,
      blur: lengths[2] ?? 0,
      spread: lengths[3] ?? 0,
      color: color ?? "currentcolor",
      inset,
    };
  });
}

export function formatShadow(s: Shadow, text = false): string {
  const r = (n: number) => `${round(n)}px`;
  const parts = [r(s.x), r(s.y), r(s.blur)];
  if (!text) parts.push(r(s.spread));
  return `${s.inset && !text ? "inset " : ""}${parts.join(" ")} ${s.color}`;
}

export function formatShadows(
  list: readonly (Shadow | { raw: string })[],
  text = false,
): string | null {
  if (!list.length) return null;
  return list.map((s) => ("raw" in s ? s.raw : formatShadow(s, text))).join(", ");
}
