// The selection layer over a slide for the canvases that draw the slide without Studio's own
// handles (the SVG engine's frame, the code engine's render): click selects the layer under the
// pointer (⇧ adds / removes, ⌘ the innermost), a click on nothing clears, double-click types
// into a text, drag moves the selection with a live preview and becomes one undo step on release.
// Hovering outlines the layer under the pointer. The engine says what is under a point and where
// a layer is (`hit`, `box`) and draws the preview (`onPreview`).
import { type PointerEvent as ReactPointerEvent, useRef, useState } from "react";
import type { EditableDocument } from "./types.ts";

export interface OverlayBox {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface SelectionOverlayProps {
  doc: EditableDocument;
  slide: number;
  zoom: number;
  readOnly: boolean;
  selection: readonly string[];
  /** The layer under slide point `p` (`deep`: the innermost, else the top-level one). */
  hit(p: { x: number; y: number }, deep: boolean): string | null;
  /** A layer's box in slide px (null: not known / not on this slide). */
  box(key: string): OverlayBox | null;
  /** The selection is being dragged by (dx, dy) slide px (null: the drag ended). */
  onPreview?(move: { keys: string[]; dx: number; dy: number } | null): void;
  onStartEdit?(key: string): void;
  /** Anything on the slide was pressed (the dock switches to Düzenle, the slide is the post's). */
  onPress?(): void;
}

interface Drag {
  pointer: number;
  start: { x: number; y: number };
  keys: string[];
  dx: number;
  dy: number;
  moved: boolean;
}

/** How far (screen px) a press moves before it is a drag. */
const DRAG_THRESHOLD = 3;

/** The selection after a click on `key` (null: nothing) with ⇧ or not. */
export function clickSelection(
  selection: readonly string[],
  key: string | null,
  shift: boolean,
): string[] {
  if (!key) return shift ? [...selection] : [];
  if (shift)
    return selection.includes(key) ? selection.filter((k) => k !== key) : [...selection, key];
  return selection.includes(key) ? [...selection] : [key];
}

export function SelectionOverlay(props: SelectionOverlayProps) {
  const { doc, zoom, readOnly, selection } = props;
  const [drag, setDrag] = useState<Drag | null>(null);
  const [hover, setHover] = useState<string | null>(null);
  const dragRef = useRef<Drag | null>(null);

  const point = (e: ReactPointerEvent<HTMLDivElement>) => {
    const r = e.currentTarget.getBoundingClientRect();
    return { x: (e.clientX - r.left) / zoom, y: (e.clientY - r.top) / zoom };
  };

  const onPointerDown = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (e.button !== 0) return;
    props.onPress?.();
    const p = point(e);
    const key = props.hit(p, e.metaKey);
    const next = clickSelection(selection, key, e.shiftKey);
    doc.select(next);
    if (!key || readOnly || e.shiftKey || !next.includes(key)) return;
    const d: Drag = {
      pointer: e.pointerId,
      start: { x: e.clientX, y: e.clientY },
      keys: next,
      dx: 0,
      dy: 0,
      moved: false,
    };
    dragRef.current = d;
    setDrag(d);
    e.currentTarget.setPointerCapture?.(e.pointerId);
  };

  const onPointerMove = (e: ReactPointerEvent<HTMLDivElement>) => {
    const d = dragRef.current;
    if (!d || d.pointer !== e.pointerId) {
      setHover(props.hit(point(e), e.metaKey));
      return;
    }
    const sx = e.clientX - d.start.x;
    const sy = e.clientY - d.start.y;
    if (!d.moved && Math.hypot(sx, sy) < DRAG_THRESHOLD) return;
    const next: Drag = { ...d, moved: true, dx: Math.round(sx / zoom), dy: Math.round(sy / zoom) };
    dragRef.current = next;
    setDrag(next);
    props.onPreview?.({ keys: next.keys, dx: next.dx, dy: next.dy });
  };

  const end = (e: ReactPointerEvent<HTMLDivElement>, commit: boolean) => {
    const d = dragRef.current;
    if (!d || d.pointer !== e.pointerId) return;
    dragRef.current = null;
    setDrag(null);
    e.currentTarget.releasePointerCapture?.(e.pointerId);
    props.onPreview?.(null);
    if (commit && d.moved && (d.dx || d.dy)) doc.moveBy(d.keys, d.dx, d.dy);
  };

  const outline = (key: string, kind: "selected" | "hover") => {
    const b = props.box(key);
    if (!b) return null;
    const moving = drag?.moved && drag.keys.includes(key);
    const x = (b.x + (moving ? drag.dx : 0)) * zoom;
    const y = (b.y + (moving ? drag.dy : 0)) * zoom;
    return (
      <div
        key={`${kind}:${key}`}
        aria-hidden="true"
        data-overlay-box={kind}
        className={
          kind === "selected"
            ? "pointer-events-none absolute border-[1.5px] border-accent"
            : "pointer-events-none absolute border border-accent/60"
        }
        style={{
          left: x,
          top: y,
          width: Math.max(2, b.width * zoom),
          height: Math.max(2, b.height * zoom),
        }}
      />
    );
  };

  return (
    // biome-ignore lint/a11y/noStaticElementInteractions: the canvas's pointer surface (the keys are the canvas region's, the layers panel is the accessible way)
    <div
      data-selection-overlay=""
      className="absolute inset-0 touch-none"
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={(e) => end(e, true)}
      onPointerCancel={(e) => end(e, false)}
      onPointerLeave={() => setHover(null)}
      onDoubleClick={(e) => {
        const r = e.currentTarget.getBoundingClientRect();
        const key = props.hit(
          { x: (e.clientX - r.left) / zoom, y: (e.clientY - r.top) / zoom },
          true,
        );
        if (key && !readOnly && doc.layer(key)?.kind === "text") props.onStartEdit?.(key);
      }}
    >
      {hover && !selection.includes(hover) && !drag?.moved && outline(hover, "hover")}
      {selection.map((k) => outline(k, "selected"))}
    </div>
  );
}
