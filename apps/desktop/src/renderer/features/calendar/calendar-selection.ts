// The Takvim page's selected day, shared with the right panel: on the page the panel shows that
// day's post(s) (no mini month of its own). The page writes it; the panel only reads it.
import { create } from "zustand";
import type { DayKey } from "./calendar-model.ts";
import type { DayLabel } from "./special-days-model.ts";

interface CalendarSelection {
  brandId: string | null;
  day: DayKey | null;
  /** A post chip picked on the page: the panel opens its card (bumps `pick` each time). */
  entryId: string | null;
  pick: number;
  /** The day's special days, as the page already has them (no extra request in the panel). */
  labels: readonly DayLabel[];
  /** The page selected a day (keeps a picked post while the day stays the same). */
  setDay(brandId: string, day: DayKey, labels: readonly DayLabel[]): void;
  /** The page picked a post of `day`: the panel shows its card. */
  pickEntry(brandId: string, day: DayKey, entryId: string, labels: readonly DayLabel[]): void;
}

const NO_LABELS: readonly DayLabel[] = [];

export const useCalendarSelection = create<CalendarSelection>((set, get) => ({
  brandId: null,
  day: null,
  entryId: null,
  pick: 0,
  labels: NO_LABELS,
  setDay(brandId, day, labels) {
    const s = get();
    const same = s.brandId === brandId && s.day === day;
    if (same && sameLabels(s.labels, labels)) return;
    set({
      brandId,
      day,
      labels: labels.length ? labels : NO_LABELS,
      ...(same ? {} : { entryId: null }),
    });
  },
  pickEntry(brandId, day, entryId, labels) {
    set({
      brandId,
      day,
      entryId,
      pick: get().pick + 1,
      labels: labels.length ? labels : NO_LABELS,
    });
  },
}));

function sameLabels(a: readonly DayLabel[], b: readonly DayLabel[]): boolean {
  return a.length === b.length && a.every((l, i) => l.key === b[i]?.key);
}
