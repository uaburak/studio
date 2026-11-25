// Measures a device bezel PNG's screen opening from its alpha channel (isomorphic; the vendoring
// script runs it with Node's type stripping, so: erasable TypeScript only).
//
// A bezel is opaque where the device is and transparent elsewhere: around the device (reached
// from the image's edge) and in the screen opening (enclosed by the device). The opening is the
// largest transparent region the edge does not reach; its box is the screen rectangle (every
// pixel that is not fully opaque, so the screenshot also fills the anti-aliased rim under the
// bezel) and its corner radius is read along the diagonals: on a circle of radius r the corner's
// diagonal leaves r·(1 − 1/√2) outside the opening.

export interface PixelRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface ScreenMeasure {
  /** The screen opening's box in bezel pixels. */
  screen: PixelRect;
  /** The opening's corner radius in bezel pixels (diagonal reading, the four corners' mean). */
  screenRadius: number;
  /** The device body around the opening: the opening grown by the bezel's top border. */
  body: PixelRect;
  bodyRadius: number;
}

/** Below this alpha a pixel counts as "see-through" for the radius reading. */
const HALF = 128;

/**
 * The screen opening of an RGBA bezel (`data`: 4 bytes per pixel). Throws when there is no
 * enclosed transparent region (not a bezel).
 */
