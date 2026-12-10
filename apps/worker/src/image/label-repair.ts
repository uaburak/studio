/**
 * Label repair (docs/URETIM-RESIM.md "Etiket onarımı"): a product picture whose ONLY fault is
 * its label is not drawn again from scratch. The product's region is edited with a mask instead
 * (`gemini-image.ts` `edit`: the base picture, a black-and-white mask, the product's reference
 * photos, the label text quoted), and the answer is laid back onto the original locally:
 *
 *   final = base × (1 − m) + edited × m
 *
 * with `m` the mask softened a few pixels at its edge. The model does not keep the outside of the
 * mask pixel for pixel (docs/NB3-API-NOTLARI.md §3: it spills ~30 px past the edge and re-encodes
 * everything), so only the masked region of its answer is used; every pixel outside the mask stays
 * the base's own.
 *
 * The mask is the product's silhouette (Apple Vision's cut-out, placed on its box) when it is
 * known, else the product box's rectangle, grown by a small margin (`REPAIR_PAD_SHARE` of the box).
 * White = the product (may change), black = the rest (stays).
 */
import sharp from "sharp";
import type { AttemptEvaluation, AttemptProblem } from "./attempts.ts";
import { languageRule, type ReferenceKind } from "./product-prompt.ts";
import type { NormBox } from "./zone.ts";

/** The mask grows past the product by this share of the box's longer side… */
export const REPAIR_PAD_SHARE = 0.02;
/** …and by at least this many pixels. */
export const REPAIR_PAD_MIN = 4;
/** The softened edge of the overlay: at most this many pixels (half the margin at most). */
export const REPAIR_FEATHER_MAX = 6;
/**
 * A silhouette that covers less than this share of the product's box is not trusted (Vision cut
 * out something else): the box's rectangle is used.
 */
export const SILHOUETTE_MIN_FILL = 0.25;
/** Reference photos sent with a repair (the same ones the generation got, the guide left out). */
export const MAX_REPAIR_REFERENCES = 3;

/**
 * `STUDIO_IMAGE_LABEL_REPAIR` (worker settings `imageLabelRepair`): on unless set to `0`. An unset
 * field (a settings object built by hand) counts as on.
 */
export function labelRepairEnabled(settings: { imageLabelRepair?: boolean | undefined }): boolean {
  return settings.imageLabelRepair !== false;
}

/**
 * Is a mask repair worth a call for this try? Only when every problem the check found is a label
 * one (a wrong shape, placement, colour or a ghost needs the whole picture again) and the check
 * could actually look (a blind repair could not be judged either).
 */
export function wantsLabelRepair(evaluation: AttemptEvaluation): boolean {
  return (
    !evaluation.passed &&
    evaluation.verifiable &&
    evaluation.problems.length > 0 &&
    evaluation.problems.every((p) => p.code === "label")
  );
}

interface PixelRect {
  left: number;
  top: number;
  width: number;
  height: number;
}

/** A normalized box in pixels of a `width` × `height` frame (rounded outward, clamped). */
export function pixelRect(box: NormBox, width: number, height: number): PixelRect {
  const clamp = (v: number, max: number) => Math.max(0, Math.min(max, v));
  const left = clamp(Math.floor(box.x * width), width);
  const top = clamp(Math.floor(box.y * height), height);
  const right = clamp(Math.ceil((box.x + box.width) * width), width);
  const bottom = clamp(Math.ceil((box.y + box.height) * height), height);
  return { left, top, width: Math.max(0, right - left), height: Math.max(0, bottom - top) };
}

/**
 * Binary dilation (0 / 255) by `radius` pixels, square neighbourhood: every pixel within
 * `radius` (horizontally and vertically) of a white one turns white. Two passes per axis.
 */
export function dilateMask(
  src: Uint8Array,
  width: number,
  height: number,
  radius: number,
): Uint8Array {
  if (radius <= 0) return src.slice();
  const rows = new Uint8Array(width * height);
  for (let y = 0; y < height; y++) {
    const row = y * width;
    let last = Number.NEGATIVE_INFINITY;
    for (let x = 0; x < width; x++) {
      if (src[row + x]) last = x;
      if (x - last <= radius) rows[row + x] = 255;
    }
    let next = Number.POSITIVE_INFINITY;
    for (let x = width - 1; x >= 0; x--) {
      if (src[row + x]) next = x;
      if (next - x <= radius) rows[row + x] = 255;
    }
  }
  const out = new Uint8Array(width * height);
  for (let x = 0; x < width; x++) {
    let last = Number.NEGATIVE_INFINITY;
    for (let y = 0; y < height; y++) {
      if (rows[y * width + x]) last = y;
      if (y - last <= radius) out[y * width + x] = 255;
    }
    let next = Number.POSITIVE_INFINITY;
    for (let y = height - 1; y >= 0; y--) {
      if (rows[y * width + x]) next = y;
      if (next - y <= radius) out[y * width + x] = 255;
    }
  }
  return out;
}

