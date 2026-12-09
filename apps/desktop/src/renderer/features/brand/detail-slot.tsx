// The right panel's Ayrıntılar pane can be lent to the page: a brand's text (Marka → Ses ve
// kurallar) opens there, rendered by the page's own component tree through a portal (the way the
// open post renders into the panel, post-editor/slots.tsx), so the page keeps the text's state.
import type { ReactNode } from "react";
import { createPortal } from "react-dom";
import { create } from "zustand";

interface DetailSlotState {
  /** Something on the page shows in Ayrıntılar instead of its usual sections. */
  claimed: boolean;
  el: HTMLElement | null;
}

export const useDetailSlot = create<DetailSlotState>(() => ({ claimed: false, el: null }));

export function claimDetailSlot(claimed: boolean): void {
  if (useDetailSlot.getState().claimed !== claimed) useDetailSlot.setState({ claimed });
}

/** Where the page's content lands (Ayrıntılar renders this while the slot is claimed). */
export function DetailSlot() {
  return (
    <div
      data-detail-slot=""
      ref={(el) => {
        useDetailSlot.setState({ el });
        return () => {
          if (useDetailSlot.getState().el === el) useDetailSlot.setState({ el: null });
        };
      }}
    />
  );
}

/** Renders `children` into Ayrıntılar (nothing until the panel shows it). */
export function InDetailSlot({ children }: { children: ReactNode }) {
  const el = useDetailSlot((s) => s.el);
  return el ? createPortal(children, el) : null;
}
