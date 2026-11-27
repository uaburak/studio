// Full-window image viewer (Wecra "Lightbox") with the Photos zoom: the picture grows out of its
// thumbnail — same place, size, crop and corner radius — into the fitted frame while the window
// dims (scrim 85 %), and shrinks back into it on close; with no thumbnail on screen (gone,
// scrolled away) it fades instead. Drag it down to dismiss: it follows and shrinks while the scrim
// clears; let go far enough (or flick) and it closes, else it springs back. "‹ 2 / 5 ›" at the
// bottom with the caption on the left and download / copy on the right, ✕ top right; ←/→ page,
// Space or double-click zooms (drag pans), Esc, ✕ or a click outside closes.
// Paging (‹ ›, ←/→, a sideways drag or a two-finger swipe) slides: the old picture goes out to one
// side while the new one comes in from the other, side by side (~300 ms ease-out; reduced motion:
// an instant swap). The neighbours are fetched ahead, and while a full picture is still loading
// its already-loaded thumbnail (`preview`, or the grid tile's own `<img>`) fills the frame, scaled,
// and is swapped for the sharp one in place. A request may bring its own command ("Düzenle" on the
// Profil) and Reels covers carry a play button that runs it. The previous and next pictures peek
// in at the window's edges, faded (`PEEK_OPACITY`), where a slide brings them in from; a click on
// one slides to it. A request may follow the paging (`onIndexChange`): the chat scrolls the
// shown picture's thumbnail into view, so closing zooms back into it.
//
// The frame animates its real box (left/top/width/height + corner radii) and the picture always
// covers it, so the crop morphs from the thumbnail's to the whole picture without stretching.
// Drag and zoom are transforms on top, folded into the box when it closes. Thumbnails come from
// `useImageZoom` / `<ZoomableImage>` (ui/zoomable-image.tsx).
import {
  AnimatePresence,
  animate,
  type MotionValue,
  motion,
  motionValue,
  usePresence,
  useReducedMotion,
  useTransform,
  type ValueAnimationTransition,
} from "motion/react";
import { memo, useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { assetUrl, imageUrl } from "../../lib/api.ts";
import {
  bakeTransform,
  canGoNext,
  canGoPrev,
  captionText,
  counterText,
  dismissDrag,
  type Frame,
  fitRect,
  type LightboxAction,
  type LightboxImage,
  type LightboxState,
  lightboxKey,
  neighbourIndices,
  PEEK_HOVER_OPACITY,
  PEEK_OPACITY,
  peekRect,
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

type Size = { width: number; height: number };

// Motion follows Apple's springs (SwiftUI's .smooth / .snappy): physical, no fixed duration or
// linear tail — they start fast and settle softly; a touch of bounce only where a picture lands.
const OPEN: ValueAnimationTransition<number> = {
  type: "spring",
  visualDuration: 0.26,
  bounce: 0.1,
};
/** First open: once the picture has grown out of its thumbnail, the neighbours slide in from
 *  the sides (this far further out) into their peeks. */
const PEEK_ENTER_FROM = 140;
const PEEK_ENTER = { type: "spring", visualDuration: 0.42, bounce: 0, delay: 0.12 } as const;
/** A peek under the pointer brightening, and peeks fading while dragging. */
const PEEK_FADE = { type: "spring", visualDuration: 0.22, bounce: 0 } as const;
const CLOSE: ValueAnimationTransition<number> = {
  type: "spring",
  visualDuration: 0.24,
  bounce: 0,
};
/** Springing back after a drag, zooming in and out. */
const SETTLE: ValueAnimationTransition<number> = {
  type: "spring",
  visualDuration: 0.3,
  bounce: 0.2,
};
const FADE: ValueAnimationTransition<number> = { type: "spring", visualDuration: 0.2, bounce: 0 };
/** A paged-to picture whose size became known later: the frame eases to it in place (never the
 *  opening spring, which read as the picture opening again). */
const REFIT: ValueAnimationTransition<number> = { type: "spring", visualDuration: 0.22, bounce: 0 };
/** Paging: Apple's paging feel — the strip leaves at once and glides into place (an expo
 *  ease-out curve: no slow start like a spring from rest, a long soft landing, no overshoot).
 *  The opacity rides the same curve so it stays in step. */
const SLIDE: ValueAnimationTransition<number> = {
  duration: SLIDE_DURATION_S,
  ease: [0.16, 1, 0.3, 1],
};
/** A two-finger swipe pages once it has gone this far sideways (then waits for a pause). */
const WHEEL_PAGE = 60;
/** Where the picture starts (and ends) with no thumbnail: slightly smaller, faded. */
const NO_SOURCE = { x: 0, y: 0, scale: 0.92 };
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

/** The frame's box and corner radii as motion values. */
type FrameValues = MotionValue<number>[]; // x, y, width, height, tl, tr, br, bl

const frameList = (f: Frame) => [f.x, f.y, f.width, f.height, ...f.radius];
const frameValues = (f: Frame): FrameValues => frameList(f).map((n) => motionValue(n));
const frameOf = (v: FrameValues): Frame => {
  const [x = 0, y = 0, width = 0, height = 0, tl = 0, tr = 0, br = 0, bl = 0] = v.map((m) =>
    m.get(),
  );
  return { x, y, width, height, radius: [tl, tr, br, bl] };
};
function jumpFrame(v: FrameValues, f: Frame) {
  for (const [i, n] of frameList(f).entries()) v[i]?.jump(n);
}
function animateFrame(v: FrameValues, f: Frame, transition: ValueAnimationTransition<number>) {
  return Promise.all(
    frameList(f).map((n, i) => (v[i] ? animate(v[i], n, transition).finished : null)),
  );
}

/** A picture's size for fitting: its known size (the asset's metadata) first, so the frame never
 *  re-fits when the full picture arrives; else the full picture's own size once loaded; else the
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
  const [natural, setNatural] = useState<Record<string, Size>>({});
  /** Thumbnails' shapes (width / height) for pictures with no known size. */
  const [aspects, setAspects] = useState<Record<string, number>>({});
  /** The frame's last move (tests read it): the opening flight, a slide, or an in-place refit. */
  const [motionKind, setMotionKind] = useState<"open" | "slide" | "refit">("open");
  /** Opening or closing flight: the frame's box changes every frame, so it shows the small
   *  thumbnail the grid already decoded — the GPU resampling the full picture at each size made
   *  opening and closing stutter. The sharp picture takes over once it has landed. */
  const [flying, setFlying] = useState(!still);
  /** Full pictures (by URL) that have loaded: their stand-in thumbnail can go. */
  const [loaded, setLoaded] = useState<Record<string, true>>({});
  const markLoaded = useCallback((url: string) => {
    setLoaded((l) => (l[url] ? l : { ...l, [url]: true }));
  }, []);
  /** The shown picture loaded: its stand-in goes, and its real size is kept (stable callback, so
   *  the memoised picture does not re-render on every paging). */
  const onFrameLoaded = useCallback(
    (url: string, el: HTMLImageElement) => {
      markLoaded(url);
      const id = images.find((i) => imageUrl(i) === url)?.assetId;
      const size = naturalSizeOf(el);
      if (id && size) setNatural((n) => (n[id] ? n : { ...n, [id]: size }));
    },
    [images, markLoaded],
  );
  /** Paging in flight: its direction (tests and styling read it), cleared when it lands. */
  const [slideDir, setSlideDir] = useState<1 | -1 | null>(null);
  /** The page being left: where its picture was (the slide starts from there). */
  const leaving = useRef<{ dir: 1 | -1; frame: Frame } | null>(null);
  /** The picture that just left the middle: its peek starts fully visible and fades to the
   *  peek's opacity (it is the same picture moving to the side, not a new one). */
  const [enteringPeek, setEnteringPeek] = useState<string | null>(null);
  const slideRun = useRef(0);
  /** After the opening: a peek that mounts later (a new neighbour) shows at once, no fade-in. */
  const openedRef = useRef(false);
  useEffect(() => {
    openedRef.current = true;
  }, []);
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

  // The moving picture: its frame (from the thumbnail at first), opacity (fades without one),
  // the scrim, and the drag / zoom transform.
  const [v] = useState(() => {
    const from = still ? null : measureSource(thumbnail(state.index));
    return {
      frame: frameValues(from ?? bakeTransform(viewerFrame(fit), NO_SOURCE)),
      opacity: motionValue(from ? 1 : 0),
      scrim: motionValue(0),
      x: motionValue(0),
      y: motionValue(0),
      scale: motionValue(1),
    };
  });

  /** The peeks ride the slide: the frame's offset, through its own value (a motion value
   *  bound to several elements only drives one of them). */
  const peekX = useTransform(v.x, (x) => x);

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
    if (still || el === hidden.current) return;
    showThumbnail();
    concealSource(el);
    hidden.current = el;
  }, [isPresent, still, thumbnail, images, state.index, showThumbnail]);
  useEffect(() => showThumbnail, [showThumbnail]);

  // Open: fly to the fitted frame. Later: follow it (the picture's real size arrived, the window
  // resized) — or jump to it when paging.
  const shownIndex = useRef<number | null>(null);
  /** The index the viewer paged to (null: still the one it opened on). */
  const pagedTo = useRef<number | null>(null);
  useLayoutEffect(() => {
    if (!isPresent) return;
    const to = viewerFrame({ x: fitX, y: fitY, width: fitWidth, height: fitHeight });
    if (shownIndex.current === state.index && pagedTo.current === state.index) {
      // A paged-to picture's size changed (its full picture arrived): ease the frame to it in
      // place, leaving the slide (`x`) alone.
      void animateFrame(v.frame, to, still ? FADE : REFIT);
      setMotionKind("refit");
    } else if (shownIndex.current === null || shownIndex.current === state.index) {
      void animateFrame(v.frame, to, still ? FADE : OPEN).then(() => setFlying(false));
    } else {
      pagedTo.current = state.index;
      setMotionKind("slide");
      // Paging: the new picture takes the fitted frame and slides in from where its peek was;
      // the peeks ride the same offset (`v.x`), so the old picture slides out as the other
      // side's peek — one strip moving, nothing removed and added again.
      jumpFrame(v.frame, to);
      v.y.jump(0);
      v.scale.jump(1);
      const out = leaving.current;
      leaving.current = null;
      if (out) {
        const run = ++slideRun.current;
        const distance = slideDistance(out.frame, to);
        v.x.jump(out.dir * distance);
        v.opacity.jump(PEEK_OPACITY);
        void animate(v.opacity, 1, SLIDE);

        void animate(v.x, 0, SLIDE).finished.then(() => {
          if (slideRun.current !== run) return;
          setSlideDir(null);
          setEnteringPeek(null);
        });
      } else {
        v.x.jump(0);
      }
    }
    shownIndex.current = state.index;
  }, [isPresent, still, v, fitX, fitY, fitWidth, fitHeight, state.index]);

  // While the viewer is up — its closing flight included, until it is gone — the page behind
  // drops its live backdrop blurs (styles/app.css): re-blurring them under the fading scrim made
  // the close stutter. A closing viewer and the next one may overlap: counted.
  useEffect(() => {
    const root = document.documentElement;
    openViewers += 1;
    root.setAttribute("data-lightbox-open", "");
    return () => {
      openViewers -= 1;
      if (openViewers === 0) root.removeAttribute("data-lightbox-open");
    };
  }, []);

  // The page follows the paging (the chat scrolls the post into view).
  const onIndexChange = request.onIndexChange;
  const reported = useRef(state.index);
  useEffect(() => {
    if (reported.current === state.index) return;
    reported.current = state.index;
    onIndexChange?.(state.index);
  }, [state.index, onIndexChange]);

  useEffect(() => {
    animate(v.scrim, 1, { duration: 0.2, ease: "easeOut" });
    animate(v.opacity, 1, FADE);
  }, [v]);

  // Close: shrink back into the thumbnail from wherever the picture is (dragged, zoomed), or fade.
  const closing = useRef({ index: state.index, safeToRemove });
  closing.current = { index: state.index, safeToRemove };
  useEffect(() => {
    if (isPresent) return;
    const home = still ? null : measureSource(thumbnail(closing.current.index));
    const from = bakeTransform(frameOf(v.frame), {
      x: v.x.get(),
      y: v.y.get(),
      scale: v.scale.get(),
    });
    v.x.jump(0);
    v.y.jump(0);
    v.scale.jump(1);
    jumpFrame(v.frame, from);
    leaving.current = null;
    setSlideDir(null);
    if (!home) showThumbnail();
    animate(v.scrim, 0, home ? CLOSE : FADE);
    setFlying(true);
    const flight = home
      ? animateFrame(v.frame, home, CLOSE)
      : Promise.all([
          animateFrame(v.frame, bakeTransform(from, NO_SOURCE), FADE),
          animate(v.opacity, 0, FADE).finished,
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
  }, [isPresent, still, thumbnail, v, showThumbnail]);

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
      if (dir !== 0 && current && !still && isPresent) {
        // The slide starts from the old picture's resting box (its peek takes over from there).
        for (const m of [v.x, v.y, v.scale, v.opacity]) m.stop();
        v.opacity.jump(1);
        leaving.current = { dir, frame: frameOf(v.frame) };
        setSlideDir(dir);
        setEnteringPeek(current.assetId);
      }
      if (next.zoomed !== state.zoomed && dir === 0) {
        animate(v.scale, next.zoomed ? 2 : 1, SETTLE);
        if (!next.zoomed) {
          animate(v.x, 0, SETTLE);
          animate(v.y, 0, SETTLE);
        }
      }
      setState(next);
    },
    [state, close, v, images, still, isPresent],
  );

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
    if (!isPresent || state.zoomed || state.count < 2) return;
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
      const action = lightboxKey(event.key);
      if (!action) return;
      event.preventDefault();
      event.stopPropagation();
      dispatch(action);
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [isPresent, dispatch]);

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
      animate(v.scrim, 1, SETTLE);
      dispatch({ kind: swipe > 0 ? "next" : "prev" });
      return;
    }
    if (released && shouldDismiss(event.clientY - d.y, v.y.getVelocity())) {
      close();
      return;
    }
    animate(v.x, 0, SETTLE);
    animate(v.y, 0, SETTLE);
    animate(v.scale, 1, SETTLE);
    animate(v.scrim, 1, SETTLE);
  };

  if (!image) return null;
  const chrome = isPresent && !dragging;
  const preview = previewOf(state.index);
  const preload = neighbourIndices(state.index, images.length).flatMap((i) => {
    const neighbour = images[i];
    if (!neighbour) return [];
    const full = imageUrl(neighbour);
    const small = loaded[full] ? undefined : previewOf(i);
    const items = [{ url: full, assetId: neighbour.assetId, full: true }];
    return small && small !== full
      ? [{ url: small, assetId: neighbour.assetId, full: false }, ...items]
      : items;
  });

  // The neighbours peek in beside the shown picture; they stay mounted (keyed by picture) while
  // paging and ride the slide with it, and only fade while dragging or zoomed.
  const peeks =
    isPresent && !still
      ? ([-1, 1] as const).flatMap((dir) => {
          const index = state.index + dir;
          const neighbour = images[index];
          if (!neighbour) return [];
          const rect = peekRect(fit, sizeAt(index), viewport, dir);
          return rect ? [{ dir, index, image: neighbour, rect }] : [];
        })
      : [];
  const peekOpacity = chrome && !state.zoomed ? PEEK_OPACITY : 0;

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label="Görsel"
      data-lightbox-root=""
      className={cn("fixed inset-0 z-[100]", !isPresent && "pointer-events-none")}
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) close();
      }}
      onWheel={onWheel}
    >
      <motion.div
        className="pointer-events-none absolute inset-0 bg-scrim"
        style={{ opacity: v.scrim }}
      />
      {peeks.map((peek) => (
        <motion.button
          key={peek.image.assetId}
          type="button"
          aria-label={peek.dir > 0 ? "Sonraki görsel" : "Önceki görsel"}
          data-testid={peek.dir > 0 ? "lightbox-peek-next" : "lightbox-peek-prev"}
          className="absolute cursor-pointer overflow-hidden select-none will-change-transform"
          initial={
            enteringPeek === peek.image.assetId
              ? { opacity: 1, marginLeft: 0 }
              : openedRef.current
                ? { opacity: PEEK_OPACITY, marginLeft: 0 }
                : // First open: from further out, after the picture has grown.
                  { opacity: 0, marginLeft: peek.dir * PEEK_ENTER_FROM }
          }
          animate="rest"
          whileHover={peekOpacity > 0 ? "hover" : undefined}
          variants={{
            rest: { opacity: peekOpacity, marginLeft: 0 },
            hover: { opacity: peekOpacity > 0 ? PEEK_HOVER_OPACITY : 0, marginLeft: 0 },
          }}
          transition={
            enteringPeek === peek.image.assetId ? SLIDE : openedRef.current ? PEEK_FADE : PEEK_ENTER
          }
          style={{
            left: peek.rect.x,
            top: peek.rect.y,
            width: peek.rect.width,
            height: peek.rect.height,
            borderRadius: VIEWER_RADIUS,
            background: peek.image.background,
            x: peekX,
          }}
          onClick={() => dispatch({ kind: peek.dir > 0 ? "next" : "prev" })}
        >
          <Picture
            image={peek.image}
            preview={previewOf(peek.index)}
            isLoaded={!!loaded[imageUrl(peek.image)]}
            onLoaded={markLoaded}
          />
        </motion.button>
      ))}
      <motion.div
        data-testid="lightbox-frame"
        data-slide={slideDir ? (slideDir > 0 ? "next" : "prev") : undefined}
        data-motion={motionKind}
        className={cn(
          "absolute touch-none overflow-hidden select-none will-change-transform",
          state.zoomed ? "cursor-grab active:cursor-grabbing" : "cursor-zoom-in",
        )}
        style={{
          left: v.frame[0],
          top: v.frame[1],
          width: v.frame[2],
          height: v.frame[3],
          borderTopLeftRadius: v.frame[4],
          borderTopRightRadius: v.frame[5],
          borderBottomRightRadius: v.frame[6],
          borderBottomLeftRadius: v.frame[7],
          x: v.x,
          y: v.y,
          scale: v.scale,
          opacity: v.opacity,
          background: image.background,
        }}
        onDoubleClick={() => dispatch({ kind: "toggleZoom" })}
        onPointerDown={(event: React.PointerEvent<HTMLDivElement>) => {
          if (event.button !== 0 || !isPresent) return;
          event.currentTarget.setPointerCapture?.(event.pointerId);
          drag.current = {
            id: event.pointerId,
            x: event.clientX,
            y: event.clientY,
            panX: v.x.get(),
            panY: v.y.get(),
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
            for (const m of [v.x, v.y, v.scale, v.scrim]) m.stop();
            if (!state.zoomed) setDragging(true);
          }
          if (state.zoomed) {
            v.x.set(d.panX + dx);
            v.y.set(d.panY + dy);
            return;
          }
          const follow = dismissDrag(dx, dy, viewport.height);
          v.x.set(follow.x);
          v.y.set(follow.y);
          v.scale.set(follow.scale);
          v.scrim.set(1 - follow.progress);
        }}
        onPointerUp={(event: React.PointerEvent<HTMLDivElement>) => endDrag(event, true)}
        onPointerCancel={(event: React.PointerEvent<HTMLDivElement>) => endDrag(event, false)}
      >
        <Picture
          image={image}
          preview={preview}
          isLoaded={!flying && !!loaded[imageUrl(image)]}
          onLoaded={onFrameLoaded}
        />

        {image.playable && command && (
          <button
            type="button"
            aria-label={`Oynat: ${command.label}`}
            title={command.label}
            onPointerDown={(event) => event.stopPropagation()}
            onDoubleClick={(event) => event.stopPropagation()}
            onClick={runCommand}
            className="absolute top-1/2 left-1/2 flex size-16 -translate-x-1/2 -translate-y-1/2 items-center justify-center rounded-full bg-black/50 text-white backdrop-blur-sm transition-colors hover:bg-black/65"
          >
            <IconPlay size={26} fill="currentColor" strokeWidth={0} className="ml-1" />
          </button>
        )}
      </motion.div>
      {/* The neighbours, fetched ahead so a slide has its picture at once. */}
      <div
        aria-hidden="true"
        data-testid="lightbox-preload"
        className="pointer-events-none absolute size-px overflow-hidden opacity-0"
      >
        {preload.map((item) => (
          <img
            key={item.url}
            src={item.url}
            alt=""
            decoding="async"
            onLoad={(event) => {
              // Decoded ahead too, so the slide never waits on a decode on the main thread.
              void event.currentTarget.decode?.().catch(() => {});
              markLoaded(item.url);
              // A neighbour's real size, known before it is paged to: no refit after the slide.
              const size = item.full ? naturalSizeOf(event.currentTarget) : null;
              if (size) setNatural((n) => (n[item.assetId] ? n : { ...n, [item.assetId]: size }));
            }}
          />
        ))}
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

