// "Alanı düzelt"'s mask (plain values): the brush and eraser strokes the owner draws over the
// picture, kept in the picture's own pixels (never the screen's), and the mask made from them at
// the picture's own pixel size — white = change, black = keep (`maskMode: "white"`, Gemini's
// convention; the worker brings it to the size it sends).

export interface Point {
  x: number;
  y: number;
}

/** One stroke: the brush paints the area, the eraser takes it back. In picture pixels. */
export interface MaskStroke {
  erase: boolean;
  /** Half the brush's width, in picture pixels. */
  radius: number;
  points: Point[];
}

export interface Size {
  width: number;
  height: number;
}

export interface Box {
  left: number;
  top: number;
  width: number;
  height: number;
}

/** The brush's widths on the slider (screen points), smallest to largest. */
export const BRUSH_MIN = 6;
export const BRUSH_MAX = 160;
export const BRUSH_DEFAULT = 48;

/** A pointer on screen as a point of the picture (`box`: where the picture is drawn), clamped. */
export function toPicturePoint(clientX: number, clientY: number, box: Box, picture: Size): Point {
  const sx = picture.width / Math.max(1, box.width);
  const sy = picture.height / Math.max(1, box.height);
  return {
    x: Math.min(picture.width, Math.max(0, (clientX - box.left) * sx)),
    y: Math.min(picture.height, Math.max(0, (clientY - box.top) * sy)),
  };
}

/** The brush's radius in picture pixels for a width of `screenWidth` points on screen. */
export function brushRadius(screenWidth: number, box: Box, picture: Size): number {
  return Math.max(0.5, (screenWidth / 2) * (picture.width / Math.max(1, box.width)));
}

/** Adds a point to a stroke unless it is (nearly) the last one: answers the stroke. */
export function extendStroke(stroke: MaskStroke, point: Point): MaskStroke {
  const last = stroke.points[stroke.points.length - 1];
  if (last && Math.hypot(point.x - last.x, point.y - last.y) < Math.max(0.5, stroke.radius / 4)) {
    return stroke;
  }
  return { ...stroke, points: [...stroke.points, point] };
}

/**
 * The mask at `width` × `height`, one byte per pixel: 1 = change. Strokes are laid in order
 * (an eraser stroke clears what the brush painted before it). A pixel belongs to a stroke when
 * its centre is within the radius of the stroke's path.
 */
export function rasterizeMask(strokes: readonly MaskStroke[], width: number, height: number) {
  const mask = new Uint8Array(width * height);
  for (const stroke of strokes) {
    const value = stroke.erase ? 0 : 1;
    const r = stroke.radius;
    const pts = stroke.points;
    if (pts.length === 0) continue;
    for (let i = 0; i < Math.max(1, pts.length - 1); i++) {
      const a = pts[i] as Point;
      const b = (pts[i + 1] ?? a) as Point;
      const x0 = Math.max(0, Math.floor(Math.min(a.x, b.x) - r));
      const x1 = Math.min(width - 1, Math.ceil(Math.max(a.x, b.x) + r));
      const y0 = Math.max(0, Math.floor(Math.min(a.y, b.y) - r));
      const y1 = Math.min(height - 1, Math.ceil(Math.max(a.y, b.y) + r));
      const dx = b.x - a.x;
      const dy = b.y - a.y;
      const len2 = dx * dx + dy * dy;
      const r2 = r * r;
      for (let y = y0; y <= y1; y++) {
        const py = y + 0.5;
        for (let x = x0; x <= x1; x++) {
          const px = x + 0.5;
          let t = len2 > 0 ? ((px - a.x) * dx + (py - a.y) * dy) / len2 : 0;
          t = Math.min(1, Math.max(0, t));
          const cx = a.x + t * dx - px;
          const cy = a.y + t * dy - py;
          if (cx * cx + cy * cy <= r2) mask[y * width + x] = value;
        }
      }
    }
  }
  return mask;
}

/** True when nothing is marked. */
export function maskIsEmpty(mask: Uint8Array): boolean {
  for (let i = 0; i < mask.length; i++) if (mask[i]) return false;
  return true;
}

/** The share of the picture marked (0–1). */
export function maskCoverage(mask: Uint8Array): number {
  if (mask.length === 0) return 0;
  let n = 0;
  for (let i = 0; i < mask.length; i++) n += mask[i] ? 1 : 0;
  return n / mask.length;
}

/** The mask as opaque RGBA pixels: white = change, black = keep (for a PNG). */
export function maskPixels(mask: Uint8Array): Uint8ClampedArray<ArrayBuffer> {
  const out = new Uint8ClampedArray(mask.length * 4);
  for (let i = 0; i < mask.length; i++) {
    const v = mask[i] ? 255 : 0;
    out[i * 4] = v;
    out[i * 4 + 1] = v;
    out[i * 4 + 2] = v;
    out[i * 4 + 3] = 255;
  }
  return out;
}

/** The mask as a PNG at its own size (the renderer's canvas encodes it). */
export async function maskPng(mask: Uint8Array, width: number, height: number): Promise<Blob> {
  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext("2d");
  if (!ctx) throw new Error("Maske hazırlanamadı.");
  ctx.putImageData(new ImageData(maskPixels(mask), width, height), 0, 0);
  const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, "image/png"));
  if (!blob) throw new Error("Maske hazırlanamadı.");
  return blob;
}

/** Draws the strokes on a canvas the size of `box` × `scale` (the screen's overlay). */
export function drawStrokes(
  ctx: CanvasRenderingContext2D,
  strokes: readonly MaskStroke[],
  picture: Size,
  canvas: Size,
  color: string,
): void {
  ctx.clearRect(0, 0, canvas.width, canvas.height);
  const k = canvas.width / Math.max(1, picture.width);
  ctx.lineCap = "round";
  ctx.lineJoin = "round";
  for (const stroke of strokes) {
    const pts = stroke.points;
    if (pts.length === 0) continue;
    ctx.globalCompositeOperation = stroke.erase ? "destination-out" : "source-over";
    ctx.strokeStyle = color;
    ctx.fillStyle = color;
    const first = pts[0] as Point;
    if (pts.length === 1) {
      ctx.beginPath();
      ctx.arc(first.x * k, first.y * k, stroke.radius * k, 0, Math.PI * 2);
      ctx.fill();
      continue;
    }
    ctx.lineWidth = stroke.radius * 2 * k;
    ctx.beginPath();
    ctx.moveTo(first.x * k, first.y * k);
    for (const p of pts.slice(1)) ctx.lineTo(p.x * k, p.y * k);
    ctx.stroke();
  }
  ctx.globalCompositeOperation = "source-over";
}
