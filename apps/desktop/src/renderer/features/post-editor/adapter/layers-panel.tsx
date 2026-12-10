// The sidebar's Katmanlar for an EditableDocument (every engine but Wecra): Wecra's own Layers
// panel, drawn with Wecra's components (its PanelSection header, its LayerRow) in the same place
// and look as the Wecra engine's (wecra.css `.wecra-sidebar-layers`). A slide is a top-level
// frame row ("#", strong), its layers under it, top of the stack first, groups folding; click
// selects (⇧ / ⌘ add), the eye hides, a double-click types into a text; the canvas's keys work
// here as well (adapter/keys.ts).

import { type ReactNode, useState, useSyncExternalStore } from "react";
import { type IconName, LayerRow, PanelSection, TooltipManager } from "@/ds";
import panelStyles from "@/editor/panels/Panels.module.css";
import { t, useT } from "@/i18n";
import { WecraRegion } from "../wecra/host.tsx";
import { handleDocumentKey } from "./keys.ts";
import type { EditableDocument, LayerKind, LayerNode } from "./types.ts";

/** Each kind's 16 glyph and its name, as Wecra's Layers rows show them. */
export const LAYER_ICON: Record<LayerKind, { icon: IconName; label: string }> = {
  text: { icon: "16.text", label: "Text" },
  image: { icon: "16.image", label: "Image" },
  slot: { icon: "16.slot", label: "Slot" },
  logo: { icon: "16.image", label: "Image" },
  shape: { icon: "16.rectangle", label: "Rectangle" },
  group: { icon: "16.group", label: "Group" },
};

export function DocumentLayers({
  doc,
  readOnly,
  onStartEdit,
}: {
  doc: EditableDocument;
  readOnly: boolean;
  /** Double-click / ↩ on a text: typing into it on the canvas. */
  onStartEdit?: (key: string) => void;
}) {
  useT();
  const snap = useSyncExternalStore(doc.subscribe, doc.getSnapshot);
  const [closed, setClosed] = useState<Set<string>>(() => new Set());
  const toggle = (id: string) =>
    setClosed((s) => {
      const next = new Set(s);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  const select = (key: string, e: React.PointerEvent) => {
    if (e.button !== 0) return;
    const sel = snap.selection;
    if (e.shiftKey || e.metaKey)
      doc.select(sel.includes(key) ? sel.filter((k) => k !== key) : [...sel, key]);
    else doc.select([key]);
  };

  const rows: ReactNode[] = [];
  const add = (layer: LayerNode, depth: number, insideSelected: boolean, hiddenAbove: boolean) => {
    const selected = snap.selection.includes(layer.key);
    const open = !closed.has(layer.key);
    const glyph = LAYER_ICON[layer.kind];
    rows.push(
      <LayerRow
        key={layer.key}
        id={layer.key}
        data-layer-row={layer.key}
        depth={depth}
        name={layer.name}
        icon={glyph.icon}
        iconLabel={t(glyph.label)}
        expanded={layer.children.length ? open : undefined}
        selected={selected}
        selectedAncestor={insideSelected && !selected}
        hidden={layer.hidden}
        hiddenAncestor={!layer.hidden && hiddenAbove}
        tabIndex={selected ? 0 : -1}
        onPointerDown={(e) => select(layer.key, e)}
        onDoubleClick={() => {
          if (layer.kind === "text" && !readOnly) onStartEdit?.(layer.key);
          else if (layer.children.length) toggle(layer.key);
        }}
        onToggleExpand={() => toggle(layer.key)}
        {...(readOnly ? {} : { onToggleVisible: () => doc.setHidden(layer.key, !layer.hidden) })}
      />,
    );
    if (layer.children.length && open)
      for (const c of [...layer.children].reverse())
        add(c, depth + 1, insideSelected || selected, hiddenAbove || layer.hidden);
  };
  for (const slide of snap.slides) {
    const id = `slide:${slide.index}`;
    const open = !closed.has(id);
    // A slide is a top-level frame in Wecra: its row "#", strong, folding.
    rows.push(
      <LayerRow
        key={id}
        id={id}
        data-slide-row={slide.index}
        depth={0}
        name={slide.name}
        icon="16.frame"
        iconLabel={t("Frame")}
        strong
        expanded={slide.layers.length ? open : undefined}
        onDoubleClick={() => toggle(id)}
        onToggleExpand={() => toggle(id)}
      />,
    );
    if (open) for (const l of [...slide.layers].reverse()) add(l, 1, false, false);
  }

  return (
    <WecraRegion
      name="document-layers"
      data-panel="left"
      className="wecra-layers wecra-sidebar-layers min-h-0 flex-1"
    >
      <PanelSection className={panelStyles.layers} title={t("Layers")} pad="none">
        <div
          className={`${panelStyles.layerList ?? ""} scroll-area`}
          role="tree"
          aria-label={t("Layers")}
          aria-multiselectable
          tabIndex={0}
          data-layer-list=""
          data-editor-region="layers"
          onKeyDown={(e) => {
            if (
              handleDocumentKey(doc, e, {
                readOnly,
                ...(onStartEdit ? { startEdit: onStartEdit } : {}),
              })
            )
              e.stopPropagation();
          }}
          // A press on the empty space under the rows lets the selection go (Figma).
          onPointerDown={(e) => {
            if (e.button !== 0 || e.shiftKey || e.metaKey || !snap.selection.length) return;
            if ((e.target as HTMLElement).closest('[data-ds="LayerRow"], button, input')) return;
            doc.select([]);
          }}
        >
          {rows}
        </div>
      </PanelSection>
      {/* Wecra's tooltips (its rows' and buttons'): the Wecra engine's EditorApp mounts them there. */}
      <TooltipManager />
    </WecraRegion>
  );
}