/** The picture in a frame: the full one, with its loaded thumbnail scaled under it (and the full
 *  one hidden) until the full one has loaded — then the sharp one shows in the same place. */
/** The picture in a frame: the full one, with its loaded thumbnail scaled under it (and the full
 *  one hidden) until the full one has loaded — then the sharp one shows in the same place.
 *  Memoised and checked once per picture (not on every render), so paging re-renders nothing
 *  that did not change. */
const Picture = memo(function Picture({
  image,
  preview,
  isLoaded,
  onLoaded,
}: {
  image: LightboxImage;
  preview: string | undefined;
  isLoaded: boolean;
  onLoaded(url: string, el: HTMLImageElement): void;
}) {
  const full = imageUrl(image);
  const waiting = !!preview && preview !== full && !isLoaded;
  const imgRef = useRef<HTMLImageElement>(null);
  // Already in the cache (fetched ahead): no stand-in — checked once when the picture changes.
  useLayoutEffect(() => {
    const el = imgRef.current;
    if (el?.complete && el.naturalWidth > 0 && !isLoaded) onLoaded(full, el);
  }, [full]);
  return (
    <>
      {waiting && (
        <img
          src={preview}
          alt=""
          aria-hidden="true"
          draggable={false}
          data-lightbox-preview=""
          decoding="async"
          className="pointer-events-none absolute inset-0 size-full object-cover"
        />
      )}
      <img
        key={image.assetId}
        ref={imgRef}
        src={full}
        alt={image.caption ?? ""}
        draggable={false}
        decoding="async"
        onLoad={(event) => onLoaded(full, event.currentTarget)}
        style={waiting ? { opacity: 0 } : undefined}
        className="pointer-events-none absolute inset-0 size-full object-cover"
      />
    </>
  );
});
