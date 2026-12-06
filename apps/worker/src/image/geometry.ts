/**
 * Deterministic checks of the product's shape in a redrawn picture (strategy A,
 * docs/URETIM-RESIM.md "Ürün postu hattı"): the product's box ratio and main colours against its
 * reference cut-out, a product cut at the frame's edge, and a second product-sized object (a
 * "ghost" copy). Measured with Apple Vision's foreground mask on this Mac; without the helper the
 * checks are skipped (the vision model's report still covers shape and colour).
 *
 * The thresholds are lenient on purpose: a product photographed at a slight angle reads a little
 * wider or narrower, a warm light shifts colours. Only clear changes count.
 */
import sharp from "sharp";

export interface DominantColor {
  hex: string;
  /** Share of the measured pixels (0…1). */
  share: number;
}

export interface ProductMeasure {
  /** Width / height of the product's opaque box. */
  aspect: number;
  colors: DominantColor[];
}

export interface GeometryFinding {
  code: "shape" | "color" | "cropped" | "ghost";
  /** Turkish, for the owner and the attempt report. */
  note: string;
  /** English, for the corrective prompt. */
  fix: string;
}

/** Ratios this far apart (relative) mean the shape changed. */
export const ASPECT_TOLERANCE = 0.2;
/** RGB distance between the main colours that means the colour changed. */
export const COLOR_TOLERANCE = 70;
/** A box this close to the frame edge (normalized) is cut off. */
export const EDGE_MARGIN = 0.004;
/** A second foreground object at least this big next to the largest is a second product. */
export const GHOST_SHARE = 0.55;

function hex(r: number, g: number, b: number): string {
  const h = (v: number) =>
    Math.max(0, Math.min(255, Math.round(v)))
      .toString(16)
      .padStart(2, "0");
  return `#${h(r)}${h(g)}${h(b)}`.toUpperCase();
}

export function hexToRgb(value: string): [number, number, number] | null {
  const m = /^#?([0-9a-f]{6})$/i.exec(value.trim());
  if (!m?.[1]) return null;
  const n = Number.parseInt(m[1], 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}

export function colorDistance(a: string, b: string): number {
  const x = hexToRgb(a);
  const y = hexToRgb(b);
  if (!x || !y) return 0;
  return Math.hypot(x[0] - y[0], x[1] - y[1], x[2] - y[2]);
}

function luma(c: readonly [number, number, number]): number {
  return 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2];
}

/** The scene's light may make the product this much darker or brighter (luminance ratio). */
export const LIGHT_SCALE_MAX = 4;

/**
 * The colour distance with the scene's light taken out: the generated colour is brought to the
 * reference colour's luminance (at most ×LIGHT_SCALE_MAX either way) before measuring. A white
 * bottle in a deliberately dark scene reads #697687 / #4E5B64 (2026-12-06, Algrow NT, three tries
 * failed on #EAF0F4): brightened it is ~22–27 from white, the same colour in less light. A real
 * change of hue survives the scaling: an orange #6A3A05 brightened is still orange (~360 from
 * white), a blue bottle stays blue, a yellow one yellow.
 */
export function lightNormalizedDistance(reference: string, generated: string): number {
  const r = hexToRgb(reference);
  const g = hexToRgb(generated);
  if (!r || !g) return 0;
  const lr = luma(r);
  const lg = luma(g);
  if (lg < 1) return lr < 1 ? 0 : colorDistance(reference, generated);
  const k = Math.max(1 / LIGHT_SCALE_MAX, Math.min(LIGHT_SCALE_MAX, lr / lg));
  const s = g.map((v) => Math.min(255, v * k));
  return Math.hypot(r[0] - (s[0] ?? 0), r[1] - (s[1] ?? 0), r[2] - (s[2] ?? 0));
}

/** Is `generated` the reference colour `reference` (as is, or in the scene's light)? */
export function colorsMatch(reference: string, generated: string): boolean {
  return (
    colorDistance(reference, generated) <= COLOR_TOLERANCE ||
    lightNormalizedDistance(reference, generated) <= COLOR_TOLERANCE
  );
}

/**
 * The main colours of RGBA pixels (opaque ones only): 32-level bins per channel, each bin's mean
 * colour, the `count` biggest bins with their share.
 */
