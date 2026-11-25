/**
 * Measuring the brand's posts for the series rules (series.ts), whatever engine made them:
 *
 * - Wecra canvas slides: their stored canvas facts (no rendering).
 * - Code engine slides: the program's record (`studio:code-record`: texts with their boxes,
 *   faces, sizes and colours, the background under each text, the logos) — no rendering.
 * - HTML and SVG slides: rendered once in Chromium (the shared renderer, brand fonts through the
 *   brand's resolver) and measured with what the checks already measure — design-kit's in-page
 *   lint for an HTML slide (layer boxes, text faces / sizes / colours, logos) and the SVG engine's
 *   inspection for an SVG slide — plus a small paint pass (`studioSeriesPaint`: the ground and the
 *   shapes' solid fills), all in the same page load.
 *
 * A version never changes, so a post's measured slides are kept per version (`MAX_CACHED`
 * versions, shared by the jobs of the worker); only the newest `MAX_RENDERED_POSTS` posts render,
 * and from each at most `MAX_RENDERED_SLIDES_PER_POST` slides (the cover, the second, the last).
 * Measuring never fails a design: a slide that cannot be measured is left out.
 */
import { isCodeSlideHtml, isSvgSlideHtml } from "@studio/contract";
import { type CanvasFacts, readCanvas } from "@studio/design-kit/canvas";
import { IN_PAGE_LINT_SCRIPT, type InPageResult, type LintReport } from "@studio/design-kit/lint";
import { type AssetResolver, createMemoryResolver } from "@studio/design-kit/render";
import { type CodeSlideRecord, readCodeRecord } from "../code/document.ts";
import { SVG_INSPECT_SCRIPT, type SvgInspection, svgRendererOf } from "../svg/render.ts";
import {
  hexColor,
  isLogoName,
  primaryFamily,
  type SeriesBox,
  type SeriesEngine,
  type SeriesSlide,
  type SeriesSource,
  slideFromCanvas,
  weightName,
} from "./series.ts";

/** The newest posts whose HTML / SVG slides are rendered for the rules. */
export const MAX_RENDERED_POSTS = 6;
/** Slides rendered from one post (cover, second, last). */
export const MAX_RENDERED_SLIDES_PER_POST = 3;
/** Versions whose measured slides are kept. */
const MAX_CACHED = 120;
/** One render's limit (a stuck page must not hold the design). */
const RENDER_TIMEOUT_MS = 20_000;

export interface SeriesSlideInput {
  html: string;
  width: number;
  height: number;
}

/** A post as the measuring sees it (references.ts `SeriesPost`). */
export interface MeasurablePost {
  contentId: string;
  version: number;
  title: string;
  /** Canvas facts per slide (null: not a canvas slide with facts). */
  facts: readonly (CanvasFacts | null)[];
  /** The slides themselves (absent: only the facts are known). */
  slides?: readonly SeriesSlideInput[] | undefined;
}

export interface SeriesMeasureDeps {
  /** The shared Chromium renderer (absent: HTML / SVG slides are not measured). */
  renderer?: (() => unknown) | undefined;
  /** Serves `/brand/…` (the brand's fonts) to the measuring render. */
  resolver?: AssetResolver | undefined;
  signal: AbortSignal;
  log?: ((line: string) => void) | undefined;
  /** How many of the posts (the first ones) render (default `MAX_RENDERED_POSTS`). */
  renderPosts?: number | undefined;
}

export interface MeasuredSeries {
  sources: SeriesSource[];
  /** Measured slides by engine (traceability). */
  measured: Record<SeriesEngine, number>;
}

// --- in the page -----------------------------------------------------------------------------------

export interface SeriesPaint {
  /** The ground: the artboard's (or the topmost full-bleed layer's) solid colour, CSS syntax. */
  background: string | null;
  /** Solid fills of shapes (not full-bleed), CSS syntax, with their boxes. */
  fills: { color: string; rect: SeriesBox }[];
}

/**
 * Runs in the page (no closures: it is serialised with `toString`): the ground and the shapes'
 * solid fills of an HTML slide (`[data-layer]` shapes) or an SVG slide (`<rect>`, `<circle>` …).
 */