export function measureBezel(data: Uint8Array, width: number, height: number): ScreenMeasure {
  const n = width * height;
  if (data.length < n * 4) throw new Error("pixel data is shorter than width × height × 4");
  const alpha = (i: number) => data[i * 4 + 3] ?? 0;
  const clear = (i: number) => alpha(i) < 255;
  // 1 = outside (reached from the edge), 2.. = enclosed regions.
  const label = new Int32Array(n);
  const stack: number[] = [];
  const flood = (seed: number, mark: number): { count: number; box: PixelRect } => {
    let count = 0;
    let x0 = width;
    let y0 = height;
    let x1 = -1;
    let y1 = -1;
    label[seed] = mark;
    stack.push(seed);
    while (stack.length) {
      const i = stack.pop() as number;
      count++;
      const x = i % width;
      const y = (i - x) / width;
      if (x < x0) x0 = x;
      if (x > x1) x1 = x;
      if (y < y0) y0 = y;
      if (y > y1) y1 = y;
      const visit = (j: number) => {
        if (label[j] === 0 && clear(j)) {
          label[j] = mark;
          stack.push(j);
        }
      };
      if (x > 0) visit(i - 1);
      if (x < width - 1) visit(i + 1);
      if (y > 0) visit(i - width);
      if (y < height - 1) visit(i + width);
    }
    return { count, box: { x: x0, y: y0, width: x1 - x0 + 1, height: y1 - y0 + 1 } };
  };
  for (let x = 0; x < width; x++) {
    for (const y of [0, height - 1]) {
      const i = y * width + x;
      if (label[i] === 0 && clear(i)) flood(i, 1);
    }
  }
  for (let y = 0; y < height; y++) {
    for (const x of [0, width - 1]) {
      const i = y * width + x;
      if (label[i] === 0 && clear(i)) flood(i, 1);
    }
  }
  let best: { mark: number; count: number; box: PixelRect } | null = null;
  let mark = 2;
  for (let i = 0; i < n; i++) {
    if (label[i] !== 0 || !clear(i)) continue;
    const region = flood(i, mark);
    if (!best || region.count > best.count) best = { mark, ...region };
    mark++;
  }
  if (!best || best.count < 64) throw new Error("no enclosed screen opening in this picture");
  const { box, mark: opening } = best;
  const inOpening = (x: number, y: number) => {
    const i = y * width + x;
    return label[i] === opening && alpha(i) < HALF;
  };
  const corners: [number, number, number, number][] = [
    [box.x, box.y, 1, 1],
    [box.x + box.width - 1, box.y, -1, 1],
    [box.x, box.y + box.height - 1, 1, -1],
    [box.x + box.width - 1, box.y + box.height - 1, -1, -1],
  ];
  const limit = Math.floor(Math.min(box.width, box.height) / 2);
  // Apple's corners are continuous (squircle-like), not circular: the radius kept is the largest
  // circular one whose rounded rectangle still covers every see-through pixel of the opening, so
  // a screenshot clipped with it never leaves a gap (what it covers beyond the opening is under
  // the opaque bezel). The diagonal reading is its upper bound.
  // `covers(r)`: every see-through pixel of the opening in the corner lies wholly inside the
  // rounded rectangle (its outermost point is tested). `exposes(r)`: some see-through pixel
  // outside the device (a corner of the box may be outside a rounder body) would show the
  // screenshot (its innermost point is inside). The radius kept is the largest that covers, but
  // never one that exposes.
  const corner = (
    r: number,
    cx: number,
    cy: number,
    dx: number,
    dy: number,
    test: (x: number, y: number, far: number, near: number) => boolean,
  ): boolean => {
    const centreX = cx + (dx > 0 ? 0 : 1) + dx * r;
    const centreY = cy + (dy > 0 ? 0 : 1) + dy * r;
    const span = Math.ceil(r);
    for (let j = 0; j < span; j++)
      for (let k = 0; k < span; k++) {
        const x = cx + dx * k;
        const y = cy + dy * j;
        // The pixel's point farthest from the centre, and nearest to it.
        const fx = dx > 0 ? x : x + 1;
        const fy = dy > 0 ? y : y + 1;
        const qx = Math.min(Math.max(centreX, x), x + 1);
        const qy = Math.min(Math.max(centreY, y), y + 1);
        const far = (fx - centreX) ** 2 + (fy - centreY) ** 2;
        const near = (qx - centreX) ** 2 + (qy - centreY) ** 2;
        if (test(x, y, far, near)) return true;
      }
    return false;
  };
  const covers = (r: number, c: [number, number, number, number]) =>
    !corner(r, ...c, (x, y, far) => {
      const i = y * width + x;
      return label[i] === opening && alpha(i) < 255 && far > r * r;
    });
  const exposes = (r: number, c: [number, number, number, number]) =>
    corner(r, ...c, (x, y, _far, near) => {
      const i = y * width + x;
      return label[i] === 1 && alpha(i) < 255 && near <= r * r;
    });
  const search = (ok: (r: number) => boolean, lo: number, hi: number) => {
    // The largest r in [lo, hi] with ok(r), ok being true at lo and monotone.
    if (ok(hi)) return hi;
    for (let n = 0; n < 24; n++) {
      const mid = (lo + hi) / 2;
      if (ok(mid)) lo = mid;
      else hi = mid;
    }
    return lo;
  };
  const radii = corners.map((c) => {
    const [cx, cy, dx, dy] = c;
    let t = 0;
    while (t < limit && !inOpening(cx + dx * t, cy + dy * t)) t++;
    const top = Math.min(limit, t / (1 - Math.SQRT1_2) + 2);
    const covering = search((r) => covers(r, c), 0, top);
    // The smallest radius that shows nothing outside the device.
    const safe = exposes(covering, c) ? top - search((s) => !exposes(top - s, c), 0, top) : 0;
    return Math.max(covering, safe);
  });
  const screenRadius = Math.min(...radii);
  // The bezel's border: from the opening's top edge up, at its middle, to the outside.
  const mid = box.x + Math.floor(box.width / 2);
  let border = 0;
  for (let y = box.y - 1; y >= 0; y--) {
    const i = y * width + mid;
    if (label[i] === 1 && alpha(i) < HALF) break;
    border++;
  }
  return {
    screen: box,
    screenRadius: Math.floor(screenRadius * 10) / 10,
    body: {
      x: box.x - border,
      y: box.y - border,
      width: box.width + 2 * border,
      height: box.height + 2 * border,
    },
    bodyRadius: Math.round((screenRadius + border) * 10) / 10,
  };
}
