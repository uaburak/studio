import {
  ACTIVE_SCHEDULE_STATUSES,
  JobCreate,
  type MirrorChange,
  type MirrorPullTable,
  type WorkerMirrorApplied,
} from "@studio/contract";
import { and, eq, inArray, ne, notExists } from "drizzle-orm";
import { createDb, type Db } from "../../db/client.ts";
import { contents, schedules } from "../../db/schema.ts";
import { createJob } from "../../routes/jobs.ts";
import { applyOutcome } from "../../routes/worker-schedules.ts";
import type { AuditActor } from "../audit.ts";
import { newId } from "../ids.ts";
import { newerRevision } from "./cloud-apply.ts";
import { num, PULL_COLUMNS, pick, type SqlValue, selectList, str } from "./columns.ts";

/*
 * POST /api/worker/mirror/apply (local mode, the Mac): the cloud's changes written here.
 *
 * - Customer notes, uploads and conversations: the cloud's; copied (never overwriting the Mac's
 *   own rows, which carry other ids).
 * - A customer's decision: taken when it is newer than the Mac's and about the post the Mac sent
 *   last (a post sent again since keeps its new, undecided share).
 * - Schedules (the rules of lib/mirror/cloud-apply.ts, seen from the Mac): a publish outcome from
 *   the cloud is the truth (published, failed, publishing; the post's status and statistics row
 *   follow as for a local publish); a cancel from the cloud cancels here and stays cancelled; a
 *   move from the cloud is taken when its revision is newer.
 * - A production request (`mac_requests`) becomes a draft post and a local `content.generate`
 *   job; its state goes back to the cloud with the next push.
 * - An account the cloud found signed out (`needs_reauth`, token `invalid`): marked here too,
 *   unless it changed here since (a reconnect).
 *
 * A change about something the Mac does not have (a post deleted here, a schedule the cloud made
 * on its own) is skipped. Every write compares first, so applying the same page twice (or the
 * Mac's own rows coming back) changes nothing.
 */

/** Who the audit log names for what the cloud did (customers' decisions, cloud publishes). */
export const MIRROR_ACTOR: AuditActor = {
  kind: "worker",
  id: null,
  label: "Bulut (aynalama)",
  tenantId: "00000000-0000-7000-8000-000000000001",
};

const ORDER: Record<MirrorPullTable, number> = {
  assets: 0,
  conversations: 1,
  messages: 2,
  client_uploads: 3,
  client_feedback: 4,
  client_shares: 5,
  schedules: 6,
  publish_logs: 7,
  mac_requests: 8,
  social_accounts: 9,
  social_account_tokens: 10,
};

type Row = Record<string, SqlValue>;
type Result = "applied" | "skipped";

export async function applyMirrorChanges(
  env: Env,
  items: readonly MirrorChange[],
  now = Date.now(),
): Promise<WorkerMirrorApplied & { tables: Set<string> }> {
  const out = { applied: 0, skipped: 0, jobs: [] as string[], tables: new Set<string>() };
  const ordered = [...items].sort((a, b) => ORDER[a.table] - ORDER[b.table]);
  for (const item of ordered) {
    let result: Result;
    try {
      result = await applyOne(env, item, now, out.jobs);
    } catch (error) {
      console.warn(`mirror: could not apply ${item.table}`, error);
      result = "skipped";
    }
    if (result === "applied") {
      out.applied++;
      out.tables.add(item.table);
    } else {
      out.skipped++;
    }
  }
  return out;
}

async function changed(statement: D1PreparedStatement): Promise<Result> {
  const res = await statement.run();
  return (res.meta.changes ?? 0) > 0 ? "applied" : "skipped";
}

function insertSelect(
  db: D1Database,
  table: string,
  columns: readonly string[],
  values: Row,
  options: { refs?: Record<string, string>; when?: string; whenBinds?: SqlValue[] } = {},
): D1PreparedStatement {
  const exprs = columns.map((c) =>
    options.refs?.[c] ? `(SELECT id FROM ${options.refs[c]} WHERE id = ?)` : "?",
  );
  return db
    .prepare(
      `INSERT INTO ${table} (${selectList(columns)}) SELECT ${exprs.join(", ")} ` +
        // INSERT … SELECT … ON CONFLICT needs a WHERE in the SELECT (SQLite's parsing rule).
        `WHERE ${options.when ?? "1"} ON CONFLICT DO NOTHING`,
    )
    .bind(...columns.map((c) => values[c] ?? null), ...(options.whenBinds ?? []));
}

