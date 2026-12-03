import { z } from "zod";
import { EntityId, Platform, Timestamp } from "./common.ts";
import { type BestTimeSlot, GENERAL_BEST_SLOTS, STUDIO_UTC_OFFSET_HOURS } from "./insights.ts";
import { IsoDate } from "./plan.ts";

/*
 * PLAN → CALENDAR in one step (2026-12-04). `POST /api/plans/{id}/schedule` puts the APPROVED posts
 * of an accepted plan on the plan's dates: every post on the chosen accounts whose platform is one
 * of its targets, at the brand's best time of that weekday (`GET /api/brands/{id}/best-times`),
 * posts that share a day spaced `gapMinutes` apart (pending schedules of the brand count as taken).
 * The approval gate is never skipped: a post that is not approved (or whose approval no longer
 * matches its design) is left out and counted (`notApproved`). `dryRun: true` is the preflight: it
 * runs every check (platform rules included) and says what would happen; nothing is written.
 * Roles: the owner, and an Admin on its own brands only; customers never (default deny).
 */

export const PlanScheduleInput = z
  .object({
    /**
     * Accounts to publish on; each post goes to those whose platform is one of its targets.
     * Default: every connected account of the plan's brand.
     */
    socialAccountIds: z.array(EntityId).min(1).max(20).optional(),
    /** Only these items of the plan (default: every accepted item). */
    itemIds: z.array(EntityId).min(1).max(200).optional(),
    /** true: only the preflight summary; nothing is written. */
    dryRun: z.boolean().default(false),
    /** Minutes between two posts of the same day (default 120). */
    gapMinutes: z.number().int().min(30).max(360).default(120),
  })
  .meta({ id: "PlanScheduleInput" });
export type PlanScheduleInput = z.input<typeof PlanScheduleInput>;

/** Why an item of the plan is not scheduled. */
export const PlanScheduleSkipReason = z
  .enum([
    /** Not approved, or its approval no longer matches the design: never scheduled. */
    "not_approved",
    /** The item has no post (or it is in the trash). */
    "no_content",
    /** The item has no date. */
    "no_date",
    /** Its date has passed (or no time is left on it today). */
    "past",
    /** Published or publishing already. */
    "published",
    /** Every chosen account of its platforms waits on it already. */
    "already_scheduled",
    /** None of the chosen accounts is on its platforms. */
    "no_account",
    /** Its day is full (no time keeps the gap). */
    "no_time",
  ])
  .meta({ id: "PlanScheduleSkipReason" });
export type PlanScheduleSkipReason = z.infer<typeof PlanScheduleSkipReason>;

export const PLAN_SCHEDULE_SKIP_TEXT: Record<PlanScheduleSkipReason, string> = {
  not_approved: "Onaylanmamış",
  no_content: "Postu yok",
  no_date: "Tarihi yok",
  past: "Tarihi geçmiş",
  published: "Yayınlandı ya da yayınlanıyor",
  already_scheduled: "Zaten zamanlanmış",
  no_account: "Platformunda seçili hesap yok",
  no_time: "O gün dolu",
};

/** One account of one item. */
export const PlanScheduleTarget = z
  .object({
    socialAccountId: EntityId,
    platform: Platform,
    handle: z.string(),
    /**
     * `ready`: passes every check (dry run); `scheduled`: created now; `already`: a pending
     * schedule of the post on this account exists (left as it is); `blocked`: a check said no
     * (`errors`, Turkish); `failed`: writing it failed (`errors`).
     */
    status: z.enum(["ready", "scheduled", "already", "blocked", "failed"]),
    scheduleId: EntityId.nullable(),
    errors: z.array(z.string()),
  })
  .meta({ id: "PlanScheduleTarget" });
export type PlanScheduleTarget = z.infer<typeof PlanScheduleTarget>;

