/**
 * The profile grid's order of one brand (`contents.grid_position`, 0180): reading it the way the
 * apps show it (`compareGridOrder` in the contract: positioned posts first, the rest by their day
 * — the schedule, else the plan item's date — then creation time) and storing a new one.
 *
 * A write stores a position for every post of the brand (trash left out), so the order is fixed
 * from then on; only rows whose position changes are written (and their `updated_at` moves, so
 * the phones' delta sync sees them).
 */
import { compareGridOrder, type GridOrderItem, type GridSortKey } from "@studio/contract";
import { and, desc, eq, isNotNull, isNull, ne } from "drizzle-orm";
import type { BatchItem } from "drizzle-orm/batch";
import type { Db } from "../db/client.ts";
import { contentPlans, contents, planItems, schedules } from "../db/schema.ts";

/** Statements per D1 batch when positions are written. */
const WRITE_CHUNK = 100;

/** The schedule a card shows (the desktop's `pickSchedule`): the earliest active, else the latest finished. */
const SCHEDULE_RANK: Partial<Record<string, number>> = {
  pending: 0,
  publishing: 0,
  published: 1,
  failed: 2,
};

export interface GridEntry extends GridOrderItem {
  key: GridSortKey;
}

/** The brand's posts (not in the trash) in grid order. */
export async function loadGridOrder(db: Db, brandId: string): Promise<GridEntry[]> {
  const [rows, scheduleRows, planRows] = await Promise.all([
    db
      .select({
        id: contents.id,
        type: contents.type,
        title: contents.title,
        status: contents.status,
        gridPosition: contents.gridPosition,
        createdAt: contents.createdAt,
      })
      .from(contents)
      .where(and(eq(contents.brandId, brandId), isNull(contents.deletedAt))),
    db
      .select({
        contentId: schedules.contentId,
        status: schedules.status,
        scheduledAt: schedules.scheduledAt,
      })
      .from(schedules)
      .innerJoin(contents, eq(contents.id, schedules.contentId))
      .where(
        and(
          eq(contents.brandId, brandId),
          isNull(contents.deletedAt),
          ne(schedules.status, "cancelled"),
        ),
      ),
    // Newest plan last, so it wins for a post (as on the desktop).
    db
      .select({ contentId: planItems.contentId, date: planItems.date })
      .from(planItems)
      .innerJoin(contentPlans, eq(contentPlans.id, planItems.planId))
      .where(and(eq(contentPlans.brandId, brandId), isNotNull(planItems.contentId)))
      .orderBy(desc(contentPlans.createdAt))
      .then((r) => r.reverse()),
  ]);

  const scheduleDay = new Map<string, { rank: number; at: number }>();
  for (const s of scheduleRows) {
    const rank = SCHEDULE_RANK[s.status] ?? 2;
    const at = s.scheduledAt.getTime();
    const best = scheduleDay.get(s.contentId);
    // Active: the earliest; finished: the latest.
    if (
      !best ||
      rank < best.rank ||
      (rank === best.rank && (rank === 0 ? at < best.at : at > best.at))
    )
      scheduleDay.set(s.contentId, { rank, at });
  }
  const planDay = new Map<string, number>();
  for (const p of planRows) {
    if (!p.contentId) continue;
    if (!p.date) {
      planDay.delete(p.contentId);
      continue;
    }
    const at = Date.parse(`${p.date}T00:00:00`);
    if (Number.isFinite(at)) planDay.set(p.contentId, at);
  }

  const entries: GridEntry[] = rows.map((r) => ({
    id: r.id,
    type: r.type,
    title: r.title,
    status: r.status,
    gridPosition: r.gridPosition ?? null,
    key: {
      id: r.id,
      gridPosition: r.gridPosition ?? null,
      day: scheduleDay.get(r.id)?.at ?? planDay.get(r.id) ?? null,
      createdAt: r.createdAt.getTime(),
    },
  }));
  return entries.sort((a, b) => compareGridOrder(a.key, b.key));
}

/** Store `order` (every post of the brand, first tile first) as positions 0, 1, 2 … */
export async function writeGridOrder(
  db: Db,
  current: readonly GridEntry[],
  order: readonly string[],
  now: Date,
): Promise<number> {
  const stored = new Map(current.map((e) => [e.id, e.gridPosition]));
  const writes: BatchItem<"sqlite">[] = [];
  order.forEach((id, index) => {
    if (stored.get(id) === index) return;
    writes.push(
      db.update(contents).set({ gridPosition: index, updatedAt: now }).where(eq(contents.id, id)),
    );
  });
  for (let i = 0; i < writes.length; i += WRITE_CHUNK) {
    const chunk = writes.slice(i, i + WRITE_CHUNK);
    await db.batch(chunk as [BatchItem<"sqlite">, ...BatchItem<"sqlite">[]]);
  }
  return writes.length;
}

/** Entries in a new order, with their new positions. */
export function withPositions(
  current: readonly GridEntry[],
  order: readonly string[],
): GridOrderItem[] {
  const byId = new Map(current.map((e) => [e.id, e]));
  return order.flatMap((id, index) => {
    const e = byId.get(id);
    return e ? [{ id, type: e.type, title: e.title, status: e.status, gridPosition: index }] : [];
  });
}

export function plainItems(entries: readonly GridEntry[]): GridOrderItem[] {
  return entries.map(({ key: _key, ...item }) => item);
}
