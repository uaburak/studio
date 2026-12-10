// Full-window image viewer (Wecra "Lightbox") with the Photos zoom: the picture grows out of its
// thumbnail — same place, size, crop and corner radius — into the fitted frame while the window
// dims (scrim 85 %), and shrinks back into it on close; with no thumbnail on screen (gone,
// scrolled away) it fades instead. Drag it down to dismiss: it follows and shrinks while the scrim
// clears; let go far enough (or flick) and it closes, else it springs back. "‹ 2 / 5 ›" at the
// bottom with the caption on the left and download / copy on the right, ✕ top right; ←/→ page,
// Space or double-click zooms (drag pans), Esc, ✕ or a click outside closes.
// Paging (‹ ›, ←/→, a sideways drag or a two-finger swipe) slides: the old picture goes out to one
// side while the new one comes in from the other, side by side (~450 ms expo ease-out; reduced
// motion: an instant swap). The previous and next pictures peek in at the window's edges, faded
// (`PEEK_OPACITY`), where a slide brings them in from; a click on one slides to it. A request may
// bring its own command ("Düzenle" on the Profil) and Reels covers carry a play button that runs
// it. A request may follow the paging (`onIndexChange`): the chat scrolls the shown picture's
// thumbnail into view, so closing zooms back into it.
//
// One picture from the first frame to the last: the zoom starts only once the full picture is
// decoded (lib/image-decode.ts: a tile decodes it on hover, the viewer its neighbours), so it never
// starts on the small thumbnail and swaps to the sharp one — a decode not done within
// `DECODE_WAIT_MS` starts the zoom on the thumbnail, the full picture fading in over it when ready.
// All motion is on the compositor (lightbox-motion.ts): the clip box and the picture are laid out
// once at the fitted size and only moved and scaled (`transform`) and faded (`opacity`) — no
// layout, no re-drawing of the picture per frame, unaffected by a busy main thread. Thumbnails come
// from `useImageZoom` / `<ZoomableImage>` (ui/zoomable-image.tsx).
// A picture with an AI picture behind it (`fix`: an approval card's, a post's) gets "Alanı
// düzelt": the fix mode (features/area-fix) covers the viewer, its keys resting meanwhile.
import { AnimatePresence, motion, usePresence, useReducedMotion } from "motion/react";
import { memo, useCallback, useEffect, useLayoutEffect, useReducer, useRef, useState } from "react";
import { AreaFix, AreaFixButton } from "../../features/area-fix/area-fix.tsx";
import { assetUrl, imageUrl } from "../../lib/api.ts";
import {
  decodeAhead,
  decodedSize,
  decodeFailed,
  decodeWithin,
  isDecoded,
  onDecoded,
} from "../../lib/image-decode.ts";
import {
  bakeTransform,
  canGoNext,
  canGoPrev,
  captionText,
  counterText,
  dismissDrag,
  fitRect,
  type LightboxAction,
  type LightboxImage,
  type LightboxState,
  lightboxKey,
  neighbourIndices,
  PEEK_HOVER_OPACITY,
  PEEK_OPACITY,
  peekRect,
  type Rect,
  reduceLightbox,
  SLIDE_DURATION_S,
  shouldDismiss,
  slideDirection,
  slideDistance,
  swipeDirection,
  VIEWER_RADIUS,
  viewerFrame,
} from "../../lib/lightbox.ts";
import {
  concealSource,
  measureSource,
  naturalSizeOf,
  revealSource,
  sourceImage,
} from "../../lib/zoom-source.ts";
import { type LightboxRequest, useAppStore } from "../../state/app-store.ts";
import { cn, IconButton } from "../ui/controls.tsx";
import {
  IconChevronLeft,
  IconChevronRight,
  IconClose,
  IconCopy,
  IconDownload,
  IconPencil,
  IconPlay,
} from "../ui/icons.tsx";
import {
  type EaseCurve,
  enterFrom,
  fadeTo,
  PictureMotion,
  type SpringCurve,
  slideIn,
  stop,
  takeSlide,
} from "./lightbox-motion.ts";

type Size = { width: number; height: number };

// Motion follows Apple's springs (SwiftUI's .smooth / .snappy): physical, no fixed duration or
// linear tail — they start fast and settle softly; a touch of bounce only where a picture lands.
const OPEN: SpringCurve = { visualDuration: 0.26, bounce: 0.1 };
/** First open: once the picture has grown out of its thumbnail, the neighbours slide in from
 *  the sides (this far further out) into their peeks. */
