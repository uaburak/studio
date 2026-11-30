/**
 * How a product picture is made (docs/URETIM-RESIM.md "Ürün postu hattı"): always a full redraw
 * ("A"): the model re-photographs the product inside the scene from the references — a clean
 * photo (cut-out / white studio) is seated on white and enlarged 2×, plus a 3× close-up of its
 * label (`reference-prep.ts`) — and the main label text is checked and tried again with a
 * corrective prompt. Cut-and-paste ("B", `label-pipeline.ts`) is not used for product pictures
 * any more (2026-11-30, Burak): it stays in the code base only for its unit-tested parts (cut-out,
 * composite), no job reaches it.
 *
 * Product photos are measured from their pixels on every job (cut-out / white studio /
 * environment); the record's `photoKind` is used only when no photo measures clean.
 */
import type { ProductImageStrategy, ProductPhotoKind } from "@studio/contract";
import sharp from "sharp";

export interface PhotoKindReading {
  kind: Exclude<ProductPhotoKind, "ai" | "unknown">;
  /** Share of the border that is transparent (0…1). */
  transparentBorder: number;
  /** Share of the border that is plain near-white (0…1). */
  whiteBorder: number;
  /** Share of the opaque border close to its own median colour (a plain backdrop, 0…1). */
  plainBorder: number;
}

/** A border this transparent is a cut-out. */
const CUTOUT_BORDER = 0.5;
/**
 * A border this near-white (and opaque) is a white studio shot. Lenient on purpose (2026-11-30):
 * a "dekupe" JPEG on white is often cropped tight, the product touching an edge or two.
 */
const WHITE_BORDER = 0.6;
/** Near-white: every channel at least this, and grey (channels within WHITE_SPREAD). */
const WHITE_MIN = 225;
const WHITE_SPREAD = 26;
/** A plain light backdrop (light grey / cream seamless): this share near the median colour… */
const PLAIN_BORDER = 0.75;
const PLAIN_DISTANCE = 24;
/** …and the median at least this bright. */
const PLAIN_MIN_BRIGHTNESS = 200;

/**
 * Classify a product photo from its pixels: a mostly transparent border → `cutout`; a mostly
 * near-white opaque border, or a plain light backdrop (one colour all round, bright) →
 * `white_studio`; anything else → `environment`. The border is the outer 4 % ring of the picture
 * (scaled to ≤ 256 px first). Measured on every job (the product record may not say).
 */
export async function classifyProductPhoto(bytes: Uint8Array): Promise<PhotoKindReading> {
  const { data, info } = await sharp(bytes, { animated: false })
    .rotate()
    .resize(256, 256, { fit: "inside", withoutEnlargement: true })
    .ensureAlpha()
    .raw()
    .toBuffer({ resolveWithObject: true });
  const w = info.width;
  const h = info.height;
  const ring = Math.max(1, Math.round(Math.min(w, h) * 0.04));
  let total = 0;
  let transparent = 0;
  let white = 0;
  const opaque: [number, number, number][] = [];
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      if (x >= ring && x < w - ring && y >= ring && y < h - ring) continue;
      const i = (y * w + x) * 4;
      const r = data[i] ?? 0;
      const g = data[i + 1] ?? 0;
      const b = data[i + 2] ?? 0;
      const a = data[i + 3] ?? 255;
      total++;
      if (a < 24) {
        transparent++;
        continue;
      }
      if (a > 230) opaque.push([r, g, b]);
      const lo = Math.min(r, g, b);
      const hi = Math.max(r, g, b);
      if (a > 230 && lo >= WHITE_MIN && hi - lo <= WHITE_SPREAD) white++;
    }
  }
  const median = (k: 0 | 1 | 2) => {
    const v = opaque.map((p) => p[k]).sort((a, b) => a - b);
    return v[Math.floor(v.length / 2)] ?? 0;
  };
  const m: [number, number, number] = [median(0), median(1), median(2)];
  const near = opaque.filter(
    (p) => Math.hypot(p[0] - m[0], p[1] - m[1], p[2] - m[2]) <= PLAIN_DISTANCE,
  ).length;
  const transparentBorder = total ? transparent / total : 0;
  const whiteBorder = total ? white / total : 0;
  const plainBorder = opaque.length ? near / opaque.length : 0;
  const bright = (m[0] + m[1] + m[2]) / 3 >= PLAIN_MIN_BRIGHTNESS;
  const kind =
    transparentBorder >= CUTOUT_BORDER
      ? "cutout"
      : whiteBorder >= WHITE_BORDER || (bright && plainBorder >= PLAIN_BORDER)
        ? "white_studio"
        : "environment";
  const round = (v: number) => Math.round(v * 1000) / 1000;
  return {
    kind,
    transparentBorder: round(transparentBorder),
    whiteBorder: round(whiteBorder),
    plainBorder: round(plainBorder),
  };
}

export interface StrategyChoice {
  strategy: ProductImageStrategy;
  /** The photo kind the choice was made from (`unknown` when none was needed). */
  photoKind: ProductPhotoKind;
  /** Turkish, for the job log and the attempt report. */
  reason: string;
}

const KIND_TR: Record<ProductPhotoKind, string> = {
  cutout: "dekupe (arka plansız)",
  white_studio: "beyaz stüdyo",
  environment: "gerçek ortamda",
  ai: "yapay zekâ üretimi",
  unknown: "türü bilinmeyen",
};

/**
 * The strategy for one product picture: always A — the model re-photographs the product inside
 * the scene (2026-11-30, Burak: cut-and-paste is dropped altogether, not even as a fallback; a
 * pasted product looks "taped on": light, colour temperature, perspective, depth, grain,
 * reflections and contact shadow do not match). A request's `strategy: "composite"` or
 * `preserveProductLabel` is ignored. The photo kind is still measured: a clean photo (cut-out /
 * white studio) becomes the best reference (seated on white 2× + a label close-up 3×).
 */
export function chooseProductStrategy(input: {
  upgrade: boolean;
  productPhotoKind: ProductPhotoKind | undefined;
  measured: PhotoKindReading | null;
}): StrategyChoice {
  const measuredClean =
    input.measured?.kind === "cutout" || input.measured?.kind === "white_studio";
  const kind: ProductPhotoKind = measuredClean
    ? (input.measured?.kind ?? "unknown")
    : input.productPhotoKind && input.productPhotoKind !== "unknown"
      ? input.productPhotoKind
      : (input.measured?.kind ?? "unknown");
  if (input.upgrade) {
    return {
      strategy: "full",
      photoKind: kind,
      reason: "Ürün fotoğrafı iyileştirmesi: ürün beyaz zeminde yeniden çekilir.",
    };
  }
  return {
    strategy: "full",
    photoKind: kind,
    reason: `Ürün fotoğrafı ${KIND_TR[kind]}: ürün sahnenin içinde yeniden fotoğraflanıyor (ışık, perspektif, gölge sahneyle bir)${
      measuredClean ? "; referans beyaza oturtulup 2× büyütüldü, etiket yakın planı eklendi" : ""
    }; ana yazılar kontrol edilip gerekirse düzeltici tarifle yeniden üretiliyor.`,
  };
}
