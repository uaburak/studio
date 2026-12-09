// The app's select: a pill with the chosen value and a chevron that opens a glass menu (the same
// menu as the chat's model choice). Native <select> popups are not used anywhere in the app.
import { useState } from "react";
import { cn } from "./controls.tsx";
import { IconChevronDown } from "./icons.tsx";
import { MenuButton, type MenuEntry } from "./menu.tsx";

export type SelectOption<T extends string> =
  | { value: T; label: string; disabled?: boolean }
  | { separator: true }
  | { heading: string };

export function Select<T extends string>({
  value,
  options,
  onChange,
  label,
  width,
  className,
  disabled = false,
  placeholder = "—",
}: {
  value: T;
  /** `heading`: a grey group title (e.g. the model menu's providers). */
  options: readonly SelectOption<T>[];
  onChange(value: T): void;
  label: string;
  /** Fixed width in px; without it the pill takes its width from `className` (or its content). */
  width?: number;
  className?: string;
  disabled?: boolean;
  /** Shown when no option matches the value. */
  placeholder?: string;
}) {
  const [menuWidth, setMenuWidth] = useState(width ?? 180);
  const current = options.find(
    (o): o is { value: T; label: string } => "value" in o && o.value === value,
  );
  const entries = (): MenuEntry[] =>
    options.map((o, i) =>
      "separator" in o
        ? { type: "separator", id: `sep-${i}` }
        : "heading" in o
          ? { type: "label", id: `heading-${i}`, label: o.heading }
          : {
              id: o.value === "" ? `empty-${i}` : o.value,
              label: o.label,
              checked: o.value === value,
              ...(o.disabled ? { disabled: true } : {}),
              onSelect: () => onChange(o.value),
            },
    );
  return (
    <MenuButton entries={entries} width={menuWidth} label={label} placement="bottom-end">
      {({ open, ref, onClick, ...props }) => (
        <button
          ref={ref}
          type="button"
          {...props}
          onClick={(event) => {
            setMenuWidth(Math.max(160, Math.round(event.currentTarget.offsetWidth)));
            onClick();
          }}
          aria-label={label}
          disabled={disabled}
          className={cn(
            "no-drag inline-flex h-7 min-w-0 items-center justify-between gap-2 rounded-full bg-field pr-2.5 pl-3 text-body text-fg",
            "shadow-[inset_0_0_0_1px_var(--border-hairline)] outline-none transition-colors duration-150 hover:bg-control",
            "focus-visible:ring-2 focus-visible:ring-focus/60 disabled:opacity-50 disabled:hover:bg-field",
            open && "bg-control",
            className,
          )}
          style={width ? { width } : undefined}
        >
          <span className={cn("truncate", !current && "text-fg-3")}>
            {current?.label ?? placeholder}
          </span>
          <IconChevronDown size={14} className="shrink-0 text-fg-2" />
        </button>
      )}
    </MenuButton>
  );
}