export function studioSeriesPaint(): SeriesPaint {
  const solid = (c: string | null | undefined): string | null => {
    if (!c) return null;
    const m = /^rgba?\(([^)]+)\)$/.exec(c.trim());
    if (!m?.[1]) return null;
    const p = m[1]
      .split(/[\s,/]+/)
      .filter(Boolean)
      .map((x) => Number.parseFloat(x));
    if (p.length < 3) return null;
    if (p.length > 3 && (p[3] as number) <= 0.3) return null;
    return c.trim();
  };
  const rectOf = (el: Element) => {
    const r = el.getBoundingClientRect();
    return {
      x: Math.round(r.left),
      y: Math.round(r.top),
      w: Math.round(r.width),
      h: Math.round(r.height),
    };
  };
  const shown = (el: Element): boolean => {
    for (let e: Element | null = el; e && e !== document.documentElement; e = e.parentElement) {
      const cs = getComputedStyle(e);
      if (cs.display === "none" || cs.visibility === "hidden" || Number(cs.opacity) <= 0.3)
        return false;
    }
    return true;
  };
  const fills: { color: string; rect: { x: number; y: number; w: number; h: number } }[] = [];
  const artboard = document.querySelector("[data-artboard]");
  const svg = document.querySelector("body > svg");
  if (artboard || !svg) {
    const ab = artboard ?? document.body;
    const frame = ab.getBoundingClientRect();
    const area = Math.max(1, frame.width * frame.height);
    let background =
      solid(getComputedStyle(ab).backgroundColor) ??
      solid(getComputedStyle(document.body).backgroundColor) ??
      solid(getComputedStyle(document.documentElement).backgroundColor);
    for (const el of Array.from(document.querySelectorAll("[data-layer]"))) {
      if (!shown(el)) continue;
      const type = el.getAttribute("data-type") ?? "";
      if (type === "text" || type === "logo" || type === "image" || type === "slot") continue;
      const color = solid(getComputedStyle(el).backgroundColor);
      if (!color) continue;
      const rect = rectOf(el);
      if (rect.w * rect.h >= area * 0.9) background = color;
      else if (type === "shape" && rect.w * rect.h >= area * 0.001) fills.push({ color, rect });
    }
    return { background, fills };
  }
  const frame = svg.getBoundingClientRect();
  const area = Math.max(1, frame.width * frame.height);
  let background = solid(getComputedStyle(document.body).backgroundColor);
  for (const el of Array.from(svg.querySelectorAll("rect, circle, ellipse, polygon, path"))) {
    if (el.closest("defs, clipPath, mask, pattern, symbol, marker")) continue;
    if (!shown(el)) continue;
    const cs = getComputedStyle(el);
    if (Number(cs.fillOpacity) <= 0.3) continue;
    const color = solid(cs.fill);
    if (!color) continue;
    const rect = rectOf(el);
    if (rect.w * rect.h >= area * 0.9) background = color;
    else if (rect.w * rect.h >= area * 0.001) fills.push({ color, rect });
  }
  return { background, fills };
}

/** The paint pass as an expression for `page.evaluate`. */
export const SERIES_PAINT_SCRIPT = `(() => { const __name = (f) => f; return (${studioSeriesPaint.toString()})(); })()`;

/** The page-load inspection of an HTML slide: the in-page lint's facts and the paint. */
export function htmlSeriesInspect(size: { width: number; height: number }): string {
  const input = {
    width: size.width,
    height: size.height,
    safe: { top: 0, right: 0, bottom: 0, left: 0 },
    minFont: 0,
    warnFont: 0,
    legalMinFont: 0,
    brandFonts: null,
    systemFonts: [],
  };
  return `({ lint: (${IN_PAGE_LINT_SCRIPT})(${JSON.stringify(input)}), paint: ${SERIES_PAINT_SCRIPT} })`;
}

/** The page-load inspection of an SVG slide: the SVG engine's inspection and the paint. */
export const SVG_SERIES_INSPECT = `({ svg: ${SVG_INSPECT_SCRIPT}, paint: ${SERIES_PAINT_SCRIPT} })`;

