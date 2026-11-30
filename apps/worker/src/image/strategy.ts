/**
 * Which way a product picture is made (docs/URETIM-RESIM.md "Ürün postu hattı"):
 *
 * - **B — `composite`**: the image model draws only the scene (an empty resting place, no text);
 *   the product's OWN photo is cut out and composited pixel for pixel (`label-pipeline.ts`). The
 *   label, shape, proportions and colours cannot change, because they are never redrawn. Gemini's
 *   image models take reference pictures but no mask (checked on ai.google.dev, 2026-11-30), so
 *   "keep these pixels" can only be guaranteed by compositing them ourselves. The default for a
 *   cut-out (transparent background) and a plain white studio photo: those cut out cleanly.
 * - **A — `full`**: the model redraws the product from the references with the exact
 *   description, and the result is checked and tried again when it changed. For a photo in a real
 *   setting (no clean cut-out: the setting's light and shadows are part of the product's look) and
 *   for an AI-made photo (the product is already "drawn"; the owner wants it in a new scene).
 *
 * The product's `photoKind` (owner or label read) wins; else the cover is classified here from
 * its pixels (no model: transparency and a white border are measured).
 */
import type {
  ImageGeneratePayload,
  ProductImageStrategy,
  ProductPhotoKind,
} from "@studio/contract";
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
 * The strategy for one product picture. Order: a photo upgrade is always redrawn (the point is a
 * better photo); `preserveProductLabel` and an explicit `strategy` are obeyed; else the product's
 * own `photoKind`, else the measured kind of the first reference: cut-out / white studio → B
 * (composite), real setting / AI-made → A (full).
 */
export function chooseProductStrategy(input: {
  requested: ImageGeneratePayload["strategy"];
  preserveProductLabel: boolean;
  upgrade: boolean;
  productPhotoKind: ProductPhotoKind | undefined;
  measured: PhotoKindReading | null;
}): StrategyChoice {
  if (input.upgrade) {
    return {
      strategy: "full",
      photoKind: input.productPhotoKind ?? "unknown",
      reason: "Ürün fotoğrafı iyileştirmesi: ürün beyaz zeminde yeniden çekilir (A).",
    };
  }
  if (input.preserveProductLabel || input.requested === "composite") {
    return {
      strategy: "composite",
      photoKind: input.productPhotoKind ?? input.measured?.kind ?? "unknown",
      reason: "İstek üzerine gerçek ürün fotoğrafı sahneye yapıştırılıyor (B).",
    };
  }
  if (input.requested === "full") {
    return {
      strategy: "full",
      photoKind: input.productPhotoKind ?? input.measured?.kind ?? "unknown",
      reason: "İstek üzerine ürün referanslardan yeniden çiziliyor ve kontrol ediliyor (A).",
    };
  }
  // A photo measured clean (cut-out / white studio) wins over the record: its own pixels can be
  // pasted, so the label cannot change (the record may describe another photo, or be missing).
  const measuredClean =
    input.measured?.kind === "cutout" || input.measured?.kind === "white_studio";
  const known =
    !measuredClean && input.productPhotoKind && input.productPhotoKind !== "unknown"
      ? input.productPhotoKind
      : undefined;
  const kind: ProductPhotoKind = known ?? input.measured?.kind ?? "unknown";
  const from = known ? "ürün kaydına göre" : input.measured ? "fotoğraftan ölçüldü" : "bilinmiyor";
  if (kind === "cutout" || kind === "white_studio") {
    return {
      strategy: "composite",
      photoKind: kind,
      reason: `Ürün fotoğrafı ${KIND_TR[kind]} (${from}): sahne üretilip ürünün kendi pikselleri yapıştırılıyor (B); etiket yazısı bozulamaz.`,
    };
  }
  return {
    strategy: "full",
    photoKind: kind,
    reason: `Ürün fotoğrafı ${KIND_TR[kind]} (${from}): ürün referanslardan yeniden çiziliyor, etiket ve şekil kontrol edilip gerekirse yeniden üretiliyor (A).`,
  };
}
