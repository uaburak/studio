// Takvim pane of the right panel (Wecra "Panel – Takvim"): the month with a dot per kind of post
// (problems first), the selected day (its only post as a card with the picture and caption, or
// the agenda list whose rows open that card — day-post.tsx), drag a pending schedule onto
// another day to move it or cancel it, "Takvimi aç →" opens the full calendar. The panel scrolls
// when the day does not fit. On the Takvim page itself there is no mini month: the panel shows
// the page's selected day (calendar-selection.ts).
import { useEffect, useMemo, useRef, useState } from "react";
import { IconCalendar } from "../../components/ui/icons.tsx";
import { describeError } from "../../lib/api.ts";
import { useAppStore } from "../../state/app-store.ts";
import { openPost } from "../../state/post-opener.ts";
import { PaneMessage, TextLink } from "../pane-ui.tsx";
import { usePanelBrandId } from "../panel-brand.ts";
import { useCalendarData, useReschedule } from "./calendar-data.ts";
import {
  addMonths,
  type DayKey,
  dayKey,
  daySummaries,
  defaultDay,
  entriesOn,
  type MonthKey,
  monthOf,
  nearestActiveMonth,
  sameMonth,
} from "./calendar-model.ts";
import { useCalendarSelection } from "./calendar-selection.ts";
import { MiniMonth, MonthHeader, useCancelEntry } from "./calendar-views.tsx";
import { DayAgenda, usePublishEntryNow } from "./day-post.tsx";

export function CalendarPane() {
  const brandId = usePanelBrandId();
  if (!brandId) {
    return (
      <PaneMessage
        icon={<IconCalendar size={18} />}
        text="Takvim için başlıktaki menüden bir marka seç."
      />
    );
  }
  return <CalendarPaneFor brandId={brandId} />;
}

/** On the Takvim page the page has the month: the panel shows only the page's selected day. */
function CalendarPaneFor({ brandId }: { brandId: string }) {
  const onPage = useAppStore((s) => s.route.kind === "calendar");
  return onPage ? (
    <PageDayPane key={brandId} brandId={brandId} />
  ) : (
    <CalendarPaneBody key={brandId} brandId={brandId} />
  );
}

function PageDayPane({ brandId }: { brandId: string }) {
  const data = useCalendarData(brandId);
  const cancel = useCancelEntry();
  const publishNow = usePublishEntryNow();
  const selection = useCalendarSelection();
  // Before the page said which day (or for another brand): today.
  const own = selection.brandId === brandId && selection.day !== null;
  const day = own ? (selection.day as DayKey) : dayKey(new Date());
  const entries = entriesOn(data.entries, day);
  return (
    <div className="flex flex-col gap-2.5" data-page-day="">
      {data.error ? (
        <p className="text-footnote text-danger">{describeError(data.error)}</p>
      ) : data.loading ? (
        <p className="text-footnote text-fg-3">Yükleniyor…</p>
      ) : (
        <DayAgenda
          key={`${day}|${own ? selection.pick : 0}`}
          day={day}
          labels={own ? selection.labels : []}
          initialOpenId={own ? selection.entryId : null}
          entries={entries}
          contentById={data.contentById}
          onOpen={(e, rect) =>
            openPost(e.contentId, {
              x: rect.left,
              y: rect.top,
              width: rect.width,
              height: rect.height,
            })
          }
          onCancel={cancel.ask}
          onPublishNow={publishNow.ask}
        />
      )}
      {cancel.dialog}
      {publishNow.dialog}
    </div>
  );
}

function CalendarPaneBody({ brandId }: { brandId: string }) {
  const navigate = useAppStore((s) => s.navigate);
  const data = useCalendarData(brandId);
  const reschedule = useReschedule(brandId);
  const cancel = useCancelEntry();
  const publishNow = usePublishEntryNow();
  const today = dayKey(new Date());
  const [month, setMonth] = useState<MonthKey>(() => monthOf(today));
  const [selected, setSelected] = useState<string | null>(today);
  const summaries = useMemo(() => daySummaries(data.entries), [data.entries]);

  // First load of a brand: show the nearest month that has posts.
  const jumped = useRef(false);
  useEffect(() => {
    if (!data.loaded || jumped.current) return;
    jumped.current = true;
    const nearest = nearestActiveMonth(data.entries, month);
    if (!sameMonth(nearest, month)) {
      setMonth(nearest);
      setSelected(defaultDay(nearest, data.entries, today));
    }
  }, [data.loaded, data.entries, month, today]);

  const go = (delta: number) => {
    const next = addMonths(month, delta);
    setMonth(next);
    setSelected(defaultDay(next, data.entries, today));
  };

  const shownDay = selected && sameMonth(monthOf(selected), month) ? selected : null;
  const agenda = shownDay ? entriesOn(data.entries, shownDay) : [];

  return (
    <div className="flex flex-col gap-2.5" data-mini-month-pane="">
      <MonthHeader month={month} onPrev={() => go(-1)} onNext={() => go(1)} />
      <MiniMonth
        month={month}
        today={today}
        selected={shownDay}
        summaries={summaries}
        onSelect={(day) => {
          setSelected(day);
          if (!sameMonth(monthOf(day), month)) setMonth(monthOf(day));
        }}
        onDropSchedule={(scheduleId, day) => {
          const entry = data.entries.find((e) => e.scheduleId === scheduleId);
          if (!entry) return;
          void reschedule(entry, day).then((ok) => ok && setSelected(day));
        }}
      />
      <div className="h-px shrink-0 bg-hairline" />
      {data.error ? (
        <p className="text-footnote text-danger">{describeError(data.error)}</p>
      ) : data.loading ? (
        <p className="text-footnote text-fg-3">Yükleniyor…</p>
      ) : shownDay ? (
        <DayAgenda
          key={shownDay}
          day={shownDay}
          entries={agenda}
          contentById={data.contentById}
          onOpen={(e, rect) =>
            openPost(e.contentId, {
              x: rect.left,
              y: rect.top,
              width: rect.width,
              height: rect.height,
            })
          }
          onCancel={cancel.ask}
          onPublishNow={publishNow.ask}
        />
      ) : null}
      <div className="shrink-0 pt-1">
        <TextLink onClick={() => navigate({ kind: "calendar" })}>Takvimi aç →</TextLink>
      </div>
      {cancel.dialog}
      {publishNow.dialog}
    </div>
  );
}
