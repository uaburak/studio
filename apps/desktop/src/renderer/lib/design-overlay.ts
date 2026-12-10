// A Wecra post's design without its picture (2026-12-10, Burak's Figma "Sohbette üretim akışı":
// "tasarım bittikten sonra resim animasyonu tasarımın alt katmanında, resmin olması gereken
// yerde çalışır"). The template's picture is a fill of the slide frame itself, under every
// layer: until the picture is placed it is a plain colour (the placeholder), with the fade's
// gradients over it. The design is stored as one render, so the chat takes the placeholder out
// of it here, in memory: every pixel that is just the frame's own fills becomes the fades alone
// (their colour and alpha), every other pixel (a text, a logo) stays. Drawn over the picture's
// gradient, or over the picture waiting for its approval, it is the post with its picture slot
// in its real place. Nothing is stored (one file per picture): the result is an object URL
// cached for the app's session.

/** A slide frame's fill as `studio:canvas` describes it (wecra/facts.ts `CanvasPaint`). */
type Paint =
  | { type: "solid"; color: string; opacity?: number }
  | {
      type: "gradient";
      kind: string;
      stops: { color: string; opacity?: number; position: number }[];
      opacity?: number;
    }
  | { type: string };

interface Rgb {
  r: number;
  g: number;
  b: number;
}

type Gradient = Extract<Paint, { type: "gradient" }>;

/** The frame's empty picture slot: its placeholder colour and the fades over it. */
export interface SlotFills {
  base: Rgb;
  fades: Gradient[];
}

const ENTITIES: Record<string, string> = {
  "&quot;": '"',
  "&#34;": '"',
  "&#39;": "'",
  "&apos;": "'",
  "&lt;": "<",
  "&gt;": ">",
  "&amp;": "&",
};

