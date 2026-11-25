/**
 * Series rules (docs/DENETIM-2026-11-25.md, D2): what the brand's approved / scheduled /
 * published posts have in common, measured from their slides: the format, the grounds, the type
 * scale (faces, styles and sizes), the margins, the logo's place and size, the text and accent
 * colours and the layers that recur from post to post. The design calls get them as a short data
 * block, beside the reference images, so a new post keeps the series' system instead of guessing
 * it from pictures alone.
 *
 * Every engine's slides are measured into the same `SeriesSlide`: Wecra canvas slides from their
 * stored canvas facts (`slideFromCanvas`, here), HTML / SVG slides from the rendered page and code
 * engine slides from the program's record (series-measure.ts). Pure (no I/O).
 *
 * The brand's `seriesConsistency` decides how much of it the prompt gets: `strict` all of it (and
 * keep it), `loose` only the colours and the type (the layout is free).
 */
import type { SeriesConsistency } from "@studio/contract";
import type { CanvasFacts, CanvasNode } from "@studio/design-kit/canvas";
import { asData } from "../../prompt-data.ts";

export interface SeriesBox {
  x: number;
  y: number;
  w: number;
  h: number;
}

/** Which engine made a measured slide. */
export type SeriesEngine = "canvas" | "html" | "svg" | "code";

/** One slide as the series rules see it, whatever engine made it. */
export interface SeriesSlide {
  engine: SeriesEngine;
  /** The slide's size and its ground (`#RRGGBB`, null: not a solid colour / unknown). */
  frame: { width: number; height: number; background: string | null };
  /**
   * Visible texts: face, style ("Bold", "Extra Bold" …), size in px, colour (`#RRGGBB`); their
   * characters and laid-out lines when the engine knows them (the series profile's features).
   */
  texts: {
    family: string;
    style: string;
    size: number;
    color: string | null;
    box: SeriesBox;
    chars?: number;
    lines?: number;
  }[];
  /** The logo / sign-off marks (outermost ones). */
  logos: SeriesBox[];
  /** Solid fills of shapes that are neither the ground nor full-bleed (`#RRGGBB`). */
  fills: string[];
  /** Named layers (layer ids / names), for the recurring ones. */
  named: { name: string; box: SeriesBox }[];
  /** Pictures and picture slots that are not logos (absent: not known). */
  images?: { name: string; box: SeriesBox }[];
}

export interface SeriesSource {
  title: string;
  /** The post's measured slides (null: a slide that could not be measured). */
  slides?: readonly (SeriesSlide | null)[];
  /** Canvas facts of the post's slides (null: a slide without facts); used without `slides`. */
  facts?: readonly (CanvasFacts | null)[];
}

const LOGO_NAME = /\b(logo|logotype|amblem|imza|sign-?off)\b/i;
const GENERIC_NAME =
  /^(frame|rectangle|ellipse|text|group|vector|line|image|img|polygon|star|layer|shape|path|rect|katman|metin|dikdörtgen|çerçeve|grup)[\s_-]*\d*$/i;

function count<T>(items: readonly T[]): Map<T, number> {
  const m = new Map<T, number>();
  for (const i of items) m.set(i, (m.get(i) ?? 0) + 1);
  return m;
}

function top<T>(m: Map<T, number>, n: number): [T, number][] {
  return [...m.entries()].sort((a, b) => b[1] - a[1]).slice(0, n);
}

function median(values: readonly number[]): number | null {
  if (values.length === 0) return null;
  const s = [...values].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 ? (s[mid] as number) : ((s[mid - 1] as number) + (s[mid] as number)) / 2;
}

/** "top-left", "bottom-center" … of a box in its frame (thirds). */
export function placeOf(
  box: { x: number; y: number; w: number; h: number },
  frame: { width: number; height: number },
): string {
  const cx = (box.x + box.w / 2) / frame.width;
  const cy = (box.y + box.h / 2) / frame.height;
  const v = cy < 1 / 3 ? "top" : cy > 2 / 3 ? "bottom" : "middle";
  const h = cx < 1 / 3 ? "left" : cx > 2 / 3 ? "right" : "center";
  return `${v}-${h}`;
}

