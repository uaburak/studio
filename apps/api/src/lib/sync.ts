import { and, eq, gte, inArray, lt, type SQL, sql } from "drizzle-orm";
import type { Db } from "../db/client.ts";
import { syncTombstones } from "../db/schema.ts";

/**
 * Delta sync for the lists a phone keeps on disk (`updatedSince`, `SyncQuery` in the contract).
 *
 * The token is the server's clock in ms when the answer started (`s1.<base36 ms>`). The next
 * round reads rows with `updated_at >= token - SYNC_OVERLAP_MS`: the overlap catches a row written
 * in the same millisecond as the previous answer or by another isolate whose clock runs a little
 * behind; the rows that come twice are harmless (clients upsert by id). Rows removed for good are
 * read from `sync_tombstones`; a token older than their retention (or one this server cannot read)
 * answers the whole list with `reset: true`.
 */

export const SYNC_OVERLAP_MS = 5_000;
/** How long removals are remembered (and the oldest token a delta answers). */
export const SYNC_TOMBSTONE_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;

/** Tables whose hard deletes are recorded. */
export type SyncCollection =
  | "contents"
  | "assets"
  | "brand_products"
  | "plans"
  | "conversations"
  | "schedules"
  | "approvals"
  | "brands";

const TOKEN_PREFIX = "s1.";

export function syncToken(at: Date): string {
  return `${TOKEN_PREFIX}${at.getTime().toString(36)}`;
}

export function parseSyncToken(raw: string): number | null {
  if (!raw.startsWith(TOKEN_PREFIX)) return null;
  const ms = Number.parseInt(raw.slice(TOKEN_PREFIX.length), 36);
  return Number.isFinite(ms) && ms > 0 ? ms : null;
}

/**
 * What one list answer is: `null` without `updatedSince` (the list as before); `full` for `0`, an
 * unreadable or too old token (`reset`); `delta` with the lower bound otherwise.
 */
export type SyncWindow =
  | { mode: "full"; reset: boolean; now: Date }
  | { mode: "delta"; since: Date; sinceMs: number; now: Date };

export function syncWindow(updatedSince: string | undefined, now = new Date()): SyncWindow | null {
  if (updatedSince === undefined) return null;
  if (updatedSince === "0") return { mode: "full", reset: false, now };
  const ms = parseSyncToken(updatedSince);
  if (ms === null || ms < now.getTime() - SYNC_TOMBSTONE_RETENTION_MS) {
    return { mode: "full", reset: true, now };
  }
  // A token "from the future" (a clock jump) still overlaps; never beyond now.
  const sinceMs = Math.min(ms, now.getTime()) - SYNC_OVERLAP_MS;
  return { mode: "delta", since: new Date(sinceMs), sinceMs, now };
}

/** Whether filters on fields that change (status, trash, dates) apply: not in a delta round. */
export function appliesValueFilters(window: SyncWindow | null): boolean {
  return window?.mode !== "delta";
}

/**
 * Ids of `collection` removed for good since the window (optionally within one brand). With
 * `brandScope` (an Admin, lib/admin-scope.ts) only removals of those brands: another brand's ids
 * never reach the answer (`brands` are matched by their own id, the others by their brand).
 */
export async function deletedSince(
  db: Db,
  collection: SyncCollection,
  window: SyncWindow,
  scopeId?: string,
  brandScope?: readonly string[] | null,
): Promise<string[]> {
  if (window.mode !== "delta") return [];
  const where: SQL[] = [
    eq(syncTombstones.collection, collection),
    gte(syncTombstones.deletedAt, window.since),
  ];
  if (scopeId) where.push(eq(syncTombstones.scopeId, scopeId));
  if (brandScope) {
    const column = collection === "brands" ? syncTombstones.rowId : syncTombstones.scopeId;
    where.push(brandScope.length > 0 ? inArray(column, [...brandScope]) : sql`0 = 1`);
  }
  const rows = await db
    .select({ id: syncTombstones.rowId })
    .from(syncTombstones)
    .where(and(...where));
  return rows.map((r) => r.id);
}

/**
 * The extra fields of a list answer asked with `updatedSince` (spread into the page; nothing
 * without it). `deleted` only on the first page (no cursor): the client keeps that page's token.
 */
export async function syncFields(
  db: Db,
  collection: SyncCollection,
  window: SyncWindow | null,
  options: { scopeId?: string; firstPage: boolean; brandScope?: readonly string[] | null },
): Promise<{ syncToken?: string; deleted?: string[]; reset?: boolean }> {
  if (!window) return {};
  const deleted = options.firstPage
    ? await deletedSince(db, collection, window, options.scopeId, options.brandScope)
    : [];
  return {
    syncToken: syncToken(window.now),
    deleted,
    ...(window.mode === "full" && window.reset ? { reset: true } : {}),
  };
}

/**
 * Statements that record rows removed for good (run them in the batch that deletes the rows).
 * Old tombstones are dropped on the way, so the table stays small without a cron.
 */
export function tombstoneStatements(
  db: Db,
  collection: SyncCollection,
  ids: readonly string[],
  scopeId: string | null,
  at = new Date(),
) {
  const stmts = [];
  for (const rowId of ids) {
    stmts.push(
      db
        .insert(syncTombstones)
        .values({ collection, rowId, scopeId, deletedAt: at })
        .onConflictDoUpdate({
          target: [syncTombstones.collection, syncTombstones.rowId],
          set: { scopeId, deletedAt: at },
        }),
    );
  }
  if (ids.length > 0) {
    stmts.push(
      db
        .delete(syncTombstones)
        .where(
          and(
            eq(syncTombstones.collection, collection),
            lt(syncTombstones.deletedAt, new Date(at.getTime() - SYNC_TOMBSTONE_RETENTION_MS)),
          ),
        ),
    );
  }
  return stmts;
}

/** Record removals now (outside a batch). */
export async function recordDeletions(
  db: Db,
  collection: SyncCollection,
  ids: readonly string[],
  scopeId: string | null,
): Promise<void> {
  const stmts = tombstoneStatements(db, collection, ids, scopeId);
  const [first, ...rest] = stmts;
  if (!first) return;
  await db.batch([first, ...rest]);
}
