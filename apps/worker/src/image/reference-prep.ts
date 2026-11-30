/**
 * The references a redrawn product picture (strategy A) gets from a clean product photo — a
 * cut-out ("dekupe") or a white studio shot (2026-11-30, the Harvest More post that worked in
 * Wecra; the composite looked "taped on"):
 *
 * - **Image 1, the product**: trimmed to the product, seated on plain white with a 60 px margin,
 *   enlarged 2× (lanczos) so the model sees the shape, proportions, colours and label layout
 *   large and clean;
 * - **Image 2, a label close-up**: the middle band of the product (where the main label text
 *   sits) enlarged 3×, so the model can read the layout and typography.
 *
 * Both long edges stay ≤ MAX_EDGE. Pixels only (sharp): no Vision, no model; works in the cloud.
 */
import sharp, { type Sharp } from "sharp";

export const SEAT_MARGIN = 60;
export const SEAT_SCALE = 2;
export const CLOSEUP_SCALE = 3;
const MAX_EDGE = 2048;
/** The band of the product the close-up shows (share of its width and height). */
const CLOSEUP_BAND = { left: 0.12, right: 0.88, top: 0.28, bottom: 0.72 };

export interface PreparedReference {
  bytes: Uint8Array;
  mimeType: "image/png";
  width: number;
  height: number;
}

/** The product's box on the photo: opaque pixels, or not-near-white ones on a white shot. */
async function productBox(
  bytes: Uint8Array,
): Promise<{ left: number; top: number; width: number; height: number; w: number; h: number }> {
  const { data, info } = await sharp(bytes, { animated: false })
    .rotate()
    .ensureAlpha()
    .raw()
    .toBuffer({ resolveWithObject: true });
  const w = info.width;
  const h = info.height;
  let minX = w;
  let minY = h;
  let maxX = -1;
  let maxY = -1;
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const i = (y * w + x) * 4;
      const a = data[i + 3] ?? 255;
      if (a < 24) continue;
      const lo = Math.min(data[i] ?? 0, data[i + 1] ?? 0, data[i + 2] ?? 0);
      if (a > 230 && lo >= 238) continue; // white backdrop
      if (x < minX) minX = x;
      if (x > maxX) maxX = x;
      if (y < minY) minY = y;
      if (y > maxY) maxY = y;
    }
  }
  if (maxX < minX || maxY < minY) return { left: 0, top: 0, width: w, height: h, w, h };
  return { left: minX, top: minY, width: maxX - minX + 1, height: maxY - minY + 1, w, h };
}

function fit(width: number, height: number, scale: number): { width: number; height: number } {
  const k = Math.min(scale, MAX_EDGE / Math.max(width, height));
  return { width: Math.max(1, Math.round(width * k)), height: Math.max(1, Math.round(height * k)) };
}

async function done(pipeline: Sharp): Promise<PreparedReference> {
  const { data, info } = await pipeline.png().toBuffer({ resolveWithObject: true });
  return {
    bytes: new Uint8Array(data.buffer, data.byteOffset, data.byteLength),
    mimeType: "image/png",
    width: info.width,
    height: info.height,
  };
}

/** Image 1: the product on white, a 60 px margin, enlarged 2× (long edge ≤ 2048). */
export async function seatOnWhite(bytes: Uint8Array): Promise<PreparedReference> {
  const box = await productBox(bytes);
  const crop = await sharp(bytes, { animated: false })
    .rotate()
    .extract({ left: box.left, top: box.top, width: box.width, height: box.height })
    .flatten({ background: "#ffffff" })
    .extend({
      top: SEAT_MARGIN,
      bottom: SEAT_MARGIN,
      left: SEAT_MARGIN,
      right: SEAT_MARGIN,
      background: "#ffffff",
    })
    .png()
    .toBuffer();
  const size = fit(box.width + 2 * SEAT_MARGIN, box.height + 2 * SEAT_MARGIN, SEAT_SCALE);
  return done(sharp(crop).resize(size.width, size.height, { kernel: "lanczos3" }));
}

/** Image 2: the middle band of the product (its main label text) enlarged 3×. */
export async function labelCloseUp(bytes: Uint8Array): Promise<PreparedReference> {
  const box = await productBox(bytes);
  const left = box.left + Math.round(box.width * CLOSEUP_BAND.left);
  const top = box.top + Math.round(box.height * CLOSEUP_BAND.top);
  const width = Math.max(1, Math.round(box.width * (CLOSEUP_BAND.right - CLOSEUP_BAND.left)));
  const height = Math.max(1, Math.round(box.height * (CLOSEUP_BAND.bottom - CLOSEUP_BAND.top)));
  const size = fit(width, height, CLOSEUP_SCALE);
  return done(
    sharp(bytes, { animated: false })
      .rotate()
      .extract({ left, top, width, height })
      .flatten({ background: "#ffffff" })
      .resize(size.width, size.height, { kernel: "lanczos3" }),
  );
}
