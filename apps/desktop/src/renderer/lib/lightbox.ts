// Lightbox paging, zoom and the zoom transition's geometry (pure). ‹ › and ←/→ move between the
// images of one group, Space toggles zoom, Esc closes (zoomed: un-zoom first); the picture flies
// between its thumbnail's frame and the fitted frame, and a drag down dismisses it. Paging slides
// the pictures sideways (the old one out, the new one in, side by side like a carousel).
import type { ChatImage } from "./transcript.ts";

/** An image of the viewer: a chat image plus what the viewer can show of it before and around it. */
export interface LightboxImage extends ChatImage {
  /** A small copy that is (likely) loaded already — the grid's thumbnail. Only a stand-in when
   *  the full picture could not be decoded in time: the zoom then starts on it and the full
   *  picture fades in over it (normally the zoom waits briefly and starts on the full one). */
  preview?: string | undefined;
  /** A video's cover (a Reels post): a play button over it runs the viewer's action. */
  playable?: boolean | undefined;
  /** Its place among the slides of one post (carousels): "2 / 5" next to the caption. */
  group?: { id: string; index: number; count: number } | undefined;
  /**
   * "Alanı düzelt" (features/area-fix): the AI picture behind it — an approval request's picture
   * (`assetId`: the candidate shown), or a post's (its slot pictures; the viewer shows the
   * rendered slide, the fix works on the raw picture). None: no "Alanı düzelt".
   */
  fix?: AreaFixTarget | undefined;
}

export type AreaFixTarget =
  | { kind: "approval"; approvalId: string; assetId?: string | null }
  | { kind: "post"; contentId: string };

/** The viewer's own command ("Düzenle"): opens what the shown image belongs to. */
export interface LightboxCommand {
  label: string;
  run(index: number): void;
}

export interface LightboxState {
  index: number;
  count: number;
  zoomed: boolean;
}

export type LightboxAction =
  | { kind: "next" }
  | { kind: "prev" }
  | { kind: "go"; index: number }
  | { kind: "toggleZoom" }
  | { kind: "close" };

export function canGoPrev(state: LightboxState): boolean {
  return state.index > 0;
}

export function canGoNext(state: LightboxState): boolean {
  return state.index < state.count - 1;
}

/** Returns the next state, or null when the lightbox closes. */
export function reduceLightbox(state: LightboxState, action: LightboxAction): LightboxState | null {
  switch (action.kind) {
    case "next":
      return canGoNext(state) ? { ...state, index: state.index + 1, zoomed: false } : state;
    case "prev":
      return canGoPrev(state) ? { ...state, index: state.index - 1, zoomed: false } : state;
    case "go": {
      const index = Math.min(Math.max(action.index, 0), Math.max(state.count - 1, 0));
      return { ...state, index, zoomed: false };
    }
    case "toggleZoom":
      return { ...state, zoomed: !state.zoomed };
    case "close":
      return state.zoomed ? { ...state, zoomed: false } : null;
  }
}

/** Keyboard → action (null: not ours). */
export function lightboxKey(key: string): LightboxAction | null {
  switch (key) {
    case "ArrowRight":
      return { kind: "next" };
    case "ArrowLeft":
      return { kind: "prev" };
    case " ":
      return { kind: "toggleZoom" };
    case "Escape":
      return { kind: "close" };
    default:
      return null;
  }
}

/** "2 / 5". */
export function counterText(state: LightboxState): string {
  return `${state.index + 1} / ${state.count}`;
}

export interface Rect {
  x: number;
  y: number;
  width: number;
  height: number;
}

/** The image's frame when fitted into the viewport (keeps aspect; never upscales past 1:1·2). */
export function fitRect(
  natural: { width: number; height: number },
  viewport: { width: number; height: number },
  insets = { top: 64, bottom: 72, side: 64 },
): Rect {
  const maxW = Math.max(1, viewport.width - insets.side * 2);
  const maxH = Math.max(1, viewport.height - insets.top - insets.bottom);
  const w = natural.width || maxW;
  const h = natural.height || maxH;
  const scale = Math.min(maxW / w, maxH / h, 2);
  const width = w * scale;
  const height = h * scale;
  return {
    x: (viewport.width - width) / 2,
    y: insets.top + (maxH - height) / 2,
    width,
    height,
  };
}

/** Corner radii in px: top-left, top-right, bottom-right, bottom-left. */
export type Corners = [number, number, number, number];

/** A frame of the moving picture: its box on screen and its corner radii. */
export interface Frame extends Rect {
  radius: Corners;
}

/** The viewer's corner radius (the thumbnail's radius morphs into it). */
export const VIEWER_RADIUS = 12;

