// Panning the canvas by dragging with the right mouse button, as if Space were held: Wecra's own
// preference ("Right-click and drag to pan", the engine's VIEW_RIGHT_DRAG_PAN), on in Studio
// unless the user chose otherwise. Wecra holds its context menu back while the canvas is dragged
// and shows the grabbing hand (its CanvasMenu).
import { useEffect } from "react";
import { useEditor } from "@/editor/controller";

/** Mounted once per editor (host.tsx). */
export function WecraRightPan() {
  const ed = useEditor();
  useEffect(() => {
    if (ed.engine.destroyed) return;
    // Unset: Wecra's default (off) would apply. A choice made in Wecra's preferences stays.
    if (typeof ed.ui.get().rightDragPan !== "boolean") ed.ui.set({ rightDragPan: true });
  }, [ed]);
  return null;
}