const PEEK_ENTER_FROM = 140;
const PEEK_ENTER: SpringCurve = { visualDuration: 0.42, bounce: 0, delay: 0.12 };
/** A peek under the pointer brightening, and peeks fading while dragging. */
const PEEK_FADE: SpringCurve = { visualDuration: 0.22, bounce: 0 };
const CLOSE: SpringCurve = { visualDuration: 0.24, bounce: 0 };
/** Springing back after a drag, zooming in and out. */
const SETTLE: SpringCurve = { visualDuration: 0.3, bounce: 0.2 };
const FADE: SpringCurve = { visualDuration: 0.2, bounce: 0 };
/** A paged-to picture whose size became known later: the frame eases to it in place (never the
 *  opening spring, which read as the picture opening again). */
const REFIT: SpringCurve = { visualDuration: 0.22, bounce: 0 };
/** Paging: Apple's paging feel — the strip leaves at once and glides into place (an expo
 *  ease-out curve: no slow start like a spring from rest, a long soft landing, no overshoot).
 *  The opacity rides the same curve so it stays in step. */
const SLIDE: EaseCurve = { duration: SLIDE_DURATION_S, ease: [0.16, 1, 0.3, 1] };
/** The scrim coming up (motion's "easeOut"). */
const SCRIM_IN: EaseCurve = { duration: 0.2, ease: [0, 0, 0.58, 1] };
/** A full picture decoded only after the zoom began (on its thumbnail) fades in over it. */
const SHARPEN: EaseCurve = { duration: 0.18, ease: [0, 0, 0.58, 1] };
/** How long a click waits for the full picture to decode before the zoom starts anyway (on the
 *  thumbnail). Under this the wait does not read as a delay; a hovered tile is decoded already. */
export const DECODE_WAIT_MS = 150;
/** A two-finger swipe pages once it has gone this far sideways (then waits for a pause). */
const WHEEL_PAGE = 60;
/** Where the picture starts (and ends) with no thumbnail: slightly smaller, faded. */
const NO_SOURCE = { x: 0, y: 0, scale: 0.92 };
const NO_ZOOM = { x: 0, y: 0, scale: 1 };
const CLOSE_TIMEOUT_MS = 900;

export function Lightbox() {
  const request = useAppStore((s) => s.lightbox);
  return (
    <AnimatePresence>
      {request && request.images.length > 0 && <Viewer key={keyOf(request)} request={request} />}
    </AnimatePresence>
  );
}

/** Viewers on screen (a closing one may overlap the next): the page's blurs come back at 0. */
let openViewers = 0;

// A fresh viewer per request (a closing one may still be flying home while the next opens).
const keys = new WeakMap<LightboxRequest, number>();
let lastKey = 0;
function keyOf(request: LightboxRequest): number {
  let key = keys.get(request);
  if (key === undefined) {
    key = ++lastKey;
    keys.set(request, key);
  }
  return key;
}

/** A picture's size for fitting: its known size (the asset's metadata) first, so the frame never
 *  re-fits when the full picture arrives; else the full picture's own size once decoded; else the
 *  thumbnail's shape (only its aspect: a small thumbnail's pixels would cap the fit at 2x); else
 *  a 4:5 placeholder. */
function sizeOf(
  image: LightboxImage | undefined,
  natural: Record<string, Size>,
  aspects: Record<string, number> = {},
  thumbnailAspect?: number | null,
): Size {
  if (!image) return { width: 1, height: 1 };
  if (image.width && image.height) return { width: image.width, height: image.height };
  const full = natural[image.assetId];
  if (full) return full;
  const aspect = aspects[image.assetId] ?? thumbnailAspect ?? 4 / 5;
  // Never a few pixels (a 4×5 placeholder capped at 2x was an 8×10 box that then grew): the
  // shape at a large size, so the frame fits the window at once.
  return { width: 2000 * aspect, height: 2000 };
}

/** The decoded sizes already known for `images` (decoded ahead, e.g. on hover). */
function knownSizes(images: readonly LightboxImage[]): Record<string, Size> {
  const sizes: Record<string, Size> = {};
  for (const image of images) {
    if (image.width && image.height) continue;
    const size = decodedSize(imageUrl(image));
    if (size) sizes[image.assetId] = size;
  }
  return sizes;
}

/** The shape of a picture from its loaded thumbnail on screen, if any. */
function aspectOfThumbnail(el: HTMLElement | null): number | null {
  const size = naturalSizeOf(el);
  return size ? size.width / size.height : null;
}

/** The original file of a picture (download / copy), not the display-sized one the viewer shows. */
function originalUrl(image: LightboxImage): string {
  return image.assetId ? assetUrl(image.assetId) : imageUrl(image);
}

/** The `src` of a thumbnail on screen (the grid tile's picture): the viewer's stand-in. */
function srcOf(el: HTMLElement | null): string | undefined {
  if (!(el instanceof HTMLImageElement)) return undefined;
  return el.currentSrc || el.getAttribute("src") || undefined;
}

