import {
  MIRROR_PAGE_ITEMS,
  type MirrorItem,
  type MirrorPushTable,
  readReelVersionInfo,
  type WorkerMirrorOutbox,
} from "@studio/contract";
import { readBrandKit } from "../../routes/brand-kits.ts";
import { sha256Hex } from "../crypto.ts";
import { PUSH_COLUMNS, type SqlValue, selectList, str } from "./columns.ts";
import {
  collectSince,
  decodeCursor,
  encodeCursor,
  type StampCursor,
  type StampSource,
} from "./stamps.ts";

/*
 * GET /api/worker/mirror/outbox (local mode, the Mac): the next page of what to push to the cloud.
 *
 * - The small tables are sent whole when their fingerprint changed (brands, customer and Admin
 *   accounts with their brands, social accounts with their sealed tokens, known locations): few
 *   rows, and so a removed brand of an account or a location goes too.
 * - Everything else is found by `updated_at` (`created_at` for notes) since the push cursor:
 *   posts, versions, shares, schedules, statistics, notes, production requests. A changed row
 *   brings what the cloud needs with it (a share or schedule its post, the post its current,
 *   approved, shared and scheduled versions with their slides and media).
 * - Only posts a customer sees (shared) or the cloud publishes (scheduled, any state) go out.
 * - Rows gone on the Mac (pushed before, `mirror_marks`) are deleted in the cloud.
 *
 * Nothing is written here: the worker hands the page back with `outbox/ack` once the cloud took
 * it, and only then the cursor, marks and fingerprint are saved.
 */

type Row = Record<string, SqlValue>;

/** Roots read per page (all sources together). */
const ROOTS_PER_PAGE = 60;
const DELETES_PER_PAGE = 100;

type Root =
  | { kind: "content"; id: string }
  | { kind: "share"; id: string }
  | { kind: "schedule"; id: string }
  | { kind: "insight"; id: string }
  | { kind: "feedback"; id: string }
  | { kind: "request"; id: string };

/** Changed rows of `table` (by `stamp`, keyed by `key`), each a root of kind `kind`. */
function rootSource(
  db: D1Database,
  table: string,
  stamp: string,
  key: string,
  kind: Root["kind"],
  /** The root's id column (default: the key). */
  idColumn = key,
): StampSource<Root> {
  return {
    stampSql: stamp,
    keySql: key,
    async fetch(where, binds, limit) {
      const res = await db
        .prepare(
          `SELECT ${key} AS __k, ${idColumn} AS __id, ${stamp} AS __s FROM ${table} ` +
            `WHERE ${where} ORDER BY ${stamp}, ${key} LIMIT ?`,
        )
        .bind(...binds, limit)
        .all<{ __k: string; __id: string; __s: number }>();
      return res.results.map((r) => ({
        stamp: r.__s,
        key: String(r.__k),
        value: { kind, id: String(r.__id) } as Root,
      }));
    },
  };
}

class Page {
  readonly items: MirrorItem[] = [];
  readonly media = new Map<
    string,
    { key: string; sha256: string; bytes: number; assetId: string }
  >();
  readonly marks: { table: string; id: string }[] = [];
  private readonly seen = new Set<string>();

  constructor(private readonly db: D1Database) {}

  private once(key: string): boolean {
    if (this.seen.has(key)) return false;
    this.seen.add(key);
    return true;
  }

  upsert(table: MirrorPushTable, row: Row): void {
    this.items.push({ op: "upsert", table, row });
  }

  async one(sql: string, ...binds: SqlValue[]): Promise<Row | null> {
    return (
      (await this.db
        .prepare(sql)
        .bind(...binds)
        .first<Row>()) ?? null
    );
  }

  async all(sql: string, ...binds: SqlValue[]): Promise<Row[]> {
    return (
      await this.db
        .prepare(sql)
        .bind(...binds)
        .all<Row>()
    ).results;
  }

  async asset(id: string | null): Promise<void> {
    if (!id || !this.once(`assets:${id}`)) return;
    const row = await this.one(
      `SELECT ${selectList(PUSH_COLUMNS.assets)} FROM assets WHERE id = ?`,
      id,
    );
    if (!row) return;
    this.upsert("assets", row);
    const key = str(row, "object_key");
    const sha = str(row, "sha256");
    if (key && sha && /^[0-9a-f]{64}$/.test(sha)) {
      this.media.set(key, { key, sha256: sha, bytes: Number(row.bytes ?? 0), assetId: id });
    }
  }