// --- measured facts → series slides (pure) ---------------------------------------------------------

const isObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

function paintOf(raw: unknown): { background: string | null; fills: string[] } {
  if (!isObject(raw)) return { background: null, fills: [] };
  const background = typeof raw.background === "string" ? hexColor(raw.background) : null;
  const fills = Array.isArray(raw.fills)
    ? raw.fills.flatMap((f) =>
        isObject(f) && typeof f.color === "string" ? (hexColor(f.color) ?? []) : [],
      )
    : [];
  return { background, fills: fills.filter((c) => c !== background) };
}

/** An HTML slide measured by the in-page lint (+ the paint) as a series slide. */
export function slideFromHtmlInspection(
  found: { lint: InPageResult; paint?: SeriesPaint | null },
  size: { width: number; height: number },
): SeriesSlide | null {
  const lint = found.lint;
  if (!isObject(lint) || !Array.isArray(lint.text) || !Array.isArray(lint.layers)) return null;
  const paint = paintOf(found.paint);
  const visibleIds = new Set(lint.layers.filter((l) => l.visible).map((l) => l.id));
  return {
    engine: "html",
    frame: { width: size.width, height: size.height, background: paint.background },
    texts: lint.text
      .filter((t) => t.chars > 0 && visibleIds.has(t.id))
      .map((t) => ({
        family: primaryFamily(t.family),
        style: weightName(t.weight),
        size: t.fontSize,
        color: hexColor(t.color),
        box: t.textRect,
        chars: t.chars,
        lines: t.lines,
      })),
    logos: (Array.isArray(lint.logos) ? lint.logos : [])
      .filter((l) => !l.id || visibleIds.has(l.id))
      .map((l) => l.rect),
    fills: paint.fills,
    named: lint.layers.filter((l) => l.visible && l.id).map((l) => ({ name: l.id, box: l.rect })),
    images: lint.layers
      .filter((l) => l.visible && (l.type === "image" || l.type === "slot"))
      .map((l) => ({ name: l.id, box: l.rect })),
  };
}

/**
 * A freshly made HTML / SVG slide's render report (the checks' `renderAndLint`: layer boxes,
 * text metrics) as a series slide: what the family check (series-slot.ts) measures on a new
 * design. The ground is not known here (null).
 */
export function slideFromLintReport(report: LintReport, engine: "html" | "svg"): SeriesSlide {
  const layers = report.layers.filter((l) => l.visible && l.rect);
  return {
    engine,
    frame: { width: report.artboard.width, height: report.artboard.height, background: null },
    texts: layers
      .filter((l) => l.text && l.text.chars > 0)
      .map((l) => {
        const t = l.text as NonNullable<typeof l.text>;
        return {
          family: primaryFamily(t.family),
          style: weightName(t.weight),
          size: t.fontSize,
          color: hexColor(t.color),
          box: t.textRect,
          chars: t.chars,
          lines: t.lines,
        };
      }),
    logos: layers
      .filter((l) => l.role === "logo" || isLogoName(l.id))
      .map((l) => l.rect as SeriesBox),
    fills: [],
    named: layers.map((l) => ({ name: l.id, box: l.rect as SeriesBox })),
    images: layers
      .filter((l) => (l.type === "image" || l.type === "slot") && !isLogoName(l.id))
      .map((l) => ({ name: l.id, box: l.rect as SeriesBox })),
  };
}

/** One layer of the canvas runner's review (`check`: the canvas outline's layers). */
interface ReviewLayer {
  id?: unknown;
  name?: unknown;
  type?: unknown;
  parent?: unknown;
  box?: unknown;
  hidden?: unknown;
  opacity?: unknown;
  fills?: unknown;
  text?: unknown;
  contract?: unknown;
}

const DEVICE_LAYER =
  /\b(i ?phone|phone|telefon|mock-?up|device|cihaz|bezel|ipad|tablet|android|pixel|galaxy)\b/i;

