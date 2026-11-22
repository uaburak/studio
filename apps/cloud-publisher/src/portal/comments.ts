/**
 * Customer comments and revision requests (docs/MUSTERI-PANELI-PLANI.md §6, Faz 4).
 *
 * Panel (session cookie, inside portalApi):
 *   GET    /brands/:brandId/posts/:postId/comments            thread (top-level + one level of replies)
 *   POST   /brands/:brandId/posts/:postId/comments            { body, kind?, parentId? }
 *   DELETE /brands/:brandId/posts/:postId/comments/:commentId author only, within 10 minutes
 *   GET    /admin/comments?status=                            inbox of top-level comments
 *   POST   /admin/comments/:commentId/status                  { status }
 *
 * Mac (PUBLISHER_TOKEN, under /v1/portal):
 *   GET    /comments?after=&limit=      changes, oldest first (cursor = updated_at:id)
 *   POST   /comments/ack                { ids }  → pulled_at
 *   POST   /comments                    reply written on the Mac (idempotent by id)
 *   PUT    /comments/:commentId/status  "Görüldü" / "Çözüldü" from the Mac
 *
 * Every panel route sits behind requireBrandAccess and checks that the post belongs to the
 * brand, so another brand's thread is `404`. Comment text is stored as written and only ever
 * rendered with textContent.
 */

import {
  CLOUD_PUBLISHER_ERROR_STATUS,
  type CloudPublisherErrorCode,
  PORTAL_COMMENT_DELETE_WINDOW_MS,
  PORTAL_COMMENT_MAX,
  type PortalComment,
  PortalCommentAck,
  type PortalCommentPage,
  PortalCommentReplySync,
  PortalCommentStatus,
  PortalCommentStatusSync,
} from "@studio/contract";
import { Hono } from "hono";
import { z } from "zod";
import { CONTACT } from "./contact.ts";
import { requireBrandAccess } from "./guard.ts";
import { json, type PortalContext, type PortalEnv, portalError, readBody } from "./http.ts";
import { hit, type RateRule } from "./rate-limit.ts";

const ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const COMMENT_RULE: RateRule = { name: "comment:user", limit: 20, windowMs: 10 * 60_000 };

export interface CommentRow {
  id: string;
  brand_id: string;
  post_id: string;
  parent_id: string | null;
  author_kind: "customer" | "admin" | "studio";
  author_user_id: string | null;
  author_name: string;
  body: string;
  kind: "comment" | "revision";
  status: "open" | "seen" | "resolved";
  created_at: number;
  updated_at: number;
  deleted_at: number | null;
}

export const toPortalComment = (r: CommentRow): PortalComment => ({
  id: r.id,
  brandId: r.brand_id,
  postId: r.post_id,
  parentId: r.parent_id,
  authorKind: r.author_kind,
  authorName: r.author_name,
  body: r.deleted_at ? "" : r.body,
  kind: r.kind,
  status: r.status,
  deleted: r.deleted_at !== null,
  createdAt: new Date(r.created_at).toISOString(),
  updatedAt: new Date(r.updated_at).toISOString(),
});

// --- panel ---------------------------------------------------------------------------------

export const portalComments = new Hono<PortalEnv>();

const NewComment = z
  .object({
    body: z
      .string()
      .trim()
      .min(1, "Yorum boş olamaz.")
      .max(PORTAL_COMMENT_MAX, `Yorum en çok ${PORTAL_COMMENT_MAX} karakter olabilir.`),
    kind: z.enum(["comment", "revision"]).default("comment"),
    parentId: z.string().regex(ID_RE).nullable().default(null),
  })
  .strict();

portalComments.use("/brands/:brandId/posts/:postId/comments", requireBrandAccess("brandId"));
portalComments.use("/brands/:brandId/posts/:postId/comments/*", requireBrandAccess("brandId"));

async function postExists(c: PortalContext) {
  const postId = c.req.param("postId") ?? "";
  if (!ID_RE.test(postId)) return null;
  return c.env.PORTAL_DB.prepare("SELECT id FROM portal_posts WHERE id = ? AND brand_id = ?")
    .bind(postId, c.req.param("brandId"))
    .first<{ id: string }>();
}