/** The fitted frame of the viewer. */
export function viewerFrame(fit: Rect): Frame {
  const r = VIEWER_RADIUS;
  return { ...fit, radius: [r, r, r, r] };
}

/** The picture box `object-fit: contain` draws inside `box` (logos). */
export function containRect(box: Rect, natural: { width: number; height: number }): Rect {
  if (natural.width <= 0 || natural.height <= 0) return box;
  const scale = Math.min(box.width / natural.width, box.height / natural.height);
  const width = natural.width * scale;
  const height = natural.height * scale;
  return {
    x: box.x + (box.width - width) / 2,
    y: box.y + (box.height - height) / 2,
    width,
    height,
  };
}

/** How much of `rect` shows through its clipping boxes (the window, scrolled lists): 0…1. */
export function visibleFraction(rect: Rect, clips: readonly Rect[]): number {
  if (rect.width <= 0 || rect.height <= 0) return 0;
  let left = rect.x;
  let top = rect.y;
  let right = rect.x + rect.width;
  let bottom = rect.y + rect.height;
  for (const c of clips) {
    left = Math.max(left, c.x);
    top = Math.max(top, c.y);
    right = Math.min(right, c.x + c.width);
    bottom = Math.min(bottom, c.y + c.height);
  }
  const area = Math.max(0, right - left) * Math.max(0, bottom - top);
  return area / (rect.width * rect.height);
}

/** A computed corner radius ("12px", "50%", "8px 12px", Tailwind's infinite "full") → px. */
export function parseRadius(value: string, width: number, height: number): number {
  const first = value.trim().split(/\s+/)[0] ?? "";
  const n = Number.parseFloat(first);
  if (!Number.isFinite(n) || n <= 0) return 0;
  const side = Math.min(width, height);
  const px = first.endsWith("%") ? (n / 100) * side : n;
  return Math.min(px, side / 2);
}

/** `frame` scaled about its centre, then moved: where it shows with that transform applied.
 *  A close starts from it, so it leaves exactly where a drag or a zoom left the picture. */
export function bakeTransform(frame: Frame, t: { x: number; y: number; scale: number }): Frame {
  const width = frame.width * t.scale;
  const height = frame.height * t.scale;
  return {
    x: frame.x + (frame.width - width) / 2 + t.x,
    y: frame.y + (frame.height - height) / 2 + t.y,
    width,
    height,
    radius: frame.radius.map((r) => r * t.scale) as Corners,
  };
}

/** Where the picture is drawn for a frame, as transforms on fixed layers (no layout change, no
 *  resampling: the compositor only moves and scales them). */
export interface FrameTransforms {
  /** The clip box (laid out at `layout`, origin top left): moved and scaled — unevenly — onto
   *  the frame's box. */
  clip: string;
  /** Its corner radii in its own (unscaled) units, "horizontal vertical", so they show round. */
  radius: [string, string, string, string];
  /** The picture inside it (laid out at `layout` too): scaled evenly by `scale` on screen,
   *  covering the frame's box, centred on it. */
  picture: string;
  /** The picture's scale on screen. */
  scale: number;
  /** The frame's centre on screen (the play button sits on it). */
  center: { x: number; y: number };
}

const n6 = (v: number) => Math.round(v * 1e6) / 1e6;

/**
 * The transforms that show `frame` (a box on screen with its corner radii) with the picture laid
 * out at `layout` (its fitted box): the clip box covers `frame`; the picture covers the clip box
 * (like `object-fit: cover`, centred), so the crop morphs from a thumbnail's to the whole picture
 * without stretching it — the same look as animating the box itself, on two compositor layers.
 */
export function frameTransforms(layout: Rect, frame: Frame): FrameTransforms {
  const sx = Math.max(frame.width, 1e-3) / Math.max(layout.width, 1e-3);
  const sy = Math.max(frame.height, 1e-3) / Math.max(layout.height, 1e-3);
  const scale = Math.max(sx, sy);
  const cx = frame.x + frame.width / 2;
  const cy = frame.y + frame.height / 2;
  // The picture's top-left on screen, then in the clip box's own units.
  const px = cx - (layout.width * scale) / 2;
  const py = cy - (layout.height * scale) / 2;
  const u = (px - frame.x) / sx;
  const v = (py - frame.y) / sy;
  return {
    clip: `translate(${n6(frame.x - layout.x)}px, ${n6(frame.y - layout.y)}px) scale(${n6(sx)}, ${n6(sy)})`,
    radius: frame.radius.map((r) => `${n6(r / sx)}px ${n6(r / sy)}px`) as FrameTransforms["radius"],
    picture: `translate(${n6(u)}px, ${n6(v)}px) scale(${n6(scale / sx)}, ${n6(scale / sy)})`,
    scale,
    center: { x: cx, y: cy },
  };
}