function useViewport(): Size {
  const [size, setSize] = useState(() => ({
    width: window.innerWidth,
    height: window.innerHeight,
  }));
  useEffect(() => {
    const onResize = () => setSize({ width: window.innerWidth, height: window.innerHeight });
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, []);
  return size;
}

const layersOf = (clip: HTMLElement | null) =>
  Array.from(clip?.querySelectorAll<HTMLElement>("[data-lightbox-layer]") ?? []);

function Viewer({ request }: { request: LightboxRequest }) {
  const { images, sourceOf } = request;
  const [isPresent, safeToRemove] = usePresence();
  const still = useReducedMotion() === true; // fades only
  const [state, setState] = useState<LightboxState>(() => ({
    index: Math.min(Math.max(request.index, 0), images.length - 1),
    count: images.length,
    zoomed: false,
  }));
  const [dragging, setDragging] = useState(false);
  const viewport = useViewport();
  const [natural, setNatural] = useState<Record<string, Size>>(() => knownSizes(images));
  /** Thumbnails' shapes (width / height) for pictures with no known size. */
  const [aspects, setAspects] = useState<Record<string, number>>({});
  /** The frame's last move (tests read it): the opening flight, a slide, or an in-place refit. */
  const [motionKind, setMotionKind] = useState<"open" | "slide" | "refit">("open");
  /** The zoom has begun: the shown picture is decoded (or was waited for long enough). Until
   *  then nothing shows and the thumbnail stays in place. */
  const [started, setStarted] = useState(false);
  const startedRef = useRef(false);
  startedRef.current = started;
  /** Draws again when a picture of this viewer has decoded (it can show sharp now). */
  const [, redraw] = useReducer((n: number) => n + 1, 0);
  /** Paging in flight: its direction (tests and styling read it), cleared when it lands. */
  const [slideDir, setSlideDir] = useState<1 | -1 | null>(null);
  /** The page being left: where its picture was (the slide starts from there). */
  const leaving = useRef<{ dir: 1 | -1; frame: Rect } | null>(null);
  /** The picture that just left the middle: its peek starts fully visible and fades to the
   *  peek's opacity (it is the same picture moving to the side, not a new one). */
  const [enteringPeek, setEnteringPeek] = useState<string | null>(null);
  const slideRun = useRef(0);
  /** After the opening: a peek that mounts later (a new neighbour) shows at once, no entrance. */
  const entered = useRef(false);
  const image = images[state.index];
  const thumbnail = useCallback(
    (index: number) => sourceImage(sourceOf?.(index) ?? null),
    [sourceOf],
  );
  const previewOf = (index: number) => images[index]?.preview ?? srcOf(thumbnail(index));
  /** A picture's size for fitting, its thumbnail's shape read at once when nothing better. */
  const sizeAt = (index: number) =>
    sizeOf(images[index], natural, aspects, aspectOfThumbnail(thumbnail(index)));
  const fit = fitRect(sizeAt(state.index), viewport);
  const { x: fitX, y: fitY, width: fitWidth, height: fitHeight } = fit;
  const fitRef = useRef(fit);
  fitRef.current = fit;

  // The layers: the scrim, the strip that slides (peeks + the picture), the picture's group
  // (its opacity), the clip box and the play button.
  const scrimRef = useRef<HTMLDivElement>(null);
  const stripRef = useRef<HTMLDivElement>(null);
  const groupRef = useRef<HTMLDivElement>(null);
  const clipRef = useRef<HTMLDivElement>(null);
  const buttonRef = useRef<HTMLButtonElement>(null);
  const [picture] = useState(
    () =>
      new PictureMotion(() => ({
        clip: clipRef.current,
        layers: layersOf(clipRef.current),
        button: buttonRef.current,
      })),
  );
  /** Zoom (and its pan) on top of the fitted frame. */
  const zoom = useRef(NO_ZOOM);
  const restFrame = useCallback(() => bakeTransform(viewerFrame(fitRef.current), zoom.current), []);

  /** A picture's real size, learnt from its pixels (stable: the memoised picture keeps it). */
  const learnSize = useCallback((assetId: string, size: Size) => {
    setNatural((n) => (n[assetId] ? n : { ...n, [assetId]: size }));
  }, []);

  // Pictures of this viewer decoding: their real size is kept (no refit later) and they show
  // sharp from then on.
  useEffect(
    () =>
      onDecoded((url) => {
        const hit = images.find((i) => imageUrl(i) === url);
        if (!hit) return;
        const size = decodedSize(url);
        if (size && !(hit.width && hit.height))
          setNatural((n) => (n[hit.assetId] ? n : { ...n, [hit.assetId]: size }));
        redraw();
      }),
    [images],
  );

  // The zoom starts on the full picture: at once when it is decoded already (hovered, fetched
  // ahead), else once decoded — waiting at most DECODE_WAIT_MS, then on the thumbnail.
  const startUrl = image ? imageUrl(image) : null;
  useLayoutEffect(() => {
    if (started || !isPresent) return;
    if (!startUrl || isDecoded(startUrl)) {
      setStarted(true);
      return;
    }
    let live = true;
    void decodeWithin(startUrl, DECODE_WAIT_MS).then(() => {
      if (live) setStarted(true);
    });
    return () => {
      live = false;
    };
  }, [started, isPresent, startUrl]);

  // The neighbours (and the shown picture) decoded ahead: a slide has its picture at once.
  useEffect(() => {
    if (!started) return;
    for (const i of [state.index, ...neighbourIndices(state.index, images.length)]) {
      const neighbour = images[i];
      if (neighbour) void decodeAhead(imageUrl(neighbour));
    }
  }, [started, state.index, images]);

  // The shown picture's thumbnail stays empty while the viewer has it.
  const hidden = useRef<HTMLElement | null>(null);
  const showThumbnail = useCallback(() => {
    revealSource(hidden.current);
    hidden.current = null;
  }, []);
  useLayoutEffect(() => {
    if (!isPresent) return;
    const el = thumbnail(state.index);
    const id = images[state.index]?.assetId;
    const size = naturalSizeOf(el);
    // The thumbnail gives the shape only (its pixels are not the picture's).
    if (id && size) {
      const aspect = size.width / size.height;
      setAspects((a) => (a[id] ? a : { ...a, [id]: aspect }));
    }
    if (still || !started || el === hidden.current) return;
    showThumbnail();
    concealSource(el);
    hidden.current = el;
  }, [isPresent, still, started, thumbnail, images, state.index, showThumbnail]);
  useEffect(() => showThumbnail, [showThumbnail]);

  // Open: fly from the thumbnail to the fitted frame. Later: follow it (the picture's real size
  // arrived, the window resized) — or slide when paging.
  const shownIndex = useRef<number | null>(null);
  /** The index the viewer paged to (null: still the one it opened on). */
  const pagedTo = useRef<number | null>(null);
  useLayoutEffect(() => {
    if (!isPresent || !started) return;
    const layout = { x: fitX, y: fitY, width: fitWidth, height: fitHeight };
    const to = viewerFrame(layout);
    const group = groupRef.current;
    if (shownIndex.current === null) {
      // The opening: from the thumbnail (its place, crop and corners), or faded in.
      picture.layout = layout;
      const from = still ? null : measureSource(thumbnail(state.index));
      if (from) {
        picture.jump(from);
        if (group) group.style.opacity = "1";
      } else {
        picture.jump(bakeTransform(to, NO_SOURCE));
        void fadeTo(group, 1, FADE, 0);
      }
      void picture.fly(to, still ? FADE : OPEN);
      void fadeTo(scrimRef.current, 1, SCRIM_IN, 0);
    } else if (shownIndex.current === state.index) {
      // Same picture, a new fitted box (its real size arrived, the window resized): the frame
      // eases to it in place, the slide left alone.
      picture.relayout(layout);
      const refit = pagedTo.current === state.index;
      void picture.fly(bakeTransform(to, zoom.current), still ? FADE : refit ? REFIT : OPEN, {
        button: zoom.current.scale,
      });
      if (refit) setMotionKind("refit");
    } else {
      pagedTo.current = state.index;
      setMotionKind("slide");
      // Paging: the new picture takes the fitted frame and slides in from where its peek was;
      // the peeks ride the same strip, so the old picture slides out as the other side's peek —
      // one strip moving, nothing removed and added again.
      zoom.current = NO_ZOOM;
      picture.layout = layout;
      picture.jump(to);
      const out = leaving.current;
      leaving.current = null;
      if (out) {
        const run = ++slideRun.current;
        void fadeTo(group, 1, SLIDE, PEEK_OPACITY);
        void slideIn(stripRef.current, out.dir * slideDistance(out.frame, layout), SLIDE).then(
          () => {
            if (slideRun.current !== run) return;
            setSlideDir(null);
            setEnteringPeek(null);
          },
        );
      } else {
        takeSlide(stripRef.current);
        stop(group, "opacity");
        if (group) group.style.opacity = "1";
      }
    }
    shownIndex.current = state.index;
  }, [isPresent, started, still, picture, thumbnail, fitX, fitY, fitWidth, fitHeight, state.index]);

  // The peeks' entrance belongs to the first open only.
  useEffect(() => {
    if (started) entered.current = true;
  }, [started]);

  // While the viewer is up — its closing flight included, until it is gone — the page behind
  // drops its live backdrop blurs (styles/app.css): re-blurring them under the fading scrim made
  // the close stutter. A closing viewer and the next one may overlap: counted.
  useEffect(() => {
    if (!started) return;
    const root = document.documentElement;
    openViewers += 1;
    root.setAttribute("data-lightbox-open", "");
    return () => {
      openViewers -= 1;
      if (openViewers === 0) root.removeAttribute("data-lightbox-open");
    };
  }, [started]);

  // The page follows the paging (the chat scrolls the post into view).
  const onIndexChange = request.onIndexChange;
  const reported = useRef(state.index);
  useEffect(() => {
    if (reported.current === state.index) return;
    reported.current = state.index;
    onIndexChange?.(state.index);
  }, [state.index, onIndexChange]);

  // Close: shrink back into the thumbnail from wherever the picture is (dragged, zoomed, mid-
  // flight: its speed carries on), or fade.
  const closing = useRef({ index: state.index, safeToRemove });
  closing.current = { index: state.index, safeToRemove };
  useLayoutEffect(() => {
    if (isPresent) return;
    if (!startedRef.current) {
      // Closed before anything showed (Esc while the picture decoded).
      closing.current.safeToRemove?.();
      return;
    }
    const home = still ? null : measureSource(thumbnail(closing.current.index));
    // A slide in flight: its offset becomes the picture's, the strip goes home.
    const slid = takeSlide(stripRef.current);
    if (slid !== 0) {
      const pose = picture.pose();
      picture.jump({ ...pose, x: pose.x + slid });
    }
    zoom.current = NO_ZOOM;
    leaving.current = null;
    setSlideDir(null);
    if (!home) showThumbnail();
    void fadeTo(scrimRef.current, 0, home ? CLOSE : FADE);
    const flight = home
      ? picture.fly(home, CLOSE)
      : Promise.all([
          picture.fly(bakeTransform(picture.pose(), NO_SOURCE), FADE),
          fadeTo(groupRef.current, 0, FADE),
        ]);
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      showThumbnail();
      closing.current.safeToRemove?.();
    };
    const timeout = setTimeout(finish, CLOSE_TIMEOUT_MS);
    void flight.then(finish);
    return () => clearTimeout(timeout);
  }, [isPresent, still, thumbnail, picture, showThumbnail]);

  const close = useCallback(() => {
    const store = useAppStore.getState();
    if (store.lightbox === request) store.closeLightbox();
  }, [request]);

  const dispatch = useCallback(
    (action: LightboxAction) => {
      const next = reduceLightbox(state, action);
      if (next === null) {
        close();
        return;
      }
      const dir = slideDirection(state.index, next.index);
      const current = images[state.index];
      if (dir !== 0 && current && !still && isPresent && started) {
        // The slide starts from the old picture's resting box (its peek takes over from there).
        picture.halt();
        leaving.current = { dir, frame: fitRef.current };
        setSlideDir(dir);
        setEnteringPeek(current.assetId);
      }
      if (next.zoomed !== state.zoomed && dir === 0) {
        zoom.current = next.zoomed ? { x: 0, y: 0, scale: 2 } : NO_ZOOM;
        void picture.fly(restFrame(), SETTLE, { button: zoom.current.scale });
      }
      setState(next);
    },
    [state, close, images, still, isPresent, started, picture, restFrame],
  );

  /** "Alanı düzelt" is open over the picture (features/area-fix): the viewer's keys rest. */
  const [fixing, setFixing] = useState(false);
  const fixingRef = useRef(false);
  fixingRef.current = fixing;

  const command = request.command;
  const runCommand = useCallback(() => {
    if (!command) return;
    const index = state.index;
    close();
    command.run(index);
  }, [command, state.index, close]);

  // A two-finger sideways swipe pages once per gesture.
  const wheel = useRef<{ sum: number; locked: boolean; timer?: ReturnType<typeof setTimeout> }>({
    sum: 0,
    locked: false,
  });
  useEffect(() => () => clearTimeout(wheel.current.timer), []);
  const onWheel = (event: React.WheelEvent) => {
    if (!isPresent || !started || fixing || state.zoomed || state.count < 2) return;
    if (Math.abs(event.deltaX) <= Math.abs(event.deltaY)) return;
    const w = wheel.current;
    w.sum += event.deltaX;
    clearTimeout(w.timer);
    w.timer = setTimeout(() => {
      w.sum = 0;
      w.locked = false;
    }, 180);
    if (w.locked || Math.abs(w.sum) < WHEEL_PAGE) return;
    w.locked = true;
    dispatch({ kind: w.sum > 0 ? "next" : "prev" });
  };

  useEffect(() => {
    if (!isPresent) return;
    const onKey = (event: KeyboardEvent) => {
      if (fixingRef.current) return;
      const action = lightboxKey(event.key);
      if (!action) return;
      event.preventDefault();
      event.stopPropagation();
      // Until the picture shows, only Esc counts.
      if (!started && action.kind !== "close") return;
      dispatch(action);
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [isPresent, started, dispatch]);

  // Drag: pans when zoomed, else drag to dismiss.
  const drag = useRef<{ id: number; x: number; y: number; panX: number; panY: number } | null>(
    null,
  );
  const moved = useRef(false);
  const endDrag = (event: React.PointerEvent, released: boolean) => {
    const d = drag.current;
    if (!d || d.id !== event.pointerId) return;
    drag.current = null;
    if (!moved.current || state.zoomed) return;
    setDragging(false);
    // Sideways far enough: page (the picture slides on from where the drag left it).
    const swipe = released ? swipeDirection(event.clientX - d.x, event.clientY - d.y) : 0;
    if (swipe !== 0 && (swipe > 0 ? canGoNext(state) : canGoPrev(state))) {
      void fadeTo(scrimRef.current, 1, SETTLE);
      dispatch({ kind: swipe > 0 ? "next" : "prev" });
      return;
    }
    if (released && shouldDismiss(event.clientY - d.y, picture.velocityY())) {
      close();
      return;
    }
    void picture.fly(restFrame(), SETTLE);
    void fadeTo(scrimRef.current, 1, SETTLE);
  };

  if (!image) return null;
  const chrome = isPresent && !dragging && started;
  const preview = previewOf(state.index);

  // The neighbours peek in beside the shown picture; they stay mounted (keyed by picture) while
  // paging and ride the slide with it, and only fade while dragging or zoomed.
  const peeks =
    isPresent && started && !still
      ? ([-1, 1] as const).flatMap((dir) => {
          const index = state.index + dir;
          const neighbour = images[index];
          if (!neighbour) return [];
          const rect = peekRect(fit, sizeAt(index), viewport, dir);
          return rect ? [{ dir, index, image: neighbour, rect }] : [];
        })
      : [];
  const peekOpacity = chrome && !state.zoomed ? PEEK_OPACITY : 0;
  const full = imageUrl(image);

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label="Görsel"
      data-lightbox-root=""
      data-started={started ? "" : undefined}
      className={cn("fixed inset-0 z-[100]", !isPresent && "pointer-events-none")}
      style={started ? undefined : { visibility: "hidden" }}
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) close();
      }}
      onWheel={onWheel}
    >
      <div
        ref={scrimRef}
        className="pointer-events-none absolute inset-0 bg-scrim"
        style={{ opacity: 0 }}
      />
      <div ref={stripRef} className="pointer-events-none absolute inset-0 will-change-transform">
        {peeks.map((peek) => {
          const url = imageUrl(peek.image);
          return (
            <Peek
              key={peek.image.assetId}
              dir={peek.dir}
              image={peek.image}
              rect={peek.rect}
              src={isDecoded(url) ? url : (previewOf(peek.index) ?? url)}
              opacity={peekOpacity}
              entering={enteringPeek === peek.image.assetId}
              enter={!entered.current}
              onPage={dispatch}
            />
          );
        })}
        <div ref={groupRef} className="pointer-events-none absolute inset-0">
          {/* biome-ignore lint/a11y/noStaticElementInteractions: the picture is dragged and double-clicked (the keys do the same) */}
          <div
            ref={clipRef}
            data-testid="lightbox-frame"
            data-slide={slideDir ? (slideDir > 0 ? "next" : "prev") : undefined}
            data-motion={motionKind}
            className={cn(
              "pointer-events-auto absolute origin-top-left touch-none overflow-hidden select-none will-change-transform",
              state.zoomed ? "cursor-grab active:cursor-grabbing" : "cursor-zoom-in",
            )}
            style={{ left: fitX, top: fitY, width: fitWidth, height: fitHeight }}
            onDoubleClick={() => dispatch({ kind: "toggleZoom" })}
            onPointerDown={(event: React.PointerEvent<HTMLDivElement>) => {
              if (event.button !== 0 || !isPresent || !started) return;
              event.currentTarget.setPointerCapture?.(event.pointerId);
              drag.current = {
                id: event.pointerId,
                x: event.clientX,
                y: event.clientY,
                panX: zoom.current.x,
                panY: zoom.current.y,
              };
              moved.current = false;
            }}
            onPointerMove={(event: React.PointerEvent<HTMLDivElement>) => {
              const d = drag.current;
              if (!d || d.id !== event.pointerId) return;
              const dx = event.clientX - d.x;
              const dy = event.clientY - d.y;
              if (!moved.current) {
                if (Math.hypot(dx, dy) < 4) return;
                moved.current = true;
                picture.halt();
                stop(scrimRef.current, "opacity", ["opacity"]);
                if (!state.zoomed) setDragging(true);
              }
              if (state.zoomed) {
                zoom.current = { x: d.panX + dx, y: d.panY + dy, scale: 2 };
                picture.jump(restFrame(), 2);
                return;
              }
              const follow = dismissDrag(dx, dy, viewport.height);
              picture.jump(bakeTransform(viewerFrame(fitRef.current), follow), follow.scale);
              if (scrimRef.current) scrimRef.current.style.opacity = String(1 - follow.progress);
            }}
            onPointerUp={(event: React.PointerEvent<HTMLDivElement>) => endDrag(event, true)}
            onPointerCancel={(event: React.PointerEvent<HTMLDivElement>) => endDrag(event, false)}
          >
            {/* Mounted when the zoom starts: whether it starts sharp is decided then. */}
            {started && (
              <FramePicture
                key={image.assetId}
                image={image}
                preview={preview}
                sharp={isDecoded(full) || decodeFailed(full)}
                width={fitWidth}
                height={fitHeight}
                onSize={learnSize}
              />
            )}
          </div>
          {image.playable && command && (
            <button
              ref={buttonRef}
              type="button"
              aria-label={`Oynat: ${command.label}`}
              title={command.label}
              onPointerDown={(event) => event.stopPropagation()}
              onDoubleClick={(event) => event.stopPropagation()}
              onClick={runCommand}
              className="pointer-events-auto absolute top-0 left-0 flex size-16 items-center justify-center rounded-full bg-black/50 text-white backdrop-blur-sm transition-colors will-change-transform hover:bg-black/65"
            >
              <IconPlay size={26} fill="currentColor" strokeWidth={0} className="ml-1" />
            </button>
          )}
        </div>
      </div>
      <motion.div
        className="absolute top-3.5 right-3.5"
        initial={{ opacity: 0 }}
        animate={{ opacity: chrome ? 1 : 0 }}
        transition={{ duration: 0.2 }}
      >
        <IconButton
          icon={<IconClose size={16} strokeWidth={1.75} />}
          label="Kapat"
          shortcut="Esc"
          className="text-white hover:bg-white/10"
          onClick={close}
        />
      </motion.div>
      <motion.div
        className="absolute inset-x-0 bottom-0 flex h-[60px] items-center px-6 text-footnote text-white/80"
        initial={{ opacity: 0 }}
        animate={{ opacity: chrome ? 1 : 0 }}
        transition={{ duration: 0.2 }}
      >
        <span className="w-1/3 truncate">{captionText(image)}</span>
        <div className="flex w-1/3 items-center justify-center gap-4">
          {state.count > 1 && (
            <>
              <IconButton
                icon={<IconChevronLeft size={16} strokeWidth={1.75} />}
                label="Önceki"
                shortcut="←"
                disabled={!canGoPrev(state)}
                className="text-white hover:bg-white/10"
                onClick={() => dispatch({ kind: "prev" })}
              />
              <span className="min-w-[44px] text-center text-body text-white tabular-nums">
                {counterText(state)}
              </span>
              <IconButton
                icon={<IconChevronRight size={16} strokeWidth={1.75} />}
                label="Sonraki"
                shortcut="→"
                disabled={!canGoNext(state)}
                className="text-white hover:bg-white/10"
                onClick={() => dispatch({ kind: "next" })}
              />
            </>
          )}
        </div>
        <div className="flex w-1/3 items-center justify-end gap-1">
          {image.fix && !image.playable && (
            <AreaFixButton key={image.assetId} target={image.fix} onOpen={() => setFixing(true)} />
          )}
          {command && (
            <button
              type="button"
              onClick={runCommand}
              className="no-drag mr-1 flex h-7 items-center gap-1.5 rounded-full bg-white/12 px-3 text-footnote font-medium whitespace-nowrap text-white transition-colors hover:bg-white/20"
            >
              <IconPencil size={13} strokeWidth={1.75} />
              {command.label}
            </button>
          )}
          <a
            href={originalUrl(image)}
            download
            aria-label="İndir"
            className="no-drag flex size-7 items-center justify-center rounded-full text-white hover:bg-white/10"
          >
            <IconDownload size={16} strokeWidth={1.75} />
          </a>
          <IconButton
            icon={<IconCopy size={15} strokeWidth={1.75} />}
            label="Görseli kopyala"
            className="text-white hover:bg-white/10"
            onClick={() => void copyImage(originalUrl(image))}
          />
        </div>
      </motion.div>
      {fixing && image.fix && (
        <AreaFix key={image.assetId} target={image.fix} onClose={() => setFixing(false)} />
      )}
    </div>
  );
}