function present(c: PortalContext, r: CommentRow, now: number) {
  const user = c.get("user");
  const mine = r.author_kind === "customer" && r.author_user_id === user.id;
  return {
    id: r.id,
    author: { name: r.author_name, team: r.author_kind !== "customer" },
    body: r.deleted_at ? "" : r.body,
    kind: r.kind,
    status: r.status,
    deleted: r.deleted_at !== null,
    createdAt: new Date(r.created_at).toISOString(),
    canDelete: mine && !r.deleted_at && now - r.created_at < PORTAL_COMMENT_DELETE_WINDOW_MS,
  };
}

portalComments.get("/brands/:brandId/posts/:postId/comments", async (c) => {
  if (!(await postExists(c))) return portalError("not_found", "Bulunamadı.");
  const rows = await c.env.PORTAL_DB.prepare(
    `SELECT * FROM portal_comments WHERE brand_id = ? AND post_id = ? ORDER BY created_at, id`,
  )
    .bind(c.req.param("brandId"), c.req.param("postId"))
    .all<CommentRow>();
  const now = Date.now();
  const replies = new Map<string, ReturnType<typeof present>[]>();
  for (const r of rows.results) {
    if (!r.parent_id || r.deleted_at) continue;
    const list = replies.get(r.parent_id) ?? [];
    list.push(present(c, r, now));
    replies.set(r.parent_id, list);
  }
  const comments = rows.results
    .filter((r) => !r.parent_id)
    .filter((r) => !r.deleted_at || (replies.get(r.id)?.length ?? 0) > 0)
    .map((r) => ({ ...present(c, r, now), replies: replies.get(r.id) ?? [] }));
  return json({ comments });
});

portalComments.post("/brands/:brandId/posts/:postId/comments", async (c) => {
  const user = c.get("user");
  if (!(await hit(c.env.PORTAL_DB, COMMENT_RULE, user.id))) {
    return portalError("rate_limited", "Çok fazla yorum yazdınız. Biraz sonra tekrar deneyin.");
  }
  if (!(await postExists(c))) return portalError("not_found", "Bulunamadı.");
  const body = await readBody(c, NewComment);
  if (!body.ok) return body.response;
  const db = c.env.PORTAL_DB;
  const brandId = c.req.param("brandId") as string;
  const postId = c.req.param("postId") as string;
  const { parentId } = body.data;
  let kind = body.data.kind;
  if (parentId) {
    const parent = await db
      .prepare(
        "SELECT id, parent_id FROM portal_comments WHERE id = ? AND brand_id = ? AND post_id = ?",
      )
      .bind(parentId, brandId, postId)
      .first<{ id: string; parent_id: string | null }>();
    if (!parent) return portalError("not_found", "Yanıtlanan yorum bulunamadı.");
    if (parent.parent_id) return portalError("validation_error", "Yanıtlar tek seviyedir.");
    kind = "comment"; // a revision request is always a top-level comment
  }
  const team = user.role === "admin";
  if (team && !parentId) kind = "comment";
  const now = Date.now();
  const id = crypto.randomUUID();
  const statements = [
    db
      .prepare(
        `INSERT INTO portal_comments (id, brand_id, post_id, parent_id, author_kind, author_user_id,
           author_name, body, kind, status, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'open', ?, ?)`,
      )
      .bind(
        id,
        brandId,
        postId,
        parentId,
        team ? "admin" : "customer",
        user.id,
        user.name,
        body.data.body,
        kind,
        now,
        now,
      ),
  ];
  if (parentId) {
    // A customer's reply reopens the thread; a team reply marks an open one as seen.
    statements.push(
      team
        ? db
            .prepare(
              "UPDATE portal_comments SET status = 'seen', updated_at = ? WHERE id = ? AND status = 'open'",
            )
            .bind(now, parentId)
        : db
            .prepare("UPDATE portal_comments SET status = 'open', updated_at = ? WHERE id = ?")
            .bind(now, parentId),
    );
  }
  await db.batch(statements);
  console.log(JSON.stringify({ event: "portal_comment", brandId, postId, kind, team }));
  const row = await db
    .prepare("SELECT * FROM portal_comments WHERE id = ?")
    .bind(id)
    .first<CommentRow>();
  return json({ comment: row ? present(c, row, now) : null }, 201);
});

