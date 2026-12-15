// The customer's Takvim: what is scheduled and published for their brand (only posts the agency
// sent them), day by day (`/api/client/calendar`, 30 days back to 60 ahead by default). A post
// opens its "Gönderi" page (approve / revise / comment), like on the Profil.
//
// 2026-12-15, laid out for the phone: a month heading, then each day as a big date on the left
// with its posts on the right (the picture, the title, the hour and the platforms in one row, the
// same post on Instagram and Facebook at one hour shown once). Past days are dimmed, today is
// marked and the page opens on it.
import type { ClientCalendarItem, Platform } from "@studio/contract";
import { useQuery } from "@tanstack/react-query";
import { useEffect, useMemo, useRef } from "react";
import { cn, Spinner } from "../../components/ui/controls.tsx";
import { PlatformIcon } from "../../components/ui/icons.tsx";
import { describeError } from "../../lib/api.ts";
import { thumbUrl } from "../../lib/thumbnail.ts";
import { useWebLayout } from "../../lib/web-layout.ts";
import { clientTime } from "./adapter.ts";
import { clientKeys, useClient } from "./client-context.ts";
import { ClientPostPage } from "./client-post-page.tsx";
import { useOpenedPost } from "./client-profile.tsx";

const ZONE = "Europe/Istanbul";
const KEY = new Intl.DateTimeFormat("en-CA", {
  timeZone: ZONE,
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
});
const MONTH = new Intl.DateTimeFormat("tr-TR", { timeZone: ZONE, month: "long", year: "numeric" });
const WEEKDAY = new Intl.DateTimeFormat("tr-TR", { timeZone: ZONE, weekday: "short" });
const DAY_NUMBER = new Intl.DateTimeFormat("tr-TR", { timeZone: ZONE, day: "numeric" });

/** One row: a post at one hour, with every platform it goes to. */
interface Entry {
  contentId: string;
  title: string | null;
  coverAssetId: string | null;
  scheduledAt: string;
  status: ClientCalendarItem["status"];
  platforms: Platform[];
}

interface Day {
  key: string;
  date: Date;
  entries: Entry[];
}

interface Month {
  key: string;
  label: string;
  days: Day[];
}

/** The calendar's items as months of days of rows. */
export function calendarMonths(items: readonly ClientCalendarItem[]): Month[] {
  const sorted = [...items].sort((a, b) => a.scheduledAt.localeCompare(b.scheduledAt));
  const months: Month[] = [];
  for (const item of sorted) {
    const date = new Date(item.scheduledAt);
    const dayKey = KEY.format(date);
    const monthKey = dayKey.slice(0, 7);
    let month = months.at(-1);
    if (!month || month.key !== monthKey) {
      const label = MONTH.format(date);
      month = {
        key: monthKey,
        label: label.charAt(0).toLocaleUpperCase("tr-TR") + label.slice(1),
        days: [],
      };
      months.push(month);
    }
    let day = month.days.at(-1);
    if (!day || day.key !== dayKey) {
      day = { key: dayKey, date, entries: [] };
      month.days.push(day);
    }
    const same = day.entries.find(
      (e) => e.contentId === item.contentId && e.scheduledAt === item.scheduledAt,
    );
    if (same) {
      if (!same.platforms.includes(item.platform)) same.platforms.push(item.platform);
    } else {
      day.entries.push({
        contentId: item.contentId,
        title: item.title,
        coverAssetId: item.coverAssetId,
        scheduledAt: item.scheduledAt,
        status: item.status,
        platforms: [item.platform],
      });
    }
  }
  return months;
}

function Row({ entry, onOpen }: { entry: Entry; onOpen(): void }) {
  const live = entry.status === "published";
  return (
    <li>
      <button
        type="button"
        onClick={onOpen}
        className="flex w-full items-center gap-3 rounded-[12px] py-1.5 pr-2 text-left active:bg-control sm:hover:bg-control"
      >
        <span className="size-14 shrink-0 overflow-hidden rounded-[10px] bg-field">
          {entry.coverAssetId && (
            <img
              src={thumbUrl(entry.coverAssetId, 112)}
              alt=""
              draggable={false}
              className="size-full object-cover"
            />
          )}
        </span>
        <span className="flex min-w-0 flex-1 flex-col gap-0.5">
          <span className="truncate text-body font-semibold text-fg">{entry.title ?? "Post"}</span>
          <span className="flex items-center gap-2 text-footnote text-fg-2">
            <span className="tabular-nums">{clientTime(entry.scheduledAt)}</span>
            <span className="flex items-center gap-1 text-fg-3">
              {entry.platforms.map((p) => (
                <PlatformIcon key={p} platform={p} size={13} />
              ))}
            </span>
          </span>
        </span>
        <span
          className={cn(
            "flex shrink-0 items-center gap-1.5 text-caption font-semibold",
            live ? "text-fg-3" : "text-accent-text",
          )}
        >
          <span
            aria-hidden="true"
            className={cn("size-1.5 rounded-full", live ? "bg-fg-3" : "bg-accent")}
          />
          {live ? "Yayında" : "Zamanlandı"}
        </span>
      </button>
    </li>
  );
}

