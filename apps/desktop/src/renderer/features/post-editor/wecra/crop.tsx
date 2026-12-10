// Cropping a picture on the canvas, as Figma does it. Wecra's picker only names the mode ("Crop"
// stores the paint as STRETCH with a transform) and has nothing on the canvas for it, so choosing
// Crop used to stretch the picture over its layer. Here:
//
// - choosing Crop keeps the picture as it looks (the Fill / Fit placement becomes the transform)
//   and opens the crop: the whole picture drawn faint around the layer, its box with handles;
// - dragging the picture moves it under the layer, a corner resizes it (its proportions kept);
// - Enter, Esc, "Bitti" or selecting something else closes it; a double-click or Enter on a
//   cropped picture opens it again. "Sıfırla" fills the layer again.
//
// One drag is one undo step. Canvas chrome: nothing of it is in the document or in an export.
import { type PointerEvent as ReactPointerEvent, useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { useEditor } from "@/editor/controller";
import { useDocumentVersion } from "@/editor/hooks";
import { cssMatrix, pageMatrix, toLayer } from "@/editor/imageTools/geometry";
import { paintImageHash } from "@/editor/model/paints";

type Paint = {
  type?: string;
  visible?: boolean;
  imageScaleMode?: string;
  transform?: { m00: number; m01: number; m02: number; m10: number; m11: number; m12: number };
  originalImageWidth?: number;
  originalImageHeight?: number;
};
type Box = { x: number; y: number; w: number; h: number };
type Size = { w: number; h: number };

/** The picture's box in the layer's units, from a crop paint's transform (layer 0…1 → picture uv). */
export function cropBox(t: NonNullable<Paint["transform"]>, layer: Size): Box {
  const w = layer.w / (t.m00 || 1);
  const h = layer.h / (t.m11 || 1);
  return { x: -t.m02 * w, y: -t.m12 * h, w, h };
}

/** The crop transform that draws the picture in `box` (layer units). */
export function cropTransform(box: Box, layer: Size): NonNullable<Paint["transform"]> {
  return {
    m00: layer.w / box.w,
    m01: 0,
    m02: -box.x / box.w,
    m10: 0,
    m11: layer.h / box.h,
    m12: -box.y / box.h,
  };
}

/** Where Fill (cover) or Fit (contain) draws a picture of `image` px in the layer: centred. */
export function placedBox(mode: "FILL" | "FIT", layer: Size, image: Size): Box {
  const s =
    mode === "FIT"
      ? Math.min(layer.w / image.w, layer.h / image.h)
      : Math.max(layer.w / image.w, layer.h / image.h);
  const w = image.w * s;
  const h = image.h * s;
  return { x: (layer.w - w) / 2, y: (layer.h - h) / 2, w, h };
}

/** A corner drag: the opposite corner stays, the proportions too. */
export function resizedBox(
  start: Box,
  corner: "nw" | "ne" | "sw" | "se",
  p: { x: number; y: number },
): Box {
  const ax = corner === "nw" || corner === "sw" ? start.x + start.w : start.x;
  const ay = corner === "nw" || corner === "ne" ? start.y + start.h : start.y;
  const k = Math.max(Math.abs(p.x - ax) / start.w, Math.abs(p.y - ay) / start.h, 0.02);
  const w = start.w * k;
  const h = start.h * k;
  return {
    x: corner === "nw" || corner === "sw" ? ax - w : ax,
    y: corner === "nw" || corner === "ne" ? ay - h : ay,
    w,
    h,
  };
}

const isInput = (el: EventTarget | null) =>
  el instanceof HTMLElement &&
  (el.isContentEditable || ["INPUT", "TEXTAREA", "SELECT"].includes(el.tagName));

function useCamera(): void {
  const ed = useEditor();
  const [, bump] = useState(0);
  useEffect(() => {
    const run = () => bump((n) => n + 1);
    const offs = [
      ed.store.subscribe("camera", run),
      ed.store.subscribe("page", run),
      ed.store.subscribe("selection", run),
      ed.images.subscribe(run),
    ];
    return () => {
      for (const off of offs) off();
    };
  }, [ed]);
}

const CORNERS = ["nw", "ne", "sw", "se"] as const;

/** Mounted once per editor (host.tsx): the crop of the selected layer's picture. */
export function WecraImageCrop() {
  const ed = useEditor();
  useCamera();
  useDocumentVersion();
  const [editing, setEditing] = useState<string | null>(null);
  const [natural, setNatural] = useState<Record<string, Size>>({});
  const seen = useRef<{ id: string; mode: string } | null>(null);
  const drag = useRef<{
    kind: "move" | (typeof CORNERS)[number];
    start: Box;
    from: { x: number; y: number };
  } | null>(null);

  const selection = ed.selection;
  const id = selection.length === 1 ? String(selection[0]) : null;
  const node = id
    ? (ed.engine.readNode(id as never) as {
        size?: { x: number; y: number };
        fillPaints?: Paint[];
      } | null)
    : null;
  const paints = node?.fillPaints ?? [];
  // The picture on top (Figma crops the paint picked; a layer rarely has two).
  let index = -1;
  for (let i = paints.length - 1; i >= 0; i--)
    if (paints[i]?.type === "IMAGE" && paints[i]?.visible !== false) {
      index = i;
      break;
    }
  const paint = index >= 0 ? (paints[index] as Paint) : null;
  const layer: Size | null = node?.size ? { w: node.size.x, h: node.size.y } : null;
  const mode = paint?.imageScaleMode ?? "FILL";
  const url = paint ? ed.images.urlOf(paintImageHash(paint as never)) : null;
  const image: Size | null =
    paint?.originalImageWidth && paint.originalImageHeight
      ? { w: paint.originalImageWidth, h: paint.originalImageHeight }
      : url
        ? (natural[url] ?? null)
        : null;

  // The picture's own size, when the paint does not carry it.
  useEffect(() => {
    if (!url || natural[url] || (paint?.originalImageWidth && paint.originalImageHeight)) return;
    const img = new Image();
    img.onload = () =>
      setNatural((n) => ({ ...n, [url]: { w: img.naturalWidth, h: img.naturalHeight } }));
    img.src = url;
  }, [url, natural, paint?.originalImageWidth, paint?.originalImageHeight]);

  const write = (box: Box) => {
    if (!id || !layer || index < 0) return;
    const next = paints.map((p, i) =>
      i === index ? { ...p, imageScaleMode: "STRETCH", transform: cropTransform(box, layer) } : p,
    );
    ed.engine.setProps([id as never], { fillPaints: next as never });
  };
  const once = (label: string, box: Box) => {
    ed.engine.txnBegin(label);
    write(box);
    ed.engine.txnCommit();
  };

  // Crop chosen in the picker: the picture stays as it looked, and the crop opens.
  useEffect(() => {
    const before = seen.current;
    seen.current = id && paint ? { id, mode } : null;
    if (!id || !paint || !layer || mode !== "STRETCH") return;
    if (!before || before.id !== id || before.mode === "STRETCH") return;
    if (image) once("Crop image", placedBox(before.mode === "FIT" ? "FIT" : "FILL", layer, image));
    setEditing(id);
  });

  // Something else selected, or the picture no longer cropped: the crop closes.
  useEffect(() => {
    if (editing && (editing !== id || mode !== "STRETCH")) setEditing(null);
  }, [editing, id, mode]);

  const canCrop = Boolean(id && paint && layer && mode === "STRETCH");
  const host = (ed.canvas?.parentElement as HTMLElement | null) ?? null;

  // Enter / a double-click on a cropped picture opens its crop; Enter / Esc close it.
  useEffect(() => {
    if (!host) return;
    const key = (e: KeyboardEvent) => {
      if (isInput(e.target) || e.metaKey || e.ctrlKey || e.altKey) return;
      if (editing && (e.key === "Enter" || e.key === "Escape")) {
        e.preventDefault();
        e.stopPropagation();
        setEditing(null);
      } else if (!editing && canCrop && e.key === "Enter") {
        e.preventDefault();
        e.stopPropagation();
        setEditing(id);
      }
    };
    const dbl = (e: MouseEvent) => {
      if (editing || !canCrop) return;
      e.preventDefault();
      e.stopPropagation();
      setEditing(id);
    };
    window.addEventListener("keydown", key, true);
    host.addEventListener("dblclick", dbl, true);
    return () => {
      window.removeEventListener("keydown", key, true);
      host.removeEventListener("dblclick", dbl, true);
    };
  }, [host, editing, canCrop, id]);

  if (!host || !editing || editing !== id || !paint || !layer || mode !== "STRETCH") return null;
  const cam = ed.store.camera;
  const m = pageMatrix(ed, id as never);
  const z = cam.zoom;
  const box = cropBox(paint.transform ?? { m00: 1, m01: 0, m02: 0, m10: 0, m11: 1, m12: 0 }, layer);
  const at = (e: ReactPointerEvent) => {
    const r = host.getBoundingClientRect();
    return toLayer(m, cam, { x: e.clientX - r.left, y: e.clientY - r.top });
  };
  const down = (kind: "move" | (typeof CORNERS)[number]) => (e: ReactPointerEvent) => {
    if (e.button !== 0) return;
    e.preventDefault();
    e.stopPropagation();
    e.currentTarget.setPointerCapture(e.pointerId);
    drag.current = { kind, start: box, from: at(e) };
    ed.engine.txnBegin("Crop image");
  };
  const move = (e: ReactPointerEvent) => {
    const d = drag.current;
    if (!d) return;
    const p = at(e);
    write(
      d.kind === "move"
        ? { ...d.start, x: d.start.x + p.x - d.from.x, y: d.start.y + p.y - d.from.y }
        : resizedBox(d.start, d.kind, p),
    );
  };
  const up = () => {
    if (!drag.current) return;
    drag.current = null;
    ed.engine.txnCommit();
  };
  const px = (v: number) => `${v * z}px`;
  // The faint picture is cut out where the layer is: there the canvas shows the real one.
  const hole = [
    "0 0",
    "100% 0",
    "100% 100%",
    "0 100%",
    "0 0",
    `${px(-box.x)} ${px(-box.y)}`,
    `${px(-box.x)} ${px(layer.h - box.y)}`,
    `${px(layer.w - box.x)} ${px(layer.h - box.y)}`,
    `${px(layer.w - box.x)} ${px(-box.y)}`,
    `${px(-box.x)} ${px(-box.y)}`,
  ].join(", ");
  return createPortal(
    <div className="studio-crop" data-studio-crop>
      <div
        className="studio-crop-layer"
        style={{ transform: cssMatrix(m, cam), width: px(layer.w), height: px(layer.h) }}
      >
        <div
          className="studio-crop-picture"
          style={{ left: px(box.x), top: px(box.y), width: px(box.w), height: px(box.h) }}
          onPointerDown={down("move")}
          onPointerMove={move}
          onPointerUp={up}
          onPointerCancel={up}
        >
          {url ? (
            <img
              src={url}
              alt=""
              draggable={false}
              style={{ clipPath: `polygon(evenodd, ${hole})` }}
            />
          ) : null}
          {CORNERS.map((c) => (
            <span
              key={c}
              className="studio-crop-handle"
              data-corner={c}
              onPointerDown={down(c)}
              onPointerMove={move}
              onPointerUp={up}
              onPointerCancel={up}
            />
          ))}
        </div>
        <div className="studio-crop-frame" />
      </div>
      <div className="studio-crop-bar">
        <span>Kırp</span>
        <button
          type="button"
          disabled={!image}
          onClick={() => image && once("Crop image", placedBox("FILL", layer, image))}
        >
          Sıfırla
        </button>
        <button type="button" data-primary onClick={() => setEditing(null)}>
          Bitti
        </button>
      </div>
    </div>,
    host,
  );
}
