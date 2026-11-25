// A text layer's words, edited whole (the SVG and code canvases): every line of it, line breaks
// kept. ⌘↩ applies, Esc leaves it as it was.
import { useEffect, useRef } from "react";

export function TextEditBar({
  value,
  label,
  maxLength,
  onChange,
  onCommit,
  onCancel,
}: {
  value: string;
  label: string;
  maxLength?: number;
  onChange(value: string): void;
  onCommit(): void;
  onCancel(): void;
}) {
  const box = useRef<HTMLTextAreaElement | null>(null);
  useEffect(() => {
    box.current?.focus();
    box.current?.select();
  }, []);
  const rows = Math.min(8, Math.max(2, value.split("\n").length));
  return (
    <div
      data-text-edit=""
      className="glass fixed inset-x-0 bottom-20 z-30 mx-auto flex w-[480px] max-w-[90vw] items-end gap-2 rounded-xl px-3 py-2 shadow-lg"
    >
      <textarea
        ref={box}
        value={value}
        rows={rows}
        {...(maxLength ? { maxLength } : {})}
        onChange={(e) => onChange(e.target.value)}
        onKeyDown={(e) => {
          e.stopPropagation();
          if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) {
            e.preventDefault();
            onCommit();
          } else if (e.key === "Escape") {
            e.preventDefault();
            onCancel();
          }
        }}
        className="min-w-0 flex-1 resize-none rounded-md border border-hairline bg-surface px-2.5 py-1 text-body text-fg outline-none focus:border-accent"
        aria-label={label}
      />
      <button
        type="button"
        title="⌘↩"
        onClick={onCommit}
        className="rounded-md bg-accent px-2.5 py-1 text-footnote font-medium text-white"
      >
        Uygula
      </button>
    </div>
  );
}