export function ClientCalendar() {
  const { api, brandId } = useClient();
  const phone = useWebLayout() === "mobile";
  const [opened, open, close] = useOpenedPost();
  const calendar = useQuery({
    queryKey: clientKeys.calendar(brandId),
    queryFn: () => api.calendar(brandId ? { brandId } : {}),
    enabled: brandId !== null,
    staleTime: 60_000,
  });
  const months = useMemo(() => calendarMonths(calendar.data?.items ?? []), [calendar.data]);
  const today = KEY.format(new Date());
  // Opens on today (or the first day after it): the past is above, a scroll away.
  const anchor = useRef<HTMLLIElement>(null);
  const anchorKey = useMemo(() => {
    for (const m of months) for (const d of m.days) if (d.key >= today) return d.key;
    return null;
  }, [months, today]);
  const ready = months.length > 0;
  useEffect(() => {
    if (!ready || opened) return;
    const el = anchor.current;
    if (!el) return;
    if (phone) {
      const bar = Number.parseFloat(getComputedStyle(el).scrollMarginTop) || 0;
      window.scrollTo(0, el.getBoundingClientRect().top + window.scrollY - bar);
    } else {
      el.scrollIntoView({ block: "start" });
    }
  }, [ready, phone, opened]);

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      {opened && <ClientPostPage id={opened} onBack={close} />}
      <div className={cn("scroll-area min-h-0 flex-1", opened && "hidden")}>
        <div className={cn("mx-auto w-full max-w-[760px] pb-12", phone ? "px-4" : "px-6 pt-6")}>
          {!phone && (
            <header className="pb-5">
              <h1 className="text-title font-semibold text-fg">Takvim</h1>
              <p className="text-body text-fg-2">Zamanlanan ve yayımlanan postların.</p>
            </header>
          )}
          {calendar.isLoading ? (
            <p className="flex items-center gap-2 py-8 text-body text-fg-2">
              <Spinner /> Yükleniyor…
            </p>
          ) : calendar.isError ? (
            <p role="alert" className="py-8 text-body text-danger">
              {describeError(calendar.error)}
            </p>
          ) : months.length === 0 ? (
            <p className="py-16 text-center text-body text-fg-2">
              Bu aralıkta zamanlanmış post yok.
            </p>
          ) : (
            <div role="feed" aria-label="Takvim" className="flex flex-col">
              {months.map((month) => (
                <section key={month.key} aria-label={month.label}>
                  <h2 className="pt-6 pb-2 text-heading font-semibold text-fg">{month.label}</h2>
                  <ol className="flex flex-col">
                    {month.days.map((day) => {
                      const isToday = day.key === today;
                      const past = day.key < today;
                      return (
                        <li
                          key={day.key}
                          ref={day.key === anchorKey ? anchor : undefined}
                          aria-label={isToday ? "Bugün" : undefined}
                          className={cn(
                            "flex scroll-mt-[calc(var(--mobile-bar-h,0px)+8px)] gap-3 border-t border-hairline py-2",
                            past && "opacity-55",
                          )}
                        >
                          <div className="flex w-11 shrink-0 flex-col items-center pt-1.5">
                            <span
                              className={cn(
                                "text-caption font-semibold uppercase",
                                isToday ? "text-accent-text" : "text-fg-3",
                              )}
                            >
                              {isToday ? "Bugün" : WEEKDAY.format(day.date)}
                            </span>
                            <span
                              className={cn(
                                "mt-0.5 flex size-9 items-center justify-center rounded-full text-[20px] font-semibold tabular-nums",
                                isToday ? "bg-accent text-on-accent" : "text-fg",
                              )}
                            >
                              {DAY_NUMBER.format(day.date)}
                            </span>
                          </div>
                          <ul className="flex min-w-0 flex-1 flex-col">
                            {day.entries.map((entry) => (
                              <Row
                                key={`${entry.contentId}-${entry.scheduledAt}`}
                                entry={entry}
                                onOpen={() => open(entry.contentId)}
                              />
                            ))}
                          </ul>
                        </li>
                      );
                    })}
                  </ol>
                </section>
              ))}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