portalComments.delete("/brands/:brandId/posts/:postId/comments/:commentId", async (c) => {
  const user = c.get("user");
  const commentId = c.req.param("commentId");
  if (!ID_RE.test(commentId) || !(await postExists(c))) {
    return portalError("not_found", "Bulunamadı.");
  }
  const db = c.env.PORTAL_DB;
  const row = await db
    .prepare("SELECT * FROM portal_comments WHERE id = ? AND brand_id = ? AND post_id = ?")
    .bind(commentId, c.req.param("brandId"), c.req.param("postId"))
    .first<CommentRow>();
  // Only the author (a customer) deletes; anyone else gets the same 404 as a missing comment.
  if (row?.author_kind !== "customer" || row.author_user_id !== user.id || row.deleted_at) {
    return portalError("not_found", "Bulunamadı.");
  }
  const now = Date.now();
  if (now - row.created_at >= PORTAL_COMMENT_DELETE_WINDOW_MS) {
    return portalError(
      "conflict",
      "Yorumlar yalnızca yazıldıktan sonraki 10 dakika içinde silinebilir.",
    );
  }
  await db
    .prepare("UPDATE portal_comments SET body = '', deleted_at = ?, updated_at = ? WHERE id = ?")
    .bind(now, now, row.id)
    .run();
  return json({ ok: true });
});

// --- admin inbox ---------------------------------------------------------------------------

const InboxQuery = z.object({
  status: z.enum(["open", "seen", "resolved", "all"]).default("open"),
});

portalComments.get("/admin/comments", async (c) => {
  const parsed = InboxQuery.safeParse(c.req.query());
  if (!parsed.success) return portalError("validation_error", "Geçersiz istek.");
  const { status } = parsed.data;
  const rows = await c.env.PORTAL_DB.prepare(
    `SELECT c.*, b.name AS brand_name, p.title AS post_title,
            (SELECT COUNT(*) FROM portal_comments r WHERE r.parent_id = c.id AND r.deleted_at IS NULL) AS reply_count,
            (SELECT MAX(r.created_at) FROM portal_comments r WHERE r.parent_id = c.id) AS last_reply_at
     FROM portal_comments c
     JOIN portal_brands b ON b.id = c.brand_id
     LEFT JOIN portal_posts p ON p.id = c.post_id AND p.brand_id = c.brand_id
     WHERE c.parent_id IS NULL AND c.deleted_at IS NULL ${status === "all" ? "" : "AND c.status = ?"}
     ORDER BY COALESCE(last_reply_at, c.created_at) DESC LIMIT 200`,
  )
    .bind(...(status === "all" ? [] : [status]))
    .all<CommentRow & { brand_name: string; post_title: string | null; reply_count: number }>();
  return json({
    comments: rows.results.map((r) => ({
      id: r.id,
      brand: { id: r.brand_id, name: r.brand_name },
      post: { id: r.post_id, title: r.post_title },
      author: { name: r.author_name, team: r.author_kind !== "customer" },
      body: r.body,
      kind: r.kind,
      status: r.status,
      replyCount: r.reply_count,
      createdAt: new Date(r.created_at).toISOString(),
    })),
  });
});

portalComments.post("/admin/comments/:commentId/status", async (c) => {
  const body = await readBody(c, z.object({ status: PortalCommentStatus }).strict());
  if (!body.ok) return body.response;
  const result = await c.env.PORTAL_DB.prepare(
    "UPDATE portal_comments SET status = ?, updated_at = ? WHERE id = ? AND parent_id IS NULL",
  )
    .bind(body.data.status, Date.now(), c.req.param("commentId"))
    .run();
  if (!result.meta.changes) return portalError("not_found", "Bulunamadı.");
  return json({ ok: true });
});

// --- Mac (/v1/portal) ----------------------------------------------------------------------

export const portalCommentsMirror = new Hono<{ Bindings: Env }>();

function fail(code: CloudPublisherErrorCode, message: string) {
  return Response.json(
    { error: { code, message } },
    { status: CLOUD_PUBLISHER_ERROR_STATUS[code] },
  );
}

async function parseJson<S extends z.ZodType>(req: Request, schema: S) {
  try {
    const parsed = schema.safeParse(await req.json());
    return parsed.success ? (parsed.data as z.infer<S>) : null;
  } catch {
    return null;
  }
}

const CURSOR_RE = /^(\d{1,15}):([A-Za-z0-9][A-Za-z0-9._:-]{0,127})$/;