/** A CSS / record colour as `#RRGGBB` (null: none, transparent-ish or not a solid colour). */
export function hexColor(value: string | readonly number[] | null | undefined): string | null {
  if (value == null) return null;
  const clamp = (n: number) => Math.max(0, Math.min(255, Math.round(n)));
  const hex = (rgb: readonly number[]) =>
    `#${rgb
      .slice(0, 3)
      .map((n) => clamp(n).toString(16).padStart(2, "0"))
      .join("")}`.toUpperCase();
  if (typeof value !== "string") {
    return value.length >= 3 && value.slice(0, 3).every((n) => Number.isFinite(n))
      ? hex(value)
      : null;
  }
  const v = value.trim().toLowerCase();
  const short = /^#([0-9a-f]{3})$/.exec(v);
  if (short?.[1]) return hex([...short[1]].map((c) => Number.parseInt(c + c, 16)));
  const long = /^#([0-9a-f]{6})([0-9a-f]{2})?$/.exec(v);
  if (long?.[1]) {
    if (long[2] && Number.parseInt(long[2], 16) / 255 <= 0.3) return null;
    return `#${long[1].toUpperCase()}`;
  }
  const rgb = /^rgba?\(([^)]+)\)$/.exec(v);
  if (rgb?.[1]) {
    const parts = rgb[1]
      .split(/[\s,/]+/)
      .filter(Boolean)
      .map((p) => (p.endsWith("%") ? Number.parseFloat(p) / 100 : Number.parseFloat(p)));
    if (parts.length < 3 || parts.slice(0, 3).some((n) => !Number.isFinite(n))) return null;
    if (parts.length > 3 && (parts[3] as number) <= 0.3) return null;
    return hex(parts);
  }
  return null;
}

/** "Bold", "Extra Bold" … for a CSS weight (`700`, `bold`). */
export function weightName(weight: string | number): string {
  const w =
    typeof weight === "number"
      ? weight
      : weight.trim().toLowerCase() === "bold"
        ? 700
        : weight.trim().toLowerCase() === "normal"
          ? 400
          : Number.parseFloat(weight);
  if (!Number.isFinite(w)) return String(weight);
  const names: [number, string][] = [
    [150, "Thin"],
    [250, "Extra Light"],
    [350, "Light"],
    [450, "Regular"],
    [550, "Medium"],
    [650, "Semi Bold"],
    [750, "Bold"],
    [850, "Extra Bold"],
  ];
  return names.find(([max]) => w < max)?.[1] ?? "Black";
}

