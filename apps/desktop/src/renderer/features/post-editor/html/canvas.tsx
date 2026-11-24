// The HTML engine's canvas: each slide's stored HTML drawn live in a sandboxed frame (no scripts;
// brand.css, the brand's fonts and the `/media/` pictures exactly as the worker's renderer gets
// them: slide-document.ts), side by side like Wecra's frames, with Studio's selection on top.
//
// Click selects a layer (the outermost under the pointer, or a sibling of the selection inside a
// group; ⌘-click the innermost; ⇧-click adds), double-click goes into a group or types into a
// text (contenteditable on that text only), drag moves (the `translate` property) with snapping to
// the slide's edges and centre and to the other layers, the handles resize (`width` / `height`),
// the keys are adapter/keys.ts. Every change goes through the document (html/model.ts) and comes
// back into the frame through mirror.ts, so what is on the canvas is what a save sends.
import {
  type CSSProperties,
  type PointerEvent as ReactPointerEvent,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { cn } from "../../../components/ui/controls.tsx";
import { handleDocumentKey } from "../adapter/keys.ts";
import type { RenderKit } from "../model/brand-kit.ts";
import { resolveVirtualUrl } from "../model/brand-kit.ts";
import type { Insets } from "../wecra/safe-areas.ts";
import { mirrorDocument } from "./mirror.ts";
import { artboardOf, type Box, type HtmlDocument, type LiveReader, STUDIO_ID } from "./model.ts";
import { slideDocument } from "./slide-document.ts";
import { getDeclaration, parseTranslate } from "./style.ts";

export type ZoomValue = number | "fit";

/** What the workspace needs from the canvas (drops, Kontroller's "Göster"). */
export interface CanvasHandle {
  /** The slide and layer under a window point (null: not over a slide). */
  hitAt(
    clientX: number,
    clientY: number,
  ): { slide: number; key: string | null; x: number; y: number } | null;
  /** Scrolls the layer (or the slide) into view. */
  reveal(target: { key?: string | null; slide?: number }): void;
  /** ↩ / double-click on a text: typing into it. */
  startEdit(key: string): void;
}

const GAP = 56;
const PAD = 48;
const LABEL = 28;
const SNAP_PX = 6;
const HANDLES = ["nw", "n", "ne", "e", "se", "s", "sw", "w"] as const;
type Handle = (typeof HANDLES)[number];

interface Guide {
  slide: number;
  axis: "x" | "y";
  at: number;
}

type Drag =
  | {
      kind: "move";
      slide: number;
      pointer: number;
      start: { x: number; y: number };
      keys: string[];
      origin: Map<string, { x: number; y: number }>;
      box: Box;
      lines: { x: number[]; y: number[] };
      dx: number;
      dy: number;
      moved: boolean;
    }
  | {
      kind: "resize";
      slide: number;
      pointer: number;
      key: string;
      handle: Handle;
      start: { x: number; y: number };
      box: Box;
      css: { width: number; height: number };
      origin: { x: number; y: number };
      text: boolean;
      next: Box;
    };

const esc = (key: string) => key.replace(/["\\]/g, "\\$&");

/** The imperative side of the canvas: frames, measuring, hit testing, drags, typing. */
class CanvasController {
  frames = new Map<number, HTMLIFrameElement>();
  zoom = 1;
  drag: Drag | null = null;
  guides: Guide[] = [];
  hover: string | null = null;
  editing: { key: string; slide: number; el: HTMLElement; off: () => void } | null = null;
  readOnly = false;
  private listeners = new Set<() => void>();
  private version = 0;

  constructor(
    readonly doc: HtmlDocument,
    readonly kit: Pick<RenderKit, "css" | "files">,
  ) {}

  subscribe = (l: () => void) => {
    this.listeners.add(l);
    return () => this.listeners.delete(l);
  };
  getVersion = () => this.version;
  bump(): void {
    this.version++;
    for (const l of this.listeners) l();
  }

  frameDoc(slide: number): Document | null {
    const doc = this.frames.get(slide)?.contentDocument ?? null;
    return doc?.body && doc.readyState !== "loading" ? doc : null;
  }

  frameEl(slide: number, key: string): HTMLElement | null {
    return (
      (this.frameDoc(slide)?.querySelector(`[${STUDIO_ID}="${esc(key)}"]`) as HTMLElement | null) ??
      null
    );
  }

  box(slide: number, key: string): Box | null {
    const fdoc = this.frameDoc(slide);
    const el = this.frameEl(slide, key);
    if (!fdoc || !el) return null;
    const r = el.getBoundingClientRect();
    const a = artboardOf(fdoc).getBoundingClientRect();
    return { x: r.left - a.left, y: r.top - a.top, width: r.width, height: r.height };
  }

  reader: LiveReader = {
    box: (slide, key) => this.box(slide, key),
    style: (slide, key) => {
      const el = this.frameEl(slide, key);
      const win = el?.ownerDocument.defaultView;
      if (!el || !win) return null;
      const cs = win.getComputedStyle(el);
      return (name: string) => cs.getPropertyValue(name);
    },
  };

  mapUrl = (url: string) => resolveVirtualUrl(url, this.kit.files);

  /** Brings the slides' frames in line with the document. */
  mirror(slides: readonly number[]): void {
    for (const i of slides) {
      const fdoc = this.frameDoc(i);
      const source = this.doc.slideDocument(i);
      if (fdoc && source) mirrorDocument(fdoc, source, this.mapUrl, this.kit.files);
    }
  }

  /** The layer under slide point `p` (see the top). */
  pick(
    slide: number,
    p: { x: number; y: number },
    deep: boolean,
    scope: readonly string[],
  ): string | null {
    const fdoc = this.frameDoc(slide);
    if (!fdoc) return null;
    for (const hit of fdoc.elementsFromPoint(p.x, p.y)) {
      let el: Element | null = hit;
      let key: string | null = null;
      while (el && !key) {
        const k = el.getAttribute(STUDIO_ID);
        if (k && this.doc.layer(k)) key = k;
        el = el.parentElement;
      }
      if (!key) continue;
      const path = this.doc.pathTo(key);
      if (deep) return path.at(-1) ?? key;
      // Inside the group the selection is in: its level.
      const first = scope[0];
      if (first) {
        const parents = this.doc.pathTo(first).slice(0, -1);
        if (
          parents.length &&
          parents.every((k, i) => path[i] === k) &&
          path.length > parents.length
        )
          return path[parents.length] as string;
      }
      return path[0] ?? key;
    }
    return null;
  }

  /** Candidate snap lines of a slide: its edges and centre, the other top-level layers'. */
  lines(slide: number, skip: ReadonlySet<string>): { x: number[]; y: number[] } {
    const size = this.doc.slideSize(slide);
    const x = size ? [0, size.width / 2, size.width] : [];
    const y = size ? [0, size.height / 2, size.height] : [];
    const node = this.doc.getSnapshot().slides[slide];
    for (const l of node?.layers ?? []) {
      if (skip.has(l.key) || l.hidden) continue;
      const b = this.box(slide, l.key);
      if (!b) continue;
      x.push(b.x, b.x + b.width / 2, b.x + b.width);
      y.push(b.y, b.y + b.height / 2, b.y + b.height);
    }
    return { x, y };
  }

  // --- typing into a text ------------------------------------------------------------------------

  startEdit = (key: string): void => {
    if (this.readOnly || this.editing?.key === key) return;
    this.commitEdit();
    const slide = this.doc.slideOf(key);
    const node = this.doc.layer(key);
    if (slide === null || node?.kind !== "text") return;
    const el = this.frameEl(slide, key);
    const fdoc = this.frameDoc(slide);
    if (!el || !fdoc) return;
    el.setAttribute("contenteditable", "true");
    el.setAttribute("spellcheck", "false");
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape" || (e.key === "Enter" && e.metaKey)) {
        e.preventDefault();
        this.commitEdit();
      } else if (e.key === "Enter" && !e.shiftKey) {
        // A line break inside the text (never a block: the contract's text layers are inline).
        e.preventDefault();
        fdoc.execCommand("insertLineBreak");
      }
      e.stopPropagation();
    };
    const onPaste = (e: ClipboardEvent) => {
      e.preventDefault();
      const text = e.clipboardData?.getData("text/plain") ?? "";
      fdoc.execCommand("insertText", false, text);
    };
    const onDown = (e: PointerEvent) => {
      if (!(e.target instanceof Node) || !el.contains(e.target)) this.commitEdit();
    };
    const onOutside = (e: PointerEvent) => {
      const frame = this.frames.get(slide);
      if (e.target !== frame) this.commitEdit();
    };
    fdoc.addEventListener("keydown", onKey, true);
    fdoc.addEventListener("paste", onPaste, true);
    fdoc.addEventListener("pointerdown", onDown, true);
    window.addEventListener("pointerdown", onOutside, true);
    this.editing = {
      key,
      slide,
      el,
      off: () => {
        fdoc.removeEventListener("keydown", onKey, true);
        fdoc.removeEventListener("paste", onPaste, true);
        fdoc.removeEventListener("pointerdown", onDown, true);
        window.removeEventListener("pointerdown", onOutside, true);
      },
    };
    this.doc.setBeforeEdit(() => this.commitEdit());
    this.doc.select([key]);
    this.doc.setEditing(key);
    this.frames.get(slide)?.focus();
    el.focus();
    const sel = fdoc.getSelection();
    sel?.selectAllChildren(el);
    this.bump();
  };

  commitEdit = (): void => {
    const e = this.editing;
    if (!e) return;
    this.editing = null;
    e.off();
    this.doc.setBeforeEdit(null);
    const html = e.el.innerHTML;
    e.el.removeAttribute("contenteditable");
    e.el.removeAttribute("spellcheck");
    e.el.ownerDocument.getSelection()?.removeAllRanges();
    this.doc.setEditing(null);
    this.doc.setText(e.key, html);
    this.bump();
  };
}

/** The zoom that shows the slides (all of them when there are a few; else as tall as fits). */
function fitZoom(
  slides: readonly { width: number; height: number }[],
  size: { width: number; height: number },
  insets: { left?: number; bottom?: number },
): number {
  if (!slides.length || !size.width || !size.height) return 0.4;
  const availW = size.width - (insets.left ?? 0) - PAD * 2;
  const availH = size.height - (insets.bottom ?? 0) - PAD * 2 - LABEL;
  const maxH = Math.max(...slides.map((s) => s.height));
  const sumW = slides.reduce((n, s) => n + s.width, 0);
  const byHeight = availH / maxH;
  const all = Math.min(byHeight, (availW - GAP * (slides.length - 1)) / sumW);
  const z = slides.length <= 3 ? all : Math.min(byHeight, Math.max(all, byHeight * 0.6));
  return Math.max(0.05, Math.min(4, z));
}

function useElementSize(ref: React.RefObject<HTMLElement | null>) {
  const [size, setSize] = useState({ width: 0, height: 0 });
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const read = () => setSize({ width: el.clientWidth, height: el.clientHeight });
    read();
    if (typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(read);
    ro.observe(el);
    return () => ro.disconnect();
  }, [ref]);
  return size;
}