  async version(id: string | null): Promise<void> {
    if (!id || !this.once(`content_versions:${id}`)) return;
    const row = await this.one(
      `SELECT ${selectList(PUSH_COLUMNS.content_versions)} FROM content_versions WHERE id = ?`,
      id,
    );
    if (!row) return;
    const slides = await this.all(
      `SELECT ${selectList(PUSH_COLUMNS.content_version_slides)} FROM content_version_slides WHERE version_id = ? ORDER BY position`,
      id,
    );
    for (const slide of slides) {
      await this.asset(str(slide, "rendered_asset_id"));
      const html = str(slide, "html") ?? "";
      if (html.includes("data-video-asset-id") || html.includes("data-cover-asset-id")) {
        const reel = readReelVersionInfo(html);
        await this.asset(reel.videoAssetId);
        await this.asset(reel.coverAssetId);
      }
    }
    this.upsert("content_versions", row);
    this.items.push({ op: "replace", table: "content_version_slides", parentId: id, rows: slides });
  }

  /** A post the cloud needs (shared or scheduled) with its versions; false when it needs none. */
  async content(id: string): Promise<boolean> {
    if (this.seen.has(`contents:${id}`)) return true;
    const row = await this.one(
      `SELECT ${selectList(PUSH_COLUMNS.contents)} FROM contents WHERE id = ?`,
      id,
    );
    if (!row) return false;
    const share = await this.one("SELECT version_id FROM client_shares WHERE content_id = ?", id);
    const scheduled = await this.all(
      "SELECT DISTINCT version_id FROM schedules WHERE content_id = ?",
      id,
    );
    if (!share && scheduled.length === 0) return false;
    this.seen.add(`contents:${id}`);
    const versions = new Set<string | null>([
      str(row, "current_version_id"),
      str(row, "approved_version_id"),
      share ? str(share, "version_id") : null,
      ...scheduled.map((s) => str(s, "version_id")),
    ]);
    // The Reels cover picked in the publish details.
    const details = str(row, "publish_details");
    if (details) {
      try {
        const cover = (JSON.parse(details) as { reelCover?: { assetId?: unknown } }).reelCover;
        if (typeof cover?.assetId === "string") await this.asset(cover.assetId);
      } catch {
        // not JSON: nothing to add
      }
    }
    this.upsert("contents", row);
    for (const version of versions) await this.version(version);
    this.marks.push({ table: "contents", id });
    return true;
  }

  async root(root: Root): Promise<void> {
    switch (root.kind) {
      case "content":
        await this.content(root.id);
        return;
      case "share": {
        if (!this.once(`client_shares:${root.id}`)) return;
        const row = await this.one(
          `SELECT ${selectList(PUSH_COLUMNS.client_shares)} FROM client_shares WHERE content_id = ?`,
          root.id,
        );
        if (!row || !(await this.content(root.id))) return;
        this.upsert("client_shares", row);
        this.marks.push({ table: "client_shares", id: root.id });
        return;
      }
      case "schedule": {
        if (!this.once(`schedules:${root.id}`)) return;
        const row = await this.one(
          `SELECT ${selectList(PUSH_COLUMNS.schedules)} FROM schedules WHERE id = ?`,
          root.id,
        );
        if (!row) return;
        const contentId = str(row, "content_id");
        if (!contentId || !(await this.content(contentId))) return;
        this.upsert("schedules", row);
        this.marks.push({ table: "schedules", id: root.id });
        return;
      }
      case "insight": {
        if (!this.once(`post_insights:${root.id}`)) return;
        const row = await this.one(
          `SELECT ${selectList(PUSH_COLUMNS.post_insights)} FROM post_insights WHERE schedule_id = ?`,
          root.id,
        );
        if (row) this.upsert("post_insights", row);
        return;
      }
      case "feedback": {
        if (!this.once(`client_feedback:${root.id}`)) return;
        const row = await this.one(
          `SELECT ${selectList(PUSH_COLUMNS.client_feedback)} FROM client_feedback WHERE id = ?`,
          root.id,
        );
        if (row) this.upsert("client_feedback", row);
        return;
      }
      case "request": {
        if (!this.once(`mac_requests:${root.id}`)) return;
        const row = await this.one(
          `SELECT ${selectList(PUSH_COLUMNS.mac_requests)} FROM mac_requests WHERE id = ?`,
          root.id,
        );
        if (row) this.upsert("mac_requests", row);
        return;
      }
    }
  }
}

