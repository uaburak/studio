// The app's shell keeps its layout while a post is open: the top bar's title area, the panel
// header above the right panel, the right panel itself and the sidebar under its navigation (the
// post's layers, where the conversations are otherwise) are slots the post workspace renders
// into (React portals), so everything of the open post lives in one component tree (its
// editor, canvas, draft and keys) while the shell stays the shell.
import type { ReactNode } from "react";
import { createPortal } from "react-dom";
import { create } from "zustand";

export type SlotName = "title" | "panel-header" | "panel" | "sidebar";

interface SlotsState {
  els: Partial<Record<SlotName, HTMLElement>>;
  flushes: Record<string, () => Promise<boolean>>;
  set(name: SlotName, el: HTMLElement | null): void;
  setFlush(contentId: string, flush: (() => Promise<boolean>) | null): void;
}

export const useSlots = create<SlotsState>((set, get) => ({
  els: {},
  flushes: {},
  set(name, el) {
    if ((get().els[name] ?? null) === el) return;
    const els = { ...get().els };
    if (el) els[name] = el;
    else delete els[name];
    set({ els });
  },
  setFlush(contentId, flush) {
    const flushes = { ...get().flushes };
    if (flush) flushes[contentId] = flush;
    else delete flushes[contentId];
    set({ flushes });
  },
}));

/** Registers the open post workspace's canvas flush so approval / export actions flush first. */
export function registerWorkspaceFlush(
  contentId: string,
  flush: () => Promise<boolean>,
): () => void {
  useSlots.getState().setFlush(contentId, flush);
  return () => {
    if (useSlots.getState().flushes[contentId] === flush) {
      useSlots.getState().setFlush(contentId, null);
    }
  };
}

/** Flushes unsaved canvas edits of `contentId` if its workspace is mounted; `true` when clean. */
export async function flushWorkspace(contentId: string): Promise<boolean> {
  const flush = useSlots.getState().flushes[contentId];
  return flush ? flush() : true;
}

/** A place in the shell the open post renders into. */
export function WorkspaceSlot({ name, className }: { name: SlotName; className?: string }) {
  return (
    <div
      data-workspace-slot={name}
      className={className}
      ref={(el) => {
        useSlots.getState().set(name, el);
        return () => {
          if (useSlots.getState().els[name] === el) useSlots.getState().set(name, null);
        };
      }}
    />
  );
}

/** Renders `children` into the shell's slot (nothing until the shell shows it). */
export function InSlot({ name, children }: { name: SlotName; children: ReactNode }) {
  const el = useSlots((s) => s.els[name]);
  return el ? createPortal(children, el) : null;
}
