// The code engine's canvas: each slide's render (the picture the Python program drew), with the
// shared selection layer on top (adapter/selection-overlay.tsx) over what the program recorded:
// click selects the layer under the pointer (texts over pictures over slots), drag moves it,
// double-click or ↩ edits a text's words (line breaks kept), the keys are adapter/keys.ts. The
// picture changes only when the program runs again (a save); until then a moved layer is shown
// where it goes — the render's pixels of it, cut out, at its new place — with a dashed outline
// where it was, and a hidden layer is greyed in its box.
import {
  type KeyboardEvent as ReactKeyboardEvent,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { handleDocumentKey } from "../adapter/keys.ts";
import { SelectionOverlay } from "../adapter/selection-overlay.tsx";
import type { ZoomValue } from "../html/canvas.tsx";
import { assetContentUrl } from "../model/brand-kit.ts";
import { TextEditBar } from "../ui/text-edit-bar.tsx";
import type { Insets } from "../wecra/safe-areas.ts";
import { CODE_PARAM_LIMITS, type CodeDocument } from "./model.ts";

export interface CodeCanvasHandle {
  reveal(slide: number): void;
  startEdit(key: string): void;
}

export function CodeCanvas({
  doc,
  readOnly,
  zoom,
  onZoom,
  safeArea,
  progress,
  onEditIntent,
  onSlide,
  handle,
}: {
  doc: CodeDocument;
  readOnly: boolean;
  zoom: ZoomValue;
  onZoom(value: ZoomValue, effective: number): void;
  safeArea: Insets | null;
  /** A save's program is running (what it is doing), else null. */
  progress?: string | null;
  onEditIntent?(): void;
  onSlide?(index: number): void;
  handle?: React.MutableRefObject<CodeCanvasHandle | null>;
}) {
  const snap = useSyncExternalStore(doc.subscribe, doc.getSnapshot);
  const scroller = useRef<HTMLDivElement | null>(null);
  const slideRefs = useRef<Map<number, HTMLDivElement>>(new Map());
  const [viewport, setViewport] = useState({ width: 900, height: 700 });
  const [editing, setEditing] = useState<{ key: string; text: string } | null>(null);
  const [drag, setDrag] = useState<{ keys: string[]; dx: number; dy: number } | null>(null);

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

  const first = snap.selection[0];
  useEffect(() => {
    const slide = first ? doc.record(first)?.slide : undefined;
    if (slide !== undefined) onSlide?.(slide);
  }, [first, doc, onSlide]);

  const startEdit = (key: string) => {
    if (readOnly || doc.record(key)?.kind !== "text") return;
    doc.select([key]);
    setEditing({ key, text: doc.textOf(key) });
    doc.setEditing(key);
  };

  useEffect(() => {
    if (!handle) return;
    handle.current = {
      reveal: (slide) => {
        slideRefs.current.get(slide)?.scrollIntoView?.({ behavior: "smooth", block: "center" });
      },
      startEdit,
    };
    return () => {
      handle.current = null;
    };
  });

  const onKeyDown = (e: ReactKeyboardEvent<HTMLDivElement>) => {
    if (editing) return;
    handleDocumentKey(doc, e.nativeEvent, { readOnly, startEdit });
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
      aria-label="Kod motoru tuvali"
      data-editor-region="canvas"
      onKeyDown={onKeyDown}
      onPointerDown={(e) => {
        onEditIntent?.();
        if (e.target === e.currentTarget) doc.select([]);
      }}
      className="scroll-area absolute inset-0 flex items-center justify-center gap-12 overflow-auto bg-[var(--bg-canvas,var(--bg-page))] px-12 pt-12 pb-24 outline-none"
    >
      {snap.slides.map((slide) => {
        const src = doc.sources[slide.index];
        const imgUrl = src?.renderedAssetId ? assetContentUrl(src.renderedAssetId) : null;
        return (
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
              {imgUrl && (
                <img
                  src={imgUrl}
                  alt={slide.name}
                  draggable={false}
                  className="pointer-events-none block size-full select-none object-cover"
                />
              )}
              {slide.layers.map((layer) => {
                const moving = drag?.keys.includes(layer.key) ? drag : null;
                const pend = doc.pending(layer.key);
                const rec = doc.record(layer.key);
                const box = doc.boxOf(layer.key);
                if (!rec || !box) return null;
                if (layer.hidden && !rec.hiddenInRender)
                  // Hidden since the render: its pixels are still in the picture.
                  return (
                    <div
                      key={layer.key}
                      aria-hidden="true"
                      data-code-hidden=""
                      className="pointer-events-none absolute bg-white/70"
                      style={{
                        left: rec.rect.x * z,
                        top: rec.rect.y * z,
                        width: rec.rect.w * z,
                        height: rec.rect.h * z,
                      }}
                    />
                  );
                if (!pend && !moving) return null;
                const to = {
                  x: box.x + (moving?.dx ?? 0),
                  y: box.y + (moving?.dy ?? 0),
                };
                const from = pend?.from ?? (moving ? rec.rect : null);
                return (
                  <div key={layer.key} aria-hidden="true" data-code-pending="">
                    {from && (
                      <div
                        className="pointer-events-none absolute border border-dashed border-fg-3/70"
                        style={{
                          left: from.x * z,
                          top: from.y * z,
                          width: from.w * z,
                          height: from.h * z,
                        }}
                      />
                    )}
                    {from && imgUrl ? (
                      <div
                        className="pointer-events-none absolute"
                        style={{
                          left: to.x * z,
                          top: to.y * z,
                          width: from.w * z,
                          height: from.h * z,
                          backgroundImage: `url("${imgUrl}")`,
                          backgroundSize: `${slide.width * z}px ${slide.height * z}px`,
                          backgroundPosition: `${-from.x * z}px ${-from.y * z}px`,
                        }}
                      />
                    ) : (
                      <div
                        className="pointer-events-none absolute border border-dashed border-accent bg-accent/10"
                        style={{
                          left: to.x * z,
                          top: to.y * z,
                          width: box.w * z,
                          height: box.h * z,
                        }}
                      />
                    )}
                  </div>
                );
              })}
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
                selection={snap.selection.filter((k) => doc.record(k)?.slide === slide.index)}
                hit={(p) => doc.layersAt(slide.index, p)[0] ?? null}
                box={(key) => {
                  const b = doc.boxOf(key);
                  return b ? { x: b.x, y: b.y, width: b.w, height: b.h } : null;
                }}
                onPreview={setDrag}
                onStartEdit={startEdit}
                onPress={() => {
                  onEditIntent?.();
                  onSlide?.(slide.index);
                }}
              />
            </div>
          </div>
        );
      })}
      {progress && (
        <div
          role="status"
          className="glass pointer-events-none fixed inset-x-0 top-16 z-30 mx-auto w-fit max-w-[90vw] rounded-full px-4 py-1.5 text-footnote text-fg-2"
        >
          {progress}
        </div>
      )}
      {editing && (
        <TextEditBar
          value={editing.text}
          label="Metin parametresi (her satır ayrı)"
          maxLength={CODE_PARAM_LIMITS.text}
          onChange={(text) => setEditing({ ...editing, text })}
          onCommit={() => finishEdit(true)}
          onCancel={() => finishEdit(false)}
        />
      )}
    </div>
  );
}
