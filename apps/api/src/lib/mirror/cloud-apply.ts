import {
  type BrandKit,
  BrandKitColor,
  BrandKitLogo,
  MAX_KIT_COLORS,
  MAX_KIT_LOGOS,
  type MirrorBatchResult,
  type MirrorItem,
  type MirrorPushTable,
  type MirrorRow,
} from "@studio/contract";
import { z } from "zod";
import { brandKitKey, readBrandKit } from "../../routes/brand-kits.ts";
import {
  num,
  PUSH_COLUMNS,
  PUSH_KEYS,
  pick,
  REPLACE_PARENT,
  type SqlValue,
  selectList,
  str,
} from "./columns.ts";

/*
 * The cloud side of POST /api/mirror/batch (cloud mode, Aşama 4). Every item is written on its
 * own (one D1 statement or batch), so one bad row is reported (`rejected`) and the rest still go
 * in; the Mac logs it and moves on. Writes are idempotent: the same batch twice changes nothing,
 * and a row equal to what the cloud holds is not written at all (no `updated_at` bump, no echo in
 * the change feed).
 *
 * WHO OWNS WHAT (MAC-ONCELIKLI-PLAN.md "Çakışma kuralı"):
 * - posts, versions, slides, brands, accounts: the Mac (its row is taken as it is; the account and
 *   token rows by `updated_at`, since the cloud's publisher may mark an account `needs_reauth`);
 * - a post the cloud is publishing or published keeps that status;
 * - customer decisions and notes: the cloud (a share keeps its decision unless the Mac sent the
 *   post again or recorded a newer decision itself, e.g. a verbal approval);
 * - schedules (`decideSchedule`): a cancel is final on both sides, once the cloud started
 *   publishing its copy wins, otherwise the higher time revision (`rev`, `rev_at`) wins;
 * - customer and Admin accounts: the Mac's (username included), except that the newer password of
 *   the two sides stays (`password_set_at`); their invites: the Mac's, except that one accepted in
 *   the cloud stays accepted;
 * - brand kits: the Mac's logos and palette replace the cloud's (the rest of the kit stays).
 */

export interface CloudApplyResult extends MirrorBatchResult {
  /** Brands whose schedules changed (the publisher is woken, the apps told). */
  scheduleBrands: Set<string>;
  /** Brands whose customer shares changed. */
  shareBrands: Set<string>;
}

type Outcome = "applied" | "kept";

/** Write order: parents before children (foreign keys), deletions last. */
const RANK: Record<MirrorPushTable, number> = {
  brands: 0,
  users: 1,
  user_brands: 2,
  social_accounts: 3,
  social_account_tokens: 4,
  publish_locations: 5,
  assets: 6,
  contents: 7,
  content_versions: 8,
  content_version_slides: 9,
  client_shares: 10,
  client_feedback: 11,
  schedules: 12,
  post_insights: 13,
  mac_requests: 14,
  // After the accounts they belong to.
  user_invites: 2,
  // After the logos' asset rows.
  brand_kits: 15,
};

function rankOf(item: MirrorItem): number {
  if (item.op === "delete") {
    // Children first: a share or schedule before its post, an account's rows before the account.
    return 100 + ["client_shares", "schedules", "contents", "users"].indexOf(item.table);
  }
  return RANK[item.table];
}

/** Columns that are foreign keys the cloud may not hold: written as null when it does not. */
const NULLABLE_REFS: Partial<Record<MirrorPushTable, Record<string, string>>> = {
  client_feedback: { user_id: "users", version_id: "content_versions" },
  client_shares: { decided_by: "users" },
  content_version_slides: { rendered_asset_id: "assets" },
  user_invites: { created_by: "users" },
};

/** Tables whose rows are newer by `updated_at` on either side (last writer wins). */
const BY_UPDATED_AT = new Set<MirrorPushTable>([
  "users",
  "social_accounts",
  "social_account_tokens",
  "post_insights",
]);

/** Post columns written by the first pass; the version references follow at the end. */
const CONTENT_REF_COLUMNS = new Set([
  "current_version_id",
  "approved_version_id",
  "approved_hash",
  "approved_at",
]);