/** Box blur by `radius` pixels (horizontal, then vertical; the frame's edge repeats). */
function boxBlur(src: Uint8Array, width: number, height: number, radius: number): Uint8Array {
  if (radius <= 0) return src.slice();
  const span = 2 * radius + 1;
  const tmp = new Float32Array(width * height);
  for (let y = 0; y < height; y++) {
    const row = y * width;
    for (let x = 0; x < width; x++) {
      let sum = 0;
      for (let k = -radius; k <= radius; k++) {
        sum += src[row + Math.max(0, Math.min(width - 1, x + k))] ?? 0;
      }
      tmp[row + x] = sum / span;
    }
  }
  const out = new Uint8Array(width * height);
  for (let x = 0; x < width; x++) {
    for (let y = 0; y < height; y++) {
      let sum = 0;
      for (let k = -radius; k <= radius; k++) {
        sum += tmp[Math.max(0, Math.min(height - 1, y + k)) * width + x] ?? 0;
      }
      out[y * width + x] = Math.round(sum / span);
    }
  }
  return out;
}

/**
 * A 0 / 255 mask's weights for laying an edit over its picture (`image.edit` with `composite`):
 * 255 deep inside, falling to 0 at the mask's edge over `radius` px, 0 everywhere outside — the
 * edge softened inside the mask, so nothing outside it ever changes. A mask too thin to shrink
 * keeps its hard edge.
 */
export function featherInside(
  mask: Uint8Array,
  width: number,
  height: number,
  radius: number,
): Uint8Array {
  if (radius <= 0) return mask.map((v) => (v ? 255 : 0));
  const outside = new Uint8Array(width * height);
  for (let i = 0; i < outside.length; i++) outside[i] = mask[i] ? 0 : 255;
  // The mask shrunk by `radius` (the outside grown), then blurred by as much: 0 at the edge.
  const grown = dilateMask(outside, width, height, radius);
  const core = new Uint8Array(width * height);
  let any = false;
  for (let i = 0; i < core.length; i++) {
    if (!grown[i]) {
      core[i] = 255;
      any = true;
    }
  }
  if (!any) return mask.map((v) => (v ? 255 : 0));
  const soft = boxBlur(core, width, height, radius);
  for (let i = 0; i < soft.length; i++) if (!mask[i]) soft[i] = 0;
  return soft;
}

/** Vision's cut-out (RGBA, cropped to `box`) as a 0 / 255 silhouette on the whole frame. */
async function silhouetteOf(
  cutout: { bytes: Uint8Array; box: NormBox },
  width: number,
  height: number,
): Promise<Uint8Array | null> {
  const rect = pixelRect(cutout.box, width, height);
  if (rect.width < 2 || rect.height < 2) return null;
  const { data, info } = await sharp(cutout.bytes, { animated: false })
    .ensureAlpha()
    .extractChannel(3)
    .resize(rect.width, rect.height, { fit: "fill" })
    .raw()
    .toBuffer({ resolveWithObject: true });
  const out = new Uint8Array(width * height);
  for (let y = 0; y < rect.height; y++) {
    for (let x = 0; x < rect.width; x++) {
      if ((data[(y * rect.width + x) * info.channels] ?? 0) >= 128) {
        out[(rect.top + y) * width + rect.left + x] = 255;
      }
    }
  }
  return out;
}

export interface RepairMask {
  /** The mask sent to the model: black PNG, white on the product, the base picture's size. */
  png: Uint8Array;
  width: number;
  height: number;
  /** The mask's pixels (0 / 255), one per pixel. */
  mask: Uint8Array;
  /**
   * The overlay's weights (0…255, one per pixel): 255 on the product, a soft edge inside the mask,
   * 0 everywhere outside it.
   */
  alpha: Uint8Array;
  /** `silhouette`: Vision's cut-out of the product; `box`: the product box's rectangle. */
  source: "silhouette" | "box";
  /** How far the mask reaches past the product (pixels), and the soft edge's width. */
  padPx: number;
  featherPx: number;
}