portalCommentsMirror.get("/comments", async (c) => {
  const after = c.req.query("after") ?? "";
  const limit = Math.min(Math.max(Number(c.req.query("limit") ?? 100) || 100, 1), 200);
  const m = after ? CURSOR_RE.exec(after) : null;
  if (after && !m) return fail("validation_error", "invalid cursor");
  const since = m ? Number(m[1]) : -1;
  const sinceId = m ? (m[2] as string) : "";
  const rows = await c.env.PORTAL_DB.prepare(
    `SELECT * FROM portal_comments
     WHERE updated_at > ?1 OR (updated_at = ?1 AND id > ?2)
     ORDER BY updated_at, id LIMIT ?3`,
  )
    .bind(since, sinceId, limit + 1)
    .all<CommentRow>();
  const page = rows.results.slice(0, limit);
  const last = page.at(-1);
  const body: PortalCommentPage = {
    items: page.map(toPortalComment),
    nextCursor: rows.results.length > limit && last ? `${last.updated_at}:${last.id}` : null,
  };
  // Even on the last page, hand back where to continue from next time.
  return Response.json({ ...body, cursor: last ? `${last.updated_at}:${last.id}` : after || null });
});

portalCommentsMirror.post("/comments/ack", async (c) => {
  const input = await parseJson(c.req.raw, PortalCommentAck);
  if (!input) return fail("validation_error", "invalid body");
  const now = Date.now();
  const db = c.env.PORTAL_DB;
  for (let i = 0; i < input.ids.length; i += 50) {
    const ids = input.ids.slice(i, i + 50);
    await db
      .prepare(
        `UPDATE portal_comments SET pulled_at = ? WHERE id IN (${ids.map(() => "?").join(", ")})`,
      )
      .bind(now, ...ids)
      .run();
  }
  return new Response(null, { status: 204 });
});

portalCommentsMirror.post("/comments", async (c) => {
  const input = await parseJson(c.req.raw, PortalCommentReplySync);
  if (!input) return fail("validation_error", "invalid body");
  const db = c.env.PORTAL_DB;
  const existing = await db
    .prepare("SELECT parent_id FROM portal_comments WHERE id = ?")
    .bind(input.id)
    .first<{ parent_id: string | null }>();
  if (existing) {
    return existing.parent_id === input.parentId
      ? Response.json({ ok: true, created: false })
      : fail("conflict", "comment id already used");
  }
  const parent = await db
    .prepare("SELECT * FROM portal_comments WHERE id = ?")
    .bind(input.parentId)
    .first<CommentRow>();
  if (!parent) return fail("not_found", "parent comment not found");
  if (parent.parent_id) return fail("validation_error", "replies are one level deep");
  const now = Date.now();
  await db.batch([
    db
      .prepare(
        `INSERT INTO portal_comments (id, brand_id, post_id, parent_id, author_kind, author_name, body,
           kind, status, created_at, updated_at)
         VALUES (?, ?, ?, ?, 'studio', ?, ?, 'comment', 'open', ?, ?)`,
      )
      .bind(
        input.id,
        parent.brand_id,
        parent.post_id,
        parent.id,
        CONTACT.name,
        input.body,
        now,
        now,
      ),
    db
      .prepare(
        "UPDATE portal_comments SET status = 'seen', updated_at = ? WHERE id = ? AND status = 'open'",
      )
      .bind(now, parent.id),
  ]);
  return Response.json({ ok: true, created: true }, { status: 201 });
});

portalCommentsMirror.put("/comments/:commentId/status", async (c) => {
  const input = await parseJson(c.req.raw, PortalCommentStatusSync);
  if (!input) return fail("validation_error", "invalid body");
  const result = await c.env.PORTAL_DB.prepare(
    "UPDATE portal_comments SET status = ?, updated_at = ? WHERE id = ? AND parent_id IS NULL",
  )
    .bind(input.status, Date.now(), c.req.param("commentId"))
    .run();
  if (!result.meta.changes) return fail("not_found", "comment not found");
  return new Response(null, { status: 204 });
});

/** Cron: once nobody sees a brand any more, drop its comments the Mac already pulled. */
export async function collectPortalComments(env: Pick<Env, "PORTAL_DB">) {
  await env.PORTAL_DB.prepare(
    `DELETE FROM portal_comments
     WHERE pulled_at IS NOT NULL AND pulled_at >= updated_at
       AND NOT EXISTS (SELECT 1 FROM portal_customers c WHERE c.brand_id = portal_comments.brand_id)`,
  ).run();
}