export async function applyMirrorBatch(
  db: D1Database,
  items: readonly MirrorItem[],
  now = Date.now(),
  /** The cloud's media bucket (brand kits); without it a kit item is refused. */
  media?: R2Bucket,
): Promise<CloudApplyResult> {
  const result: CloudApplyResult = {
    applied: 0,
    kept: 0,
    rejected: [],
    scheduleBrands: new Set(),
    shareBrands: new Set(),
  };
  const ordered = items
    .map((item, index) => ({ item, index }))
    .sort((a, b) => rankOf(a.item) - rankOf(b.item) || a.index - b.index);
  const refs: { index: number; row: MirrorRow }[] = [];
  for (const { item, index } of ordered) {
    try {
      const outcome = await applyItem(db, item, now, result, media);
      if (outcome === "kept") result.kept++;
      else result.applied++;
      if (item.op === "upsert" && item.table === "contents") refs.push({ index, row: item.row });
    } catch (error) {
      result.rejected.push({ index, error: describe(error) });
    }
  }
  // Second pass: the posts' version references, now that the versions are there.
  for (const { index, row } of refs) {
    try {
      await contentRefsStatement(db, row).run();
    } catch (error) {
      result.rejected.push({ index, error: describe(error) });
    }
  }
  return result;
}

function describe(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  return message.slice(0, 500);
}

class Refused extends Error {}

async function applyItem(
  db: D1Database,
  item: MirrorItem,
  now: number,
  result: CloudApplyResult,
  media: R2Bucket | undefined,
): Promise<Outcome> {
  switch (item.op) {
    case "delete":
      return applyDelete(db, item, result);
    case "replace":
      return applyReplace(db, item.table, item.parentId, item.rows);
    case "upsert":
      break;
  }
  const { table, row } = item;
  for (const key of PUSH_KEYS[table]) {
    if (row[key] === undefined || row[key] === null) throw new Refused(`${table}: ${key} eksik`);
  }
  switch (table) {
    case "schedules":
      return upsertSchedule(db, row, now, result);
    case "client_shares":
      return upsertShare(db, row, now, result);
    case "contents":
      return run(contentStatement(db, row));
    case "client_feedback":
      return run(insertIgnoreStatement(db, table, row));
    case "mac_requests":
      return run(macRequestStatement(db, row));
    case "users": {
      const role = str(row, "role");
      if (role !== "client" && role !== "member") {
        throw new Refused("users: yalnızca müşteri ve Admin hesapları aynalanır");
      }
      // The newer password of the two sides stays (`password_set_at`, 0140): one set in the
      // cloud (an invite accepted there, a change of password) is not overwritten by the Mac's
      // older one, and one the owner set on the Mac (a new account, a reset) reaches the cloud.
      // With no time on either side (rows from before 0140) the cloud's stays, as before.
      // SQLite evaluates both expressions against the old row.
      const newer =
        "users.password_hash IS NULL OR " +
        "(excluded.password_hash IS NOT NULL AND " +
        "coalesce(excluded.password_set_at, 0) > coalesce(users.password_set_at, 0))";
      return run(
        upsertStatement(db, table, row, {
          set: {
            password_hash: `CASE WHEN ${newer} THEN excluded.password_hash ELSE users.password_hash END`,
            password_set_at: `CASE WHEN ${newer} THEN excluded.password_set_at ELSE users.password_set_at END`,
          },
        }),
      );
    }
    case "user_invites":
      return applyInvite(db, row);
    case "brand_kits":
      return applyBrandKit(db, media, row);
    case "content_version_slides":
    case "user_brands":
    case "publish_locations":
      throw new Refused(`${table}: replace ile gönderilir`);
    default:
      return run(upsertStatement(db, table, row));
  }
}

async function run(statement: D1PreparedStatement): Promise<Outcome> {
  const res = await statement.run();
  return (res.meta.changes ?? 0) > 0 ? "applied" : "kept";
}

/** `?` or, for a reference the cloud may not hold, `(SELECT id FROM t WHERE id = ?)`. */
function valueExpr(table: MirrorPushTable, column: string): string {
  const ref = NULLABLE_REFS[table]?.[column];
  return ref ? `(SELECT id FROM ${ref} WHERE id = ?)` : "?";
}

/**
 * INSERT … ON CONFLICT DO UPDATE of the listed columns, only when something but `updated_at`
 * differs (and, for last-writer-wins tables, the Mac's row is newer).
 */
