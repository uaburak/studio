/*
 * Paging over several tables at once by a time column (the cloud's change feed, the Mac's
 * outbox), as keyset pagination: every row has a position (stamp, source, key) and a page holds
 * the next rows after a cursor in that order. Rows sharing a millisecond (a batch writes many with
 * one `now`) are neither lost nor repeated. The last page's cursor is held back to `skewMs` before
 * now: a row written a moment later with a slightly older clock (another isolate, the same
 * millisecond) is still caught next time (seen twice at worst; every apply is idempotent).
 */

export interface StampCursor {
  stamp: number;
  /** The source's index in the list (-1: before every source at that stamp). */
  source: number;
  key: string;
}

export const START_CURSOR: StampCursor = { stamp: 0, source: -1, key: "" };

export interface StampRow<T> {
  stamp: number;
  key: string;
  value: T;
}

export interface StampSource<T> {
  /** Rows with `where` (built by `afterCursor` over this source's columns), oldest first. */
  fetch(where: string, binds: (string | number)[], limit: number): Promise<StampRow<T>[]>;
  /** SQL of the time column and of the unique key column (constants, never input). */
  stampSql: string;
  keySql: string;
}

export interface StampPage<T> {
  entries: (StampRow<T> & { source: number })[];
  next: StampCursor;
  more: boolean;
}

export const STAMP_SKEW_MS = 5_000;

export function compareCursor(a: StampCursor, b: StampCursor): number {
  if (a.stamp !== b.stamp) return a.stamp - b.stamp;
  if (a.source !== b.source) return a.source - b.source;
  return a.key < b.key ? -1 : a.key > b.key ? 1 : 0;
}

/** The WHERE of source `index` for "after `cursor`". */
export function afterCursor(
  stampSql: string,
  keySql: string,
  cursor: StampCursor,
  index: number,
): { where: string; binds: (string | number)[] } {
  if (index < cursor.source) return { where: `${stampSql} > ?`, binds: [cursor.stamp] };
  if (index > cursor.source) return { where: `${stampSql} >= ?`, binds: [cursor.stamp] };
  return {
    where: `(${stampSql} > ? OR (${stampSql} = ? AND ${keySql} > ?))`,
    binds: [cursor.stamp, cursor.stamp, cursor.key],
  };
}

export async function collectSince<T>(
  sources: readonly StampSource<T>[],
  cursor: StampCursor,
  limit: number,
  now: number,
  skewMs = STAMP_SKEW_MS,
): Promise<StampPage<T>> {
  const lists = await Promise.all(
    sources.map(async (s, source) => {
      const { where, binds } = afterCursor(s.stampSql, s.keySql, cursor, source);
      const rows = await s.fetch(where, binds, limit);
      return rows.map((r) => ({ ...r, source }));
    }),
  );
  const all = lists.flat();
  all.sort((a, b) => compareCursor(a, b));
  const more = all.length > limit || lists.some((l) => l.length >= limit);
  const entries = all.slice(0, limit);
  const last = entries.at(-1);
  let next: StampCursor = last ? { stamp: last.stamp, source: last.source, key: last.key } : cursor;
  if (!more) next = holdBack(cursor, next, now - skewMs);
  return { entries, next, more };
}

/** `next`, but not past `horizon` (never before `from`). */
export function holdBack(from: StampCursor, next: StampCursor, horizon: number): StampCursor {
  const limit: StampCursor = { stamp: horizon, source: -1, key: "" };
  if (compareCursor(next, limit) <= 0) return next;
  return compareCursor(from, limit) > 0 ? from : limit;
}

/** `2:<stamp>:<source>:<key>` (opaque to the other side). */
export function encodeCursor(c: StampCursor): string {
  return `2:${Math.max(0, Math.floor(c.stamp))}:${c.source}:${encodeURIComponent(c.key)}`;
}

export function decodeCursor(raw: string | undefined | null): StampCursor {
  const m = /^2:(\d{1,16}):(-?\d{1,3}):(.*)$/.exec(raw ?? "");
  if (!m?.[1] || !m[2]) return START_CURSOR;
  try {
    return { stamp: Number(m[1]), source: Number(m[2]), key: decodeURIComponent(m[3] ?? "") };
  } catch {
    return START_CURSOR;
  }
}
