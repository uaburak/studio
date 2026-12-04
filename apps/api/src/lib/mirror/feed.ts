import type { MirrorChange, MirrorChanges, MirrorPullTable } from "@studio/contract";
import { PULL_COLUMNS, type SqlValue, selectList } from "./columns.ts";
import { collectSince, decodeCursor, encodeCursor, type StampSource } from "./stamps.ts";

/*
 * GET /api/mirror/changes (cloud mode): what happened in the cloud that the Mac must know, after a
 * cursor: customer notes and decisions, schedules moved, cancelled or published here (with their
 * publish logs), files customers uploaded, customer conversations and their messages, production
 * requests for the Mac, accounts marked `needs_reauth` here. Rows the Mac itself wrote come back
 * too (applied as no-ops there): the
 * feed does not tell writers apart, the Mac's apply compares.
 *
 * Every source reads by an indexed time column; nothing here writes.
 */

type Raw = Record<string, SqlValue> & { __s: number; __k: string };

/**
 * One table of the feed: `from` is the FROM (and joins) with an optional fixed condition, the
 * columns are read from `alias` when given.
 */
function source(
  db: D1Database,
  table: MirrorPullTable,
  spec: { from: string; stamp: string; key: string; condition?: string; alias?: string },
): StampSource<MirrorChange[]> {
  const columns = PULL_COLUMNS[table];
  return {
    stampSql: spec.stamp,
    keySql: spec.key,
    async fetch(where, binds, limit) {
      const res = await db
        .prepare(
          `SELECT ${selectList(columns, spec.alias)}, ${spec.stamp} AS __s, ${spec.key} AS __k ` +
            `FROM ${spec.from} WHERE ${spec.condition ? `${spec.condition} AND ` : ""}${where} ` +
            `ORDER BY ${spec.stamp}, ${spec.key} LIMIT ?`,
        )
        .bind(...binds, limit)
        .all<Raw>();
      return res.results.map((r) => ({
        stamp: r.__s,
        key: String(r.__k),
        value: [{ table, row: strip(r, columns) }],
      }));
    },
  };
}

function strip(raw: Raw, columns: readonly string[]): Record<string, SqlValue> {
  const row: Record<string, SqlValue> = {};
  for (const column of columns) row[column] = raw[column] ?? null;
  return row;
}

/** A customer's upload: its asset row first (the Mac stores the file under its key), then itself. */
function uploads(db: D1Database): StampSource<MirrorChange[]> {
  const assetColumns = PULL_COLUMNS.assets;
  const uploadColumns = PULL_COLUMNS.client_uploads;
  return {
    stampSql: "u.created_at",
    keySql: "u.asset_id",
    async fetch(where, binds, limit) {
      const res = await db
        .prepare(
          `SELECT ${uploadColumns.map((c) => `u.${c} AS u_${c}`).join(", ")}, ` +
            `${assetColumns.map((c) => `a.${c} AS a_${c}`).join(", ")}, ` +
            "u.created_at AS __s, u.asset_id AS __k " +
            `FROM client_uploads u JOIN assets a ON a.id = u.asset_id WHERE ${where} ` +
            "ORDER BY u.created_at, u.asset_id LIMIT ?",
        )
        .bind(...binds, limit)
        .all<Raw>();
      return res.results.map((r) => {
        const asset: Record<string, SqlValue> = {};
        for (const c of assetColumns) asset[c] = r[`a_${c}`] ?? null;
        const upload: Record<string, SqlValue> = {};
        for (const c of uploadColumns) upload[c] = r[`u_${c}`] ?? null;
        return {
          stamp: r.__s,
          key: String(r.__k),
          value: [
            { table: "assets" as const, row: asset },
            { table: "client_uploads" as const, row: upload },
          ],
        };
      });
    },
  };
}

export async function mirrorChanges(
  db: D1Database,
  since: string | undefined,
  limit: number,
  now = Date.now(),
): Promise<MirrorChanges> {
  const sources: StampSource<MirrorChange[]>[] = [
    source(db, "client_feedback", { from: "client_feedback", stamp: "created_at", key: "id" }),
    source(db, "client_shares", {
      from: "client_shares",
      stamp: "updated_at",
      key: "content_id",
    }),
    source(db, "schedules", { from: "schedules", stamp: "updated_at", key: "id" }),
    source(db, "publish_logs", {
      from: "publish_logs",
      stamp: "coalesce(finished_at, started_at)",
      key: "id",
    }),
    uploads(db),
    source(db, "conversations", {
      from: "conversations",
      stamp: "updated_at",
      key: "id",
      condition: "audience = 'client'",
    }),
    source(db, "messages", {
      from: "messages m JOIN conversations c ON c.id = m.conversation_id",
      stamp: "m.updated_at",
      key: "m.id",
      condition: "c.audience = 'client'",
      alias: "m",
    }),
    source(db, "mac_requests", { from: "mac_requests", stamp: "updated_at", key: "id" }),
    // An account the cloud's publisher (or a statistics read) found signed out: the Mac shows
    // "yeniden bağlan". Only that state travels back (a reconnect is made on the Mac and pushed).
    // A few rows per brand: no index needed.
    source(db, "social_accounts", {
      from: "social_accounts",
      stamp: "updated_at",
      key: "id",
      condition: "status = 'needs_reauth'",
    }),
    source(db, "social_account_tokens", {
      from: "social_account_tokens",
      stamp: "updated_at",
      key: "social_account_id",
      condition: "health = 'invalid'",
    }),
  ];
  const page = await collectSince(sources, decodeCursor(since), limit, now);
  return {
    items: page.entries.flatMap((e) => e.value),
    cursor: encodeCursor(page.next),
    more: page.more,
  };
}