async function copyImage(url: string): Promise<void> {
  try {
    const blob = await (await fetch(url)).blob();
    if (typeof ClipboardItem !== "undefined" && blob.type === "image/png") {
      await navigator.clipboard.write([new ClipboardItem({ [blob.type]: blob })]);
      useAppStore.getState().showToast({ message: "Görsel kopyalandı" });
      return;
    }
    const bitmap = await createImageBitmap(blob);
    const canvas = document.createElement("canvas");
    canvas.width = bitmap.width;
    canvas.height = bitmap.height;
    canvas.getContext("2d")?.drawImage(bitmap, 0, 0);
    const png = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, "image/png"));
    if (png) await navigator.clipboard.write([new ClipboardItem({ "image/png": png })]);
    useAppStore.getState().showToast({ message: "Görsel kopyalandı" });
  } catch {
    useAppStore.getState().showToast({ message: "Görsel kopyalanamadı", tone: "danger" });
  }
}

/**
 * The shown picture, laid out once at the fitted size (the motion only moves and scales it): the
 * full picture, decoded before it shows — one source from the first frame to the last. Only when
 * its decode was not done in time (`DECODE_WAIT_MS`) does the thumbnail stand in under it, and
 * the full picture fades in over it once decoded (then the thumbnail goes).
 */
