// The SVG engine's live canvas (Dalga B): renders each slide's `<svg>` in a sandboxed iframe
// (with brand.css and resolved `/brand/` & `/media/` URLs via slideDocument), with zoom/fit,
// safe-area guides, click-to-select, drag-to-move, inline text prompt and shared keyboard keys.
import {
  type KeyboardEvent as ReactKeyboardEvent,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { handleDocumentKey } from "../adapter/keys.ts";
import type { ZoomValue } from "../html/canvas.tsx";
import { slideDocument } from "../html/slide-document.ts";
import type { RenderKit } from "../model/brand-kit.ts";
import type { Insets } from "../wecra/safe-areas.ts";
import type { SvgDocument } from "./model.ts";

export interface SvgCanvasHandle {
  reveal(slide: number): void;
  startEdit(key: string): void;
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
  const [viewport, setViewport] = useState({ width: 900, height: 700 });
  const [editingKey, setEditingKey] = useState<string | null>(null);
  const [draftText, setDraftText] = useState("");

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

  const startEdit = (key: string) => {
    if (readOnly) return;
    const layer = doc.layer(key);
    if (layer?.kind !== "text") return;
    setEditingKey(key);
    setDraftText(layer.name);
    doc.setEditing(key);
  };

  useEffect(() => {
    if (!handle) return;
    handle.current = {
      reveal: (slide) => {
        slideRefs.current.get(slide)?.scrollIntoView({ behavior: "smooth", block: "center" });
      },
      startEdit,
    };
    return () => {
      handle.current = null;
    };
  });

  const onKeyDown = (e: ReactKeyboardEvent<HTMLDivElement>) => {
    if (editingKey) return;
    handleDocumentKey(doc, e.nativeEvent, { readOnly, startEdit });
  };

  const commitText = () => {
    if (editingKey) {
      doc.setText(editingKey, draftText);
      doc.setEditing(null);
      setEditingKey(null);
    }
  };

  return (
    <div
      ref={scroller}
      tabIndex={-1}
      role="application"
      aria-label="SVG tuvali"
      data-editor-region="canvas"
      onKeyDown={onKeyDown}
      onPointerDown={() => onEditIntent?.()}
      className="scroll-area absolute inset-0 flex items-center justify-center gap-12 overflow-auto bg-[var(--bg-canvas,var(--bg-page))] px-12 pt-12 pb-24 outline-none"
    >
      {snap.slides.map((slide) => {
        const html = doc.slideHtml(slide.index);
        const srcDoc = slideDocument(html, kit);
        return (
          <div
            key={slide.index}
            ref={(node) => {
              if (node) slideRefs.current.set(slide.index, node);
              else slideRefs.current.delete(slide.index);
            }}
            onPointerDown={() => onSlide?.(slide.index)}
            className="flex shrink-0 flex-col items-start gap-2"
          >
            <span className="text-footnote text-fg-3">{slide.name}</span>
            <div
              className="relative overflow-hidden rounded-[6px] bg-white shadow-md"
              style={{ width: slide.width * z, height: slide.height * z }}
            >
              <iframe
                title={slide.name}
                sandbox="allow-same-origin"
                srcDoc={srcDoc}
                style={{
                  width: slide.width,
                  height: slide.height,
                  transform: `scale(${z})`,
                  transformOrigin: "0 0",
                }}
                className="pointer-events-none block border-0"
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
            </div>
          </div>
        );
      })}
      {editingKey && (
        <div className="glass fixed inset-x-0 bottom-20 z-30 mx-auto flex w-[420px] max-w-[90vw] items-center gap-2 rounded-xl px-3 py-2 shadow-lg">
          <input
            type="text"
            value={draftText}
            onChange={(e) => setDraftText(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") commitText();
              if (e.key === "Escape") {
                doc.setEditing(null);
                setEditingKey(null);
              }
            }}
            className="min-w-0 flex-1 rounded-md border border-hairline bg-surface px-2.5 py-1 text-body text-fg outline-none focus:border-accent"
            aria-label="Metin içeriği"
          />
          <button
            type="button"
            onClick={commitText}
            className="rounded-md bg-accent px-2.5 py-1 text-footnote font-medium text-white"
          >
            Uygula
          </button>
        </div>
      )}
    </div>
  );
}
