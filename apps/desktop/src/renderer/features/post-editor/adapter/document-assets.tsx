// The post's pictures for the editors that describe their document as an EditableDocument (HTML,
// SVG), as ui/canvas-assets.tsx does for Wecra (E14):
// - `DocumentAssetsPanel` above the Design panel: with a slot selected "Görsel yuvası · <label>",
//   Boş / Dolu, "Görsel seç" (the brand's media, or a file from the Mac) and "Kaldır"; with nothing
//   selected the post's empty slots (a click selects one); "Logo ekle" when the brand kit has one;
// - `useDocumentDrop`: a Medya picture or an image file dropped on the canvas — onto a slot it fills
//   it, elsewhere on a slide it becomes a picture layer there;
// - `useImagePicker`: the toolbar's "Görsel ekle" (a picture layer on the current slide).
// Pictures are the brand's assets (`/media/<id>.<ext>`; a file is uploaded first, another brand's
// picture is copied to this one).
import type { Asset } from "@studio/contract";
import { type DragEvent, useCallback, useState, useSyncExternalStore } from "react";
import { Button } from "../../../components/ui/controls.tsx";
import { IconImagePlus } from "../../../components/ui/icons.tsx";
import { assetUrl, describeError, useApi } from "../../../lib/api.ts";
import { hasAssetDrag, readAssetDrag } from "../../../lib/asset-drag.ts";
import { mediaSource } from "../../posts/slides.ts";
import type { RenderKit } from "../model/brand-kit.ts";
import { kitLogos, MediaPickerDialog } from "../ui/canvas-assets.tsx";
import type { EditableDocument, LayerNode } from "./types.ts";

type MediaRef = Pick<Asset, "id" | "mimeType" | "originalFilename" | "brandId">;

export interface DocumentAssetsContext {
  doc: EditableDocument;
  brandId: string;
  kit: Pick<RenderKit, "tokens" | "files">;
  readOnly: boolean;
  notify(message: string, tone?: "error" | "notice"): void;
}

export interface SlotRow {
  key: string;
  slide: number;
  label: string;
  filled: boolean;
}

function walk(nodes: readonly LayerNode[], out: LayerNode[] = []): LayerNode[] {
  for (const n of nodes) {
    out.push(n);
    walk(n.children, out);
  }
  return out;
}

/** The document's image slots, in slide order. */
export function documentSlots(doc: EditableDocument): SlotRow[] {
  return doc.getSnapshot().slides.flatMap((s) =>
    walk(s.layers)
      .filter((l) => l.kind === "slot")
      .map((l) => ({ key: l.key, slide: s.index, label: l.name, filled: l.filled === true })),
  );
}

/** The slot a layer is, or is inside of (null: none). */
export function slotOf(doc: EditableDocument, key: string | null): string | null {
  if (!key) return null;
  for (const s of doc.getSnapshot().slides) {
    const find = (nodes: readonly LayerNode[], inSlot: string | null): string | null => {
      for (const n of nodes) {
        const slot = n.kind === "slot" ? n.key : inSlot;
        if (n.key === key) return slot;
        const found = find(n.children, slot);
        if (found) return found;
      }
      return null;
    };
    const found = find(s.layers, null);
    if (found) return found;
  }
  return null;
}

/** Where the brand's logo goes on a slide: the bottom-left margin, at the sign-off's height. */
export function logoPlacement(
  kit: Pick<RenderKit, "tokens">,
  slide: { width: number; height: number },
  aspect: number,
): { x: number; y: number; width: number; height: number } {
  const margin = kit.tokens.space?.margin ?? 72;
  const height = kit.tokens.components?.signOff?.logoHeight ?? 56;
  const width = Math.round(height * Math.max(0.1, aspect));
  return { x: margin, y: Math.round(slide.height - margin - height), width, height };
}