export function dominantColors(
  data: Uint8Array | Buffer,
  count = 3,
  alphaMin = 128,
): DominantColor[] {
  const bins = new Map<number, { n: number; r: number; g: number; b: number }>();
  let total = 0;
  for (let i = 0; i + 3 < data.length; i += 4) {
    if ((data[i + 3] ?? 0) < alphaMin) continue;
    const r = data[i] ?? 0;
    const g = data[i + 1] ?? 0;
    const b = data[i + 2] ?? 0;
    const key = ((r >> 5) << 6) | ((g >> 5) << 3) | (b >> 5);
    const bin = bins.get(key) ?? { n: 0, r: 0, g: 0, b: 0 };
    bin.n++;
    bin.r += r;
    bin.g += g;
    bin.b += b;
    bins.set(key, bin);
    total++;
  }
  if (total === 0) return [];
  return [...bins.values()]
    .sort((p, q) => q.n - p.n)
    .slice(0, count)
    .map((bin) => ({
      hex: hex(bin.r / bin.n, bin.g / bin.n, bin.b / bin.n),
      share: Math.round((bin.n / total) * 1000) / 1000,
    }));
}

/** The opaque box ratio and the main colours of a cut-out (PNG with alpha). */
export async function measureCutout(png: Uint8Array): Promise<ProductMeasure | null> {
  const { data, info } = await sharp(png, { animated: false })
    .resize(256, 256, { fit: "inside", withoutEnlargement: true })
    .ensureAlpha()
    .raw()
    .toBuffer({ resolveWithObject: true });
  let minX = info.width;
  let minY = info.height;
  let maxX = -1;
  let maxY = -1;
  for (let y = 0; y < info.height; y++) {
    for (let x = 0; x < info.width; x++) {
      if ((data[(y * info.width + x) * 4 + 3] ?? 0) < 128) continue;
      if (x < minX) minX = x;
      if (x > maxX) maxX = x;
      if (y < minY) minY = y;
      if (y > maxY) maxY = y;
    }
  }
  if (maxX < minX || maxY < minY) return null;
  return {
    aspect: (maxX - minX + 1) / (maxY - minY + 1),
    colors: dominantColors(data),
  };
}

/** What the foreground mask found on the generated picture. */
export interface GeneratedMeasure {
  /** The product's box on the picture, normalized (top-left origin). */
  box: { x: number; y: number; width: number; height: number };
  /** Picture size in px (the box ratio needs it). */
  frameWidth: number;
  frameHeight: number;
  /** Foreground objects by area (normalized), largest first. */
  instanceAreas: number[];
  /** The cut-out of what the mask found (its colours), null when not kept. */
  measure: ProductMeasure | null;
}

/** The main colour of a measure (the biggest bin), else null. */
function mainColor(m: ProductMeasure | null): string | null {
  return m?.colors[0]?.hex ?? null;
}

/**
 * Compare the product on the generated picture with its reference. Returns the clear changes:
 * box ratio beyond ASPECT_TOLERANCE, a main colour that matches none of the reference's main
 * colours within COLOR_TOLERANCE, a box touching the frame edge, a second big foreground object.
 */