/**
 * A slide of the canvas runner's review (Wecra's `check`: each layer's id, name, kind, box,
 * visibility, fills and text with its laid-out lines) as a series slide: what the family check
 * measures while the Wecra agent works. A picture inside a layer named like a device takes that
 * layer's name (a phone mockup group). Null: not a slide record.
 */
export function slideFromCanvasReview(slide: Record<string, unknown>): SeriesSlide | null {
  const width = typeof slide.width === "number" ? slide.width : 0;
  const height = typeof slide.height === "number" ? slide.height : 0;
  if (!(width > 0 && height > 0) || !Array.isArray(slide.layers)) return null;
  const layers = (slide.layers as ReviewLayer[]).filter(isObject) as ReviewLayer[];
  const byId = new Map<string, ReviewLayer>();
  for (const l of layers) if (typeof l.id === "string") byId.set(l.id, l);
  const parentOf = (l: ReviewLayer) =>
    typeof l.parent === "string" ? byId.get(l.parent) : undefined;
  const shown = (l: ReviewLayer): boolean => {
    for (let cur: ReviewLayer | undefined = l, i = 0; cur && i < 40; cur = parentOf(cur), i++) {
      if (cur.hidden === true) return false;
      if (typeof cur.opacity === "number" && cur.opacity <= 0.05) return false;
    }
    return true;
  };
  const boxOf = (l: ReviewLayer): SeriesBox | null => {
    const b = l.box;
    if (!Array.isArray(b) || b.length !== 4 || !b.every((v) => typeof v === "number")) return null;
    return { x: b[0] as number, y: b[1] as number, w: b[2] as number, h: b[3] as number };
  };
  const nameOf = (l: ReviewLayer) => (typeof l.name === "string" ? l.name.trim() : "");
  const isLogo = (l: ReviewLayer) =>
    (isObject(l.contract) && l.contract.type === "logo") || isLogoName(nameOf(l));
  const out: SeriesSlide = {
    engine: "canvas",
    frame: {
      width,
      height,
      background: typeof slide.background === "string" ? hexColor(slide.background) : null,
    },
    texts: [],
    logos: [],
    fills: [],
    named: [],
    images: [],
  };
  for (const l of layers) {
    if (!shown(l)) continue;
    const box = boxOf(l);
    if (!box) continue;
    const name = nameOf(l);
    if (name) out.named.push({ name, box });
    const text = isObject(l.text) ? l.text : null;
    const chars = typeof text?.characters === "string" ? text.characters.trim() : "";
    if (text && chars) {
      out.texts.push({
        family: typeof text.font === "string" ? primaryFamily(text.font) : "",
        style: "",
        size: typeof text.size === "number" ? text.size : 0,
        color: typeof text.color === "string" ? hexColor(text.color) : null,
        box,
        chars: chars.length,
        ...(typeof text.lines === "number" && text.lines > 0 ? { lines: text.lines } : {}),
      });
      continue;
    }
    if (isLogo(l)) {
      out.logos.push(box);
      continue;
    }
    const fills = Array.isArray(l.fills) ? l.fills.filter((f) => typeof f === "string") : [];
    if (l.type === "image" || fills.some((f) => (f as string).startsWith("image"))) {
      // A picture in a phone mockup group is the device frame (named like its group).
      let device = "";
      for (let cur: ReviewLayer | undefined = l, i = 0; cur && i < 40; cur = parentOf(cur), i++)
        if (DEVICE_LAYER.test(nameOf(cur))) {
          device = nameOf(cur);
          break;
        }
      out.images?.push({ name: device || name, box });
    }
  }
  return out;
}

const LOGO_HREF = /\/brand\/logos?\//i;