function useAssetActions(ctx: DocumentAssetsContext | null) {
  const api = useApi();
  const own = useCallback(
    async (asset: MediaRef): Promise<MediaRef> => {
      if (!ctx || asset.brandId === ctx.brandId) return asset;
      const res = await fetch(assetUrl(asset.id));
      if (!res.ok) throw new Error(`Görsel okunamadı (${res.status}).`);
      const blob = new Blob([await res.arrayBuffer()], { type: asset.mimeType });
      return api.assets.upload({
        brandId: ctx.brandId,
        kind: "image",
        file: blob,
        filename: asset.originalFilename ?? "gorsel",
      });
    },
    [api, ctx],
  );
  const upload = useCallback(
    (file: File): Promise<MediaRef> => {
      if (!ctx) return Promise.reject(new Error("Tasarım hazır değil."));
      return api.assets.upload({ brandId: ctx.brandId, kind: "image", file, filename: file.name });
    },
    [api, ctx],
  );
  const src = useCallback(
    async (picked: MediaRef | File): Promise<{ src: string; alt: string }> => {
      const asset = picked instanceof File ? await upload(picked) : await own(picked);
      return { src: mediaSource(asset.id, asset.mimeType), alt: asset.originalFilename ?? "" };
    },
    [own, upload],
  );
  const fill = useCallback(
    async (slot: string, picked: MediaRef | File) => {
      if (!ctx) return;
      try {
        const p = await src(picked);
        ctx.doc.placeImage(slot, p.src, p.alt);
      } catch (e) {
        ctx.notify(describeError(e), "error");
      }
    },
    [ctx, src],
  );
  /** A picture layer on `slide`, centred on `at` (slide px) or where the engine puts new ones. */
  const place = useCallback(
    async (slide: number, picked: MediaRef | File, at?: { x: number; y: number }) => {
      if (!ctx) return;
      try {
        const p = await src(picked);
        const key = ctx.doc.addLayer(slide, "image", p);
        const size = ctx.doc.getSnapshot().slides[slide];
        if (key && at && size) {
          const width = Math.round(Math.min(size.width / 2, 480));
          ctx.doc.set(
            [key],
            { x: Math.round(at.x - width / 2), y: Math.round(at.y - width / 2) },
            "Görsel ekle",
          );
        }
      } catch (e) {
        ctx.notify(describeError(e), "error");
      }
    },
    [ctx, src],
  );
  const addLogo = useCallback(
    (slide: number) => {
      if (!ctx) return;
      const logo = kitLogos(ctx.kit)[0];
      const size = ctx.doc.getSnapshot().slides[slide];
      if (!logo || !size) return;
      const box = logoPlacement(ctx.kit, size, logo.aspect);
      const key = ctx.doc.addLayer(slide, "image", { src: `/brand/${logo.path}`, alt: "Logo" });
      if (key) ctx.doc.set([key], box, "Logo ekle");
    },
    [ctx],
  );
  return { fill, place, addLogo };
}

/** Image slots and the brand's logo, above the Design panel. */
export function DocumentAssetsPanel(ctx: DocumentAssetsContext & { slide: number }) {
  const { doc, readOnly } = ctx;
  const snap = useSyncExternalStore(doc.subscribe, doc.getSnapshot);
  const [picking, setPicking] = useState<string | null>(null);
  const actions = useAssetActions(ctx);
  const sel = snap.selection.length === 1 ? (snap.selection[0] as string) : null;
  const slotKey = slotOf(doc, sel);
  const slots = documentSlots(doc);
  const slot = slotKey ? (slots.find((s) => s.key === slotKey) ?? null) : null;
  const empty = slots.filter((s) => !s.filled);
  const logos = doc.can?.images === false ? [] : kitLogos(ctx.kit);
  if (doc.can?.images === false || (!slot && !logos.length && !empty.length)) return null;
  return (
    <section
      aria-label="Görseller"
      data-assets-panel=""
      className="flex flex-col gap-2 border-b border-hairline px-4 py-3"
    >
      {slot ? (
        <div className="flex flex-col gap-2" data-slot-panel={slot.filled ? "filled" : "empty"}>
          <div className="flex items-center gap-2">
            <IconImagePlus size={14} className="shrink-0 text-fg-3" />
            <span className="min-w-0 flex-1 truncate text-body text-fg">
              Görsel yuvası · {slot.label}
            </span>
            <span className="shrink-0 text-footnote text-fg-3">{slot.filled ? "Dolu" : "Boş"}</span>
          </div>
          <div className="flex gap-2">
            <Button
              size="sm"
              variant="secondary"
              disabled={readOnly}
              onClick={() => setPicking(slot.key)}
            >
              Görsel seç
            </Button>
            {slot.filled && (
              <Button
                size="sm"
                variant="ghost"
                disabled={readOnly}
                onClick={() => doc.clearSlot(slot.key)}
              >
                Kaldır
              </Button>
            )}
          </div>
          {!slot.filled && (
            <p className="text-footnote text-fg-3">
              Medya'dan sürükleyip bırakabilir ya da bir dosya bırakabilirsin.
            </p>
          )}
        </div>
      ) : empty.length ? (
        <div className="flex flex-col gap-1">
          <span className="text-footnote text-fg-2">Boş görsel yuvaları</span>
          {empty.map((s) => (
            <button
              key={s.key}
              type="button"
              className="flex items-center gap-2 rounded-full px-2 py-1 text-left text-body text-fg hover:bg-control"
              onClick={() => doc.select([s.key])}
            >
              <IconImagePlus size={14} className="shrink-0 text-fg-3" />
              <span className="min-w-0 flex-1 truncate">{s.label}</span>
              <span className="shrink-0 text-footnote text-fg-3">Kare {s.slide + 1}</span>
            </button>
          ))}
        </div>
      ) : null}
      {logos.length > 0 && (
        <Button
          size="sm"
          variant="secondary"
          disabled={readOnly}
          onClick={() => actions.addLogo(sel ? (doc.layer(sel)?.slide ?? ctx.slide) : ctx.slide)}
        >
          Logo ekle
        </Button>
      )}
      {picking !== null && (
        <MediaPickerDialog
          open={picking !== null}
          brandId={ctx.brandId}
          onClose={() => setPicking(null)}
          onPick={(asset) => {
            const key = picking;
            setPicking(null);
            if (key) void actions.fill(key, asset);
          }}
          onFile={(file) => {
            const key = picking;
            setPicking(null);
            if (key) void actions.fill(key, file);
          }}
        />
      )}
    </section>
  );
}