function upsertStatement(
  db: D1Database,
  table: MirrorPushTable,
  row: MirrorRow,
  options: { columns?: readonly string[]; set?: Record<string, string>; guard?: string } = {},
): D1PreparedStatement {
  const columns = options.columns ?? PUSH_COLUMNS[table];
  const keys = PUSH_KEYS[table];
  const values = pick(row, columns);
  const updatable = columns.filter((c) => !keys.includes(c));
  const set = updatable.map((c) => `${c} = ${options.set?.[c] ?? `excluded.${c}`}`);
  const differs = updatable
    .filter((c) => c !== "updated_at")
    .map((c) => `${table}.${c} IS NOT ${options.set?.[c] ?? `excluded.${c}`}`);
  const guards = [differs.length ? `(${differs.join(" OR ")})` : "0"];
  if (BY_UPDATED_AT.has(table)) guards.push(`excluded.updated_at > ${table}.updated_at`);
  if (options.guard) guards.push(options.guard);
  const sql =
    `INSERT INTO ${table} (${selectList(columns)}) VALUES (${columns.map((c) => valueExpr(table, c)).join(", ")}) ` +
    `ON CONFLICT (${keys.join(", ")}) DO ` +
    (set.length ? `UPDATE SET ${set.join(", ")} WHERE ${guards.join(" AND ")}` : "NOTHING");
  return db.prepare(sql).bind(...columns.map((c) => values[c] ?? null));
}

function insertIgnoreStatement(
  db: D1Database,
  table: MirrorPushTable,
  row: MirrorRow,
): D1PreparedStatement {
  const columns = PUSH_COLUMNS[table];
  const values = pick(row, columns);
  return db
    .prepare(
      `INSERT INTO ${table} (${selectList(columns)}) VALUES (${columns.map((c) => valueExpr(table, c)).join(", ")}) ` +
        `ON CONFLICT DO NOTHING`,
    )
    .bind(...columns.map((c) => values[c] ?? null));
}

/** Posts: the Mac's row, without the version references (second pass); a publish keeps its status. */
function contentStatement(db: D1Database, row: MirrorRow): D1PreparedStatement {
  const columns = PUSH_COLUMNS.contents.filter((c) => !CONTENT_REF_COLUMNS.has(c));
  return upsertStatement(db, "contents", row, {
    columns,
    set: {
      status:
        "CASE WHEN contents.status IN ('publishing', 'published') AND excluded.status <> 'published' " +
        "THEN contents.status ELSE excluded.status END",
    },
  });
}

function contentRefsStatement(db: D1Database, row: MirrorRow): D1PreparedStatement {
  const version = "(SELECT id FROM content_versions WHERE id = ?1)";
  const approved = "(SELECT id FROM content_versions WHERE id = ?2)";
  return db
    .prepare(
      `UPDATE contents SET current_version_id = ${version}, approved_version_id = ${approved}, ` +
        `approved_hash = CASE WHEN ${approved} IS NULL THEN NULL ELSE ?3 END, ` +
        `approved_at = CASE WHEN ${approved} IS NULL THEN NULL ELSE ?4 END ` +
        `WHERE id = ?5 AND (current_version_id IS NOT ${version} OR approved_version_id IS NOT ${approved} ` +
        `OR approved_hash IS NOT (CASE WHEN ${approved} IS NULL THEN NULL ELSE ?3 END) ` +
        `OR approved_at IS NOT (CASE WHEN ${approved} IS NULL THEN NULL ELSE ?4 END))`,
    )
    .bind(
      str(row, "current_version_id"),
      str(row, "approved_version_id"),
      str(row, "approved_hash"),
      num(row, "approved_at"),
      str(row, "id"),
    );
}

/** The Mac's state of a request the cloud made: only these fields, only an existing request. */
function macRequestStatement(db: D1Database, row: MirrorRow): D1PreparedStatement {
  const v = pick(row, PUSH_COLUMNS.mac_requests);
  return db
    .prepare(
      "UPDATE mac_requests SET status = ?1, job_id = ?2, content_id = ?3, error = ?4, updated_at = ?5 " +
        "WHERE id = ?6 AND (status IS NOT ?1 OR job_id IS NOT ?2 OR content_id IS NOT ?3 OR error IS NOT ?4)",
    )
    .bind(v.status, v.job_id, v.content_id, v.error, v.updated_at ?? Date.now(), v.id);
}