const FramePicture = memo(function FramePicture({
  image,
  preview,
  sharp,
  width,
  height,
  onSize,
}: {
  image: LightboxImage;
  preview: string | undefined;
  /** The full picture is decoded. */
  sharp: boolean;
  width: number;
  height: number;
  onSize(assetId: string, size: Size): void;
}) {
  const full = imageUrl(image);
  // Decided once, when the picture first shows.
  const [late] = useState(() => !sharp);
  const [standIn, setStandIn] = useState(() => late && !!preview && preview !== full);
  const fullRef = useRef<HTMLImageElement>(null);
  useLayoutEffect(() => {
    if (!late || !sharp) return;
    void fadeTo(fullRef.current, 1, SHARPEN, 0).then(() => setStandIn(false));
  }, [late, sharp]);
  const layer =
    "pointer-events-none absolute top-0 left-0 max-w-none origin-top-left object-cover will-change-transform";
  return (
    <>
      {standIn && (
        <img
          src={preview}
          alt=""
          aria-hidden="true"
          draggable={false}
          data-lightbox-layer=""
          data-lightbox-preview=""
          className={layer}
          style={{ width, height, background: image.background }}
        />
      )}
      <img
        ref={fullRef}
        src={full}
        alt={image.caption ?? ""}
        draggable={false}
        // Decoded ahead: drawn in the first frame it shows in, never a blank frame first.
        decoding={late ? "async" : "sync"}
        data-lightbox-layer=""
        data-lightbox-picture=""
        className={layer}
        style={{
          width,
          height,
          background: image.background,
          opacity: late ? 0 : undefined,
        }}
        // Its real size, when nothing told it earlier (no metadata, not decoded ahead).
        onLoad={(event) => {
          const size = naturalSizeOf(event.currentTarget);
          if (size) onSize(image.assetId, size);
        }}
      />
    </>
  );
});

