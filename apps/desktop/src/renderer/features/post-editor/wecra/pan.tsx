// Panning the canvas by dragging with the right mouse button, as if Space were held: Wecra's own
// preference ("Right-click and drag to pan", the engine's VIEW_RIGHT_DRAG_PAN), on in Studio
// unless the user chose otherwise. The engine raises its context menu at the press, so the menu
// would sit over the canvas while it is dragged: it is held back while the right button is down
// and shown at the release only when the pointer stayed put (a plain right click). While the
// canvas is dragged the cursor is the grabbing hand.
import { useEffect } from "react";
import { useEditor } from "@/editor/controller";

/** Past this many px the press is a pan, not a click. */
const SLOP = 4;

/** Mounted once per editor (host.tsx). */
export function WecraRightPan() {
  const ed = useEditor();
  useEffect(() => {
    if (ed.engine.destroyed) return;
    // Unset: Wecra's default (off) would apply. A choice made in Wecra's preferences stays.
    if (typeof ed.ui.get().rightDragPan !== "boolean") ed.ui.set({ rightDragPan: true });
    const host = (ed.canvas?.parentElement as HTMLElement | null) ?? null;
    if (!host) return;
    type Menu = NonNullable<ReturnType<typeof ed.ui.get>["contextMenu"]>;
    let press: { x: number; y: number; moved: boolean; menu: Menu | null } | null = null;
    let restoring = false;

    // The menu the engine raises while the right button is down waits for the release.
    const off = ed.ui.subscribe(() => {
      const menu = ed.ui.get().contextMenu;
      if (!press || restoring || !menu) return;
      press.menu = menu;
      ed.ui.set({ contextMenu: null });
    });
    const down = (e: PointerEvent) => {
      press = e.button === 2 ? { x: e.clientX, y: e.clientY, moved: false, menu: null } : null;
    };
    const move = (e: PointerEvent) => {
      if (!press || press.moved || !(e.buttons & 2)) return;
      if (Math.hypot(e.clientX - press.x, e.clientY - press.y) < SLOP) return;
      press.moved = true;
      host.dataset.studioPanning = "";
    };
    const up = (e: PointerEvent) => {
      const p = press;
      if (e.button !== 2 || !p) return;
      delete host.dataset.studioPanning;
      // The engine may raise the menu at the release too: decided once its own handler ran.
      setTimeout(() => {
        const late = press === p ? p.menu : null;
        if (press === p) press = null;
        if (p.moved || !late || ed.engine.destroyed) return;
        restoring = true;
        ed.ui.set({ contextMenu: late });
        restoring = false;
      }, 0);
    };
    host.addEventListener("pointerdown", down, true);
    window.addEventListener("pointermove", move, true);
    window.addEventListener("pointerup", up, true);
    return () => {
      off();
      host.removeEventListener("pointerdown", down, true);
      window.removeEventListener("pointermove", move, true);
      window.removeEventListener("pointerup", up, true);
      delete host.dataset.studioPanning;
    };
  }, [ed]);
  return null;
}