export function compareGeometry(
  reference: ProductMeasure | null,
  generated: GeneratedMeasure,
  options: {
    /**
     * The box may include the ground the product stands on (a zone's layout lets it run down to
     * the bottom edge): touching the bottom edge is not a cut.
     */
    bottomEdgeIsGround?: boolean;
  } = {},
): GeometryFinding[] {
  const out: GeometryFinding[] = [];
  const { box } = generated;
  const touches = [
    box.x <= EDGE_MARGIN ? "sol" : "",
    box.y <= EDGE_MARGIN ? "üst" : "",
    box.x + box.width >= 1 - EDGE_MARGIN ? "sağ" : "",
    !options.bottomEdgeIsGround && box.y + box.height >= 1 - EDGE_MARGIN ? "alt" : "",
  ].filter(Boolean);
  if (touches.length > 0) {
    out.push({
      code: "cropped",
      note: `ürün kadrajın ${touches.join(", ")} kenarından kesilmiş`,
      fix: "The whole product must be inside the frame with some space around it: do not crop any part of it at the edges.",
    });
  }
  const sizes = [...generated.instanceAreas].sort((a, b) => b - a);
  if (sizes.length >= 2 && (sizes[1] ?? 0) >= (sizes[0] ?? 0) * GHOST_SHARE) {
    out.push({
      code: "ghost",
      note: "görselde ürün boyutunda ikinci bir nesne var (ürünün kopyası ya da hayaleti olabilir)",
      fix: "Show exactly ONE product. No second copy, reflection-copy, ghost or duplicate of the product anywhere.",
    });
  }
  if (reference) {
    const genAspect =
      (box.width * generated.frameWidth) / Math.max(1, box.height * generated.frameHeight);
    // Only when the product is not cut (a cut product's box is smaller than the product).
    if (!out.some((f) => f.code === "cropped") && reference.aspect > 0 && genAspect > 0) {
      const diff = Math.abs(genAspect - reference.aspect) / reference.aspect;
      if (diff > ASPECT_TOLERANCE) {
        const wider = genAspect > reference.aspect;
        out.push({
          code: "shape",
          note: `ürünün oranı değişmiş (genişlik/yükseklik ${genAspect.toFixed(2)}, referansta ${reference.aspect.toFixed(2)}; ürün ${wider ? "basık/geniş" : "uzun/dar"} görünüyor)`,
          fix: `The product's proportions changed: it must be exactly as tall and wide as in the reference (width / height ≈ ${reference.aspect.toFixed(2)}). Do not stretch, squash or reshape the container.`,
        });
      }
    }
    out.push(...colorFindings(reference, generated.measure));
  }
  return out;
}

/**
 * The main colour of the generated product against the reference's main colours: a fault only
 * when it matches none of them, neither as is nor in the scene's light (`colorsMatch`).
 */
export function colorFindings(
  reference: ProductMeasure | null,
  measure: ProductMeasure | null,
): GeometryFinding[] {
  const main = mainColor(measure);
  if (!reference || !main || reference.colors.length === 0) return [];
  if (reference.colors.some((c) => colorsMatch(c.hex, main))) return [];
  const refMain = reference.colors[0]?.hex ?? "";
  return [
    {
      code: "color",
      note: `ürünün ana rengi değişmiş (görselde ${main}, referansta ${refMain})`,
      fix: `The product's colours changed: its main colour must stay ${refMain} as in the reference (only the scene light may differ).`,
    },
  ];
}

/**
 * The part of a cut-out (cropped to `outer`, normalized in the frame) that lies inside `inner`
 * (the product's own box), normalized in the cut-out; null when they do not overlap.
 */
export function regionWithin(
  outer: { x: number; y: number; width: number; height: number },
  inner: { x: number; y: number; width: number; height: number },
): { x: number; y: number; width: number; height: number } | null {
  if (outer.width <= 0 || outer.height <= 0) return null;
  const x0 = Math.max(outer.x, inner.x);
  const y0 = Math.max(outer.y, inner.y);
  const x1 = Math.min(outer.x + outer.width, inner.x + inner.width);
  const y1 = Math.min(outer.y + outer.height, inner.y + inner.height);
  if (x1 - x0 <= 0.005 || y1 - y0 <= 0.005) return null;
  return {
    x: (x0 - outer.x) / outer.width,
    y: (y0 - outer.y) / outer.height,
    width: (x1 - x0) / outer.width,
    height: (y1 - y0) / outer.height,
  };
}

/**
 * The main colours of a cut-out within `region` (normalized in the cut-out): Vision's mask also
 * covers the soil, stone or crate under the product, whose brown can become the "main colour";
 * the product's own box (zone.ts) keeps only the product.
 */
export async function measureCutoutRegion(
  png: Uint8Array,
  region: { x: number; y: number; width: number; height: number },
): Promise<ProductMeasure | null> {
  const meta = await sharp(png, { animated: false }).metadata();
  const W = meta.width ?? 0;
  const H = meta.height ?? 0;
  if (!W || !H) return null;
  const left = Math.max(0, Math.min(W - 1, Math.round(region.x * W)));
  const top = Math.max(0, Math.min(H - 1, Math.round(region.y * H)));
  const width = Math.max(1, Math.min(W - left, Math.round(region.width * W)));
  const height = Math.max(1, Math.min(H - top, Math.round(region.height * H)));
  const cropped = await sharp(png, { animated: false })
    .extract({ left, top, width, height })
    .png()
    .toBuffer();
  return measureCutout(new Uint8Array(cropped.buffer, cropped.byteOffset, cropped.byteLength));
}
