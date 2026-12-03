import { describe, expect, it } from "vitest";
import {
  bestHoursFor,
  PlanScheduleInput,
  placeAtBestTimes,
  planScheduleSummary,
  studioDate,
} from "../src/index.ts";

// Friday 4 December 2026, 12:00 in Türkiye.
const NOW = new Date("2026-12-04T09:00:00.000Z");
const WED = "2026-12-09";

describe("best-time placement (plan → calendar)", () => {
  it("orders a weekday's hours: its own suggestions, the brand's other hours, then general ones", () => {
    const hours = bestHoursFor(2, [
      { weekday: 2, hour: 18 },
      { weekday: 0, hour: 9 },
      { weekday: 2, hour: 12 },
    ]);
    expect(hours.slice(0, 3)).toEqual([18, 12, 9]);
    expect(new Set(hours).size).toBe(hours.length);
  });

  it("puts each post at the best hour of its day and spaces posts that share a day", () => {
    const suggestions = [
      { weekday: 2, hour: 18 },
      { weekday: 0, hour: 9 },
      { weekday: 2, hour: 12 },
    ];
    const posts = ["a", "b", "c"].map((key) => ({ key, date: WED }));
    const spaced = placeAtBestTimes(posts, suggestions, { now: NOW, gapMinutes: 120 });
    // 18:00, 12:00 and 09:00 Türkiye (UTC+3).
    expect([...spaced.values()].map((p) => p.at)).toEqual([
      "2026-12-09T15:00:00.000Z",
      "2026-12-09T09:00:00.000Z",
      "2026-12-09T06:00:00.000Z",
    ]);
    // A wider gap: the third has no suggested hour left and steps away from the best one.
    const wide = placeAtBestTimes(posts, suggestions, { now: NOW, gapMinutes: 240 });
    expect(wide.get("c")).toEqual({ at: "2026-12-09T19:00:00.000Z", reason: null });
  });

  it("keeps clear of taken times and says when a day has no room", () => {
    const taken = ["2026-12-09T03:00:00Z", "2026-12-09T09:00:00Z", "2026-12-09T15:00:00Z"];
    const out = placeAtBestTimes([{ key: 1, date: WED }], [{ weekday: 2, hour: 12 }], {
      now: NOW,
      gapMinutes: 360,
      occupied: taken,
    });
    expect(out.get(1)).toEqual({ at: null, reason: "no_time" });
    const near = placeAtBestTimes([{ key: 1, date: WED }], [{ weekday: 2, hour: 12 }], {
      now: NOW,
      gapMinutes: 120,
      occupied: ["2026-12-09T09:00:00Z"],
    });
    // 12:00 is taken: the next good hour two hours away or more.
    const at = near.get(1)?.at as string;
    expect(Math.abs(Date.parse(at) - Date.parse("2026-12-09T09:00:00Z"))).toBeGreaterThanOrEqual(
      2 * 3_600_000,
    );
    expect(studioDate(at)).toBe(WED);
  });

  it("skips past and undated days, and uses only the rest of today", () => {
    const suggestions = [
      { weekday: 4, hour: 10 },
      { weekday: 4, hour: 19 },
    ];
    const out = placeAtBestTimes(
      [
        { key: "yesterday", date: "2026-12-03" },
        { key: "none", date: null },
        { key: "today", date: "2026-12-04" },
      ],
      suggestions,
      { now: NOW },
    );
    expect(out.get("yesterday")).toEqual({ at: null, reason: "past" });
    expect(out.get("none")).toEqual({ at: null, reason: "no_date" });
    // 10:00 has passed (it is 12:00): 19:00.
    expect(out.get("today")).toEqual({ at: "2026-12-04T16:00:00.000Z", reason: null });
    const late = placeAtBestTimes([{ key: "today", date: "2026-12-04" }], suggestions, {
      now: new Date("2026-12-04T19:30:00.000Z"),
    });
    expect(late.get("today")).toEqual({ at: null, reason: "past" });
  });

  it("reads the Türkiye date of a moment", () => {
    expect(studioDate("2026-11-30T20:59:00Z")).toBe("2026-11-30");
    expect(studioDate("2026-11-30T21:00:00Z")).toBe("2026-12-01");
  });
});

describe("plan schedule input and summary", () => {
  it("defaults to a real run with a two-hour gap", () => {
    expect(PlanScheduleInput.parse({})).toEqual({ dryRun: false, gapMinutes: 120 });
    expect(PlanScheduleInput.safeParse({ gapMinutes: 10 }).success).toBe(false);
  });

  it("says what happens in one Turkish line", () => {
    const counts = { posts: 3, schedules: 5, notApproved: 2, skipped: 1, problems: 0 };
    expect(planScheduleSummary(counts, true)).toBe(
      "3 post zamanlanacak (5 hesap). 2 onaylanmamış post atlandı. 1 post başka nedenle atlandı.",
    );
    expect(planScheduleSummary({ ...counts, schedules: 3, skipped: 0 }, false)).toBe(
      "3 post zamanlandı. 2 onaylanmamış post atlandı.",
    );
    expect(
      planScheduleSummary(
        { posts: 0, schedules: 0, notApproved: 0, skipped: 0, problems: 0 },
        true,
      ),
    ).toBe("Zamanlanacak post yok.");
  });
});
