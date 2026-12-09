// The right panel's Ayrıntılar pane can be lent to the page: a brand's text (Marka → Ses ve
// kurallar) opens there, rendered by the page's own component tree through a portal (the way the
// open post renders into the panel, post-editor/slots.tsx), so the page keeps the text's state.
import { type ReactNode, useEffect, useRef } from "react";
import { createPortal } from "react-dom";
import { create } from "zustand";
import { useAppStore } from "../../state/app-store.ts";

interface DetailSlotState {
  /** Set: the page shows something in Ayrıntılar instead of its sections, under this title. */
  title: string | null;
  el: HTMLElement | null;
}

export const useDetailSlot = create<DetailSlotState>(() => ({ title: null, el: null }));

export function claimDetailSlot(title: string | null): void {
  if (useDetailSlot.getState().title !== title) useDetailSlot.setState({ title });
}

/** Where the page's content lands (Ayrıntılar renders this while the slot is claimed). */
export function DetailSlot({ className }: { className?: string }) {
  return (
    <div
      data-detail-slot=""
      className={className}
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

/**
 * Something of the page shown in the right panel (Ayrıntılar): the panel's title is `title`, the
 * body fills the panel and scrolls, `footer` (Vazgeç / Kaydet) stays at the bottom. Mounting it
 * opens the panel; the panel closed or switched to another pane calls `onClose`.
 */
export function DetailPanel({
  title,
  onClose,
  footer,
  children,
  flush = false,
}: {
  title: string;
  onClose(): void;
  footer?: ReactNode;
  children: ReactNode;
  /** The body brings its own padding (a text area that fills the panel). */
  flush?: boolean;
}) {
  const inDetails = useAppStore((s) => s.panelPresented && s.panelPane === "details");
  const seen = useRef(false);
  const closeRef = useRef(onClose);
  closeRef.current = onClose;
  useEffect(() => {
    useAppStore.getState().showPanel("details");
  }, []);
  useEffect(() => {
    claimDetailSlot(title);
    return () => claimDetailSlot(null);
  }, [title]);
  useEffect(() => {
    if (inDetails) seen.current = true;
    else if (seen.current) closeRef.current();
  }, [inDetails]);
  return (
    <InDetailSlot>
      <div
        className={
          flush
            ? "flex min-h-0 flex-1 flex-col"
            : "scroll-area flex min-h-0 flex-1 flex-col px-4 pt-3.5 pb-4"
        }
      >
        {children}
      </div>
      {footer && (
        <div className="flex shrink-0 items-center justify-end gap-2 border-t border-hairline px-4 py-3">
          {footer}
        </div>
      )}
    </InDetailSlot>
  );
}

/**
 * A row of a page whose details open in the right panel: what it is, its value in a few words,
 * and (optionally) a control of its own at the end (a switch), outside the row's click.
 */
export function DetailRow({
  label,
  detail,
  value,
  selected,
  onClick,
  trailing,
}: {
  label: ReactNode;
  detail?: ReactNode;
  value?: ReactNode;
  selected: boolean;
  onClick(): void;
  trailing?: ReactNode;
}) {
  return (
    <div
      className={
        selected
          ? "-mx-3 flex items-center gap-3 rounded-[10px] bg-[var(--fill-selected)] pr-3"
          : "-mx-3 flex items-center gap-3 rounded-[10px] pr-3 hover:bg-field"
      }
    >
      <button
        type="button"
        aria-pressed={selected}
        onClick={onClick}
        className="flex min-h-[48px] min-w-0 flex-1 items-center gap-4 py-2 pl-3 text-left"
      >
        <span className="min-w-0 flex-1">
          <span className="block truncate text-body-lg text-fg">{label}</span>
          {detail && <span className="block truncate text-body text-fg-2">{detail}</span>}
        </span>
        {value !== undefined && value !== null && value !== "" && (
          <span className="max-w-[45%] shrink-0 truncate text-body text-fg-2">{value}</span>
        )}
        {!trailing && (
          <span aria-hidden="true" className="shrink-0 text-fg-3">
            ›
          </span>
        )}
      </button>
      {trailing}
    </div>
  );
}