export function HtmlCanvas({
  doc,
  kit,
  readOnly,
  zoom,
  onZoom,
  insets,
  safeArea,
  onEditIntent,
  onSlide,
  handle,
}: {
  doc: HtmlDocument;
  kit: Pick<RenderKit, "css" | "files">;
  readOnly: boolean;
  zoom: ZoomValue;
  /** The zoom changed (a pinch, ⌘+ / ⌘-) or the fit was computed (its number). */
  onZoom(value: ZoomValue, effective: number): void;
  insets?: { left?: number; bottom?: number };
  /** The platform's safe area in slide px (null: not shown). */
  safeArea: Insets | null;
  /** A pointer went down on the canvas (the dock switches to Düzenle). */
  onEditIntent?(): void;
  /** The selection's slide (the post's current slide). */
  onSlide?(index: number): void;
  /** Filled with the canvas's handle for the workspace. */
  handle?: React.MutableRefObject<CanvasHandle | null>;
}) {
  const snap = useSyncExternalStore(doc.subscribe, doc.getSnapshot);
  const ctl = useMemo(() => new CanvasController(doc, kit), [doc, kit]);
  useSyncExternalStore(ctl.subscribe, ctl.getVersion);
  ctl.readOnly = readOnly;
  const scroller = useRef<HTMLDivElement | null>(null);
  const size = useElementSize(scroller);
  const fit = fitZoom(snap.slides, size, insets ?? {});
  const z = zoom === "fit" ? fit : zoom;
  ctl.zoom = z;
  const lastZoom = useRef<number | null>(null);
  useEffect(() => {
    if (lastZoom.current !== z) {
      lastZoom.current = z;
      onZoom(zoom, z);
    }
  }, [z, zoom, onZoom]);

  // The frames follow the document; the Design panel re-reads once they are drawn.
  useEffect(() => {
    doc.setReader(ctl.reader);
    const off = doc.onChange((slides) => {
      ctl.mirror(slides);
      requestAnimationFrame(() => doc.measured());
    });
    return () => {
      off();
      ctl.commitEdit();
      doc.setReader(null);
    };
  }, [doc, ctl]);
  // Leaving read only mid-typing (a lock came): the text goes in first.
  useEffect(() => {
    if (readOnly) ctl.commitEdit();
  }, [readOnly, ctl]);

  // The selection's slide is the post's current slide.
  const first = snap.selection[0];
  useEffect(() => {
    if (!first) return;
    const slide = doc.slideOf(first);
    if (slide !== null) onSlide?.(slide);
  }, [first, doc, onSlide]);

  useEffect(() => {
    if (!handle) return;
    handle.current = {
      hitAt(clientX, clientY) {
        for (const [slide, frame] of ctl.frames) {
          const r = frame.getBoundingClientRect();
          if (clientX < r.left || clientX > r.right || clientY < r.top || clientY > r.bottom)
            continue;
          const p = { x: (clientX - r.left) / ctl.zoom, y: (clientY - r.top) / ctl.zoom };
          return { slide, key: ctl.pick(slide, p, true, []), ...p };
        }
        return null;
      },
      reveal({ key, slide }) {
        const s = key ? doc.slideOf(key) : (slide ?? null);
        if (s === null) return;
        const frame = ctl.frames.get(s);
        const box = key ? ctl.box(s, key) : null;
        const host = scroller.current;
        if (!frame || !host) return;
        const fr = frame.getBoundingClientRect();
        const hr = host.getBoundingClientRect();
        const cx =
          fr.left -
          hr.left +
          host.scrollLeft +
          (box ? (box.x + box.width / 2) * ctl.zoom : fr.width / 2);
        const cy =
          fr.top -
          hr.top +
          host.scrollTop +
          (box ? (box.y + box.height / 2) * ctl.zoom : fr.height / 2);
        host.scrollTo({
          left: cx - host.clientWidth / 2,
          top: cy - host.clientHeight / 2,
          behavior: "smooth",
        });
      },
      startEdit: ctl.startEdit,
    };
    return () => {
      handle.current = null;
    };
  }, [handle, ctl, doc]);

  // Pinch / ⌘-wheel zooms around the pointer.
  useEffect(() => {
    const host = scroller.current;
    if (!host) return;
    const onWheel = (e: WheelEvent) => {
      if (!e.ctrlKey && !e.metaKey) return;
      e.preventDefault();
      const next = Math.max(0.05, Math.min(4, ctl.zoom * Math.exp(-e.deltaY * 0.01)));
      const r = host.getBoundingClientRect();
      const px = e.clientX - r.left + host.scrollLeft;
      const py = e.clientY - r.top + host.scrollTop;
      const k = next / ctl.zoom;
      onZoom(next, next);
      requestAnimationFrame(() => {
        host.scrollLeft = px * k - (e.clientX - r.left);
        host.scrollTop = py * k - (e.clientY - r.top);
      });
    };
    host.addEventListener("wheel", onWheel, { passive: false });
    return () => host.removeEventListener("wheel", onWheel);
  }, [ctl, onZoom]);

  // Built once per document and kit; edits reach the frames through the mirror.
  const srcdocs = useMemo(
    () => Array.from({ length: doc.slideCount }, (_, i) => slideDocument(doc.html(i), kit)),
    [doc, kit],
  );

  const onKeyDown = (e: React.KeyboardEvent) => {
    if (ctl.editing) return;
    if (
      handleDocumentKey(doc, e, {
        readOnly,
        startEdit: ctl.startEdit,
        parentOf: (k) => doc.pathTo(k).at(-2) ?? null,
      })
    )
      e.stopPropagation();
  };

  return (
    <div
      ref={scroller}
      // biome-ignore lint/a11y/noNoninteractiveTabindex: the canvas takes the keys (Wecra's canvas does too)
      tabIndex={0}
      role="application"
      aria-label="Tuval"
      data-editor-region="canvas"
      data-html-canvas=""
      onKeyDown={onKeyDown}
      onPointerDown={(e) => {
        if (
          e.target === e.currentTarget ||
          (e.target as HTMLElement).dataset.canvasBackdrop !== undefined
        ) {
          ctl.commitEdit();
          doc.select([]);
          scroller.current?.focus({ preventScroll: true });
        }
      }}
      className="absolute inset-0 overflow-auto outline-none"
    >
      <div
        data-canvas-backdrop=""
        className="flex min-h-full w-max min-w-full items-center"
        style={{
          gap: GAP,
          padding: `${PAD}px ${PAD}px ${PAD + (insets?.bottom ?? 0)}px ${PAD + (insets?.left ?? 0)}px`,
        }}
      >
        {snap.slides.map((s) => (
          <SlideView
            key={s.index}
            ctl={ctl}
            index={s.index}
            name={s.name}
            width={s.width}
            height={s.height}
            zoom={z}
            srcdoc={srcdocs[s.index] ?? ""}
            selection={snap.selection}
            editing={snap.editing}
            readOnly={readOnly}
            safeArea={safeArea}
            onEditIntent={onEditIntent}
            focusCanvas={() => scroller.current?.focus({ preventScroll: true })}
          />
        ))}
      </div>
    </div>
  );
}