/** The slide's `studio:canvas` facts, or null (not a Wecra slide). */
function canvasFacts(html: string): { frame?: { fills?: Paint[] } } | null {
  const m = /<meta\s+name="studio:canvas"\s+content="([^"]*)"/.exec(html);
  if (!m) return null;
  try {
    return JSON.parse(
      (m[1] as string).replace(/&(?:quot|#34|#39|apos|lt|gt|amp);/g, (e) => ENTITIES[e] ?? e),
    );
  } catch {
    return null;
  }
}

function rgb(hex: string): Rgb | null {
  const m = /^#?([0-9a-f]{6})$/i.exec(hex.trim());
  if (!m) return null;
  const n = Number.parseInt(m[1] as string, 16);
  return { r: (n >> 16) & 255, g: (n >> 8) & 255, b: n & 255 };
}

/**
 * The slide's frame as an empty picture slot: an opaque solid first (the placeholder under
 * everything), then only linear gradients (the fades). Null when the frame holds its picture
 * (an image fill) or is anything else.
 */
export function slotFills(html: string): SlotFills | null {
  const fills = canvasFacts(html)?.frame?.fills;
  if (!Array.isArray(fills) || fills.length === 0) return null;
  const [first, ...rest] = fills;
  if (first?.type !== "solid") return null;
  const solid = first as Extract<Paint, { type: "solid" }>;
  const base = rgb(solid.color);
  if (!base || (solid.opacity ?? 1) < 0.99) return null;
  const fades: Gradient[] = [];
  for (const p of rest) {
    if (p.type !== "gradient") return null;
    const g = p as Gradient;
    if (g.kind !== "linear" || g.stops.length < 2) return null;
    fades.push(g);
  }
  return { base, fades };
}

/** A gradient's colour and alpha at `t` (0: its first stop's end, 1: its last). */
function at(g: Gradient, t: number): { c: Rgb; a: number } {
  const stops = [...g.stops].sort((a, b) => a.position - b.position);
  let lo = stops[0] as Gradient["stops"][number];
  let hi = stops.at(-1) as Gradient["stops"][number];
  for (let i = 0; i < stops.length - 1; i++) {
    const a = stops[i] as Gradient["stops"][number];
    const b = stops[i + 1] as Gradient["stops"][number];
    if (t >= a.position && t <= b.position) {
      lo = a;
      hi = b;
      break;
    }
  }
  const span = hi.position - lo.position;
  const k = span > 0 ? Math.min(1, Math.max(0, (t - lo.position) / span)) : 0;
  const cl = rgb(lo.color) ?? { r: 0, g: 0, b: 0 };
  const ch = rgb(hi.color) ?? cl;
  const a = ((lo.opacity ?? 1) * (1 - k) + (hi.opacity ?? 1) * k) * (g.opacity ?? 1);
  return {
    c: { r: cl.r + (ch.r - cl.r) * k, g: cl.g + (ch.g - cl.g) * k, b: cl.b + (ch.b - cl.b) * k },
    a,
  };
}

/** Per row (the fades run top to bottom, or bottom to top): the frame's colour, the fades alone. */
export function rowFills(fills: SlotFills, t: number): { frame: Rgb; fade: Rgb; alpha: number } {
  let frame = { ...fills.base };
  let fade = { r: 0, g: 0, b: 0 };
  let alpha = 0;
  for (const g of fills.fades) {
    const { c, a } = at(g, t);
    frame = {
      r: c.r * a + frame.r * (1 - a),
      g: c.g * a + frame.g * (1 - a),
      b: c.b * a + frame.b * (1 - a),
    };
    const out = a + alpha * (1 - a);
    if (out > 0)
      fade = {
        r: (c.r * a + fade.r * alpha * (1 - a)) / out,
        g: (c.g * a + fade.g * alpha * (1 - a)) / out,
        b: (c.b * a + fade.b * alpha * (1 - a)) / out,
      };
    alpha = out;
  }
  return { frame, fade, alpha };
}

/** How far a pixel may be from the frame's own colour and still be the frame (0–255, each). */
const TOLERANCE = 14;
/** Fewer of the pixels than this are the frame: the fills are not what the render shows. */
const LEAST_FRAME = 0.15;

/**
 * Takes the placeholder out of RGBA pixels, in place, the fades running from the top (`up`
 * false) or from the bottom. Returns the share of the pixels that were the frame.
 */
export function keyOut(
  data: Uint8ClampedArray,
  width: number,
  height: number,
  fills: SlotFills,
  up = false,
): number {
  let frame = 0;
  for (let y = 0; y < height; y++) {
    const t = height > 1 ? y / (height - 1) : 0;
    const row = rowFills(fills, up ? 1 - t : t);
    for (let x = 0; x < width; x++) {
      const i = (y * width + x) * 4;
      if (
        Math.abs((data[i] as number) - row.frame.r) <= TOLERANCE &&
        Math.abs((data[i + 1] as number) - row.frame.g) <= TOLERANCE &&
        Math.abs((data[i + 2] as number) - row.frame.b) <= TOLERANCE
      ) {
        data[i] = row.fade.r;
        data[i + 1] = row.fade.g;
        data[i + 2] = row.fade.b;
        data[i + 3] = Math.round(row.alpha * 255);
        frame++;
      }
    }
  }
  return frame / Math.max(1, width * height);
}

/** How many pixels wide the chat's copy is (a frame in the chat is at most 340 points). */
const WIDTH = 720;

const cache = new Map<string, Promise<string | null>>();

/**
 * The design of a slide without its picture, as an object URL, or null (its picture is in, it is
 * no Wecra slide, or its render does not show its fills). Cached by its render.
 */
export function designOverlay(
  renderUrl: string,
  html: string,
  fetcher: typeof fetch = fetch,
): Promise<string | null> {
  const fills = slotFills(html);
  if (!fills) return Promise.resolve(null);
  const known = cache.get(renderUrl);
  if (known) return known;
  const made = build(renderUrl, fills, fetcher).catch(() => null);
  cache.set(renderUrl, made);
  return made;
}

async function build(url: string, fills: SlotFills, fetcher: typeof fetch): Promise<string | null> {
  if (typeof OffscreenCanvas === "undefined" || typeof createImageBitmap === "undefined")
    return null;
  const res = await fetcher(url);
  if (!res.ok) return null;
  const blob = await res.blob();
  // The file's own numbers: the fills are written in the document's profile, as the pixels.
  const probe = await createImageBitmap(blob, { colorSpaceConversion: "none" });
  const width = Math.min(WIDTH, probe.width);
  const height = Math.round((probe.height * width) / probe.width);
  probe.close();
  const bitmap = await createImageBitmap(blob, {
    colorSpaceConversion: "none",
    resizeWidth: width,
    resizeHeight: height,
    resizeQuality: "high",
  });
  const canvas = new OffscreenCanvas(width, height);
  const ctx = canvas.getContext("2d");
  if (!ctx) return null;
  ctx.drawImage(bitmap, 0, 0);
  bitmap.close();
  const image = ctx.getImageData(0, 0, width, height);
  const original = new Uint8ClampedArray(image.data);
  let share = keyOut(image.data, width, height, fills);
  if (share < LEAST_FRAME) {
    image.data.set(original);
    share = keyOut(image.data, width, height, fills, true);
  }
  if (share < LEAST_FRAME) return null;
  ctx.putImageData(image, 0, 0);
  const out = await canvas.convertToBlob({ type: "image/png" });
  return URL.createObjectURL(out);
}