/** A request's local job ended: its state follows (and goes to the cloud with the next page). */
export async function refreshMacRequests(db: D1Database, now: number): Promise<void> {
  await db
    .prepare(
      `UPDATE mac_requests SET
         status = CASE (SELECT j.status FROM jobs j WHERE j.id = mac_requests.job_id)
           WHEN 'succeeded' THEN 'done' WHEN 'failed' THEN 'failed' WHEN 'cancelled' THEN 'cancelled'
           ELSE status END,
         error = CASE WHEN (SELECT j.status FROM jobs j WHERE j.id = mac_requests.job_id) = 'failed'
           THEN (SELECT j.error FROM jobs j WHERE j.id = mac_requests.job_id) ELSE error END,
         updated_at = ?
       WHERE status = 'accepted' AND EXISTS (
         SELECT 1 FROM jobs j WHERE j.id = mac_requests.job_id
           AND j.status IN ('succeeded', 'failed', 'cancelled'))`,
    )
    .bind(now)
    .run();
}

/** The small tables, whole, and their fingerprint. */
async function smallTables(
  db: D1Database,
  media: R2Bucket | undefined,
  now: number,
): Promise<{ items: MirrorItem[]; userIds: string[]; logoAssetIds: string[]; hash: number }> {
  const all = async (sql: string) => (await db.prepare(sql).all<Row>()).results;
  const brands = await all(`SELECT ${selectList(PUSH_COLUMNS.brands)} FROM brands ORDER BY id`);
  const users = await all(
    `SELECT ${selectList(PUSH_COLUMNS.users)} FROM users WHERE role IN ('client', 'member') ORDER BY id`,
  );
  const userBrands = await all(
    `SELECT ${selectList(PUSH_COLUMNS.user_brands, "ub")} FROM user_brands ub JOIN users u ON u.id = ub.user_id ` +
      "WHERE u.role IN ('client', 'member') ORDER BY ub.user_id, ub.brand_id",
  );
  const accounts = await all(
    `SELECT ${selectList(PUSH_COLUMNS.social_accounts)} FROM social_accounts ORDER BY id`,
  );
  const tokens = await all(
    `SELECT ${selectList(PUSH_COLUMNS.social_account_tokens)} FROM social_account_tokens ORDER BY social_account_id`,
  );
  const locations = await all(
    `SELECT ${selectList(PUSH_COLUMNS.publish_locations)} FROM publish_locations ORDER BY brand_id, location_id`,
  );
  // Invites still good (an expired one cannot be accepted anyway), so a customer invited here
  // accepts it in the cloud; a retired one (`used_at`) goes too.
  const invites = (
    await db
      .prepare(
        `SELECT ${selectList(PUSH_COLUMNS.user_invites, "i")} FROM user_invites i JOIN users u ON u.id = i.user_id ` +
          "WHERE u.role IN ('client', 'member') AND i.expires_at > ? ORDER BY i.id",
      )
      .bind(now)
      .all<Row>()
  ).results;
  const items: MirrorItem[] = [];
  for (const row of brands) items.push({ op: "upsert", table: "brands", row });
  for (const row of users) items.push({ op: "upsert", table: "users", row });
  for (const row of invites) items.push({ op: "upsert", table: "user_invites", row });
  for (const user of users) {
    const id = String(user.id);
    items.push({
      op: "replace",
      table: "user_brands",
      parentId: id,
      rows: userBrands.filter((r) => r.user_id === id),
    });
  }
  for (const row of accounts) items.push({ op: "upsert", table: "social_accounts", row });
  for (const row of tokens) items.push({ op: "upsert", table: "social_account_tokens", row });
  for (const brand of brands) {
    const id = String(brand.id);
    items.push({
      op: "replace",
      table: "publish_locations",
      parentId: id,
      rows: locations.filter((r) => r.brand_id === id),
    });
  }
  // What the customers see of each brand kit: its logos (their files go as assets) and palette.
  // A kit never saved here is not sent (it would empty the cloud's).
  const logoAssetIds: string[] = [];
  for (const brand of media ? brands : []) {
    const id = String(brand.id);
    const kit = await readBrandKit(media as R2Bucket, id);
    if (kit.updatedAt === null) continue;
    const logos = kit.logos.map((l) => ({ assetId: l.assetId, background: l.background }));
    logoAssetIds.push(...logos.map((l) => l.assetId));
    items.push({
      op: "upsert",
      table: "brand_kits",
      row: { brand_id: id, logos: JSON.stringify(logos), palette: JSON.stringify(kit.palette) },
    });
  }
  const digest = await sha256Hex(JSON.stringify(items));
  return {
    items,
    userIds: users.map((u) => String(u.id)),
    logoAssetIds,
    hash: Number.parseInt(digest.slice(0, 12), 16),
  };
}

