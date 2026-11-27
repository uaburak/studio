// The Profil's filter row: the status filter, "Tümünü seç" and "Silinenler N", laid out by the
// room the row has (a ResizeObserver on the row, never the window): wide → a segmented control
// of the states (zero-count states left out, except "Tümü" and the chosen one), narrower → one
// "Durum: Tümü 12 ▾" menu listing every state with its count (empty ones muted), narrowest → the
// menu plus a "…" holding "Tümünü seç" and "Silinenler". Labels never wrap.
import { useLayoutEffect, useRef, useState } from "react";
import { Button, cn, IconButton, SegmentedControl } from "../../components/ui/controls.tsx";
import { IconChevronDown, IconEllipsis, IconTrash } from "../../components/ui/icons.tsx";
import { MenuButton, type MenuEntry } from "../../components/ui/menu.tsx";
import { POST_FILTERS, type PostFilter } from "./board.ts";

export type FilterLayout = "segments" | "menu" | "compact";

/** Rough widths (px) of the row's other parts, for deciding the layout. */
export const ROW_GAP = 12;
export const SELECT_ALL_WIDTH = 96;
export const TRASH_WIDTH = 124;
export const STATUS_MENU_WIDTH = 160;

/** The width a segmented control of `options` needs (an estimate where nothing is laid out). */
export function estimateSegmentsWidth(options: { label: string; count?: number }[]): number {
  let width = 4; // the track's padding
  for (const o of options) {
    width += 20 + o.label.length * 7.4;
    if (o.count !== undefined) width += 4 + String(o.count).length * 7.6;
  }
  return Math.ceil(width);
}

/** Which layout fits `available` px (0: not measured yet → the full row). */
export function filterLayout(
  available: number,
  segmentsWidth: number,
  { selectAll = true }: { selectAll?: boolean } = {},
): FilterLayout {
  if (available <= 0) return "segments";
  const rest = (selectAll ? SELECT_ALL_WIDTH + ROW_GAP : 0) + TRASH_WIDTH + ROW_GAP;
  if (segmentsWidth + rest <= available) return "segments";
  if (STATUS_MENU_WIDTH + rest <= available) return "menu";
  return "compact";
}

/** The states the segmented control shows: zero-count ones are left out (not "Tümü", not the
 *  chosen one). */
export function segmentOptions(
  filter: PostFilter,
  counts: Record<PostFilter, number>,
): { value: PostFilter; label: string; count: number }[] {
  return POST_FILTERS.filter((f) => f.id === "all" || f.id === filter || counts[f.id] > 0).map(
    (f) => ({ value: f.id, label: f.label, count: counts[f.id] }),
  );
}