export const PlanScheduleEntry = z
  .object({
    itemId: EntityId,
    contentId: EntityId.nullable(),
    title: z.string(),
    date: IsoDate.nullable(),
    /** The publish time chosen (UTC); null when the item is skipped. */
    scheduledAt: Timestamp.nullable(),
    targets: z.array(PlanScheduleTarget),
    skipped: PlanScheduleSkipReason.nullable(),
    /** Turkish note for the UI (the skip reason, or the first check that failed). */
    note: z.string().nullable(),
  })
  .meta({ id: "PlanScheduleEntry" });
export type PlanScheduleEntry = z.infer<typeof PlanScheduleEntry>;

export const PlanScheduleResult = z
  .object({
    planId: EntityId,
    dryRun: z.boolean(),
    /** Where the times come from: the brand's own best times or the general ones. */
    basis: z.enum(["own", "general"]),
    /** Turkish note of the best times ("Son 180 günün 24 postuna göre …"). */
    basisNote: z.string(),
    entries: z.array(PlanScheduleEntry),
    counts: z.object({
      /** Posts that go (dry run) / went out on at least one account. */
      posts: z.number().int().min(0),
      /** Schedules ready (dry run) / created. */
      schedules: z.number().int().min(0),
      /** Items left out because their post is not approved. */
      notApproved: z.number().int().min(0),
      /** Items left out for any other reason. */
      skipped: z.number().int().min(0),
      /** Posts with an account that a check refused or that failed to write. */
      problems: z.number().int().min(0),
    }),
    /** Turkish one-liner ("5 post zamanlanacak (7 hesap). 2 onaylanmamış post atlandı."). */
    summary: z.string(),
  })
  .meta({ id: "PlanScheduleResult" });
export type PlanScheduleResult = z.infer<typeof PlanScheduleResult>;

export function planScheduleSummary(counts: PlanScheduleResult["counts"], dryRun: boolean): string {
  const parts: string[] = [];
  if (counts.posts === 0) {
    parts.push(dryRun ? "Zamanlanacak post yok." : "Hiçbir post zamanlanmadı.");
  } else {
    const accounts = counts.schedules !== counts.posts ? ` (${counts.schedules} hesap)` : "";
    parts.push(
      dryRun
        ? `${counts.posts} post zamanlanacak${accounts}.`
        : `${counts.posts} post zamanlandı${accounts}.`,
    );
  }
  if (counts.notApproved > 0) parts.push(`${counts.notApproved} onaylanmamış post atlandı.`);
  if (counts.skipped > 0) parts.push(`${counts.skipped} post başka nedenle atlandı.`);
  if (counts.problems > 0) parts.push(`${counts.problems} postun ön kontrolünde sorun var.`);
  return parts.join(" ");
}

// --- best-time placement -------------------------------------------------------------------------

const DAY_MS = 86_400_000;
const OFFSET_MS = STUDIO_UTC_OFFSET_HOURS * 3_600_000;
/** Hours a spaced post may move to when no suggested hour keeps the gap. */
const FILL_FIRST_MIN = 8 * 60;
const FILL_LAST_MIN = 22 * 60;
/** Common hours when there is nothing else (Türkiye feeds). */
const LAST_RESORT_HOURS = [19, 12, 10, 21];

function dayStartUtc(date: string): number | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(date);
  if (!m) return null;
  const t = Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
  return Number.isFinite(t) ? t - OFFSET_MS : null;
}

/** Monday = 0 … Sunday = 6 of a `YYYY-MM-DD` date. */
function weekdayOf(date: string): number {
  const start = dayStartUtc(date) ?? 0;
  return (new Date(start + OFFSET_MS).getUTCDay() + 6) % 7;
}

/** The Türkiye date (`YYYY-MM-DD`) of a moment. */
export function studioDate(at: Date | string | number): string {
  return new Date(new Date(at).getTime() + OFFSET_MS).toISOString().slice(0, 10);
}

/**
 * Hours to try on a weekday, best first: the brand's suggestions for that weekday, the hours of
 * its other suggestions, the general good hours of that weekday, then any general hour.
 */
