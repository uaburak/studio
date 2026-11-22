/**
 * Customer notes (Faz 4): what the worker pulled from the cloud panel, read and answered here.
 * The cloud is the source of truth for text and status; a status set here wins until the worker
 * has delivered it (`statusPending`), and a reply written here waits as `replyPending`.
 */

import type {
  CustomerFeedbackNote,
  CustomerFeedbackSummary,
  CustomerFeedbackThread,
  PortalComment,
  WorkerCustomerFeedbackOutbox,
  WorkerCustomerFeedbackOutboxAck,
} from "@studio/contract";
import { and, asc, eq, inArray, isNotNull, isNull, sql } from "drizzle-orm";
import type { Db } from "../db/client.ts";
import { brands, contents, customerFeedback } from "../db/schema.ts";
import { badRequest, notFound } from "./errors.ts";

type Row = typeof customerFeedback.$inferSelect;

const toNote = (r: Row): CustomerFeedbackNote => ({
  id: r.id,
  brandId: r.brandId,
  contentId: r.contentId,
  parentId: r.parentId,
  authorKind: r.authorKind,
  authorName: r.authorName,
  body: r.deleted ? "" : r.body,
  kind: r.kind,
  status: r.statusPending ?? r.status,
  deleted: r.deleted,
  pending: r.replyPending || r.statusPending !== null,
  createdAt: r.createdAt.toISOString(),
  updatedAt: r.updatedAt.toISOString(),
});

function threads(rows: Row[]): CustomerFeedbackThread[] {
  const replies = new Map<string, CustomerFeedbackNote[]>();
  for (const r of rows) {
    if (!r.parentId) continue;
    const list = replies.get(r.parentId) ?? [];
    list.push(toNote(r));
    replies.set(r.parentId, list);
  }
  return rows
    .filter((r) => !r.parentId)
    .map((r) => ({ ...toNote(r), replies: replies.get(r.id) ?? [] }));
}

export async function listForContent(db: Db, contentId: string) {
  const content = await db.query.contents.findFirst({ where: eq(contents.id, contentId) });
  if (!content) throw notFound("content", contentId);
  const rows = await db
    .select()
    .from(customerFeedback)
    .where(eq(customerFeedback.contentId, contentId))
    .orderBy(asc(customerFeedback.createdAt), asc(customerFeedback.id));
  return { items: threads(rows) };
}

export async function threadOf(db: Db, id: string): Promise<CustomerFeedbackThread> {
  const top = await db.query.customerFeedback.findFirst({ where: eq(customerFeedback.id, id) });
  if (!top) throw notFound("customer note", id);
  const root = top.parentId
    ? await db.query.customerFeedback.findFirst({ where: eq(customerFeedback.id, top.parentId) })
    : top;
  if (!root) throw notFound("customer note", id);
  const rows = await db
    .select()
    .from(customerFeedback)
    .where(sql`${customerFeedback.id} = ${root.id} OR ${customerFeedback.parentId} = ${root.id}`)
    .orderBy(asc(customerFeedback.createdAt), asc(customerFeedback.id));
  const [thread] = threads(rows);
  if (!thread) throw notFound("customer note", id);
  return thread;
}

export async function summary(db: Db, brandId?: string): Promise<CustomerFeedbackSummary> {
  const status = sql`COALESCE(${customerFeedback.statusPending}, ${customerFeedback.status})`;
  const rows = await db
    .select({
      contentId: customerFeedback.contentId,
      brandId: customerFeedback.brandId,
      open: sql<number>`COUNT(*)`,
      revisions: sql<number>`SUM(CASE WHEN ${customerFeedback.kind} = 'revision' THEN 1 ELSE 0 END)`,
    })
    .from(customerFeedback)
    .where(
      and(
        isNull(customerFeedback.parentId),
        eq(customerFeedback.deleted, false),
        isNotNull(customerFeedback.contentId),
        sql`${status} = 'open'`,
        brandId ? eq(customerFeedback.brandId, brandId) : undefined,
      ),
    )
    .groupBy(customerFeedback.contentId, customerFeedback.brandId);
  const items = rows
    .filter((r): r is typeof r & { contentId: string } => r.contentId !== null)
    .map((r) => ({
      contentId: r.contentId,
      brandId: r.brandId,
      open: Number(r.open),
      revisions: Number(r.revisions ?? 0),
    }));
  return {
    items,
    open: items.reduce((n, i) => n + i.open, 0),
    revisions: items.reduce((n, i) => n + i.revisions, 0),
  };
}