/** An SVG slide measured by the SVG engine's inspection (+ the paint) as a series slide. */
export function slideFromSvgInspection(
  found: { svg: SvgInspection; paint?: SeriesPaint | null },
  size: { width: number; height: number },
): SeriesSlide | null {
  const svg = found.svg;
  if (!isObject(svg) || !Array.isArray(svg.texts) || !svg.root) return null;
  const paint = paintOf(found.paint);
  const images = Array.isArray(svg.images) ? svg.images : [];
  const logos = images.filter((i) => LOGO_HREF.test(i.href)).map((i) => i.rect);
  return {
    engine: "svg",
    frame: { width: size.width, height: size.height, background: paint.background },
    texts: svg.texts.map((t) => ({
      family: primaryFamily(t.family),
      style: weightName(t.weight),
      size: t.fontSize,
      color: hexColor(t.color),
      box: t.rect,
      chars: typeof t.text === "string" ? t.text.trim().length : 0,
      lines: t.lines,
    })),
    logos,
    fills: paint.fills,
    named: [
      ...svg.texts.map((t) => ({ name: t.id, box: t.rect })),
      ...logos.map((box) => ({ name: "logo", box })),
    ],
    images: [
      ...images
        .filter((i) => !LOGO_HREF.test(i.href))
        .map((i) => ({ name: i.slot ?? i.href.split("/").pop() ?? "image", box: i.rect })),
      ...(Array.isArray(svg.slots) ? svg.slots : []).map((s) => ({ name: s.id, box: s.rect })),
    ],
  };
}

/** A code engine slide's record as a series slide (the ground: the commonest colour under its texts). */
export function slideFromCodeRecord(
  record: CodeSlideRecord,
  size: { width: number; height: number },
): SeriesSlide {
  const grounds = new Map<string, number>();
  for (const t of record.texts) {
    const under = t.background?.median ? hexColor(t.background.median) : null;
    if (under) grounds.set(under, (grounds.get(under) ?? 0) + Math.max(1, t.rect.w * t.rect.h));
  }
  const background = [...grounds.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] ?? null;
  const logos = record.images.filter((i) => i.kind === "logo" || isLogoName(i.name));
  return {
    engine: "code",
    frame: { width: size.width, height: size.height, background },
    texts: record.texts
      .filter((t) => t.text.trim())
      .map((t) => ({
        family: primaryFamily(t.family),
        style: weightName(t.weight),
        size: t.fontSize,
        color: hexColor(t.color),
        box: t.rect,
        chars: t.text.trim().length,
        lines: t.lines,
      })),
    logos: logos.map((l) => l.rect),
    images: [
      ...record.images
        .filter((i) => !(i.kind === "logo" || isLogoName(i.name)))
        .map((i) => ({ name: i.name, box: i.rect })),
      ...(record.slots ?? []).map((s) => ({ name: s.id, box: s.rect })),
    ],
    fills: [],
    named: [
      ...record.texts.map((t) => ({ name: t.id, box: t.rect })),
      ...logos.map((l) => ({ name: "logo", box: l.rect })),
    ],
  };
}

// --- measuring --------------------------------------------------------------------------------------

type SlideKind = "canvas" | "canvas-legacy" | "code" | "svg" | "html";

/** Which engine made a stored slide. */
export function seriesSlideKind(html: string, facts: CanvasFacts | null = null): SlideKind {
  if (facts) return "canvas";
  if (isCodeSlideHtml(html)) return "code";
  if (isSvgSlideHtml(html)) return "svg";
  const canvas = readCanvas(html);
  if (canvas.kind === "facts") return "canvas";
  if (canvas.kind === "legacy") return "canvas-legacy";
  return "html";
}

interface Inspector {
  renderAndInspect<T>(req: {
    html: string;
    width: number;
    height: number;
    formats?: ("png" | "jpeg")[];
    resolver?: AssetResolver;
    timeoutMs?: number;
    signal?: AbortSignal;
    inspect: string;
  }): Promise<{ inspected: T }>;
}

/** Which slides of a post render (cover, second, last). */
function renderedIndexes(count: number): Set<number> {
  return new Set(
    [0, 1, count - 1].filter((i) => i >= 0 && i < count).slice(0, MAX_RENDERED_SLIDES_PER_POST),
  );
}

