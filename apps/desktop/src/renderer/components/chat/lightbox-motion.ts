// The image viewer's motion on the compositor (chat/lightbox.tsx). Every move of the picture is a
// Web Animation of `transform` on two layers that never change size — the clip box (moved and
// scaled, unevenly, onto the frame's box) and the full picture inside it (scaled evenly, covering
// the box) — plus `opacity`. Chromium runs those on its compositor thread: the picture moves at
// the display's rate whatever the page's main thread is doing, with no layout and no re-drawing
// of the picture at each size. Springs keep Apple's feel (motion's own spring, sampled per
// frame into the keyframes). Only the corner radius is a main-thread value (a rounded clip cannot
// be scaled unevenly): it is animated only when it changes in the clip box's own units (a crop
// morphing), and then costs a tiny mask, never the picture.
//
// Where Web Animations are missing (jsdom), everything lands at once.
import { spring } from "motion/react";
import {
  type Frame,
  type FrameTransforms,
  frameTransforms,
  mixFrame,
  type Rect,
} from "../../lib/lightbox.ts";

/** A spring like motion's (`visualDuration` in seconds, `bounce` 0…1), optionally delayed (s). */
export interface SpringCurve {
  visualDuration: number;
  bounce: number;
  delay?: number;
}

/** Keyframes are sampled at 120 Hz (the fastest Mac screens). */
const STEP_MS = 1000 / 120;
/** The spring runs over 0…1000 so motion's rest thresholds (in units) are fine-grained. */
const UNITS = 1000;
const MAX_MS = 3000;

/** A spring 0 → 1 sampled at even times (`STEP_MS`). */
export interface Track {
  ms: number;
  delayMs: number;
  points: number[];
}

/** Samples `curve` from 0 to 1, starting with `velocity` (progress per second). */
export function springTrack(curve: SpringCurve, velocity = 0): Track {
  const generator = spring({
    keyframes: [0, UNITS],
    velocity: velocity * UNITS,
    visualDuration: curve.visualDuration,
    bounce: curve.bounce,
  });
  const points: number[] = [];
  for (let t = 0; t <= MAX_MS; t += STEP_MS) {
    const state = generator.next(t);
    if (state.done) break;
    points.push(state.value / UNITS);
  }
  points.push(1);
  if (points.length === 1) points.unshift(0);
  return { ms: (points.length - 1) * STEP_MS, delayMs: (curve.delay ?? 0) * 1000, points };
}

/** Progress of `track` `ms` after it started (its delay included). */
export function progressAt(track: Track, ms: number): number {
  const t = (ms - track.delayMs) / STEP_MS;
  if (t <= 0) return track.points[0] ?? 0;
  const i = Math.floor(t);
  const a = track.points[i];
  const b = track.points[i + 1];
  if (a === undefined) return 1;
  if (b === undefined) return a;
  return a + (b - a) * (t - i);
}

const offsets = (track: Track) =>
  track.points.map((_, i, all) => (all.length > 1 ? i / (all.length - 1) : 1));

// --- one value of an element at a time ------------------------------------------------------------

type Values = Record<string, string>;
const running = new WeakMap<Element, Map<string, Animation>>();

function channels(el: Element): Map<string, Animation> {
  let map = running.get(el);
  if (!map) {
    map = new Map();
    running.set(el, map);
  }
  return map;
}

/** Whether `el` can run Web Animations (not in jsdom). */
export function canAnimate(el: Element | null | undefined): el is HTMLElement {
  return !!el && typeof (el as HTMLElement).animate === "function";
}