// --- invites and brand kits ----------------------------------------------------------------------

/**
 * An invite made on the Mac (the code's hash only): a customer or an Admin accepts it in the cloud.
 * Never for an account the cloud does not hold or for an owner. Accepting (or retiring) it in the
 * cloud is final: `used_at` once set stays.
 */
async function applyInvite(db: D1Database, row: MirrorRow): Promise<Outcome> {
  const owner = await db
    .prepare("SELECT role FROM users WHERE id = ?")
    .bind(str(row, "user_id"))
    .first<{ role: string }>();
  if (!owner) throw new Refused("user_invites: hesap bulutta yok");
  if (owner.role !== "client" && owner.role !== "member") {
    throw new Refused("user_invites: yalnızca müşteri ve Admin davetleri aynalanır");
  }
  if (!/^[0-9a-f]{64}$/.test(str(row, "code_hash") ?? "")) {
    throw new Refused("user_invites: code_hash geçersiz");
  }
  return run(
    upsertStatement(db, "user_invites", row, {
      set: {
        used_at: "coalesce(user_invites.used_at, excluded.used_at)",
        // The account and the code of an invite never change.
        user_id: "user_invites.user_id",
        code_hash: "user_invites.code_hash",
      },
    }),
  );
}

const KitLogos = z.array(BrandKitLogo).max(MAX_KIT_LOGOS);
const KitPalette = z.array(BrandKitColor).max(MAX_KIT_COLORS);

function parseJsonColumn<T extends z.ZodType>(row: MirrorRow, column: string, schema: T) {
  try {
    const parsed = schema.safeParse(JSON.parse(str(row, column) ?? "[]"));
    if (parsed.success) return parsed.data as z.output<T>;
  } catch {
    // not JSON
  }
  throw new Refused(`brand_kits: ${column} okunamadı`);
}

/**
 * The customer-visible part of a brand kit (logos, palette) into the cloud's `kit.json`. The rest
 * of a kit the cloud already holds (fonts, samples, notes from before mirroring) is kept; a logo
 * whose asset row is not here (or is another brand's) is left out.
 */
async function applyBrandKit(
  db: D1Database,
  media: R2Bucket | undefined,
  row: MirrorRow,
): Promise<Outcome> {
  if (!media) throw new Refused("brand_kits: medya deposu yok");
  const brandId = str(row, "brand_id") as string;
  const brand = await db.prepare("SELECT id FROM brands WHERE id = ?").bind(brandId).first();
  if (!brand) throw new Refused("brand_kits: marka bulutta yok");
  const logos = parseJsonColumn(row, "logos", KitLogos);
  const palette = parseJsonColumn(row, "palette", KitPalette);
  const ids = logos.map((l) => l.assetId);
  const known = new Set<string>();
  if (ids.length > 0) {
    const res = await db
      .prepare(
        "SELECT id FROM assets WHERE brand_id = ? AND deleted_at IS NULL AND id IN (SELECT value FROM json_each(?))",
      )
      .bind(brandId, JSON.stringify(ids))
      .all<{ id: string }>();
    for (const r of res.results) known.add(r.id);
  }
  const current = await readBrandKit(media, brandId);
  const next = { ...current, logos: logos.filter((l) => known.has(l.assetId)), palette };
  if (
    JSON.stringify(next.logos) === JSON.stringify(current.logos) &&
    JSON.stringify(next.palette) === JSON.stringify(current.palette)
  ) {
    return "kept";
  }
  const stored: BrandKit = { ...next, updatedAt: new Date().toISOString() };
  await media.put(brandKitKey(brandId), JSON.stringify(stored), {
    httpMetadata: { contentType: "application/json" },
  });
  return "applied";
}

// --- whole child sets -------------------------------------------------------------------------

