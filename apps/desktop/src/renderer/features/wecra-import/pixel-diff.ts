// "Wecra dosyasından aktar" (W4): how far an imported version's render is from the image the
// post had approved — both drawn at the slide's own size (the render is 2x: downscaled), compared
// pixel by pixel. Reported per post; with `maxDiffPercent` it also decides the approval.

export interface PixelDiff {
  /** Mean absolute difference of the R, G, B channels, percent of 255. */
  meanPercent: number;
  /** Pixels whose largest channel difference is over `threshold`, percent of all. */
  changedPercent: number;
}

/** Decodes a picture and draws it at `width` × `height` (RGBA). */
export type DecodeImage = (
  bytes: Uint8Array,
  width: number,
  height: number,
) => Promise<Uint8ClampedArray>;

const round = (n: number) => Math.round(n * 100) / 100;

/** Two RGBA images of the same size compared (alpha over white: a transparent pixel is white). */
export function compareRgba(
  a: ArrayLike<number>,
  b: ArrayLike<number>,
  threshold = 0.1,
): PixelDiff {
  const pixels = Math.min(a.length, b.length) / 4;
  if (!pixels) return { meanPercent: 0, changedPercent: 0 };
  const limit = threshold * 255;
  let sum = 0;
  let changed = 0;
  const over = (v: number, alpha: number) => v * alpha + 255 * (1 - alpha);
  for (let i = 0; i < pixels * 4; i += 4) {
    const aa = (a[i + 3] ?? 255) / 255;
    const ba = (b[i + 3] ?? 255) / 255;
    let most = 0;
    for (let c = 0; c < 3; c++) {
      const d = Math.abs(over(a[i + c] ?? 0, aa) - over(b[i + c] ?? 0, ba));
      sum += d;
      if (d > most) most = d;
    }
    if (most > limit) changed++;
  }
  return {
    meanPercent: round((sum / (pixels * 3) / 255) * 100),
    changedPercent: round((changed / pixels) * 100),
  };
}

/** Every slide's difference and their mean (slides without an old image are left out of it). */
export function combineDiffs(slides: readonly (PixelDiff | null)[]): PixelDiff {
  const known = slides.filter((s): s is PixelDiff => s !== null);
  if (!known.length) return { meanPercent: 0, changedPercent: 0 };
  return {
    meanPercent: round(known.reduce((t, s) => t + s.meanPercent, 0) / known.length),
    changedPercent: round(known.reduce((t, s) => t + s.changedPercent, 0) / known.length),
  };
}

/** The browser's decoder (the canvas runner's page): the picture scaled onto an OffscreenCanvas. */
export const browserDecodeImage: DecodeImage = async (bytes, width, height) => {
  const bitmap = await createImageBitmap(new Blob([bytes as BlobPart]));
  try {
    const canvas = new OffscreenCanvas(width, height);
    const ctx = canvas.getContext("2d");
    if (!ctx) throw new Error("2B çizim yok.");
    ctx.fillStyle = "#ffffff";
    ctx.fillRect(0, 0, width, height);
    ctx.imageSmoothingQuality = "high";
    ctx.drawImage(bitmap, 0, 0, width, height);
    return ctx.getImageData(0, 0, width, height).data;
  } finally {
    bitmap.close();
  }
};