/** Pushed rows that are gone on the Mac (users: also no longer a customer or Admin). */
async function deletions(db: D1Database): Promise<{ table: string; id: string }[]> {
  const queries: [string, string][] = [
    ["client_shares", "SELECT 1 FROM client_shares t WHERE t.content_id = m.row_id"],
    ["schedules", "SELECT 1 FROM schedules t WHERE t.id = m.row_id"],
    ["contents", "SELECT 1 FROM contents t WHERE t.id = m.row_id"],
    ["users", "SELECT 1 FROM users t WHERE t.id = m.row_id AND t.role IN ('client', 'member')"],
  ];
  const out: { table: string; id: string }[] = [];
  for (const [table, exists] of queries) {
    const res = await db
      .prepare(
        `SELECT m.row_id AS id FROM mirror_marks m WHERE m.table_name = ? AND NOT EXISTS (${exists}) LIMIT ?`,
      )
      .bind(table, DELETES_PER_PAGE)
      .all<{ id: string }>();
    for (const r of res.results) out.push({ table, id: r.id });
  }
  return out;
}

export async function buildOutbox(
  db: D1Database,
  options: {
    cursor: string | null;
    smallHash: number | null;
    now: number;
    maxItems?: number;
    /** The Mac's media bucket (brand kits); without it no kit is sent. */
    media?: R2Bucket;
  },
): Promise<WorkerMirrorOutbox> {
  const maxItems = Math.min(options.maxItems ?? MIRROR_PAGE_ITEMS, MIRROR_PAGE_ITEMS);
  await refreshMacRequests(db, options.now);
  const page = new Page(db);

  const small = await smallTables(db, options.media, options.now);
  const smallChanged = small.hash !== options.smallHash;
  if (smallChanged) {
    page.items.push(...small.items);
    for (const id of small.userIds) page.marks.push({ table: "users", id });
    // The kits' logo files, with their asset rows (the cloud writes the kit after them).
    for (const id of small.logoAssetIds) await page.asset(id);
  }

  const sources: StampSource<Root>[] = [
    rootSource(db, "contents", "updated_at", "id", "content"),
    rootSource(db, "content_versions", "updated_at", "id", "content", "content_id"),
    rootSource(db, "client_shares", "updated_at", "content_id", "share"),
    rootSource(db, "schedules", "updated_at", "id", "schedule"),
    rootSource(db, "post_insights", "updated_at", "schedule_id", "insight"),
    rootSource(db, "client_feedback", "created_at", "id", "feedback"),
    rootSource(db, "mac_requests", "updated_at", "id", "request"),
  ];
  const from = decodeCursor(options.cursor);
  const found = await collectSince(sources, from, ROOTS_PER_PAGE, options.now);
  let cursor: StampCursor = found.next;
  let more = found.more;
  let previous: StampCursor = from;
  for (const entry of found.entries) {
    const before = page.items.length;
    const mediaBefore = new Map(page.media);
    const marksBefore = page.marks.length;
    await page.root(entry.value);
    if (page.items.length > maxItems && previous !== from) {
      // Over the page: this root and the rest go next time (the cursor stays before it).
      page.items.length = before;
      page.marks.length = marksBefore;
      page.media.clear();
      for (const [k, v] of mediaBefore) page.media.set(k, v);
      cursor = previous;
      more = true;
      break;
    }
    previous = { stamp: entry.stamp, source: entry.source, key: entry.key };
  }

  const room = maxItems - page.items.length;
  const gone = room > 0 ? await deletions(db) : [];
  const deleted = gone.slice(0, room);
  if (gone.length > deleted.length) more = true;
  for (const d of deleted) {
    page.items.push({
      op: "delete",
      table: d.table as "contents" | "client_shares" | "schedules" | "users",
      id: d.id,
    });
  }

  return {
    items: page.items,
    media: [...page.media.values()],
    cursor: encodeCursor(cursor),
    marks: page.marks,
    deleted,
    smallHash: small.hash,
    more,
  };
}