async function applyReplace(
  db: D1Database,
  table: keyof typeof REPLACE_PARENT,
  parentId: string,
  rows: readonly MirrorRow[],
): Promise<Outcome> {
  const parent = REPLACE_PARENT[table];
  const columns = PUSH_COLUMNS[table];
  const incoming = rows.map((r) => ({ ...pick(r, columns), [parent]: parentId }));
  const current = await db
    .prepare(`SELECT ${selectList(columns)} FROM ${table} WHERE ${parent} = ?`)
    .bind(parentId)
    .all<Record<string, SqlValue>>();
  if (sameSet(current.results, incoming, columns, PUSH_KEYS[table])) return "kept";
  if (table === "user_brands") {
    const owner = await db
      .prepare("SELECT role FROM users WHERE id = ?")
      .bind(parentId)
      .first<{ role: string }>();
    if (!owner) throw new Refused("user_brands: hesap bulutta yok");
    if (owner.role === "owner") throw new Refused("user_brands: sahip hesabına dokunulmaz");
  }
  const statements = [db.prepare(`DELETE FROM ${table} WHERE ${parent} = ?`).bind(parentId)];
  for (const row of incoming) {
    statements.push(
      db
        .prepare(
          `INSERT INTO ${table} (${selectList(columns)}) VALUES (${columns.map((c) => valueExpr(table, c)).join(", ")})`,
        )
        .bind(...columns.map((c) => row[c] ?? null)),
    );
  }
  await db.batch(statements);
  return "applied";
}

function sameSet(
  current: readonly Record<string, SqlValue>[],
  incoming: readonly Record<string, SqlValue>[],
  columns: readonly string[],
  keys: readonly string[],
): boolean {
  if (current.length !== incoming.length) return false;
  const keyOf = (r: Record<string, SqlValue>) => keys.map((k) => String(r[k])).join("\u0000");
  const byKey = new Map(current.map((r) => [keyOf(r), r]));
  return incoming.every((r) => {
    const other = byKey.get(keyOf(r));
    return other !== undefined && columns.every((c) => (other[c] ?? null) === (r[c] ?? null));
  });
}

// --- deletions -----------------------------------------------------------------------------------

async function applyDelete(
  db: D1Database,
  item: Extract<MirrorItem, { op: "delete" }>,
  result: CloudApplyResult,
): Promise<Outcome> {
  switch (item.table) {
    case "client_shares": {
      const row = await db
        .prepare("SELECT brand_id FROM client_shares WHERE content_id = ?")
        .bind(item.id)
        .first<{ brand_id: string }>();
      if (!row) return "kept";
      await db.prepare("DELETE FROM client_shares WHERE content_id = ?").bind(item.id).run();
      result.shareBrands.add(row.brand_id);
      return "applied";
    }
    case "schedules": {
      // A publish under way (or done) stays: the cloud's record of it wins.
      const res = await db
        .prepare(
          "DELETE FROM schedules WHERE id = ? AND status NOT IN ('publishing', 'published') AND publish_lease IS NULL",
        )
        .bind(item.id)
        .run();
      return (res.meta.changes ?? 0) > 0 ? "applied" : "kept";
    }
    case "contents": {
      const busy = await db
        .prepare(
          "SELECT 1 AS busy FROM schedules WHERE content_id = ? AND (status = 'publishing' OR publish_lease IS NOT NULL) LIMIT 1",
        )
        .bind(item.id)
        .first();
      if (busy) return "kept";
      const res = await db.prepare("DELETE FROM contents WHERE id = ?").bind(item.id).run();
      return (res.meta.changes ?? 0) > 0 ? "applied" : "kept";
    }
    case "users": {
      const res = await db
        .prepare("DELETE FROM users WHERE id = ? AND role <> 'owner'")
        .bind(item.id)
        .run();
      return (res.meta.changes ?? 0) > 0 ? "applied" : "kept";
    }
  }
}

// --- customer shares -------------------------------------------------------------------------

/** Decision fields of a share: the cloud's, unless the Mac's share or decision is newer. */
const SHARE_DECISION = [
  "state",
  "decided_at",
  "decided_by",
  "decision_source",
  "decision_note",
  "decided_by_label",
] as const;