/** `a` → `b` at progress `p` (springs overshoot: p may leave 0…1). */
export function mixFrame(a: Frame, b: Frame, p: number): Frame {
  const m = (x: number, y: number) => x + (y - x) * p;
  return {
    x: m(a.x, b.x),
    y: m(a.y, b.y),
    width: m(a.width, b.width),
    height: m(a.height, b.height),
    radius: a.radius.map((r, i) => m(r, b.radius[i] ?? r)) as Corners,
  };
}

/** Drag to dismiss (Photos): the picture follows the pointer (upward damped) and shrinks as it
 *  goes down; `progress` (0…1) also clears the scrim. */
export function dismissDrag(
  dx: number,
  dy: number,
  viewportHeight: number,
): { x: number; y: number; scale: number; progress: number } {
  const progress = Math.min(Math.max(dy / Math.max(1, viewportHeight * 0.5), 0), 1);
  return { x: dx, y: dy >= 0 ? dy : dy * 0.3, scale: 1 - 0.4 * progress, progress };
}

export const DISMISS_DISTANCE = 110;
export const DISMISS_VELOCITY = 600;

/** On release: close (far enough down, or flicked down) or spring back. Velocity in px/s. */
export function shouldDismiss(dy: number, velocityY: number): boolean {
  if (velocityY < -200) return false;
  return dy > DISMISS_DISTANCE || (dy > 16 && velocityY > DISMISS_VELOCITY);
}

// --- paging: the slide --------------------------------------------------------------------------

/** Gap between the shown picture and its neighbours (the peeks, and while they slide). */
export const SLIDE_GAP = 120;
/** The slide's length (an expo ease-out: most of the way in the first third); prefers-reduced-
 *  motion swaps instantly instead. */
export const SLIDE_DURATION_S = 0.45;

/** How far the pictures travel when paging: centre to centre of two frames laid side by side
 *  (the new one starts there, the old one ends there on the other side). */
export function slideDistance(from: Rect, to: Rect, gap = SLIDE_GAP): number {
  return from.width / 2 + gap + to.width / 2;
}

/** Paging direction: 1 forward (the new picture comes in from the right), -1 back, 0 none. */
export function slideDirection(from: number, to: number): 1 | -1 | 0 {
  return to > from ? 1 : to < from ? -1 : 0;
}

// --- the side peeks ---------------------------------------------------------------------------

/** How visible the previous / next picture is at the window's edges (a carousel's peek). One
 *  constant so it can be tuned: 0.12 = a faint hint of the neighbours; hover brings it up. */
export const PEEK_OPACITY = 0.12;
/** A peek under the pointer. */
export const PEEK_HOVER_OPACITY = 0.3;
/** A peek narrower than this on screen is left out (a wide picture leaves no room). */
export const PEEK_MIN_VISIBLE = 24;

/**
 * Where a neighbour peeks in: its fitted size, beside the shown picture with the slide's gap —
 * exactly where a slide brings it in from — so it never covers the shown picture, and it scales
 * with the window like the picture. Null when too little of it would be on screen.
 */
export function peekRect(
  current: Rect,
  neighbour: { width: number; height: number },
  viewport: { width: number; height: number },
  dir: 1 | -1,
  gap = SLIDE_GAP,
): Rect | null {
  const fit = fitRect(neighbour, viewport);
  const x = dir > 0 ? current.x + current.width + gap : current.x - gap - fit.width;
  const visible = dir > 0 ? viewport.width - x : x + fit.width;
  if (visible < PEEK_MIN_VISIBLE) return null;
  return { x, y: fit.y, width: fit.width, height: fit.height };
}

/** The indices whose pictures are fetched ahead (the neighbours of `index`). */
export function neighbourIndices(index: number, count: number): number[] {
  return [index - 1, index + 1].filter((i) => i >= 0 && i < count);
}

/** A sideways drag (or a two-finger swipe) far enough to page: its direction, else 0. */
export const SWIPE_DISTANCE = 80;
export function swipeDirection(dx: number, dy: number, threshold = SWIPE_DISTANCE): 1 | -1 | 0 {
  if (Math.abs(dx) < threshold || Math.abs(dx) < Math.abs(dy) * 1.2) return 0;
  return dx < 0 ? 1 : -1;
}

/** The caption with the slide's place in its post ("Başlık · 2 / 5"). */
export function captionText(image: LightboxImage | undefined): string {
  if (!image) return "";
  const caption = image.caption ?? "";
  if (!image.group || image.group.count < 2) return caption;
  const place = `${image.group.index + 1} / ${image.group.count}`;
  return caption ? `${caption} · ${place}` : place;
}
