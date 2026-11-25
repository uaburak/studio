// The dock's tools on Düzenle for an EditableDocument (Wecra shows its own bottom toolbar): undo /
// redo, new text / shape / picture on the current slide, duplicate and delete — in the dock's
// capsule, as Wecra's tool row sits there. And the panel header's view menu: zoom and the safe
// areas.
import { useSyncExternalStore } from "react";
import { IconButton } from "../../../components/ui/controls.tsx";
import { MenuButton } from "../../../components/ui/menu.tsx";
import {
  IconChevronDown,
  IconDuplicate,
  IconImagePlus,
  IconRedo,
  IconShape,
  IconText,
  IconTrash,
  IconUndo,
} from "../ui/glyphs.tsx";
import type { EditableDocument } from "./types.ts";

export function DocumentToolbar({
  doc,
  slide,
  onAddImage,
}: {
  doc: EditableDocument;
  /** The slide new layers go on. */
  slide: number;
  /** "Görsel ekle": the media picker (null: not offered). */
  onAddImage?: (() => void) | null;
}) {
  const snap = useSyncExternalStore(doc.subscribe, doc.getSnapshot);
  const sel = snap.selection;
  // What the document can't do isn't offered (the code engine's layers are the program's).
  const can = doc.can ?? {};
  const add = can.add !== false;
  const images = add && can.images !== false && !!onAddImage;
  const duplicate = can.duplicate !== false;
  const remove = can.remove !== false;
  return (
    <div
      role="toolbar"
      aria-label="Düzenleme araçları"
      data-editor-region="toolbar"
      className="flex h-8 items-center gap-0.5 px-1"
    >
      <IconButton
        size={32}
        icon={<IconUndo size={16} strokeWidth={1.5} />}
        label={snap.undoLabel ? `Geri al: ${snap.undoLabel}` : "Geri al"}
        shortcut="⌘Z"
        disabled={!snap.canUndo}
        onClick={() => doc.undo()}
      />
      <IconButton
        size={32}
        icon={<IconRedo size={16} strokeWidth={1.5} />}
        label={snap.redoLabel ? `Yinele: ${snap.redoLabel}` : "Yinele"}
        shortcut="⇧⌘Z"
        disabled={!snap.canRedo}
        onClick={() => doc.redo()}
      />
      {add && (
        <>
          <span aria-hidden="true" className="mx-1 h-4 w-px bg-hairline" />
          <IconButton
            size={32}
            icon={<IconText size={16} strokeWidth={1.5} />}
            label="Metin ekle"
            onClick={() => doc.addLayer(slide, "text")}
          />
          <IconButton
            size={32}
            icon={<IconShape size={16} strokeWidth={1.5} />}
            label="Şekil ekle"
            onClick={() => doc.addLayer(slide, "shape")}
          />
          {images && (
            <IconButton
              size={32}
              icon={<IconImagePlus size={16} strokeWidth={1.5} />}
              label="Görsel ekle"
              onClick={() => onAddImage?.()}
            />
          )}
        </>
      )}
      {(duplicate || remove) && <span aria-hidden="true" className="mx-1 h-4 w-px bg-hairline" />}
      {duplicate && (
        <IconButton
          size={32}
          icon={<IconDuplicate size={16} strokeWidth={1.5} />}
          label="Çoğalt"
          shortcut="⌘D"
          disabled={!sel.length}
          onClick={() => doc.duplicate(sel)}
        />
      )}
      {remove && (
        <IconButton
          size={32}
          icon={<IconTrash size={16} strokeWidth={1.5} />}
          label="Sil"
          shortcut="⌫"
          disabled={!sel.length}
          onClick={() => doc.remove(sel)}
        />
      )}
    </div>
  );
}

/** "62% ⌄": zoom in / out, fit, 100%, the safe areas. */
export function ZoomMenu({
  zoom,
  onZoom,
  safeAreas,
  onSafeAreas,
}: {
  zoom: number;
  onZoom(value: number | "fit"): void;
  safeAreas: boolean;
  onSafeAreas(on: boolean): void;
}) {
  return (
    <MenuButton
      entries={() => [
        {
          id: "in",
          label: "Yakınlaştır",
          shortcut: "⌘+",
          onSelect: () => onZoom(Math.min(4, zoom * 1.25)),
        },
        {
          id: "out",
          label: "Uzaklaştır",
          shortcut: "⌘-",
          onSelect: () => onZoom(Math.max(0.05, zoom / 1.25)),
        },
        { id: "fit", label: "Sığdır", shortcut: "⇧1", onSelect: () => onZoom("fit") },
        { id: "100", label: "%100", shortcut: "⌘0", onSelect: () => onZoom(1) },
        { type: "separator" },
        {
          id: "safe",
          label: safeAreas ? "Güvenli alanları gizle" : "Güvenli alanları göster",
          onSelect: () => onSafeAreas(!safeAreas),
        },
      ]}
      placement="bottom-end"
      label="Görünüm"
      width={220}
    >
      {({ ref, onClick, onKeyDown, open, ...aria }) => (
        <button
          ref={ref}
          type="button"
          {...aria}
          onClick={onClick}
          onKeyDown={onKeyDown}
          className={`no-drag flex h-7 items-center gap-1 rounded-full px-2.5 text-body text-fg tabular-nums hover:bg-control ${open ? "bg-control" : ""}`}
        >
          {Math.round(zoom * 100)}%
          <IconChevronDown size={12} className="text-fg-2" />
        </button>
      )}
    </MenuButton>
  );
}