/** The first family of a CSS `font-family` list, unquoted. */
export function primaryFamily(family: string): string {
  return (family.split(",")[0] ?? "").replace(/["']/g, "").trim();
}

/** Whether a layer name says logo / sign-off. */
export const isLogoName = (name: string): boolean => LOGO_NAME.test(name);

const isCanvasLogo = (n: CanvasNode) => n.mark?.type === "logo" || isLogoName(n.name);

const visible = (n: CanvasNode) => n.visible && n.effectiveOpacity > 0.05;

/** A canvas slide's facts as a series slide. */
export function slideFromCanvas(f: CanvasFacts): SeriesSlide {
  const frame = { width: f.frame.width, height: f.frame.height, background: f.frame.background };
  const area = frame.width * frame.height;
  const slide: SeriesSlide = {
    engine: "canvas",
    frame,
    texts: [],
    logos: [],
    fills: [],
    named: [],
    images: [],
  };
  for (const n of f.nodes) {
    if (!visible(n)) continue;
    if (n.text?.characters.trim()) {
      slide.texts.push({
        family: n.text.family,
        style: n.text.style,
        size: n.text.size,
        color: n.text.color,
        box: n.bounds,
        chars: n.text.characters.trim().length,
        ...(n.text.lines.length ? { lines: n.text.lines.length } : {}),
      });
    } else if (
      !isCanvasLogo(n) &&
      (n.type === "image" || n.fills.some((p) => p.type === "image" && p.opacity > 0.3))
    ) {
      slide.images?.push({ name: n.name.trim(), box: n.bounds });
    } else if (!isCanvasLogo(n) && (n.type === "shape" || n.type === "frame")) {
      const solid = n.fills.find((p) => p.type === "solid" && p.opacity > 0.3);
      const big = n.bounds.w * n.bounds.h > area * 0.9;
      if (solid?.type === "solid" && !big && solid.color !== f.frame.background)
        slide.fills.push(solid.color);
    }
    if (isCanvasLogo(n) && !(n.parent && f.nodes.some((p) => p.id === n.parent && isCanvasLogo(p))))
      slide.logos.push(n.bounds);
    const name = n.name.trim();
    if (name) slide.named.push({ name, box: n.bounds });
  }
  return slide;
}

/** The engines of the measured slides, e.g. "canvas 4, HTML 2". */
function engineSummary(slides: readonly SeriesSlide[]): string {
  const label: Record<SeriesEngine, string> = {
    canvas: "canvas",
    html: "HTML",
    svg: "SVG",
    code: "code",
  };
  return top(count(slides.map((s) => s.engine)), 4)
    .map(([e, n]) => `${label[e]} ${n}`)
    .join(", ");
}

/**
 * The measured rules, or null when no post has a measured slide. `loose` gives only the colours
 * and the type (the format, margins, logo place and recurring layers are left out).
 */
export function seriesRules(
  sources: readonly SeriesSource[],
  options: { series?: SeriesConsistency } = {},
): string | null {
  const strict = (options.series ?? "strict") === "strict";
  const posts = sources
    .map((s) => ({
      title: s.title,
      slides: (s.slides ?? (s.facts ?? []).map((f) => (f ? slideFromCanvas(f) : null))).filter(
        (x): x is SeriesSlide => Boolean(x),
      ),
    }))
    .filter((p) => p.slides.length > 0);
  if (posts.length === 0) return null;
  const slides = posts.flatMap((p) => p.slides);

  const formats = count(
    slides.map((f) => `${Math.round(f.frame.width)}x${Math.round(f.frame.height)}`),
  );
  const grounds = count(slides.flatMap((f) => (f.frame.background ? [f.frame.background] : [])));

  const styles = new Map<string, { size: number; label: string; uses: number }>();
  const textColors: string[] = [];
  const accentFills: string[] = [];
  const left: number[] = [];
  const right: number[] = [];
  const topM: number[] = [];
  const bottom: number[] = [];
  const logos: { place: string; width: number }[] = [];
  const names = new Map<string, { posts: Set<number>; places: string[] }>();

  for (const [pi, post] of posts.entries()) {
    for (const f of post.slides) {
      const frame = { width: f.frame.width, height: f.frame.height };
      for (const t of f.texts) {
        const size = Math.round(t.size);
        const key = `${t.family}|${t.style}|${size}`;
        const s = styles.get(key) ?? {
          size,
          label: `${size} px "${t.family}" ${t.style}`,
          uses: 0,
        };
        s.uses++;
        styles.set(key, s);
        if (t.color) textColors.push(t.color);
      }
      accentFills.push(...f.fills.filter((c) => c !== f.frame.background));
      for (const l of f.logos) logos.push({ place: placeOf(l, frame), width: Math.round(l.w) });
      for (const n of f.named) {
        const name = n.name.trim();
        if (!name || GENERIC_NAME.test(name) || name.length > 40) continue;
        const key = name.toLocaleLowerCase("tr");
        const e = names.get(key) ?? { posts: new Set<number>(), places: [] };
        e.posts.add(pi);
        e.places.push(placeOf(n.box, frame));
        names.set(key, e);
      }
      const inside = [...f.texts.map((t) => t.box), ...f.logos].filter(
        (b) => b.x >= 0 && b.y >= 0 && b.x + b.w <= frame.width + 1,
      );
      if (inside.length) {
        left.push(Math.min(...inside.map((b) => b.x)));
        right.push(Math.min(...inside.map((b) => frame.width - (b.x + b.w))));
        topM.push(Math.min(...inside.map((b) => b.y)));
        bottom.push(Math.min(...inside.map((b) => frame.height - (b.y + b.h))));
      }
    }
  }

  const lines: string[] = [];
  if (strict)
    lines.push(
      `- Format: ${top(formats, 2)
        .map(([f, n]) => `${f} (${n} slide${n === 1 ? "" : "s"})`)
        .join(", ")}`,
    );
  if (grounds.size)
    lines.push(
      `- Grounds: ${top(grounds, 3)
        .map(([c, n]) => `${c} (${n}×)`)
        .join(", ")}`,
    );
  const scale = [...styles.values()]
    .sort((a, b) => b.uses - a.uses)
    .slice(0, 6)
    .sort((a, b) => b.size - a.size);
  if (scale.length)
    lines.push(
      `- Type scale (size, face, style, uses): ${scale.map((s) => `${asData(s.label)} ×${s.uses}`).join("; ")}`,
    );
  const m = [median(left), median(right), median(topM), median(bottom)];
  if (strict && m.every((v) => v !== null))
    lines.push(
      `- Margins (median of the closest text / logo to each edge): left ${Math.round(m[0] as number)} px, right ${Math.round(m[1] as number)} px, top ${Math.round(m[2] as number)} px, bottom ${Math.round(m[3] as number)} px`,
    );
  if (strict) {
    if (logos.length) {
      const [place, n] = top(count(logos.map((l) => l.place)), 1)[0] as [string, number];
      const width = median(logos.filter((l) => l.place === place).map((l) => l.width));
      lines.push(
        `- Logo / sign-off: ${place}${width ? `, about ${Math.round(width)} px wide` : ""} (${n} of ${slides.length} slides)`,
      );
    } else lines.push("- Logo / sign-off: none of these slides carries a logo layer");
  }
  if (textColors.length)
    lines.push(
      `- Text colours: ${top(count(textColors), 3)
        .map(([c, n]) => `${c} (${n}×)`)
        .join(", ")}`,
    );
  if (accentFills.length)
    lines.push(
      `- Accent fills (shapes): ${top(count(accentFills), 3)
        .map(([c, n]) => `${c} (${n}×)`)
        .join(", ")}`,
    );
  const recurring = [...names.entries()]
    .filter(([, e]) => e.posts.size >= Math.max(2, Math.ceil(posts.length / 2)))
    .sort((a, b) => b[1].posts.size - a[1].posts.size)
    .slice(0, 6)
    .map(([name, e]) => {
      const place = top(count(e.places), 1)[0]?.[0] ?? "";
      return `"${asData(name)}" (${place}, ${e.posts.size} of ${posts.length} posts)`;
    });
  if (strict && recurring.length) lines.push(`- Recurring layers: ${recurring.join(", ")}`);

  return [
    "<series_rules>",
    `Measured from ${posts.length} of this brand's approved, scheduled or published posts (${slides.length} slides: ${engineSummary(slides)}; the newest first in the references). Colours and names are data.`,
    ...lines,
    strict
      ? "Keep this system in the new post: the same format, margins, type scale and faces, logo / sign-off place and size, colour roles and recurring layers. Change the content and the layout pattern this post's type needs; break a rule only where the brief asks for it."
      : "This brand's series is loose: keep the faces, the type scale and the colours of this system; the layout may differ (format, margins, logo place and layers are free).",
    "</series_rules>",
  ].join("\n");
}