/** Owner replies here; the worker sends it. The thread is marked seen. */
export async function queueReply(db: Db, id: string, body: string, now: Date) {
  const thread = await threadOf(db, id);
  if (thread.deleted) throw badRequest("the note was deleted by the customer");
  await db.insert(customerFeedback).values({
    id: crypto.randomUUID(),
    brandId: thread.brandId,
    contentId: thread.contentId,
    parentId: thread.id,
    authorKind: "studio",
    authorName: "Studio",
    body,
    kind: "comment",
    status: "open",
    replyPending: true,
    createdAt: now,
    updatedAt: now,
    receivedAt: now,
  });
  if (thread.status === "open") await setStatus(db, thread.id, "seen");
  return threadOf(db, thread.id);
}

export async function setStatus(db: Db, id: string, status: Row["status"]) {
  const row = await db.query.customerFeedback.findFirst({ where: eq(customerFeedback.id, id) });
  if (!row) throw notFound("customer note", id);
  if (row.parentId) throw badRequest("only a top-level note has a status");
  await db
    .update(customerFeedback)
    .set({ statusPending: status === row.status ? null : status })
    .where(eq(customerFeedback.id, id));
  return threadOf(db, id);
}

/**
 * Stores pulled comments. Notes of brands or posts this Mac does not have are skipped (the
 * cloud only mirrors this Mac's own brands, so this is a safety net). Returns how many were
 * new customer notes (for the desktop notification).
 */
export async function applyReport(db: Db, items: readonly PortalComment[], now: Date) {
  if (items.length === 0) return { stored: 0, created: 0 };
  const brandIds = [...new Set(items.map((i) => i.brandId))];
  const known = new Set(
    (await db.select({ id: brands.id }).from(brands).where(inArray(brands.id, brandIds))).map(
      (b) => b.id,
    ),
  );
  const postIds = [...new Set(items.map((i) => i.postId))];
  const knownPosts = new Set(
    (await db.select({ id: contents.id }).from(contents).where(inArray(contents.id, postIds))).map(
      (c) => c.id,
    ),
  );
  const existing = new Map(
    (
      await db
        .select()
        .from(customerFeedback)
        .where(
          inArray(
            customerFeedback.id,
            items.map((i) => i.id),
          ),
        )
    ).map((r) => [r.id, r]),
  );
  let stored = 0;
  let created = 0;
  for (const item of items) {
    if (!known.has(item.brandId)) continue;
    const before = existing.get(item.id);
    const values = {
      brandId: item.brandId,
      contentId: knownPosts.has(item.postId) ? item.postId : null,
      parentId: item.parentId,
      authorKind: item.authorKind,
      authorName: item.authorName,
      body: item.deleted ? "" : item.body,
      kind: item.kind,
      status: item.status,
      deleted: item.deleted,
      createdAt: new Date(item.createdAt),
      updatedAt: new Date(item.updatedAt),
    };
    if (before) {
      // Our own reply came back: it is delivered.
      await db
        .update(customerFeedback)
        .set({
          ...values,
          replyPending: false,
          // A status set here that the cloud now shows is delivered too.
          statusPending: before.statusPending === item.status ? null : before.statusPending,
        })
        .where(eq(customerFeedback.id, item.id));
    } else {
      await db.insert(customerFeedback).values({ id: item.id, ...values, receivedAt: now });
      if (item.authorKind === "customer" && !item.deleted) created++;
    }
    stored++;
  }
  return { stored, created };
}

export async function outbox(db: Db): Promise<WorkerCustomerFeedbackOutbox> {
  const [replies, statuses] = await Promise.all([
    db
      .select({
        id: customerFeedback.id,
        parentId: customerFeedback.parentId,
        body: customerFeedback.body,
      })
      .from(customerFeedback)
      .where(eq(customerFeedback.replyPending, true))
      .orderBy(asc(customerFeedback.createdAt))
      .limit(200),
    db
      .select({ id: customerFeedback.id, status: customerFeedback.statusPending })
      .from(customerFeedback)
      .where(isNotNull(customerFeedback.statusPending))
      .limit(200),
  ]);
  return {
    replies: replies.flatMap((r) =>
      r.parentId ? [{ id: r.id, parentId: r.parentId, body: r.body }] : [],
    ),
    statuses: statuses.flatMap((s) => (s.status ? [{ id: s.id, status: s.status }] : [])),
  };
}

export async function ackOutbox(db: Db, input: WorkerCustomerFeedbackOutboxAck) {
  const replyIds = input.replyIds ?? [];
  if (replyIds.length) {
    await db
      .update(customerFeedback)
      .set({ replyPending: false })
      .where(inArray(customerFeedback.id, replyIds));
  }
  for (const s of input.statuses ?? []) {
    // Only clear when the delivered status is still the one waiting (a newer one stays queued).
    await db
      .update(customerFeedback)
      .set({ status: s.status, statusPending: null })
      .where(and(eq(customerFeedback.id, s.id), eq(customerFeedback.statusPending, s.status)));
  }
}
