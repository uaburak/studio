// The SVG engine's canvas: each slide's `<svg>` drawn in a sandboxed frame (no scripts; brand.css
// and the `/brand/` · `/media/` pictures as the renderer gets them: html/slide-document.ts), with
// the shared selection layer on top (adapter/selection-overlay.tsx): click selects (⇧ adds, ⌘ the
// innermost), drag moves with a live preview (the frame's element is moved while dragging; the
// document gets one move on release), double-click or ↩ edits a text's lines, the keys are
// adapter/keys.ts. A change is put into the frame's page in place (no reload) unless its head
// changed.
import {
  type KeyboardEvent as ReactKeyboardEvent,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { handleDocumentKey } from "../adapter/keys.ts";
import { type OverlayBox, SelectionOverlay } from "../adapter/selection-overlay.tsx";
import type { ZoomValue } from "../html/canvas.tsx";
import { slideDocument } from "../html/slide-document.ts";
import type { RenderKit } from "../model/brand-kit.ts";
import { TextEditBar } from "../ui/text-edit-bar.tsx";
import type { Insets } from "../wecra/safe-areas.ts";
import { SVG_STUDIO_ID, type SvgDocument, shiftTransform } from "./model.ts";

export interface SvgCanvasHandle {
  reveal(slide: number): void;
  startEdit(key: string): void;
  /** The slide and layer under a window point (null: not over a slide). */
  hitAt(
    clientX: number,
    clientY: number,
  ): { slide: number; key: string | null; x: number; y: number } | null;
}

const esc = (key: string) => key.replace(/["\\]/g, "\\$&");

/** The frame's page, once it is there. */
function frameDoc(frame: HTMLIFrameElement | null | undefined): Document | null {
  const d = frame?.contentDocument ?? null;
  return d?.body && d.readyState !== "loading" ? d : null;
}

/** The layer element's box in the slide (px), measured in the frame. */
function measure(frame: HTMLIFrameElement | null | undefined, key: string): OverlayBox | null {
  const d = frameDoc(frame);
  const el = d?.querySelector(`[${SVG_STUDIO_ID}="${esc(key)}"]`);
  const root = d?.querySelector("svg");
  if (!el || !root) return null;
  const r = el.getBoundingClientRect();
  const a = root.getBoundingClientRect();
  if (!r.width && !r.height) return null;
  return { x: r.left - a.left, y: r.top - a.top, width: r.width, height: r.height };
}

function SvgSlideFrame({
  html,
  kit,
  title,
  width,
  height,
  zoom,
  frameRef,
  onLoad,
}: {
  html: string;
  kit: Pick<RenderKit, "css" | "files">;
  title: string;
  width: number;
  height: number;
  zoom: number;
  frameRef(node: HTMLIFrameElement | null): void;
  onLoad(): void;
}) {
  const own = useRef<HTMLIFrameElement | null>(null);
  const page = useMemo(() => slideDocument(html, kit), [html, kit]);
  const [src, setSrc] = useState(page);
  // A change goes into the page in place (the frame keeps its scroll, no flash); a changed head
  // (its styles) loads the page again.
  useEffect(() => {
    if (page === src) return;
    const d = frameDoc(own.current);
    if (d) {
      const next = new DOMParser().parseFromString(page, "text/html");
      if (next.head.innerHTML === d.head.innerHTML) {
        d.body.replaceWith(d.importNode(next.body, true));
        onLoad();
        return;
      }
    }
    setSrc(page);
  }, [page, src, onLoad]);
  return (
    <iframe
      ref={(node) => {
        own.current = node;
        frameRef(node);
      }}
      title={title}
      sandbox="allow-same-origin"
      srcDoc={src}
      onLoad={onLoad}
      style={{ width, height, transform: `scale(${zoom})`, transformOrigin: "0 0" }}
      className="pointer-events-none block border-0"
    />
  );
}

export function SvgCanvas({
  doc,
  kit,
  readOnly,
  zoom,
  onZoom,
  safeArea,
  onEditIntent,
  onSlide,
  handle,
}: {
  doc: SvgDocument;
  kit: Pick<RenderKit, "css" | "files">;
  readOnly: boolean;
  zoom: ZoomValue;
  onZoom(value: ZoomValue, effective: number): void;
  safeArea: Insets | null;
  onEditIntent?(): void;
  onSlide?(index: number): void;
  handle?: React.MutableRefObject<SvgCanvasHandle | null>;
}) {
  const snap = useSyncExternalStore(doc.subscribe, doc.getSnapshot);
  const scroller = useRef<HTMLDivElement | null>(null);
  const slideRefs = useRef<Map<number, HTMLDivElement>>(new Map());
  const frames = useRef<Map<number, HTMLIFrameElement>>(new Map());
  const [viewport, setViewport] = useState({ width: 900, height: 700 });
  const [editing, setEditing] = useState<{ key: string; text: string } | null>(null);
  // Re-measures the outlines once a frame has (re)drawn.
  const [, setDrawn] = useState(0);
  const redrawn = useCallback(() => setDrawn((n) => n + 1), []);
  const previewed = useRef<Map<Element, string | null>>(new Map());

  useEffect(() => {
    const el = scroller.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver((entries) => {
      const r = entries[0]?.contentRect;
      if (r && r.width > 0 && r.height > 0) setViewport({ width: r.width, height: r.height });
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  const fit = useMemo(() => {
    const maxW = Math.max(1, ...snap.slides.map((s) => s.width));
    const maxH = Math.max(1, ...snap.slides.map((s) => s.height));
    const availW = Math.max(200, viewport.width - 96);
    const availH = Math.max(200, viewport.height - 140);
    return Math.min(1, availW / maxW, availH / maxH);
  }, [snap.slides, viewport]);

  const z = zoom === "fit" ? fit : zoom;
  const lastZoom = useRef<number | null>(null);
  useEffect(() => {
    if (lastZoom.current !== z) {
      lastZoom.current = z;
      onZoom(zoom, z);
    }
  }, [z, zoom, onZoom]);

  // The selection's slide is the post's current slide.
  const first = snap.selection[0];
  useEffect(() => {
    if (!first) return;
    const slide = doc.slideOf(first);
    if (slide !== null) onSlide?.(slide);
  }, [first, doc, onSlide]);

  const startEdit = (key: string) => {
    if (readOnly || doc.layer(key)?.kind !== "text") return;
    doc.select([key]);
    setEditing({ key, text: doc.textOf(key) });
    doc.setEditing(key);
  };

  const hit = (slide: number, p: { x: number; y: number }, deep: boolean): string | null => {
    const d = frameDoc(frames.current.get(slide));
    if (!d || typeof d.elementsFromPoint !== "function") return null;
    for (const el of d.elementsFromPoint(p.x, p.y)) {
      const key = doc.keyOfElement(el);
      if (!key) continue;
      const path = doc.pathTo(key);
      if (deep) return key;
      // Inside the group the selection is in: its level.
      const sel = snap.selection[0];
      const parents = sel ? doc.pathTo(sel).slice(0, -1) : [];
      if (parents.length && parents.every((k, i) => path[i] === k) && path.length > parents.length)
        return path[parents.length] as string;
      return path[0] ?? key;
    }
    return null;
  };

  /** The dragged layers moved in the frame while dragging (the document moves on release). */
  const preview = (slide: number, move: { keys: string[]; dx: number; dy: number } | null) => {
    for (const [el, value] of previewed.current) {
      if (value === null) el.removeAttribute("transform");
      else el.setAttribute("transform", value);
    }
    previewed.current.clear();
    const d = frameDoc(frames.current.get(slide));
    if (!move || !d) return;
    for (const key of move.keys) {
      const el = d.querySelector(`[${SVG_STUDIO_ID}="${esc(key)}"]`);
      if (!el) continue;
      const before = el.getAttribute("transform");
      previewed.current.set(el, before);
      el.setAttribute("transform", shiftTransform(before, move.dx, move.dy));
    }
  };

  useEffect(() => {
    if (!handle) return;
    handle.current = {
      reveal: (slide) => {
        slideRefs.current.get(slide)?.scrollIntoView?.({ behavior: "smooth", block: "center" });
      },
      startEdit,
      hitAt(clientX, clientY) {
        for (const [slide, frame] of frames.current) {
          const r = frame.getBoundingClientRect();
          if (clientX < r.left || clientX > r.right || clientY < r.top || clientY > r.bottom)
            continue;
          const p = { x: (clientX - r.left) / z, y: (clientY - r.top) / z };
          return { slide, key: hit(slide, p, true), ...p };
        }
        return null;
      },
    };
    return () => {
      handle.current = null;
    };
  });

  const onKeyDown = (e: ReactKeyboardEvent<HTMLDivElement>) => {
    if (editing) return;
    handleDocumentKey(doc, e.nativeEvent, {
      readOnly,
      startEdit,
      parentOf: (key) => doc.pathTo(key).slice(-2, -1)[0] ?? null,
    });
  };

  const finishEdit = (commit: boolean) => {
    if (!editing) return;
    if (commit) doc.setText(editing.key, editing.text);
    doc.setEditing(null);
    setEditing(null);
  };

  return (
    <div
      ref={scroller}
      tabIndex={-1}
      role="application"
      aria-label="SVG tuvali"
      data-editor-region="canvas"
      onKeyDown={onKeyDown}
      onPointerDown={(e) => {
        onEditIntent?.();
        if (e.target === e.currentTarget) doc.select([]);
      }}
      className="scroll-area absolute inset-0 flex items-center justify-center gap-12 overflow-auto bg-[var(--bg-canvas,var(--bg-page))] px-12 pt-12 pb-24 outline-none"
    >
      {snap.slides.map((slide) => (
        <div
          key={slide.index}
          ref={(node) => {
            if (node) slideRefs.current.set(slide.index, node);
            else slideRefs.current.delete(slide.index);
          }}
          className="flex shrink-0 flex-col items-start gap-2"
        >
          <span className="text-footnote text-fg-3">{slide.name}</span>
          <div
            className="relative overflow-hidden rounded-[6px] bg-white shadow-md"
            style={{ width: slide.width * z, height: slide.height * z }}
          >
            <SvgSlideFrame
              html={doc.slideHtml(slide.index)}
              kit={kit}
              title={slide.name}
              width={slide.width}
              height={slide.height}
              zoom={z}
              onLoad={redrawn}
              frameRef={(node) => {
                if (node) frames.current.set(slide.index, node);
                else frames.current.delete(slide.index);
              }}
            />
            {safeArea && (
              <div
                aria-hidden="true"
                className="pointer-events-none absolute border border-dashed border-accent/60"
                style={{
                  left: safeArea.left * z,
                  top: safeArea.top * z,
                  right: safeArea.right * z,
                  bottom: safeArea.bottom * z,
                }}
              />
            )}
            <SelectionOverlay
              doc={doc}
              slide={slide.index}
              zoom={z}
              readOnly={readOnly}
              selection={snap.selection.filter((k) => doc.slideOf(k) === slide.index)}
              hit={(p, deep) => hit(slide.index, p, deep)}
              box={(key) => measure(frames.current.get(slide.index), key)}
              onPreview={(move) => preview(slide.index, move)}
              onStartEdit={startEdit}
              onPress={() => {
                onEditIntent?.();
                onSlide?.(slide.index);
              }}
            />
          </div>
        </div>
      ))}
      {editing && (
        <TextEditBar
          value={editing.text}
          label="Metin (her satır ayrı)"
          onChange={(text) => setEditing({ ...editing, text })}
          onCommit={() => finishEdit(true)}
          onCancel={() => finishEdit(false)}
        />
      )}
    </div>
  );
}