/** A neighbour at the window's edge (its peek): faded, brighter under the pointer; a click
 *  pages to it. Its opacity runs on the compositor too. */
const Peek = memo(function Peek({
  dir,
  image,
  rect,
  src,
  opacity,
  entering,
  enter,
  onPage,
}: {
  dir: 1 | -1;
  image: LightboxImage;
  rect: Rect;
  src: string;
  /** Its resting opacity now (0 while dragging, zoomed or closing). */
  opacity: number;
  /** The picture that just left the middle: from fully visible down to its peek. */
  entering: boolean;
  /** The first open: it comes in from further out once the picture has grown. */
  enter: boolean;
  onPage(action: LightboxAction): void;
}) {
  const ref = useRef<HTMLButtonElement>(null);
  const hovered = useRef(false);
  const target = useRef(opacity);
  target.current = opacity;
  // Its entrance, once (keyed by picture).
  const [first] = useState(() => ({ entering, enter }));
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    if (first.entering) void fadeTo(el, target.current, SLIDE, 1);
    else if (first.enter) enterFrom(el, dir * PEEK_ENTER_FROM, target.current, PEEK_ENTER);
    else el.style.opacity = String(target.current);
  }, [first, dir]);
  const mounted = useRef(false);
  useEffect(() => {
    if (!mounted.current) {
      mounted.current = true;
      return;
    }
    void fadeTo(
      ref.current,
      hovered.current && opacity > 0 ? PEEK_HOVER_OPACITY : opacity,
      PEEK_FADE,
    );
  }, [opacity]);
  return (
    <button
      ref={ref}
      type="button"
      aria-label={dir > 0 ? "Sonraki görsel" : "Önceki görsel"}
      data-testid={dir > 0 ? "lightbox-peek-next" : "lightbox-peek-prev"}
      className="pointer-events-auto absolute cursor-pointer overflow-hidden select-none will-change-transform"
      style={{
        left: rect.x,
        top: rect.y,
        width: rect.width,
        height: rect.height,
        borderRadius: VIEWER_RADIUS,
        background: image.background,
        opacity: 0,
      }}
      onPointerEnter={() => {
        hovered.current = true;
        if (target.current > 0) void fadeTo(ref.current, PEEK_HOVER_OPACITY, PEEK_FADE);
      }}
      onPointerLeave={() => {
        hovered.current = false;
        void fadeTo(ref.current, target.current, PEEK_FADE);
      }}
      onClick={() => onPage({ kind: dir > 0 ? "next" : "prev" })}
    >
      <img
        src={src}
        alt=""
        draggable={false}
        decoding="async"
        className="pointer-events-none absolute inset-0 size-full object-cover"
      />
    </button>
  );
});