/** The toolbar's "Görsel ekle": the media picker, then a picture layer on `slide`. */
export function useImagePicker(ctx: DocumentAssetsContext | null, slide: number) {
  const [open, setOpen] = useState(false);
  const actions = useAssetActions(ctx);
  const dialog =
    ctx && open ? (
      <MediaPickerDialog
        open={open}
        brandId={ctx.brandId}
        onClose={() => setOpen(false)}
        onPick={(asset) => {
          setOpen(false);
          void actions.place(slide, asset);
        }}
        onFile={(file) => {
          setOpen(false);
          void actions.place(slide, file);
        }}
      />
    ) : null;
  return {
    open: ctx && !ctx.readOnly && ctx.doc.can?.images !== false ? () => setOpen(true) : null,
    dialog,
  };
}

/**
 * Drops on the canvas column: a Medya picture or an image file onto a slot fills it; elsewhere on
 * a slide it becomes a picture layer at the drop point.
 */
export function useDocumentDrop(
  ctx: DocumentAssetsContext | null,
  hitAt: (
    clientX: number,
    clientY: number,
  ) => { slide: number; key: string | null; x: number; y: number } | null,
) {
  const actions = useAssetActions(ctx);
  const wanted = (e: DragEvent) =>
    !!ctx &&
    !ctx.readOnly &&
    ctx.doc.can?.images !== false &&
    (hasAssetDrag(e.dataTransfer) || [...e.dataTransfer.types].includes("Files"));
  const onDragOverCapture = (e: DragEvent) => {
    if (!wanted(e) || !hitAt(e.clientX, e.clientY)) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = "copy";
  };
  const onDropCapture = (e: DragEvent) => {
    if (!ctx || !wanted(e)) return;
    const at = hitAt(e.clientX, e.clientY);
    if (!at) return;
    const a = readAssetDrag(e.dataTransfer)[0];
    const asset: MediaRef | null = a
      ? { id: a.assetId, brandId: a.brandId, mimeType: a.mimeType, originalFilename: a.filename }
      : null;
    const file = [...e.dataTransfer.files].find((f) => f.type.startsWith("image/")) ?? null;
    const picked = asset ?? file;
    if (!picked) return;
    e.preventDefault();
    e.stopPropagation();
    const slot = slotOf(ctx.doc, at.key);
    if (slot) void actions.fill(slot, picked);
    else void actions.place(at.slide, picked, { x: at.x, y: at.y });
  };
  return { onDragOverCapture, onDropCapture };
}
