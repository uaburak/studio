// Pictures decoded ahead for the image viewer (chat/lightbox.tsx): its zoom starts on the full
// picture, never a thumbnail swapped for it later, so the picture must be decoded when the zoom
// starts. `decodeAhead(url)` loads and decodes a picture off the main thread
// (`HTMLImageElement.decode()`); the decoded pixels sit in Chromium's image cache, shared with
// every `<img>` of the same URL. A grid tile asks on hover (`decodeOnHover`), the viewer for the
// shown picture and its neighbours. Only the most recent few (`DECODE_LIMIT`) are kept.
import type { PointerEvent as ReactPointerEvent } from "react";

export type Size = { width: number; height: number };

/** Pictures kept decoded (the shown one, its two neighbours and a few hovered tiles). */
export const DECODE_LIMIT = 6;
/** A pointer resting this long on a tile decodes its picture (passing over a grid does not). */
export const HOVER_DELAY_MS = 60;

interface Entry {
  img: HTMLImageElement;
  done: Promise<Size | null>;
  /** Decoded (or failed: `failed`); its pixel size once known. */
  settled: boolean;
  failed: boolean;
  size: Size | null;
}

const entries = new Map<string, Entry>();
const listeners = new Set<(url: string) => void>();

/** Whether this engine can decode ahead (jsdom cannot: everything counts as decoded there). */
function canDecode(): boolean {
  return (
    typeof HTMLImageElement !== "undefined" &&
    typeof HTMLImageElement.prototype.decode === "function"
  );
}

function touch(url: string, entry: Entry): void {
  entries.delete(url);
  entries.set(url, entry);
  while (entries.size > DECODE_LIMIT) {
    const oldest = entries.keys().next().value;
    if (oldest === undefined) break;
    entries.delete(oldest);
  }
}

/** Loads and decodes `url` (once; again after it was dropped): resolves with its pixel size, or
 *  null when it failed or this engine cannot decode ahead. */
export function decodeAhead(url: string): Promise<Size | null> {
  const known = entries.get(url);
  if (known) {
    touch(url, known);
    return known.done;
  }
  if (!canDecode()) return Promise.resolve(null);
  const img = new Image();
  img.decoding = "async";
  img.src = url;
  const entry: Entry = {
    img,
    done: Promise.resolve(null),
    settled: false,
    failed: false,
    size: null,
  };
  entry.done = img.decode().then(
    () => {
      entry.settled = true;
      entry.size =
        img.naturalWidth > 0 && img.naturalHeight > 0
          ? { width: img.naturalWidth, height: img.naturalHeight }
          : null;
      for (const listener of listeners) listener(url);
      return entry.size;
    },
    () => {
      entry.settled = true;
      entry.failed = true;
      for (const listener of listeners) listener(url);
      return null;
    },
  );
  touch(url, entry);
  return entry.done;
}

/** Whether `url` is decoded now (always true where pictures cannot be decoded ahead). */
export function isDecoded(url: string): boolean {
  if (!canDecode()) return true;
  const entry = entries.get(url);
  return !!entry && entry.settled && !entry.failed;
}

/** Whether `url` was tried and failed (the viewer then shows it as it comes). */
export function decodeFailed(url: string): boolean {
  return entries.get(url)?.failed ?? false;
}

/** The pixel size of a decoded `url`. */
export function decodedSize(url: string): Size | null {
  return entries.get(url)?.size ?? null;
}

/** Decodes `url`, waiting at most `ms`: true when it is decoded in time. */
export function decodeWithin(url: string, ms: number): Promise<boolean> {
  if (isDecoded(url)) return Promise.resolve(true);
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(false), ms);
    void decodeAhead(url).then(() => {
      clearTimeout(timer);
      resolve(isDecoded(url));
    });
  });
}

/** Calls `listener(url)` whenever a picture finishes decoding (or fails). */
export function onDecoded(listener: (url: string) => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/** The URLs kept decoded, oldest first (tests). */
export function decodedUrls(): string[] {
  return [...entries.keys()];
}

/** Forgets every decoded picture (tests). */
export function resetDecoded(): void {
  entries.clear();
}

const hoverTimers = new Map<string, ReturnType<typeof setTimeout>>();

/**
 * A grid tile's pointer handlers: resting on it (`HOVER_DELAY_MS`) or pressing it decodes the
 * picture the viewer will show (`url`), so a click opens on the full picture at once.
 */
export function decodeOnHover(url: string | null | undefined): {
  onPointerEnter?: (event: ReactPointerEvent) => void;
  onPointerLeave?: (event: ReactPointerEvent) => void;
  onPointerDown?: (event: ReactPointerEvent) => void;
} {
  if (!url) return {};
  return {
    onPointerEnter: (event) => {
      if (event.pointerType === "touch" || hoverTimers.has(url)) return;
      hoverTimers.set(
        url,
        setTimeout(() => {
          hoverTimers.delete(url);
          void decodeAhead(url);
        }, HOVER_DELAY_MS),
      );
    },
    onPointerLeave: () => {
      clearTimeout(hoverTimers.get(url));
      hoverTimers.delete(url);
    },
    onPointerDown: () => {
      clearTimeout(hoverTimers.get(url));
      hoverTimers.delete(url);
      void decodeAhead(url);
    },
  };
}