async function applyOne(
  env: Env,
  item: MirrorChange,
  now: number,
  jobs: string[],
): Promise<Result> {
  const db = env.DB;
  const row = pick(item.row, PULL_COLUMNS[item.table]);
  switch (item.table) {
    case "assets":
      // A customer's upload (its file was stored under `object_key` by the worker before this).
      return changed(
        insertSelect(db, "assets", PULL_COLUMNS.assets, row, {
          when: "EXISTS (SELECT 1 FROM brands WHERE id = ?)",
          whenBinds: [row.brand_id ?? null],
        }),
      );
    case "client_uploads":
      return changed(
        insertSelect(db, "client_uploads", PULL_COLUMNS.client_uploads, row, {
          refs: { user_id: "users" },
          when: "EXISTS (SELECT 1 FROM assets WHERE id = ?)",
          whenBinds: [row.asset_id ?? null],
        }),
      );
    case "client_feedback":
      return changed(
        insertSelect(db, "client_feedback", PULL_COLUMNS.client_feedback, row, {
          refs: { user_id: "users", version_id: "content_versions" },
          when: "EXISTS (SELECT 1 FROM contents WHERE id = ?)",
          whenBinds: [row.content_id ?? null],
        }),
      );
    case "client_shares":
      return applyShare(db, row, now);
    case "schedules":
      return applySchedule(createDb(db), row, now);
    case "publish_logs":
      return applyPublishLog(db, row);
    case "conversations":
      return applyConversation(db, row);
    case "messages":
      return applyMessage(db, row);
    case "mac_requests":
      return applyRequest(env, row, now, jobs);
    case "social_accounts":
      // Signed out in the cloud: shown here as "yeniden bağlan" (never a disabled account, never
      // over a newer change made here, e.g. the reconnect itself). The cloud's time is kept, so
      // the row pushed back is equal and the cloud keeps it.
      if (row.status !== "needs_reauth") return "skipped";
      return changed(
        db
          .prepare(
            "UPDATE social_accounts SET status = 'needs_reauth', updated_at = ?1 " +
              "WHERE id = ?2 AND status NOT IN ('needs_reauth', 'disabled') AND updated_at < ?1",
          )
          .bind(row.updated_at, row.id),
      );
    case "social_account_tokens":
      if (row.health !== "invalid") return "skipped";
      return changed(
        db
          .prepare(
            "UPDATE social_account_tokens SET health = 'invalid', checked_at = ?1, updated_at = ?2 " +
              "WHERE social_account_id = ?3 AND health <> 'invalid' AND updated_at < ?2",
          )
          .bind(row.checked_at, row.updated_at, row.social_account_id),
      );
  }
}

async function applyShare(db: D1Database, cloud: Row, now: number): Promise<Result> {
  const local = await db
    .prepare("SELECT shared_at, decided_at, version_id FROM client_shares WHERE content_id = ?")
    .bind(cloud.content_id)
    .first<Row>();
  if (!local) return "skipped"; // withdrawn here
  if ((num(cloud, "shared_at") ?? 0) < (num(local, "shared_at") ?? 0)) return "skipped";
  if (str(cloud, "version_id") !== str(local, "version_id")) return "skipped";
  if ((num(cloud, "decided_at") ?? 0) <= (num(local, "decided_at") ?? 0)) return "skipped";
  return changed(
    db
      .prepare(
        "UPDATE client_shares SET state = ?, decided_at = ?, " +
          "decided_by = (SELECT id FROM users WHERE id = ?), decision_source = ?, decision_note = ?, " +
          "decided_by_label = ?, updated_at = ? WHERE content_id = ? AND shared_at = ?",
      )
      .bind(
        cloud.state,
        cloud.decided_at,
        cloud.decided_by,
        cloud.decision_source,
        cloud.decision_note,
        cloud.decided_by_label,
        now,
        cloud.content_id,
        local.shared_at,
      ),
  );
}