/**
 * The repair mask of a `width` × `height` picture: the product's silhouette (Vision's cut-out
 * placed on its own box, kept within the product's box plus the margin), else the product box's
 * rectangle, grown by the margin; and the softened weights of the overlay.
 */
export async function buildRepairMask(input: {
  width: number;
  height: number;
  /** The product's box (normalized, top-left origin). */
  box: NormBox;
  /** Vision's cut-out (RGBA, cropped to its own `box`), when known. */
  cutout?: { bytes: Uint8Array; box: NormBox } | null;
}): Promise<RepairMask> {
  const { width, height } = input;
  if (width < 1 || height < 1) throw new Error("repair mask: empty picture");
  const rect = pixelRect(input.box, width, height);
  if (rect.width < 1 || rect.height < 1) throw new Error("repair mask: empty product box");
  const padPx = Math.max(
    REPAIR_PAD_MIN,
    Math.round(REPAIR_PAD_SHARE * Math.max(rect.width, rect.height)),
  );
  const featherPx = Math.max(1, Math.min(REPAIR_FEATHER_MAX, Math.floor(padPx / 2)));

  // The silhouette, kept within the product's box plus the margin (Vision's cut-out may also hold
  // the crate or stone under it when the product's own box came from the model).
  let base: Uint8Array | null = null;
  let source: RepairMask["source"] = "box";
  if (input.cutout) {
    const shape = await silhouetteOf(input.cutout, width, height).catch(() => null);
    if (shape) {
      const x0 = Math.max(0, rect.left - padPx);
      const x1 = Math.min(width, rect.left + rect.width + padPx);
      const y0 = Math.max(0, rect.top - padPx);
      const y1 = Math.min(height, rect.top + rect.height + padPx);
      let inBox = 0;
      for (let y = 0; y < height; y++) {
        for (let x = 0; x < width; x++) {
          const i = y * width + x;
          if (!shape[i]) continue;
          if (x < x0 || x >= x1 || y < y0 || y >= y1) {
            shape[i] = 0;
            continue;
          }
          if (
            x >= rect.left &&
            x < rect.left + rect.width &&
            y >= rect.top &&
            y < rect.top + rect.height
          ) {
            inBox++;
          }
        }
      }
      if (inBox >= SILHOUETTE_MIN_FILL * rect.width * rect.height) {
        base = shape;
        source = "silhouette";
      }
    }
  }
  if (!base) {
    base = new Uint8Array(width * height);
    for (let y = rect.top; y < rect.top + rect.height; y++) {
      base.fill(255, y * width + rect.left, y * width + rect.left + rect.width);
    }
  }

  const mask = dilateMask(base, width, height, padPx);
  // The soft edge lies inside the mask: the product itself is fully the edited picture, the
  // weights fall to 0 exactly at the mask's edge (a box blur reaches `featherPx` pixels).
  const inner = dilateMask(base, width, height, padPx - featherPx);
  const alpha = boxBlur(inner, width, height, featherPx);
  for (let i = 0; i < alpha.length; i++) if (!mask[i]) alpha[i] = 0;

  const png = await sharp(Buffer.from(mask.buffer, mask.byteOffset, mask.byteLength), {
    raw: { width, height, channels: 1 },
  })
    .toColourspace("srgb")
    .png()
    .toBuffer();
  return {
    png: new Uint8Array(png.buffer, png.byteOffset, png.byteLength),
    width,
    height,
    mask,
    alpha,
    source,
    padPx,
    featherPx,
  };
}

/**
 * The repaired picture: the base, with the edited picture laid over it through `alpha` (the
 * mask's soft weights). The edited picture is brought to the base's size first. Every pixel where
 * `alpha` is 0 is the base's own; the result keeps the base's format (JPEG → JPEG, PNG → PNG,
 * WebP → WebP).
 */
