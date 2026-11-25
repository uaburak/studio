// The sidebar's Katmanlar for an EditableDocument (every engine but Wecra, whose own Layers panel
// is shown): the slides ("Kare 1" …) as folding group headers, their layers as sidebar rows (top
// of the stack first, as Wecra lists them), groups folding too; click selects (⇧ / ⌘ add), the
// eye hides, the canvas's keys work here as well (adapter/keys.ts).
import { type ReactNode, useState, useSyncExternalStore } from "react";
import { cn } from "../../../components/ui/controls.tsx";
import {
  IconChevronDown,
  IconChevronRight,
  IconEye,
  IconEyeOff,
  IconGroup,
  IconImagePlus,
  IconShape,
  IconSparkles,
  IconText,
} from "../ui/glyphs.tsx";
import { handleDocumentKey } from "./keys.ts";
import type { EditableDocument, LayerKind, LayerNode } from "./types.ts";

const ICON: Record<LayerKind, (p: { size: number; className?: string }) => ReactNode> = {
  text: (p) => <IconText {...p} />,
  image: (p) => <IconImagePlus {...p} />,
  slot: (p) => <IconImagePlus {...p} />,
  logo: (p) => <IconSparkles {...p} />,
  shape: (p) => <IconShape {...p} />,
  group: (p) => <IconGroup {...p} />,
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
  const snap = useSyncExternalStore(doc.subscribe, doc.getSnapshot);
  const [closed, setClosed] = useState<Set<string>>(() => new Set());
  const toggle = (id: string) =>
    setClosed((s) => {
      const next = new Set(s);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  const select = (key: string, e: React.MouseEvent) => {
    const sel = snap.selection;
    if (e.shiftKey || e.metaKey)
      doc.select(sel.includes(key) ? sel.filter((k) => k !== key) : [...sel, key]);
    else doc.select([key]);
  };
  const row = (layer: LayerNode, depth: number): ReactNode => {
    const selected = snap.selection.includes(layer.key);
    const open = !closed.has(layer.key);
    return (
      <li key={layer.key} role="none">
        <div
          role="treeitem"
          aria-selected={selected}
          aria-expanded={layer.children.length ? open : undefined}
          tabIndex={-1}
          data-layer-row={layer.key}
          onClick={(e) => select(layer.key, e)}
          onDoubleClick={() => {
            if (layer.kind === "text" && !readOnly) onStartEdit?.(layer.key);
            else if (layer.kind === "group") toggle(layer.key);
          }}
          onKeyDown={() => {}}
          className={cn(
            "group/row mx-2 flex h-8 cursor-default items-center gap-1.5 rounded-full pr-1.5 text-body",
            selected ? "bg-selected text-fg" : "text-fg hover:bg-control",
            layer.hidden && "text-fg-3",
          )}
          style={{ paddingLeft: 10 + depth * 16 }}
        >
          {layer.children.length ? (
            <button
              type="button"
              aria-label={open ? "Daralt" : "Genişlet"}
              tabIndex={-1}
              onClick={(e) => {
                e.stopPropagation();
                toggle(layer.key);
              }}
              className="-ml-1 flex size-4 shrink-0 items-center justify-center text-fg-3"
            >
              {open ? <IconChevronDown size={12} /> : <IconChevronRight size={12} />}
            </button>
          ) : null}
          {ICON[layer.kind]({ size: 14, className: "shrink-0 text-fg-3" })}
          <span className="min-w-0 flex-1 truncate">{layer.name}</span>
          {!readOnly && (
            <button
              type="button"
              aria-label={layer.hidden ? "Göster" : "Gizle"}
              title={layer.hidden ? "Göster" : "Gizle"}
              tabIndex={-1}
              onClick={(e) => {
                e.stopPropagation();
                doc.setHidden(layer.key, !layer.hidden);
              }}
              className={cn(
                "flex size-6 shrink-0 items-center justify-center rounded-full text-fg-3 hover:text-fg",
                !layer.hidden && "opacity-0 group-hover/row:opacity-100",
              )}
            >
              {layer.hidden ? <IconEyeOff size={13} /> : <IconEye size={13} />}
            </button>
          )}
        </div>
        {layer.children.length > 0 && open && (
          // biome-ignore lint/a11y/useSemanticElements: the tree pattern: a row's children are its group
          <ul role="group">{[...layer.children].reverse().map((c) => row(c, depth + 1))}</ul>
        )}
      </li>
    );
  };
  return (
    <div
      role="tree"
      aria-label="Katmanlar"
      aria-multiselectable="true"
      tabIndex={0}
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
      className="scroll-area min-h-0 flex-1 outline-none"
    >
      {snap.slides.map((slide) => {
        const id = `slide:${slide.index}`;
        const open = !closed.has(id);
        return (
          <section key={id} aria-label={slide.name}>
            <button
              type="button"
              aria-expanded={open}
              onClick={() => toggle(id)}
              className="mx-2 mt-1 flex h-8 w-[calc(100%-16px)] items-center gap-1 rounded-full px-2.5 text-body font-medium text-fg hover:bg-control"
            >
              {open ? <IconChevronDown size={12} /> : <IconChevronRight size={12} />}
              <span className="truncate">{slide.name}</span>
              <span className="ml-auto text-footnote text-fg-3 tabular-nums">
                {slide.width}×{slide.height}
              </span>
            </button>
            {open && (
              // biome-ignore lint/a11y/useSemanticElements: the tree pattern: a slide's layers are its group
              <ul role="group">{[...slide.layers].reverse().map((l) => row(l, 1))}</ul>
            )}
          </section>
        );
      })}
    </div>
  );
}