function setInline(el: HTMLElement, values: Values) {
  for (const [key, value] of Object.entries(values)) {
    if (key === "offset" || key === "easing" || key === "composite") continue;
    el.style.setProperty(
      key.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`),
      value,
    );
  }
}

/** Stops `channel` of `el` where it is: its current values are written inline first. */
export function stop(el: HTMLElement | null | undefined, channel: string, keep?: string[]): void {
  if (!el) return;
  const map = running.get(el);
  const animation = map?.get(channel);
  if (!animation) return;
  if (keep?.length) {
    const style = getComputedStyle(el);
    const values: Values = {};
    for (const key of keep) values[key] = style.getPropertyValue(key);
    setInline(el, values);
  }
  animation.cancel();
  map?.delete(channel);
}

/**
 * Runs `frames` on `el` as its `channel` (a new run replaces the running one). At the end the
 * last frame is written inline and the animation dropped, in the same frame (no flash).
 * Resolves true when it ran to the end, false when replaced or stopped.
 */
export function play(
  el: HTMLElement | null | undefined,
  channel: string,
  frames: Values[],
  options: { duration: number; delay?: number; easing?: string },
): Promise<boolean> {
  if (!el) return Promise.resolve(false);
  stop(el, channel);
  const last = frames[frames.length - 1] ?? {};
  if (!canAnimate(el) || options.duration <= 0) {
    setInline(el, last);
    return Promise.resolve(true);
  }
  const animation = el.animate(frames as Keyframe[], {
    duration: options.duration,
    delay: options.delay ?? 0,
    easing: options.easing ?? "linear",
    fill: "both",
  });
  const map = channels(el);
  map.set(channel, animation);
  return animation.finished.then(
    () => {
      if (map.get(channel) !== animation) return false;
      setInline(el, last);
      animation.cancel();
      map.delete(channel);
      return true;
    },
    () => false,
  );
}

/** The opacity `el` shows now (a running fade included). */
function opacityOf(el: HTMLElement): number {
  const value = Number.parseFloat(getComputedStyle(el).opacity);
  return Number.isFinite(value) ? value : 1;
}

/** An ease curve (cubic-bezier) with its length in seconds. */
export interface EaseCurve {
  duration: number;
  ease: readonly [number, number, number, number];
  delay?: number;
}

const bezier = (e: EaseCurve["ease"]) => `cubic-bezier(${e.join(", ")})`;

/** Fades `el` from where it is to `to` along `curve` (on the compositor). */
export function fadeTo(
  el: HTMLElement | null | undefined,
  to: number,
  curve: SpringCurve | EaseCurve,
  from?: number,
): Promise<boolean> {
  if (!el) return Promise.resolve(false);
  const start = from ?? opacityOf(el);
  if ("ease" in curve) {
    return play(el, "opacity", [{ opacity: String(start) }, { opacity: String(to) }], {
      duration: curve.duration * 1000,
      delay: (curve.delay ?? 0) * 1000,
      easing: bezier(curve.ease),
    });
  }
  const track = springTrack(curve);
  const at = offsets(track);
  return play(
    el,
    "opacity",
    track.points.map((p, i) => ({
      offset: String(at[i]),
      opacity: String(start + (to - start) * p),
    })),
    { duration: track.ms, delay: track.delayMs },
  );
}

/** Slides `el` sideways from `fromX` px to its place along `curve`. */
export function slideIn(el: HTMLElement | null | undefined, fromX: number, curve: EaseCurve) {
  return play(
    el,
    "transform",
    [{ transform: `translateX(${fromX}px)` }, { transform: "translateX(0px)" }],
    {
      duration: curve.duration * 1000,
      delay: (curve.delay ?? 0) * 1000,
      easing: bezier(curve.ease),
    },
  );
}

/** Where `el` is slid to now (px), and stops it there at 0 (the offset is handed to the caller). */
export function takeSlide(el: HTMLElement | null | undefined): number {
  if (!el) return 0;
  const transform = getComputedStyle(el).transform;
  let x = 0;
  if (transform && transform !== "none" && typeof DOMMatrix !== "undefined") {
    try {
      x = new DOMMatrix(transform).m41;
    } catch {
      x = 0;
    }
  }
  stop(el, "transform");
  el.style.transform = "translateX(0px)";
  return x;
}

/** A peek coming in on the first open: from `dx` further out and invisible, to its place and
 *  `opacity`, along `curve`. */
export function enterFrom(
  el: HTMLElement | null | undefined,
  dx: number,
  opacity: number,
  curve: SpringCurve,
): void {
  const track = springTrack(curve);
  const at = offsets(track);
  const options = { duration: track.ms, delay: track.delayMs };
  void play(
    el,
    "transform",
    track.points.map((p, i) => ({
      offset: String(at[i]),
      transform: `translateX(${dx * (1 - p)}px)`,
    })),
    options,
  );
  // Its own channel: a hover meanwhile takes the opacity over from where it is.
  void play(
    el,
    "opacity",
    track.points.map((p, i) => ({
      offset: String(at[i]),
      opacity: String(opacity * Math.min(1, Math.max(0, p))),
    })),
    options,
  );
}

// --- the picture ----------------------------------------------------------------------------------

/** The play button's size (a Reels cover): centred on the frame. */
export const BUTTON_SIZE = 64;

export interface PictureParts {
  /** The clip box (`overflow: hidden`), laid out at the fitted box. */
  clip: HTMLElement | null;
  /** The picture layers inside it (the full picture; under it, while it decodes, a thumbnail). */
  layers: HTMLElement[];
  /** The play button (Reels), if any. */
  button: HTMLElement | null;
}

const FIELDS = ["x", "y", "width", "height"] as const;
/** A drag's release speed is measured over this long. */
const VELOCITY_WINDOW_MS = 100;
const now = () => (typeof performance === "undefined" ? 0 : performance.now());
const vectorOf = (f: Frame) => FIELDS.map((k) => f[k]);

interface Flight {
  from: Frame;
  to: Frame;
  buttonFrom: number;
  buttonTo: number;
  track: Track;
  animations: Animation[];
  done: Promise<boolean>;
}

/**
 * The shown picture's pose — its frame on screen (box + corner radii) — kept on the compositor.
 * `jump` sets it (drag, zoom pan, paging), `fly` springs it to another frame from wherever it is
 * (velocity kept), `pose` reads it mid-flight.
 */
export class PictureMotion {
  /** The fitted box the clip box and the picture are laid out at (screen px). */
  layout: Rect = { x: 0, y: 0, width: 1, height: 1 };
  private rest: Frame | null = null;
  private buttonScale = 1;
  private flight: Flight | null = null;
  /** The latest jumps (time, frame) since the last flight: a drag's release velocity. */
  private moves: { t: number; frame: Frame }[] = [];
  /** Transforms written last (tests read them). */
  last: FrameTransforms | null = null;

  constructor(private readonly parts: () => PictureParts) {}

  /** Where the picture is now. */
  pose(): Frame {
    const f = this.flight;
    if (!f) return this.rest ?? { ...this.layout, radius: [0, 0, 0, 0] };
    return mixFrame(f.from, f.to, progressAt(f.track, this.elapsed(f)));
  }

  /** Whether a flight is running. */
  get flying(): boolean {
    return this.flight !== null;
  }

  private elapsed(f: Flight): number {
    const t = f.animations[0]?.currentTime;
    return typeof t === "number" ? t : 0;
  }

  private buttonNow(): number {
    const f = this.flight;
    if (!f) return this.buttonScale;
    const p = progressAt(f.track, this.elapsed(f));
    return f.buttonFrom + (f.buttonTo - f.buttonFrom) * p;
  }

  /** The frame's speed now (px/s for x, y, width, height). */
  velocity(): number[] {
    const f = this.flight;
    if (f) {
      const t = this.elapsed(f);
      const dp = (progressAt(f.track, t + STEP_MS) - progressAt(f.track, t)) / (STEP_MS / 1000);
      const a = vectorOf(f.from);
      return vectorOf(f.to).map((b, i) => (b - (a[i] ?? 0)) * dp);
    }
    // A drag: over its last ~100 ms (pointer events come several per frame; one alone says
    // little), nothing when it stopped before letting go.
    const last = this.moves[this.moves.length - 1];
    const first = this.moves.find((m) => last && last.t - m.t <= VELOCITY_WINDOW_MS);
    if (!last || !first || now() - last.t > VELOCITY_WINDOW_MS) return [0, 0, 0, 0];
    const dt = (last.t - first.t) / 1000;
    if (dt < 0.004) return [0, 0, 0, 0];
    const a = vectorOf(first.frame);
    return vectorOf(last.frame).map((b, i) => (b - (a[i] ?? 0)) / dt);
  }

  /** The vertical speed of the frame's centre (px/s): a drag's flick. */
  velocityY(): number {
    const [, vy = 0, , vh = 0] = this.velocity();
    return vy + vh / 2;
  }

  private write(frame: Frame, button: number) {
    const { clip, layers, button: play } = this.parts();
    const t = frameTransforms(this.layout, frame);
    this.last = t;
    if (clip) {
      clip.style.transform = t.clip;
      clip.style.borderTopLeftRadius = t.radius[0];
      clip.style.borderTopRightRadius = t.radius[1];
      clip.style.borderBottomRightRadius = t.radius[2];
      clip.style.borderBottomLeftRadius = t.radius[3];
    }
    for (const layer of layers) layer.style.transform = t.picture;
    if (play) play.style.transform = buttonTransform(t, button);
  }

  private cancel() {
    const f = this.flight;
    if (!f) return;
    this.flight = null;
    for (const a of f.animations) a.cancel();
  }

  /** Shows `frame` now (no animation). */
  jump(frame: Frame, button = 1): void {
    this.cancel();
    this.rest = frame;
    this.buttonScale = button;
    this.write(frame, button);
    this.moves = [...this.moves, { t: now(), frame }].slice(-8);
  }

  /** Lays the layers out at `layout` from now on, keeping the picture where it is on screen. */
  relayout(layout: Rect): void {
    const pose = this.pose();
    const button = this.buttonNow();
    this.layout = layout;
    this.jump(pose, button);
  }

  /**
   * Springs the picture from where it is to `to` (`button`: the play button's scale there).
   * `velocity` (px/s per x, y, width, height): the speed it leaves with — by default the running
   * flight's (an interrupted flight goes on smoothly). Resolves true when it landed.
   */
  fly(
    to: Frame,
    curve: SpringCurve,
    options: { button?: number; velocity?: number[] } = {},
  ): Promise<boolean> {
    const from = this.pose();
    const buttonFrom = this.buttonNow();
    const buttonTo = options.button ?? 1;
    const speed = options.velocity ?? this.velocity();
    const a = vectorOf(from);
    const delta = vectorOf(to).map((b, i) => b - (a[i] ?? 0));
    const length = delta.reduce((s, d) => s + d * d, 0);
    const progressSpeed =
      length > 1e-6 ? speed.reduce((s, v, i) => s + v * (delta[i] ?? 0), 0) / length : 0;
    this.cancel();
    this.moves = [];
    this.rest = to;
    this.buttonScale = buttonTo;
    const parts = this.parts();
    const track = springTrack(curve, progressSpeed);
    if (!canAnimate(parts.clip) || track.points.length < 2) {
      this.write(to, buttonTo);
      return Promise.resolve(true);
    }
    const at = offsets(track);
    const poses = track.points.map((p) => frameTransforms(this.layout, mixFrame(from, to, p)));
    const options2 = {
      duration: track.ms,
      delay: track.delayMs,
      easing: "linear",
      fill: "both" as const,
    };
    const clip = parts.clip;
    const animations: Animation[] = [
      clip.animate(
        poses.map((t, i) => ({ offset: at[i], transform: t.clip })),
        options2,
      ),
    ];
    // The radius in the clip box's units: animated only when it changes (a crop morphing);
    // otherwise it is written once and the whole flight stays on the compositor.
    const radii = poses.map((t) => t.radius.join("|"));
    const first = poses[0];
    if (first && radii.some((r) => r !== radii[0])) {
      animations.push(
        clip.animate(
          poses.map((t, i) => ({
            offset: at[i],
            borderTopLeftRadius: t.radius[0],
            borderTopRightRadius: t.radius[1],
            borderBottomRightRadius: t.radius[2],
            borderBottomLeftRadius: t.radius[3],
          })),
          options2,
        ),
      );
    } else if (first) {
      clip.style.borderTopLeftRadius = first.radius[0];
      clip.style.borderTopRightRadius = first.radius[1];
      clip.style.borderBottomRightRadius = first.radius[2];
      clip.style.borderBottomLeftRadius = first.radius[3];
    }
    const pictureFrames = poses.map((t, i) => ({ offset: at[i], transform: t.picture }));
    for (const layer of parts.layers) animations.push(layer.animate(pictureFrames, options2));
    if (parts.button) {
      animations.push(
        parts.button.animate(
          poses.map((t, i) => ({
            offset: at[i],
            transform: buttonTransform(
              t,
              buttonFrom + (buttonTo - buttonFrom) * (track.points[i] ?? 1),
            ),
          })),
          options2,
        ),
      );
    }
    const flight: Flight = {
      from,
      to,
      buttonFrom,
      buttonTo,
      track,
      animations,
      done: Promise.resolve(false),
    };
    this.flight = flight;
    this.last = poses[poses.length - 1] ?? null;
    flight.done = (animations[0] as Animation).finished.then(
      () => {
        if (this.flight !== flight) return false;
        this.flight = null;
        // The end pose inline, then the animations dropped: the same frame, no flash.
        this.write(to, buttonTo);
        for (const animation of flight.animations) animation.cancel();
        return true;
      },
      () => false,
    );
    return flight.done;
  }

  /** Stops any flight where it is. */
  halt(): void {
    if (!this.flight) return;
    this.jump(this.pose(), this.buttonNow());
  }
}

function buttonTransform(t: FrameTransforms, scale: number): string {
  const half = BUTTON_SIZE / 2;
  return `translate(${t.center.x - half}px, ${t.center.y - half}px) scale(${scale})`;
}