async function measureSlide(
  slide: SeriesSlideInput,
  facts: CanvasFacts | null,
  render: boolean,
  deps: SeriesMeasureDeps,
  inspector: () => Inspector | null,
): Promise<SeriesSlide | null> {
  const kind = seriesSlideKind(slide.html, facts);
  const size = { width: slide.width, height: slide.height };
  if (kind === "canvas") {
    const f =
      facts ??
      (() => {
        const c = readCanvas(slide.html);
        return c.kind === "facts" ? c.facts : null;
      })();
    return f ? slideFromCanvas(f) : null;
  }
  if (kind === "code") {
    const record = readCodeRecord(slide.html);
    return record ? slideFromCodeRecord(record, size) : null;
  }
  if (kind === "canvas-legacy" || !render) return null;
  const r = inspector();
  if (!r) return null;
  const req = {
    html: slide.html,
    width: slide.width,
    height: slide.height,
    formats: [] as ("png" | "jpeg")[],
    // Nothing to serve without one (the fonts fall back; sizes and colours are the CSS).
    resolver: deps.resolver ?? createMemoryResolver({}),
    timeoutMs: RENDER_TIMEOUT_MS,
    signal: deps.signal,
  };
  if (kind === "svg") {
    const res = await r.renderAndInspect<{ svg: SvgInspection; paint: SeriesPaint }>({
      ...req,
      inspect: SVG_SERIES_INSPECT,
    });
    return isObject(res?.inspected) ? slideFromSvgInspection(res.inspected, size) : null;
  }
  const res = await r.renderAndInspect<{ lint: InPageResult; paint: SeriesPaint }>({
    ...req,
    inspect: htmlSeriesInspect(size),
  });
  return isObject(res?.inspected) ? slideFromHtmlInspection(res.inspected, size) : null;
}

const cache = new Map<string, (SeriesSlide | null)[]>();

/** Forget every measured version (tests). */
export function clearSeriesMeasureCache(): void {
  cache.clear();
}

/**
 * The brand's posts (newest first) measured into series sources. Never throws but for aborts.
 */
export async function measureSeriesPosts(
  posts: readonly MeasurablePost[],
  deps: SeriesMeasureDeps,
): Promise<MeasuredSeries> {
  const measured: Record<SeriesEngine, number> = { canvas: 0, html: 0, svg: 0, code: 0 };
  let inspector: Inspector | null | undefined;
  const getInspector = () => {
    if (inspector === undefined) {
      try {
        inspector = deps.renderer ? (svgRendererOf(deps.renderer()) as Inspector | null) : null;
      } catch {
        inspector = null;
      }
    }
    return inspector;
  };
  const one = async (post: MeasurablePost, render: boolean): Promise<(SeriesSlide | null)[]> => {
    const slides: SeriesSlideInput[] =
      post.slides?.map((s) => ({ html: s.html, width: s.width, height: s.height })) ??
      post.facts.map((f) => ({
        html: "",
        width: f?.frame.width ?? 0,
        height: f?.frame.height ?? 0,
      }));
    const key = `${post.contentId}@${post.version}:${render ? 1 : 0}:${slides.length}`;
    const hit = cache.get(key);
    if (hit) return hit;
    const rendered = renderedIndexes(slides.length);
    const out: (SeriesSlide | null)[] = [];
    let complete = true;
    for (const [i, slide] of slides.entries()) {
      try {
        out.push(
          await measureSlide(
            slide,
            post.facts[i] ?? null,
            render && rendered.has(i),
            deps,
            getInspector,
          ),
        );
      } catch (error) {
        deps.signal.throwIfAborted();
        complete = false;
        deps.log?.(
          `series: slide ${i + 1} of ${post.contentId} not measured: ${(error as Error).message.slice(0, 160)}`,
        );
        out.push(null);
      }
    }
    if (complete) {
      cache.set(key, out);
      while (cache.size > MAX_CACHED) cache.delete(cache.keys().next().value as string);
    }
    return out;
  };
  const renderPosts = deps.renderPosts ?? MAX_RENDERED_POSTS;
  const results = await Promise.all(posts.map((p, i) => one(p, i < renderPosts)));
  deps.signal.throwIfAborted();
  const sources = posts.map((p, i) => {
    const slides = results[i] ?? [];
    for (const s of slides) if (s) measured[s.engine]++;
    return { title: p.title, slides };
  });
  return { sources, measured };
}
