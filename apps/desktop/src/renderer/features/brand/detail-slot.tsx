// The right panel's Ayrıntılar pane can be lent to the page: a brand's text (Marka → Ses ve
// kurallar) opens there, rendered by the page's own component tree through a portal (the way the
// open post renders into the panel, post-editor/slots.tsx), so the page keeps the text's state.
import { type ReactNode, useEffect, useRef, useState } from "react";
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
 * The one row of the brand pages: what it is (and a line about it) at the left, its value at the
 * right. A short value is changed in the row itself (`trailing`: a select, a switch, a field);
 * a long one (a text, a list) opens in the right panel (`onClick`, shown by the "›").
 */
export function DetailRow({
  label,
  detail,
  value,
  selected = false,
  onClick,
  trailing,
}: {
  label: ReactNode;
  detail?: ReactNode;
  value?: ReactNode;
  selected?: boolean;
  onClick?: () => void;
  trailing?: ReactNode;
}) {
  const text = (
    <>
      <span className="min-w-0 flex-1">
        <span className="block truncate text-body-lg text-fg">{label}</span>
        {detail && <span className="line-clamp-2 block text-body text-fg-2">{detail}</span>}
      </span>
      {value !== undefined && value !== null && value !== "" && (
        <span className="max-w-[45%] shrink-0 truncate text-body text-fg-2">{value}</span>
      )}
    </>
  );
  return (
    <div
      className={`-mx-3 flex min-h-[52px] items-center gap-3 px-3 shadow-[inset_0_-1px_0_var(--border-hairline)] ${
        selected ? "rounded-[10px] bg-[var(--fill-selected)]" : onClick ? "hover:bg-field" : ""
      }`}
    >
      {onClick ? (
        <button
          type="button"
          aria-pressed={selected}
          onClick={onClick}
          className="flex min-h-[52px] min-w-0 flex-1 items-center gap-4 py-2 text-left"
        >
          {text}
        </button>
      ) : (
        <div className="flex min-w-0 flex-1 items-center gap-4 py-2">{text}</div>
      )}
      {trailing && <div className="flex shrink-0 items-center gap-2">{trailing}</div>}
      {onClick && (
        <span aria-hidden="true" className="shrink-0 text-fg-3">
          ›
        </span>
      )}
    </div>
  );
}

/**
 * A one-line text changed in its row: saved when the field is left or Enter is pressed (Esc puts
 * the saved value back). `onCommit` gets the trimmed text only when it changed.
 */
export function InlineText({
  label,
  value,
  onCommit,
  placeholder,
  maxLength,
  required = false,
  className = "w-[240px]",
}: {
  label: string;
  value: string;
  onCommit(next: string): void;
  placeholder?: string;
  maxLength?: number;
  /** An empty text is not saved (the saved value comes back). */
  required?: boolean;
  className?: string;
}) {
  const [text, setText] = useState(value);
  useEffect(() => setText(value), [value]);
  const commit = () => {
    const next = text.trim();
    if (next === value || (required && !next)) {
      setText(value);
      return;
    }
    onCommit(next);
  };
  return (
    <input
      aria-label={label}
      className={`no-drag h-7 rounded-full bg-field px-3 text-body text-fg shadow-[inset_0_0_0_1px_var(--border-hairline)] outline-none placeholder:text-fg-3 hover:bg-control focus:bg-control ${className}`}
      placeholder={placeholder}
      maxLength={maxLength}
      value={text}
      onChange={(e) => setText(e.target.value)}
      onBlur={commit}
      onKeyDown={(e) => {
        if (e.key === "Enter") e.currentTarget.blur();
        if (e.key === "Escape") setText(value);
      }}
    />
  );
}