async function applySchedule(db: Db, cloud: Row, nowMs: number): Promise<Result> {
  const id = str(cloud, "id");
  if (!id) return "skipped";
  const local = await db.query.schedules.findFirst({ where: eq(schedules.id, id) });
  if (!local) return "skipped";
  const now = new Date(nowMs);
  const status = str(cloud, "status");

  // A publish outcome from the cloud: the truth (it publishes).
  if (status === "published" || status === "failed" || status === "publishing") {
    if (local.status === status) {
      if (status !== "published" || local.permalink === str(cloud, "permalink")) return "skipped";
    }
    if (local.status === "published" && status !== "published") return "skipped";
    if (local.status === "failed" && status === "publishing") return "skipped";
    let warnings: { code: string; message: string }[] | undefined;
    try {
      const raw = str(cloud, "publish_warnings");
      warnings = raw ? (JSON.parse(raw) as { code: string; message: string }[]) : undefined;
    } catch {
      warnings = undefined;
    }
    const moved = await applyOutcome(
      db,
      local,
      local.status,
      {
        status,
        attempt: 1,
        externalPostId: str(cloud, "external_post_id"),
        permalink: str(cloud, "permalink"),
        ...(status === "failed"
          ? { error: str(cloud, "last_error") ?? "Bulutta yayın başarısız oldu." }
          : {}),
        ...(warnings?.length ? { warnings } : {}),
      },
      now,
      {
        delivery: "cloud",
        ...(num(cloud, "published_at") !== null
          ? { publishedAt: new Date(num(cloud, "published_at") as number) }
          : {}),
      },
      MIRROR_ACTOR,
    );
    return moved ? "applied" : "skipped";
  }

  // A cancel from the cloud: final here too.
  if (status === "cancelled") {
    if (local.status !== "pending") return "skipped";
    await db.batch([
      db
        .update(schedules)
        .set({
          status: "cancelled",
          cancelledAt: new Date(num(cloud, "cancelled_at") ?? nowMs),
          rev: Math.max(local.rev, num(cloud, "rev") ?? 0),
          revAt: num(cloud, "rev_at") !== null ? new Date(num(cloud, "rev_at") as number) : now,
          revSource: "cloud",
          updatedAt: now,
        })
        .where(and(eq(schedules.id, id), eq(schedules.status, "pending"))),
      db
        .update(contents)
        .set({ status: "approved", updatedAt: now })
        .where(
          and(
            eq(contents.id, local.contentId),
            eq(contents.status, "scheduled"),
            notExists(
              db
                .select({ id: schedules.id })
                .from(schedules)
                .where(
                  and(
                    eq(schedules.contentId, local.contentId),
                    ne(schedules.id, id),
                    inArray(schedules.status, [...ACTIVE_SCHEDULE_STATUSES]),
                  ),
                ),
            ),
          ),
        ),
    ]);
    return "applied";
  }

  // Pending on both sides: a move from the cloud wins when its revision is newer.
  if (status === "pending" && local.status === "pending") {
    const cloudRev = { rev: num(cloud, "rev"), rev_at: num(cloud, "rev_at") };
    const localRev = { rev: local.rev, rev_at: local.revAt ? local.revAt.getTime() : null };
    const at = num(cloud, "scheduled_at");
    if (!newerRevision(cloudRev, localRev) || at === null) return "skipped";
    const res = await db
      .update(schedules)
      .set({
        scheduledAt: new Date(at),
        rev: cloudRev.rev ?? 0,
        revAt: cloudRev.rev_at !== null ? new Date(cloudRev.rev_at) : null,
        revSource: "cloud",
        updatedAt: now,
      })
      .where(and(eq(schedules.id, id), eq(schedules.status, "pending")))
      .returning({ id: schedules.id });
    return res.length > 0 ? "applied" : "skipped";
  }
  return "skipped";
}

async function applyPublishLog(db: D1Database, cloud: Row): Promise<Result> {
  const columns = PULL_COLUMNS.publish_logs;
  const merged = await db
    .prepare(
      "UPDATE publish_logs SET status = ?1, external_post_id = ?2, permalink = ?3, error = ?4, finished_at = ?5 " +
        "WHERE schedule_id = ?6 AND attempt = ?7 AND (status IS NOT ?1 OR external_post_id IS NOT ?2 " +
        "OR permalink IS NOT ?3 OR error IS NOT ?4 OR finished_at IS NOT ?5)",
    )
    .bind(
      cloud.status,
      cloud.external_post_id,
      cloud.permalink,
      cloud.error,
      cloud.finished_at,
      cloud.schedule_id,
      cloud.attempt,
    )
    .run();
  if ((merged.meta.changes ?? 0) > 0) return "applied";
  return changed(
    insertSelect(db, "publish_logs", columns, cloud, {
      when:
        "EXISTS (SELECT 1 FROM schedules WHERE id = ?) AND NOT EXISTS " +
        "(SELECT 1 FROM publish_logs WHERE schedule_id = ? AND attempt = ?)",
      whenBinds: [cloud.schedule_id ?? null, cloud.schedule_id ?? null, cloud.attempt ?? null],
    }),
  );
}

async function applyConversation(db: D1Database, cloud: Row): Promise<Result> {
  if (cloud.audience !== "client") return "skipped";
  const updated = await db
    .prepare(
      "UPDATE conversations SET title = ?1, status = ?2, last_activity_at = ?3, updated_at = ?4, " +
        "client_waiting_at = ?5 WHERE id = ?6 AND audience = 'client' AND updated_at < ?4",
    )
    .bind(
      cloud.title,
      cloud.status,
      cloud.last_activity_at,
      cloud.updated_at,
      cloud.client_waiting_at,
      cloud.id,
    )
    .run();
  if ((updated.meta.changes ?? 0) > 0) return "applied";
  return changed(
    insertSelect(db, "conversations", PULL_COLUMNS.conversations, cloud, {
      refs: { client_user_id: "users" },
      when: "EXISTS (SELECT 1 FROM brands WHERE id = ?)",
      whenBinds: [cloud.brand_id ?? null],
    }),
  );
}