export function StatusFilterRow({
  filter,
  counts,
  onFilter,
  canSelectAll,
  onSelectAll,
  trashOpen,
  trashCount,
  onToggleTrash,
}: {
  filter: PostFilter;
  counts: Record<PostFilter, number>;
  onFilter(filter: PostFilter): void;
  /** "Tümünü seç" is offered (more than one post shows). */
  canSelectAll: boolean;
  onSelectAll(): void;
  trashOpen: boolean;
  trashCount: number;
  onToggleTrash(): void;
}) {
  const rowRef = useRef<HTMLDivElement | null>(null);
  const measureRef = useRef<HTMLSpanElement | null>(null);
  const [available, setAvailable] = useState(0);
  useLayoutEffect(() => {
    const row = rowRef.current;
    if (!row) return;
    setAvailable(row.clientWidth);
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver((entries) => {
      const width = entries[0]?.contentRect.width;
      if (width !== undefined) setAvailable(width);
    });
    observer.observe(row);
    return () => observer.disconnect();
  }, []);

  const options = segmentOptions(filter, counts);
  const measured = measureRef.current?.offsetWidth ?? 0;
  const segmentsWidth = measured > 0 ? measured : estimateSegmentsWidth(options);
  const layout = trashOpen
    ? "segments"
    : filterLayout(available, segmentsWidth, { selectAll: canSelectAll });
  const current = POST_FILTERS.find((f) => f.id === filter) ?? POST_FILTERS[0];

  const statusEntries = (): MenuEntry[] =>
    POST_FILTERS.map((f) => ({
      id: f.id,
      label: f.label,
      count: counts[f.id],
      checked: f.id === filter,
      // Nothing in it: muted (picking it would show an empty grid).
      disabled: f.id !== "all" && f.id !== filter && counts[f.id] === 0,
      onSelect: () => onFilter(f.id),
    }));
  const moreEntries = (): MenuEntry[] => [
    ...(canSelectAll ? [{ id: "select-all", label: "Tümünü seç", onSelect: onSelectAll }] : []),
    {
      id: "trash",
      label: "Silinenler",
      count: trashCount,
      icon: <IconTrash size={13} strokeWidth={1.75} />,
      onSelect: onToggleTrash,
    },
  ];

  const trashButton = (
    <button
      type="button"
      aria-pressed={trashOpen}
      onClick={onToggleTrash}
      className={cn(
        "flex h-7 shrink-0 items-center gap-1.5 rounded-full px-2.5 text-body whitespace-nowrap",
        trashOpen ? "bg-control text-fg" : "text-fg-2 hover:bg-control hover:text-fg",
      )}
    >
      <IconTrash size={13} strokeWidth={1.75} />
      Silinenler
      {trashCount > 0 && <span className="text-fg-3 tabular-nums">{trashCount}</span>}
    </button>
  );

  return (
    <div
      ref={rowRef}
      data-filter-layout={layout}
      className="relative flex min-h-10 min-w-0 flex-1 items-center gap-3"
    >
      {/* The segmented control's natural width, measured off-screen (never wraps). */}
      <span
        ref={measureRef}
        aria-hidden="true"
        style={{ visibility: "hidden", position: "absolute", left: 0, top: 0 }}
        className="pointer-events-none inline-flex h-7 items-center p-0.5 text-body whitespace-nowrap"
      >
        {options.map((o) => (
          <span key={o.value} className="px-2.5">
            {o.label}
            <span className="ml-1 tabular-nums">{o.count}</span>
          </span>
        ))}
      </span>
      {!trashOpen && layout === "segments" && (
        <SegmentedControl<PostFilter>
          label="Durum"
          value={filter}
          onChange={onFilter}
          className="shrink-0"
          options={options}
        />
      )}
      {!trashOpen && layout !== "segments" && (
        <MenuButton entries={statusEntries} label="Durum" placement="bottom-start" width={200}>
          {({ open, ...props }) => (
            <button
              type="button"
              {...props}
              aria-label={`Durum: ${current?.label ?? ""}`}
              className={cn(
                "no-drag flex h-7 min-w-0 shrink items-center gap-1.5 rounded-full bg-field px-3 text-body whitespace-nowrap text-fg hover:bg-control",
                open && "bg-control",
              )}
            >
              <span className="text-fg-2">Durum:</span>
              <span className="truncate">{current?.label}</span>
              <span className="text-fg-3 tabular-nums">{counts[filter]}</span>
              <IconChevronDown size={13} strokeWidth={1.75} className="shrink-0 text-fg-2" />
            </button>
          )}
        </MenuButton>
      )}
      {!trashOpen && canSelectAll && layout !== "compact" && (
        <Button variant="ghost" onClick={onSelectAll}>
          Tümünü seç
        </Button>
      )}
      <div className="flex-1" />
      {layout === "compact" ? (
        <MenuButton entries={moreEntries} label="Diğer" placement="bottom-end" width={200}>
          {({ open, ...props }) => (
            <IconButton
              {...props}
              icon={<IconEllipsis size={16} strokeWidth={1.75} />}
              label="Diğer"
              selected={open}
            />
          )}
        </MenuButton>
      ) : (
        trashButton
      )}
    </div>
  );
}