export async function blendRepair(input: {
  base: Uint8Array;
  baseMimeType: string;
  edited: Uint8Array;
  alpha: Uint8Array;
  width: number;
  height: number;
}): Promise<{ bytes: Uint8Array; mimeType: string }> {
  const { width, height, alpha } = input;
  const base = await sharp(input.base, { animated: false })
    .toColourspace("srgb")
    .raw()
    .toBuffer({ resolveWithObject: true });
  if (base.info.width !== width || base.info.height !== height) {
    throw new Error(
      `repair: the base is ${base.info.width}×${base.info.height}, the mask ${width}×${height}`,
    );
  }
  if (alpha.length !== width * height) throw new Error("repair: the weights do not fit the base");
  const channels = base.info.channels;
  const editedMeta = await sharp(input.edited, { animated: false }).metadata();
  let edited = sharp(input.edited, { animated: false });
  if (editedMeta.width !== width || editedMeta.height !== height) {
    edited = edited.resize(width, height, { fit: "fill" });
  }
  edited = edited.toColourspace("srgb");
  edited = channels === 4 ? edited.ensureAlpha() : edited.removeAlpha();
  const over = await edited.raw().toBuffer({ resolveWithObject: true });
  if (over.info.channels !== channels) {
    throw new Error(`repair: ${over.info.channels} channels against the base's ${channels}`);
  }
  const out = Buffer.from(base.data);
  for (let i = 0; i < width * height; i++) {
    const a = alpha[i] ?? 0;
    if (a === 0) continue;
    for (let c = 0; c < channels; c++) {
      const j = i * channels + c;
      const b = base.data[j] ?? 0;
      const e = over.data[j] ?? 0;
      out[j] = a === 255 ? e : Math.round(b + ((e - b) * a) / 255);
    }
  }
  const raw = sharp(out, { raw: { width, height, channels } });
  const bare = input.baseMimeType.split(";")[0]?.trim().toLowerCase() ?? "";
  const encoded =
    bare === "image/jpeg"
      ? {
          buffer: await raw.jpeg({ quality: 95, chromaSubsampling: "4:4:4" }).toBuffer(),
          mime: bare,
        }
      : bare === "image/webp"
        ? { buffer: await raw.webp({ quality: 95 }).toBuffer(), mime: bare }
        : { buffer: await raw.png().toBuffer(), mime: "image/png" };
  return {
    bytes: new Uint8Array(
      encoded.buffer.buffer,
      encoded.buffer.byteOffset,
      encoded.buffer.byteLength,
    ),
    mimeType: encoded.mime,
  };
}

const REFERENCE_WORDS: Record<ReferenceKind, string> = {
  product: "the product",
  closeup: "a close-up of its label",
  photo: "another photo of the same product",
  guide: "a layout guide",
};

/**
 * The repair's prompt (English, like the generation's): redraw the label on the masked product
 * exactly like the reference, the main lines quoted letter for letter, the check's findings named,
 * nothing else changing.
 */
export function buildLabelRepairPrompt(input: {
  /** The label's MAIN lines (`mainLines`), verbatim. */
  lines: readonly string[];
  /** What the check found (label problems; Turkish notes with the expected and the read text). */
  problems: readonly AttemptProblem[];
  /** What each reference photo after the mask is, in order. */
  references: readonly ReferenceKind[];
}): string {
  const lines = [...new Set(input.lines.map((l) => l.trim()).filter(Boolean))].slice(0, 16);
  const q = (l: string) => `"${l.replace(/"/g, "'")}"`;
  const refs = input.references.filter((k) => k !== "guide");
  const found = [...new Set(input.problems.map((p) => p.note.trim()).filter(Boolean))].slice(0, 6);
  return [
    "EDIT ONLY THE MASKED AREA: this is a label fix, not a new picture.",
    "The first picture is the photo to edit. The second picture is its mask: WHITE is the product, the only area you may change; BLACK is everything else and must stay exactly as it is.",
    refs.length > 0
      ? `The pictures after the mask are photos of the real product (${refs.map((k, i) => `${i + 1}: ${REFERENCE_WORDS[k]}`).join("; ")}). They show exactly how its label looks.`
      : "",
    "The label printed on the product came out wrong. Redraw the label on the product so it is exactly the real product's label from the reference photos: the same layout, lettering, colours, logo and text, following the product's surface, curvature, light and shading in this photo.",
    lines.length > 0
      ? [
          "LABEL TEXT — it must read exactly like this, letter for letter, every quoted line as written (same spelling, Turkish characters, numbers, %, symbols, order):",
          ...lines.map((l) => `- ${q(l)}`),
          languageRule(lines),
        ].join("\n")
      : "Copy every label line letter for letter from the reference photos; never invent a word or a number.",
    found.length > 0
      ? [
          "The quality check found these label errors (notes in Turkish: the expected text, then what the picture shows):",
          ...found.map((f) => `- ${f}`),
        ].join("\n")
      : "",
    "Keep everything else unchanged: the product's shape, size, position, angle, cap, colours and material; the light, shadows and reflections; the whole scene around it. Do not move, resize, rotate or duplicate the product. Do not add any text, logo, sticker or object. Small print may stay small and soft, but never invent other words.",
  ]
    .filter(Boolean)
    .join("\n\n");
}