async function applyMessage(db: D1Database, cloud: Row): Promise<Result> {
  const updated = await db
    .prepare(
      "UPDATE messages SET status = ?1, parts = ?2, delta_seqs = ?3, updated_at = ?4 " +
        "WHERE id = ?5 AND updated_at < ?4",
    )
    .bind(cloud.status, cloud.parts, cloud.delta_seqs, cloud.updated_at, cloud.id)
    .run();
  if ((updated.meta.changes ?? 0) > 0) return "applied";
  return changed(
    insertSelect(db, "messages", PULL_COLUMNS.messages, cloud, {
      refs: { author_user_id: "users" },
      when: "EXISTS (SELECT 1 FROM conversations WHERE id = ? AND audience = 'client')",
      whenBinds: [cloud.conversation_id ?? null],
    }),
  );
}

/** A production request: a draft post and its `content.generate` job, once. */
async function applyRequest(env: Env, cloud: Row, nowMs: number, jobs: string[]): Promise<Result> {
  const db = env.DB;
  const id = str(cloud, "id");
  const brandId = str(cloud, "brand_id");
  if (!id || !brandId) return "skipped";
  const known = await db.prepare("SELECT id FROM mac_requests WHERE id = ?").bind(id).first();
  if (known) return "skipped";
  const brand = await db.prepare("SELECT id FROM brands WHERE id = ?").bind(brandId).first();
  if (!brand) return "skipped";
  if (cloud.status !== "queued") {
    // Cancelled (or otherwise settled) before the Mac saw it: only remembered.
    await insertRequest(db, cloud, { status: str(cloud, "status") ?? "cancelled", now: nowMs });
    return "applied";
  }
  let payload: Record<string, unknown> = {};
  try {
    payload = JSON.parse(str(cloud, "payload") ?? "{}") as Record<string, unknown>;
  } catch {
    payload = {};
  }
  const type = typeof payload.type === "string" ? payload.type : "post";
  const title =
    typeof payload.title === "string" && payload.title.trim()
      ? payload.title.trim().slice(0, 200)
      : "Müşteri isteği";
  const brief = typeof payload.brief === "string" ? payload.brief.slice(0, 20_000) : "";
  const platforms = Array.isArray(payload.targetPlatforms)
    ? payload.targetPlatforms.filter((p): p is string => typeof p === "string")
    : ["instagram"];
  const contentId = newId();
  const now = new Date(nowMs);
  try {
    await createDb(db)
      .insert(contents)
      .values({
        id: contentId,
        brandId,
        type: type as "post",
        title,
        brief,
        status: "draft",
        targetPlatforms: platforms as ("instagram" | "facebook" | "linkedin")[],
        caption: "",
        createdAt: now,
        updatedAt: now,
      });
    const job = await createJob(
      env,
      JobCreate.parse({
        type: "content.generate",
        brandId,
        contentId,
        payload: {
          brandId,
          contentId,
          title,
          brief,
          type,
          targetPlatforms: platforms,
          ...(typeof payload.instructions === "string"
            ? { instructions: payload.instructions }
            : {}),
          // A Reels request goes to the Reels engine, as when the Mac's own chat asks for one.
          ...(type === "reel" ? { reel: {} } : {}),
        },
        priority: 0,
      }),
    );
    jobs.push(job.id);
    await insertRequest(db, cloud, { status: "accepted", jobId: job.id, contentId, now: nowMs });
  } catch (error) {
    await db.prepare("DELETE FROM contents WHERE id = ?").bind(contentId).run();
    const message = error instanceof Error ? error.message : String(error);
    await insertRequest(db, cloud, {
      status: "failed",
      error: `Mac isteği işleyemedi: ${message}`.slice(0, 2000),
      now: nowMs,
    });
  }
  return "applied";
}

async function insertRequest(
  db: D1Database,
  cloud: Row,
  state: { status: string; jobId?: string; contentId?: string; error?: string; now: number },
): Promise<void> {
  const row: Row = {
    ...pick(cloud, PULL_COLUMNS.mac_requests),
    status: state.status,
    job_id: state.jobId ?? null,
    content_id: state.contentId ?? null,
    error: state.error ?? null,
    updated_at: state.now,
  };
  await insertSelect(db, "mac_requests", PULL_COLUMNS.mac_requests, row, {
    refs: { requested_by: "users" },
  }).run();
}