function SlideView({
  ctl,
  index,
  name,
  width,
  height,
  zoom,
  srcdoc,
  selection,
  editing,
  readOnly,
  safeArea,
  onEditIntent,
  focusCanvas,
}: {
  ctl: CanvasController;
  index: number;
  name: string;
  width: number;
  height: number;
  zoom: number;
  srcdoc: string;
  selection: readonly string[];
  editing: string | null;
  readOnly: boolean;
  safeArea: Insets | null;
  onEditIntent?: () => void;
  focusCanvas(): void;
}) {
  const { doc } = ctl;
  const overlay = useRef<HTMLDivElement | null>(null);
  const [, setLoads] = useState(0);
  const frameRef = useCallback(
    (el: HTMLIFrameElement | null) => {
      if (el) ctl.frames.set(index, el);
      else ctl.frames.delete(index);
    },
    [ctl, index],
  );
  const editingHere = editing !== null && doc.slideOf(editing) === index;
  const toSlide = (e: { clientX: number; clientY: number }) => {
    const r = overlay.current?.getBoundingClientRect();
    return r ? { x: (e.clientX - r.left) / zoom, y: (e.clientY - r.top) / zoom } : { x: 0, y: 0 };
  };

  const startMove = (e: ReactPointerEvent, keys: string[]) => {
    const own = keys.filter((k) => doc.slideOf(k) === index);
    const top = own.filter(
      (k) =>
        !doc
          .pathTo(k)
          .slice(0, -1)
          .some((p) => own.includes(p)),
    );
    const boxes = top.map((k) => ctl.box(index, k)).filter((b): b is Box => !!b);
    if (!boxes.length) return;
    const x0 = Math.min(...boxes.map((b) => b.x));
    const y0 = Math.min(...boxes.map((b) => b.y));
    const x1 = Math.max(...boxes.map((b) => b.x + b.width));
    const y1 = Math.max(...boxes.map((b) => b.y + b.height));
    const origin = new Map(
      top.map((k) => [
        k,
        parseTranslate(getDeclaration(doc.element(k)?.getAttribute("style"), "translate")),
      ]),
    );
    ctl.drag = {
      kind: "move",
      slide: index,
      pointer: e.pointerId,
      start: toSlide(e),
      keys: top,
      origin,
      box: { x: x0, y: y0, width: x1 - x0, height: y1 - y0 },
      lines: ctl.lines(index, new Set(top)),
      dx: 0,
      dy: 0,
      moved: false,
    };
    overlay.current?.setPointerCapture?.(e.pointerId);
  };

  const onPointerDown = (e: ReactPointerEvent) => {
    if (e.button !== 0) return;
    e.stopPropagation();
    focusCanvas();
    onEditIntent?.();
    ctl.commitEdit();
    const p = toSlide(e);
    const key = ctl.pick(index, p, e.metaKey, selection);
    if (!key) {
      doc.select([]);
      return;
    }
    let next = [...selection];
    if (e.shiftKey) {
      next = next.includes(key) ? next.filter((k) => k !== key) : [...next, key];
      doc.select(next);
      return;
    }
    if (!next.includes(key)) {
      next = [key];
      doc.select(next);
    }
    if (!readOnly) startMove(e, next);
  };

  const onPointerMove = (e: ReactPointerEvent) => {
    const d = ctl.drag;
    if (!d || d.slide !== index) {
      if (e.buttons === 0) {
        const hover = ctl.pick(index, toSlide(e), e.metaKey, selection);
        if (hover !== ctl.hover) {
          ctl.hover = hover;
          ctl.bump();
        }
      }
      return;
    }
    const p = toSlide(e);
    if (d.kind === "move") {
      let dx = p.x - d.start.x;
      let dy = p.y - d.start.y;
      if (!d.moved && Math.hypot(dx, dy) * zoom < 3) return;
      d.moved = true;
      const guides: Guide[] = [];
      if (!e.metaKey) {
        const snapAxis = (pos: number[], lines: number[], axis: "x" | "y") => {
          const tol = SNAP_PX / zoom;
          let best: { delta: number; at: number } | null = null;
          for (const v of pos)
            for (const l of lines) {
              const delta = l - v;
              if (Math.abs(delta) <= tol && (!best || Math.abs(delta) < Math.abs(best.delta)))
                best = { delta, at: l };
            }
          if (best) guides.push({ slide: index, axis, at: best.at });
          return best?.delta ?? 0;
        };
        const b = d.box;
        dx += snapAxis([b.x + dx, b.x + dx + b.width / 2, b.x + dx + b.width], d.lines.x, "x");
        dy += snapAxis([b.y + dy, b.y + dy + b.height / 2, b.y + dy + b.height], d.lines.y, "y");
      }
      d.dx = dx;
      d.dy = dy;
      ctl.guides = guides;
      for (const k of d.keys) {
        const el = ctl.frameEl(index, k);
        const o = d.origin.get(k) ?? { x: 0, y: 0 };
        if (el) el.style.setProperty("translate", `${o.x + dx}px ${o.y + dy}px`);
      }
      ctl.bump();
      return;
    }
    // Resize: the handle's edges follow the pointer (⇧ keeps the proportions).
    const { box, handle } = d;
    const ddx = p.x - d.start.x;
    const ddy = p.y - d.start.y;
    let x0 = box.x;
    let y0 = box.y;
    let x1 = box.x + box.width;
    let y1 = box.y + box.height;
    if (handle.includes("w")) x0 += ddx;
    if (handle.includes("e")) x1 += ddx;
    if (handle.includes("n")) y0 += ddy;
    if (handle.includes("s")) y1 += ddy;
    if (x1 - x0 < 4) {
      if (handle.includes("w")) x0 = x1 - 4;
      else x1 = x0 + 4;
    }
    if (y1 - y0 < 4) {
      if (handle.includes("n")) y0 = y1 - 4;
      else y1 = y0 + 4;
    }
    if (e.shiftKey && box.width > 0 && box.height > 0) {
      const ratio = box.width / box.height;
      const w = x1 - x0;
      const h = y1 - y0;
      if (handle === "n" || handle === "s") {
        const nw = h * ratio;
        x0 = box.x + (box.width - nw) / 2;
        x1 = x0 + nw;
      } else if (handle === "e" || handle === "w") {
        const nh = w / ratio;
        y0 = box.y + (box.height - nh) / 2;
        y1 = y0 + nh;
      } else if (w / h > ratio) {
        const nh = w / ratio;
        if (handle.includes("n")) y0 = y1 - nh;
        else y1 = y0 + nh;
      } else {
        const nw = h * ratio;
        if (handle.includes("w")) x0 = x1 - nw;
        else x1 = x0 + nw;
      }
    }
    d.next = { x: x0, y: y0, width: x1 - x0, height: y1 - y0 };
    const el = ctl.frameEl(index, d.key);
    if (el) {
      el.style.setProperty(
        "translate",
        `${d.origin.x + (x0 - box.x)}px ${d.origin.y + (y0 - box.y)}px`,
      );
      el.style.setProperty("width", `${d.css.width + (d.next.width - box.width)}px`);
      if (!d.text)
        el.style.setProperty("height", `${d.css.height + (d.next.height - box.height)}px`);
    }
    ctl.bump();
  };

  const onPointerUp = (e: ReactPointerEvent) => {
    const d = ctl.drag;
    if (!d || d.slide !== index) return;
    ctl.drag = null;
    ctl.guides = [];
    overlay.current?.releasePointerCapture?.(e.pointerId);
    if (d.kind === "move") {
      if (d.moved && (d.dx || d.dy)) doc.moveBy(d.keys, d.dx, d.dy);
    } else {
      const n = d.next;
      const b = d.box;
      if (n.x !== b.x || n.y !== b.y || n.width !== b.width || n.height !== b.height)
        doc.resize(d.key, {
          dx: n.x - b.x,
          dy: n.y - b.y,
          width: d.css.width + (n.width - b.width),
          ...(d.text ? {} : { height: d.css.height + (n.height - b.height) }),
        });
    }
    ctl.bump();
  };

  const onDoubleClick = (e: React.MouseEvent) => {
    if (readOnly) return;
    const p = toSlide(e);
    const deep = ctl.pick(index, p, true, []);
    const current = selection[0];
    if (!deep) return;
    const path = doc.pathTo(deep);
    if (current) {
      const at = path.indexOf(current);
      const node = doc.layer(current);
      if (node?.kind === "group" && at !== -1 && at < path.length - 1) {
        doc.select([path[at + 1] as string]);
        return;
      }
      if (node?.kind === "text" && (at !== -1 || current === deep)) {
        ctl.startEdit(current);
        return;
      }
    }
    const top = path[0];
    if (top && doc.layer(top)?.kind === "text") ctl.startEdit(top);
  };

  const startResize = (e: ReactPointerEvent, key: string, handle: Handle) => {
    e.stopPropagation();
    if (readOnly || e.button !== 0) return;
    const box = ctl.box(index, key);
    const el = ctl.frameEl(index, key);
    if (!box || !el) return;
    const cs = el.ownerDocument.defaultView?.getComputedStyle(el);
    ctl.drag = {
      kind: "resize",
      slide: index,
      pointer: e.pointerId,
      key,
      handle,
      start: toSlide(e),
      box,
      css: {
        width: Number.parseFloat(cs?.width ?? "") || box.width,
        height: Number.parseFloat(cs?.height ?? "") || box.height,
      },
      origin: parseTranslate(cs?.getPropertyValue("translate") ?? null),
      text: doc.layer(key)?.kind === "text",
      next: box,
    };
    overlay.current?.setPointerCapture?.(e.pointerId);
  };

  const own = selection.filter((k) => doc.slideOf(k) === index);
  const boxes = own.map((k) => ({ key: k, box: ctl.box(index, k) }));
  const hoverBox =
    ctl.hover && !own.includes(ctl.hover) && doc.slideOf(ctl.hover) === index && !ctl.drag
      ? ctl.box(index, ctl.hover)
      : null;
  const single = own.length === 1 && boxes[0]?.box ? boxes[0] : null;
  const showHandles = !!single && !readOnly && !editingHere && ctl.drag?.kind !== "move";
  const rect = (b: Box): CSSProperties => ({
    left: b.x * zoom,
    top: b.y * zoom,
    width: b.width * zoom,
    height: b.height * zoom,
  });

  return (
    <div className="flex shrink-0 flex-col gap-2" data-slide-view={index}>
      <div
        className="h-5 truncate text-footnote text-fg-3 select-none"
        style={{ width: width * zoom }}
      >
        {name}
      </div>
      <div
        className="relative shrink-0 bg-white shadow-sm"
        style={{ width: width * zoom, height: height * zoom }}
      >
        <iframe
          ref={frameRef}
          title={name}
          sandbox="allow-same-origin"
          srcDoc={srcdoc}
          tabIndex={-1}
          onLoad={() => {
            ctl.mirror([index]);
            setLoads((n) => n + 1);
            // Fonts and pictures settle after load: measured again then.
            const fdoc = ctl.frameDoc(index);
            void fdoc?.fonts?.ready.then(() => {
              setLoads((n) => n + 1);
              doc.measured();
            });
            doc.measured();
          }}
          className="absolute top-0 left-0 border-0"
          style={{
            width,
            height,
            transform: `scale(${zoom})`,
            transformOrigin: "0 0",
            pointerEvents: editingHere ? "auto" : "none",
          }}
        />
        <div
          ref={overlay}
          role="application"
          aria-label={`Kare ${index + 1}`}
          data-canvas-overlay={index}
          className={cn("absolute inset-0", editingHere && "pointer-events-none")}
          onPointerDown={onPointerDown}
          onPointerMove={onPointerMove}
          onPointerUp={onPointerUp}
          onPointerCancel={onPointerUp}
          onPointerLeave={() => {
            if (ctl.hover && !ctl.drag) {
              ctl.hover = null;
              ctl.bump();
            }
          }}
          onDoubleClick={onDoubleClick}
        >
          {safeArea && (
            <div
              aria-hidden="true"
              className="pointer-events-none absolute border border-dashed border-accent/70"
              style={{
                left: safeArea.left * zoom,
                top: safeArea.top * zoom,
                right: safeArea.right * zoom,
                bottom: safeArea.bottom * zoom,
              }}
            />
          )}
          {hoverBox && (
            <div
              aria-hidden="true"
              className="pointer-events-none absolute outline outline-1 outline-accent"
              style={rect(hoverBox)}
            />
          )}
          {boxes.map(({ key, box }) =>
            box ? (
              <div
                key={key}
                aria-hidden="true"
                data-selection-box={key}
                className="pointer-events-none absolute outline outline-2 outline-accent"
                style={rect(box)}
              />
            ) : null,
          )}
          {showHandles &&
            single?.box &&
            HANDLES.map((h) => {
              const b = single.box as Box;
              const x = h.includes("w") ? b.x : h.includes("e") ? b.x + b.width : b.x + b.width / 2;
              const y = h.includes("n")
                ? b.y
                : h.includes("s")
                  ? b.y + b.height
                  : b.y + b.height / 2;
              return (
                <div
                  key={h}
                  data-handle={h}
                  onPointerDown={(e) => startResize(e, single.key, h)}
                  className="absolute size-2 rounded-[2px] border border-accent bg-white"
                  style={{
                    left: x * zoom - 4,
                    top: y * zoom - 4,
                    cursor: `${h}-resize`,
                  }}
                />
              );
            })}
          {ctl.guides
            .filter((g) => g.slide === index)
            .map((g) => (
              <div
                key={`${g.axis}${g.at}`}
                aria-hidden="true"
                className="pointer-events-none absolute bg-[#FF2D55]"
                style={
                  g.axis === "x"
                    ? { left: g.at * zoom, top: 0, width: 1, height: "100%" }
                    : { top: g.at * zoom, left: 0, height: 1, width: "100%" }
                }
              />
            ))}
        </div>
      </div>
    </div>
  );
}
