// The open post's layers in the app's sidebar: under the sidebar's navigation, where the
// conversations are otherwise (the `sidebar` slot), Wecra's own Layers panel as Wecra draws it —
// its tree, rows, glyphs and selection: select, ⇧ / ⌘ ranges, rename (double-click), eye, lock,
// drag to reorder and regroup, collapse. Only its panel header is replaced by the sidebar's
// "Katmanlar" (it folds the list, remembered). They are in the sidebar, not in the right panel,
// because the right panel switches between Düzenle (Wecra's Design panel) and Sohbet while the
// layers are needed in both: Wecra's / Figma's arrangement, layers left of the canvas,
// properties right.
import type { ReactNode } from "react";
import type { EditorController } from "@/editor/controller";
import { GroupHeader } from "../../../components/shell/sidebar.tsx";
import { WecraLayers, WecraScope } from "../wecra/host.tsx";
import { useWorkspaceStore } from "../workspace-store.ts";

export function SidebarLayers({
  ed,
  children,
}: {
  ed?: EditorController | null;
  children?: ReactNode;
}) {
  const open = useWorkspaceStore((s) => s.layersOpen);
  return (
    <section
      aria-label="Katmanlar"
      data-sidebar-layers=""
      className="flex min-h-0 flex-1 flex-col pb-3"
    >
      <GroupHeader
        label="Katmanlar"
        expanded={open}
        onToggle={() => useWorkspaceStore.getState().setLayersOpen(!open)}
      />
      {open &&
        (children !== undefined ? (
          children
        ) : ed ? (
          <WecraScope ed={ed}>
            <WecraLayers sidebar className="min-h-0 flex-1" />
          </WecraScope>
        ) : (
          <p className="px-5 pt-1 text-footnote text-fg-3">Katmanlar hazırlanıyor…</p>
        ))}
    </section>
  );
}
