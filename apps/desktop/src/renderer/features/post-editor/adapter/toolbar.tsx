// The dock's tools on Düzenle for an EditableDocument (every engine but Wecra), as the Wecra
// engine's bottom toolbar draws them: Wecra's own ToolButtons in its toolbar — Move (what the
// canvas does: select, drag, resize), then a new rectangle, text or picture on the current slide.
// Undo, duplicate and delete are the keys' (⌘Z, ⌘D, ⌫: adapter/keys.ts), as in Wecra. And the
// panel header's view menu, Wecra's "100% ⌄": zoom and the safe areas.
import { Icon, MenuButton, ToolButton, Toolbar } from "@/ds";
import panelStyles from "@/editor/panels/Panels.module.css";
import { t, useT } from "@/i18n";
import { WecraRegion } from "../wecra/host.tsx";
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
  useT();
  // What the document can't do isn't offered (the code engine's layers are the program's).
  const can = doc.can ?? {};
  const add = can.add !== false;
  const images = add && can.images !== false && !!onAddImage;
  return (
    <WecraRegion name="document-toolbar" className="wecra-toolbar">
      <Toolbar data-ds="EditorToolbar" label={t("Tools")} data-editor-region="toolbar">
        <ToolButton
          icon="24.tool-menu.move"
          label={t("Move")}
          shortcut="V"
          active
          onSelect={() => {}}
        />
        {add && (
          <>
            <ToolButton
              icon="24.tool-menu.rectangle"
              label={t("Rectangle")}
              shortcut="R"
              active={false}
              onSelect={() => doc.addLayer(slide, "shape")}
            />
            <ToolButton
              icon="24.text"
              label={t("Text")}
              shortcut="T"
              active={false}
              onSelect={() => doc.addLayer(slide, "text")}
            />
          </>
        )}
        {images && (
          <ToolButton
            icon="24.tool-menu.image"
            label={t("Image")}
            shortcut="⇧⌘K"
            active={false}
            onSelect={() => onAddImage?.()}
          />
        )}
      </Toolbar>
    </WecraRegion>
  );
}

/** Wecra's "100% ⌄": zoom in / out, fit, 50 / 100 / 200%, the safe areas. */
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
  useT();
  const at = (z: number) => Math.abs(zoom - z) < 1e-6;
  return (
    <WecraRegion name="zoom" className="wecra-zoom">
      <MenuButton
        label={t("Zoom")}
        entries={[
          { id: "in", label: t("Zoom in"), shortcut: "⌘+" },
          { id: "out", label: t("Zoom out"), shortcut: "⌘-" },
          { id: "fit", label: t("Zoom to fit"), shortcut: "⇧1" },
          { id: "50", label: t("Zoom to 50%"), checked: at(0.5) },
          { id: "100", label: t("Zoom to 100%"), shortcut: "⌘0", checked: at(1) },
          { id: "200", label: t("Zoom to 200%"), checked: at(2) },
          "-",
          { id: "safe", label: "Güvenli alanlar", checked: safeAreas },
        ]}
        onSelect={(id) => {
          if (id === "in") onZoom(Math.min(4, zoom * 2));
          else if (id === "out") onZoom(Math.max(0.05, zoom / 2));
          else if (id === "fit") onZoom("fit");
          else if (id === "safe") onSafeAreas(!safeAreas);
          else onZoom(Number(id) / 100);
        }}
        className={panelStyles.zoom}
      >
        <span>{Math.round(zoom * 100)}%</span>
        <Icon name="16.chevron.down" />
      </MenuButton>
    </WecraRegion>
  );
}