export function bestHoursFor(
  weekday: number,
  suggestions: readonly Pick<BestTimeSlot, "weekday" | "hour">[],
): number[] {
  const out: number[] = [];
  const add = (h: number) => {
    if (!out.includes(h)) out.push(h);
  };
  for (const s of suggestions) if (s.weekday === weekday) add(s.hour);
  for (const s of suggestions) add(s.hour);
  for (const s of GENERAL_BEST_SLOTS) if (s.weekday === weekday) add(s.hour);
  for (const s of GENERAL_BEST_SLOTS) add(s.hour);
  for (const h of LAST_RESORT_HOURS) add(h);
  return out;
}

export type Placement =
  | { at: string; reason: null }
  | { at: null; reason: Extract<PlanScheduleSkipReason, "past" | "no_time" | "no_date"> };

/**
 * A publish time for every post on its Türkiye date (`YYYY-MM-DD`), at the brand's best hour of
 * that weekday. Posts sharing a day (and the `occupied` times, e.g. pending schedules) stay
 * `gapMinutes` apart: the next best hour that keeps the gap, else the first hour that does
 * stepping `gapMinutes` away from the best one (08:00–22:00). A time must be `minLeadMs` after
 * `now`; a day with no such time is `past`, a day with no room `no_time`. In input order.
 */
export function placeAtBestTimes<K>(
  posts: readonly { key: K; date: string | null }[],
  suggestions: readonly Pick<BestTimeSlot, "weekday" | "hour">[],
  opts: {
    now?: Date;
    gapMinutes?: number;
    minLeadMs?: number;
    occupied?: readonly (string | Date)[];
  } = {},
): Map<K, Placement> {
  const now = (opts.now ?? new Date()).getTime();
  const gap = opts.gapMinutes ?? 120;
  const earliest = now + (opts.minLeadMs ?? 15 * 60_000);
  const taken = new Map<string, number[]>();
  const take = (date: string, minute: number) =>
    taken.set(date, [...(taken.get(date) ?? []), minute]);
  for (const t of opts.occupied ?? []) {
    const ms = new Date(t).getTime();
    if (!Number.isFinite(ms)) continue;
    const date = studioDate(ms);
    const start = dayStartUtc(date);
    if (start !== null) take(date, Math.round((ms - start) / 60_000));
  }
  const out = new Map<K, Placement>();
  for (const post of posts) {
    const start = post.date ? dayStartUtc(post.date) : null;
    if (!post.date || start === null) {
      out.set(post.key, { at: null, reason: "no_date" });
      continue;
    }
    if (start + DAY_MS <= earliest) {
      out.set(post.key, { at: null, reason: "past" });
      continue;
    }
    const day = taken.get(post.date) ?? [];
    const fits = (minute: number) =>
      minute >= 0 &&
      minute < 24 * 60 &&
      start + minute * 60_000 >= earliest &&
      day.every((m) => Math.abs(m - minute) >= gap);
    const hours = bestHoursFor(weekdayOf(post.date), suggestions);
    let chosen = hours.map((h) => h * 60).find(fits);
    if (chosen === undefined) {
      const base = (hours[0] ?? 19) * 60;
      for (let k = 1; k * gap <= 24 * 60 && chosen === undefined; k++) {
        for (const m of [base + k * gap, base - k * gap]) {
          if (m >= FILL_FIRST_MIN && m <= FILL_LAST_MIN && fits(m)) {
            chosen = m;
            break;
          }
        }
      }
    }
    if (chosen === undefined) {
      // Today with every remaining time taken or too close: say "past" when the day is nearly over.
      const lastFree = start + FILL_LAST_MIN * 60_000;
      out.set(post.key, { at: null, reason: lastFree < earliest ? "past" : "no_time" });
      continue;
    }
    take(post.date, chosen);
    out.set(post.key, { at: new Date(start + chosen * 60_000).toISOString(), reason: null });
  }
  return out;
}