async function upsertShare(
  db: D1Database,
  row: MirrorRow,
  now: number,
  result: CloudApplyResult,
): Promise<Outcome> {
  const mac = pick(row, PUSH_COLUMNS.client_shares);
  const current = await db
    .prepare(
      `SELECT ${selectList(PUSH_COLUMNS.client_shares)} FROM client_shares WHERE content_id = ?`,
    )
    .bind(mac.content_id)
    .first<Record<string, SqlValue>>();
  const takeDecision =
    !current ||
    (num(mac, "shared_at") ?? 0) > (num(current, "shared_at") ?? 0) ||
    (num(mac, "decided_at") ?? 0) > (num(current, "decided_at") ?? 0);
  const next: Record<string, SqlValue> = { ...mac };
  if (current && !takeDecision) {
    for (const column of SHARE_DECISION) next[column] = current[column] ?? null;
  }
  const columns = PUSH_COLUMNS.client_shares.filter((c) => c !== "updated_at");
  if (current && columns.every((c) => (current[c] ?? null) === (next[c] ?? null))) return "kept";
  next.updated_at = now;
  await upsertStatement(db, "client_shares", next).run();
  result.shareBrands.add(String(mac.brand_id));
  return "applied";
}

// --- schedules -----------------------------------------------------------------------------------

/** The cloud's copy of a schedule as the decision needs it. */
export interface CloudSchedule {
  status: string;
  rev: number;
  rev_at: number | null;
  publish_lease: string | null;
  scheduled_at: number;
  version_id: string;
  content_hash: string;
  details_rev: number;
  social_account_id: string;
  updated_at: number;
}

export type ScheduleDecision =
  | { kind: "keep"; reason: string }
  | { kind: "update"; set: Record<string, SqlValue> };

/** (`rev`, `rev_at`) of `a` is higher than `b`'s. */
export function newerRevision(
  a: { rev: number | null; rev_at: number | null },
  b: { rev: number | null; rev_at: number | null },
): boolean {
  const ar = a.rev ?? 0;
  const br = b.rev ?? 0;
  if (ar !== br) return ar > br;
  return (a.rev_at ?? 0) > (b.rev_at ?? 0);
}

const TERMINAL_FROM_MAC = [
  "status",
  "permalink",
  "external_post_id",
  "published_at",
  "last_error",
  "publish_warnings",
  "cancelled_at",
  "delivery",
] as const;

/**
 * What the cloud does with the Mac's copy of a schedule it already holds (pure; tested alone):
 * - publishing or published here, or a publish run holds it: the cloud's record wins;
 * - cancelled here: final, the Mac's copy never brings it back;
 * - failed here: only a retry on the Mac (pending with a newer revision) starts it again;
 * - pending here: a cancel from the Mac cancels; a publish the Mac made itself (before mirroring)
 *   is taken so it never goes out twice; otherwise the Mac's post fields, and its time when its
 *   revision is newer.
 */
