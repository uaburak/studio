// Web Animations for jsdom (it has none): `stubAnimate()` records every `element.animate()`
// call (its keyframes and options) and lets a test finish them. Decoding ahead
// (`HTMLImageElement.decode`) likewise: `stubDecode()` resolves each picture when told.
import { vi } from "vitest";

export interface AnimateCall {
  el: Element;
  frames: Keyframe[];
  options: KeyframeAnimationOptions;
  animation: Animation;
  cancelled: boolean;
  finish(): void;
}

type Proto = { animate?: unknown; decode?: unknown };

export function stubAnimate() {
  const calls: AnimateCall[] = [];
  const proto = Element.prototype as unknown as Proto;
  const had = Object.hasOwn(proto, "animate");
  const original = proto.animate;
  proto.animate = function animate(
    this: Element,
    frames: Keyframe[],
    options: KeyframeAnimationOptions,
  ) {
    let resolve: (a: Animation) => void = () => {};
    const finished = new Promise<Animation>((r) => {
      resolve = r;
    });
    const call: AnimateCall = {
      el: this,
      frames,
      options,
      cancelled: false,
      animation: undefined as unknown as Animation,
      finish: () => resolve(call.animation),
    };
    call.animation = {
      currentTime: 0,
      finished,
      cancel: vi.fn(() => {
        call.cancelled = true;
      }),
    } as unknown as Animation;
    calls.push(call);
    return call.animation;
  };
  return {
    calls,
    /** Ends every animation still running. */
    finishAll() {
      for (const call of [...calls]) if (!call.cancelled) call.finish();
    },
    /** The properties animated (keyframe keys), over every call so far. */
    properties(): Set<string> {
      const keys = new Set<string>();
      for (const call of calls)
        for (const frame of call.frames)
          for (const key of Object.keys(frame))
            if (key !== "offset" && key !== "easing") keys.add(key);
      return keys;
    },
    restore() {
      if (had) proto.animate = original;
      else delete proto.animate;
    },
  };
}

export function stubDecode() {
  const proto = HTMLImageElement.prototype as unknown as Proto;
  const had = Object.hasOwn(proto, "decode");
  const original = proto.decode;
  const pending = new Map<string, { resolve(): void; reject(): void }[]>();
  const requested: string[] = [];
  proto.decode = function decode(this: HTMLImageElement) {
    const url = this.getAttribute("src") ?? "";
    requested.push(url);
    return new Promise<void>((resolve, reject) => {
      const list = pending.get(url) ?? [];
      list.push({ resolve, reject });
      pending.set(url, list);
    });
  };
  return {
    /** Every URL asked to decode, in order. */
    requested,
    /** Decodes `url` (every pending request for it). */
    resolve(url: string) {
      for (const p of pending.get(url) ?? []) p.resolve();
      pending.delete(url);
    },
    fail(url: string) {
      for (const p of pending.get(url) ?? []) p.reject();
      pending.delete(url);
    },
    restore() {
      if (had) proto.decode = original;
      else delete proto.decode;
    },
  };
}

/** The box a clip frame shows on screen: its layout box moved and scaled by its transform. */
export function shownBox(frame: HTMLElement): {
  x: number;
  y: number;
  width: number;
  height: number;
} {
  const m =
    /translate\(([-\d.e]+)px, ([-\d.e]+)px\) scale\(([-\d.e]+), ([-\d.e]+)\)/.exec(
      frame.style.transform,
    ) ?? [];
  const [tx, ty, sx, sy] = [m[1], m[2], m[3], m[4]].map((v) => Number.parseFloat(v ?? "0"));
  return {
    x: Number.parseFloat(frame.style.left) + (tx ?? 0),
    y: Number.parseFloat(frame.style.top) + (ty ?? 0),
    width: Number.parseFloat(frame.style.width) * (sx ?? 1),
    height: Number.parseFloat(frame.style.height) * (sy ?? 1),
  };
}