export function decideSchedule(
  cloud: CloudSchedule,
  mac: Record<string, SqlValue>,
  now: number,
): ScheduleDecision {
  if (cloud.status === "publishing" || cloud.status === "published" || cloud.publish_lease) {
    return { kind: "keep", reason: "yayın başladı; bulutun kaydı geçerli" };
  }
  if (cloud.status === "cancelled") {
    return { kind: "keep", reason: "buluttan iptal edildi; iptal geri alınmaz" };
  }
  const macRev = { rev: num(mac, "rev"), rev_at: num(mac, "rev_at") };
  const macNewer = newerRevision(macRev, cloud);
  const macStatus = str(mac, "status");
  const revision = {
    rev: Math.max(cloud.rev, macRev.rev ?? 0),
    rev_at: macNewer ? macRev.rev_at : cloud.rev_at,
    rev_source: macNewer ? (str(mac, "rev_source") ?? "mac") : null,
  };
  const terminal = (): ScheduleDecision => {
    const set: Record<string, SqlValue> = {};
    for (const column of TERMINAL_FROM_MAC) set[column] = mac[column] ?? null;
    // Never the API publisher's again: the Mac published (or gave up on) it itself.
    set.publisher = null;
    set.publish_next_at = null;
    return { kind: "update", set };
  };

  if (cloud.status === "failed") {
    if (macStatus === "published") return terminal();
    if (macStatus === "pending" && macNewer) {
      return {
        kind: "update",
        set: {
          status: "pending",
          scheduled_at: num(mac, "scheduled_at"),
          version_id: str(mac, "version_id"),
          content_hash: str(mac, "content_hash"),
          details_rev: num(mac, "details_rev") ?? 0,
          permalink: null,
          last_error: null,
          cancelled_at: null,
          publisher: "api",
          delivery: "cloud",
          cloud_synced_at: now,
          publish_next_at: null,
          publish_resumes: 0,
          publish_media: null,
          publish_state: null,
          cloud_check_after: null,
          ...revision,
          rev_source: str(mac, "rev_source") ?? "mac",
        },
      };
    }
    return { kind: "keep", reason: "bulutta başarısız; Mac'te yeniden zamanlanmadı" };
  }

  // Pending in the cloud.
  if (macStatus === "cancelled") {
    return {
      kind: "update",
      set: {
        status: "cancelled",
        cancelled_at: num(mac, "cancelled_at") ?? now,
        publish_next_at: null,
        ...revision,
        rev_source: str(mac, "rev_source") ?? "mac",
      },
    };
  }
  if (macStatus === "published" || macStatus === "failed" || macStatus === "publishing") {
    return terminal();
  }
  const set: Record<string, SqlValue> = {};
  const changedPost =
    str(mac, "version_id") !== cloud.version_id || str(mac, "content_hash") !== cloud.content_hash;
  if (changedPost) {
    set.version_id = str(mac, "version_id");
    set.content_hash = str(mac, "content_hash");
    set.publish_media = null;
    set.publish_next_at = null;
  }
  if ((num(mac, "details_rev") ?? 0) !== cloud.details_rev) {
    set.details_rev = num(mac, "details_rev") ?? 0;
  }
  if (macNewer) {
    if (num(mac, "scheduled_at") !== cloud.scheduled_at) {
      set.scheduled_at = num(mac, "scheduled_at");
      set.publish_next_at = null;
      set.cloud_synced_at = now;
    }
    set.rev = macRev.rev ?? 0;
    set.rev_at = macRev.rev_at;
    set.rev_source = str(mac, "rev_source") ?? "mac";
  }
  if (Object.keys(set).length === 0) return { kind: "keep", reason: "değişiklik yok" };
  return { kind: "update", set };
}

async function upsertSchedule(
  db: D1Database,
  row: MirrorRow,
  now: number,
  result: CloudApplyResult,
): Promise<Outcome> {
  const mac = pick(row, PUSH_COLUMNS.schedules);
  for (let attempt = 0; attempt < 2; attempt++) {
    const cloud = await db
      .prepare(
        "SELECT status, rev, rev_at, publish_lease, scheduled_at, version_id, content_hash, details_rev, " +
          "social_account_id, updated_at FROM schedules WHERE id = ?",
      )
      .bind(mac.id)
      .first<CloudSchedule>();
    if (!cloud) {
      const pending = mac.status === "pending";
      const columns = [...PUSH_COLUMNS.schedules, "publisher", "cloud_synced_at"];
      const values: Record<string, SqlValue> = {
        ...mac,
        // A pending one is the cloud API publisher's (src/publisher); a finished one is history.
        publisher: pending ? "api" : null,
        delivery: pending ? "cloud" : (mac.delivery ?? null),
        cloud_synced_at: pending ? now : null,
        updated_at: now,
      };
      const res = await db
        .prepare(
          `INSERT INTO schedules (${selectList(columns)}) VALUES (${columns.map(() => "?").join(", ")}) ON CONFLICT (id) DO NOTHING`,
        )
        .bind(...columns.map((c) => values[c] ?? null))
        .run();
      if ((res.meta.changes ?? 0) === 0) continue; // inserted meanwhile: decide on it
      result.scheduleBrands.add(String(mac.brand_id));
      return "applied";
    }
    const decision = decideSchedule(cloud, mac, now);
    if (decision.kind === "keep") return "kept";
    const set: Record<string, SqlValue> = { ...decision.set, updated_at: now };
    const columns = Object.keys(set);
    // Compare-and-set: the publisher may have claimed it since it was read.
    const res = await db
      .prepare(
        `UPDATE schedules SET ${columns.map((c) => `${c} = ?`).join(", ")} ` +
          "WHERE id = ? AND status = ? AND updated_at = ? AND publish_lease IS NULL",
      )
      .bind(...columns.map((c) => set[c] ?? null), mac.id, cloud.status, cloud.updated_at)
      .run();
    if ((res.meta.changes ?? 0) > 0) {
      result.scheduleBrands.add(String(mac.brand_id));
      return "applied";
    }
  }
  return "kept";
}
