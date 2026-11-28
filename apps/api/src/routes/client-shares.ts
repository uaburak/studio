import { createRoute, z } from "@hono/zod-openapi";
import {
  ApiErrorBody,
  ClientFeedbackCreate,
  ClientFeedbackInboxQuery,
  ClientFeedbackList,
  ClientFeedbackPage,
  ClientShareCreate,
  ClientShareStatus,
  ClientVerbalApproval,
  EntityId,
} from "@studio/contract";
import { and, asc, desc, eq, lt, type SQL } from "drizzle-orm";
import { createDb } from "../db/client.ts";
import { clientFeedback, clientShares } from "../db/schema.ts";
import { pushScope } from "../lib/admin-scope.ts";
import { auditActor, auditStatement } from "../lib/audit.ts";
import { announceChange, clientShareChange } from "../lib/changes.ts";
import { shareVersion, toClientFeedback, toShareStatus } from "../lib/client-portal.ts";
import { badRequest, conflict, notFound } from "../lib/errors.ts";
import { newId } from "../lib/ids.ts";
import { createRouter, errors, json, jsonBody } from "../lib/router.ts";
import { requireOwnerOrAdmin } from "../middleware/access.ts";
import { assertNotTrashed, loadContent } from "./contents.ts";

/*
 * The owner's side of the customer surface (Aşama 5): send a post to the brand's customers (the
 * current version, for approval or for information), see their decision, withdraw it, record a
 * verbal approval, and read / answer their notes. The owner (the Mac, a paired phone, an `owner`
 * session) or an Admin on its own brands (lib/admin-scope.ts: another brand's post is 404); never
 * the worker or a client session. A customer's approval is never required to schedule or publish
 * (customers approve verbally too): these routes only record it.
 */

const tags = ["Client"];
const forbidden = json(ApiErrorBody, "Not the owner (`forbidden`).");
const Params = z.object({ id: EntityId });

export const clientShareRoutes = createRouter();
for (const path of [
  "/api/contents/:id/client-share",
  "/api/contents/:id/client-share/verbal-approval",
  "/api/contents/:id/client-feedback",
  "/api/client-feedback",
]) {
  clientShareRoutes.use(path, requireOwnerOrAdmin);
}

/** The display name of an agency note: the owner account's name, else "Ajans" (no device names). */
function agencyName(actor: { kind: string; label: string | null }): string {
  return actor.kind === "user" && actor.label ? actor.label : "Ajans";
}

clientShareRoutes.openapi(
  createRoute({
    method: "post",
    path: "/api/contents/{id}/client-share",
    tags,
    summary: "Send the post's current version to the brand's customers (owner)",
    description:
      "`mode: approval` (default) asks for their decision; `info` only shows it. Sending again " +
      "replaces the version they see and resets the decision to `pending`. `title` is the title " +
      "they see (the internal title never goes out). 409 without a version or in the trash.",
    request: { params: Params, body: jsonBody(ClientShareCreate) },
    responses: {
      200: json(ClientShareStatus, "Sent."),
      400: errors[400],
      403: forbidden,
      404: errors[404],
      409: errors[409],
    },
  }),
  async (c) => {
    const { id } = c.req.valid("param");
    const input = c.req.valid("json");
    const db = createDb(c.env.DB);
    const { row, current } = await loadContent(db, id);
    assertNotTrashed(row);
    if (!current?.id) throw conflict("Postun henüz bir sürümü yok; önce üretin.");
    const now = new Date();
    const actor = await auditActor(db, c.get("principal"));
    const values = {
      brandId: row.brandId,
      versionId: current.id,
      contentHash: current.contentHash,
      mode: input.mode,
      state: "pending" as const,
      title: input.title ?? null,
      message: input.message ?? null,
      sharedAt: now,
      sharedBy: actor.label,
      decidedAt: null,
      decidedBy: null,
      decisionSource: null,
      decisionNote: null,
      decidedByLabel: null,
      hidden: false,
      updatedAt: now,
    };
    await db.batch([
      db
        .insert(clientShares)
        .values({ contentId: row.id, ...values })
        .onConflictDoUpdate({ target: clientShares.contentId, set: values }),
      auditStatement(
        db,
        actor,
        {
          action: "client.share",
          entityType: "content",
          entityId: row.id,
          brandId: row.brandId,
          detail: { versionId: current.id, mode: input.mode },
        },
        { at: now },
      ),
    ]);
    await announceChange(c.env, clientShareChange(row.brandId));
    const share = await db.query.clientShares.findFirst({
      where: eq(clientShares.contentId, row.id),
    });
    if (!share) throw notFound("client share", row.id);
    return c.json(ClientShareStatus.parse(await toShareStatus(db, share, current.id)), 200);
  },
);

clientShareRoutes.openapi(
  createRoute({
    method: "post",
    path: "/api/contents/{id}/client-share/verbal-approval",
    tags,
    summary: "Record the customer's verbal approval of the post's current version (owner / Admin)",
    description:
      "The customer approved by phone or in person: the share's decision becomes `approved` with " +
      '`decisionSource: agency` ("Müşteri onayladı (sözlü)"), a note goes into the thread as ' +
      "the agency's, audit `client.verbal_approval`. On a post never sent nothing is shown to the " +
      "customers (`visible: false`) until the post is settled. Not needed to schedule or publish. " +
      "409 without a version, in the trash, or when the customer already approved this version.",
    request: { params: Params, body: jsonBody(ClientVerbalApproval) },
    responses: {
      200: json(ClientShareStatus, "Recorded."),
      400: errors[400],
      403: forbidden,
      404: errors[404],
      409: errors[409],
    },
  }),
  async (c) => {
    const { id } = c.req.valid("param");
    const input = c.req.valid("json");
    const db = createDb(c.env.DB);
    const { row, current } = await loadContent(db, id);
    assertNotTrashed(row);
    if (!current?.id) throw conflict("Postun henüz bir sürümü yok; önce üretin.");
    const existing = await db.query.clientShares.findFirst({
      where: eq(clientShares.contentId, row.id),
    });
    if (
      existing?.state === "approved" &&
      existing.decisionSource !== "agency" &&
      existing.versionId === current.id
    ) {
      throw conflict("Müşteri bu sürümü zaten onayladı.");
    }
    const principal = c.get("principal");
    const actor = await auditActor(db, principal);
    const now = new Date();
    const note = input.note ? input.note : null;
    const decision = {
      versionId: current.id,
      contentHash: current.contentHash,
      mode: "approval" as const,
      state: "approved" as const,
      decidedAt: now,
      decidedBy: principal?.kind === "user" ? principal.userId : null,
      decisionSource: "agency" as const,
      decisionNote: note,
      decidedByLabel: agencyName(actor),
      updatedAt: now,
    };
    await db.batch([
      existing
        ? db.update(clientShares).set(decision).where(eq(clientShares.contentId, row.id))
        : // Never sent: kept for the agency's label only; the customers do not see it.
          db.insert(clientShares).values({
            contentId: row.id,
            brandId: row.brandId,
            title: null,
            message: null,
            sharedAt: now,
            sharedBy: actor.label,
            hidden: true,
            ...decision,
          }),
      db.insert(clientFeedback).values({
        id: newId(),
        contentId: row.id,
        brandId: row.brandId,
        versionId: current.id,
        userId: principal?.kind === "user" ? principal.userId : null,
        authorKind: "agency",
        authorName: agencyName(actor),
        kind: "approved",
        body: note ?? "",
        slideIndex: null,
        x: null,
        y: null,
        createdAt: now,
      }),
      auditStatement(
        db,
        actor,
        {
          action: "client.verbal_approval",
          entityType: "content",
          entityId: row.id,
          brandId: row.brandId,
          detail: { versionId: current.id, sent: !!existing && !existing.hidden },
        },
        { at: now },
      ),
    ]);
    await announceChange(c.env, clientShareChange(row.brandId));
    const share = await db.query.clientShares.findFirst({
      where: eq(clientShares.contentId, row.id),
    });
    if (!share) throw notFound("client share", row.id);
    return c.json(ClientShareStatus.parse(await toShareStatus(db, share, current.id)), 200);
  },
);

clientShareRoutes.openapi(
  createRoute({
    method: "get",
    path: "/api/contents/{id}/client-share",
    tags,
    summary: "What the customers were sent and what they decided (owner)",
    description: "`stale`: the post has a newer version than the one sent. 404: not sent.",
    request: { params: Params },
    responses: { 200: json(ClientShareStatus, "The share."), 403: forbidden, 404: errors[404] },
  }),
  async (c) => {
    const { id } = c.req.valid("param");
    const db = createDb(c.env.DB);
    const { row } = await loadContent(db, id);
    const share = await db.query.clientShares.findFirst({
      where: eq(clientShares.contentId, row.id),
    });
    if (!share) throw notFound("client share", id);
    return c.json(
      ClientShareStatus.parse(await toShareStatus(db, share, row.currentVersionId)),
      200,
    );
  },
);

clientShareRoutes.openapi(
  createRoute({
    method: "delete",
    path: "/api/contents/{id}/client-share",
    tags,
    summary: "Stop showing the post to the customers (owner)",
    description: "Their notes stay (owner inbox). Not sent: 204 as well.",
    request: { params: Params },
    responses: { 204: { description: "Withdrawn." }, 403: forbidden, 404: errors[404] },
  }),
  async (c) => {
    const { id } = c.req.valid("param");
    const db = createDb(c.env.DB);
    const { row } = await loadContent(db, id);
    const actor = await auditActor(db, c.get("principal"));
    await db.batch([
      db.delete(clientShares).where(eq(clientShares.contentId, row.id)),
      auditStatement(
        db,
        actor,
        {
          action: "client.unshare",
          entityType: "content",
          entityId: row.id,
          brandId: row.brandId,
        },
        { whenChanged: true },
      ),
    ]);
    await announceChange(c.env, clientShareChange(row.brandId));
    return c.body(null, 204);
  },
);

clientShareRoutes.openapi(
  createRoute({
    method: "post",
    path: "/api/contents/{id}/client-feedback",
    tags,
    summary: "Answer the customers on a post they were sent (owner)",
    request: { params: Params, body: jsonBody(ClientFeedbackCreate) },
    responses: {
      201: json(ClientFeedbackList, "The thread."),
      400: errors[400],
      403: forbidden,
      404: errors[404],
      409: errors[409],
    },
  }),
  async (c) => {
    const { id } = c.req.valid("param");
    const input = c.req.valid("json");
    const db = createDb(c.env.DB);
    const { row } = await loadContent(db, id);
    const share = await db.query.clientShares.findFirst({
      where: eq(clientShares.contentId, row.id),
    });
    if (!share) throw conflict("Post müşteriye gönderilmedi; önce gönderin.");
    const { slideCount } = await shareVersion(db, share.versionId);
    if (input.slideIndex !== undefined && input.slideIndex >= slideCount) {
      throw badRequest("Bu postta o numarada bir slayt yok.", [
        { path: "slideIndex", message: `0–${slideCount - 1}` },
      ]);
    }
    const principal = c.get("principal");
    const actor = await auditActor(db, principal);
    const now = new Date();
    const feedbackId = newId();
    await db.batch([
      db.insert(clientFeedback).values({
        id: feedbackId,
        contentId: row.id,
        brandId: row.brandId,
        versionId: share.versionId,
        userId: principal?.kind === "user" ? principal.userId : null,
        authorKind: "agency",
        authorName: agencyName(actor),
        kind: "comment",
        body: input.body,
        slideIndex: input.slideIndex ?? null,
        x: input.x ?? null,
        y: input.y ?? null,
        createdAt: now,
      }),
      auditStatement(
        db,
        actor,
        {
          action: "client.reply",
          entityType: "content",
          entityId: row.id,
          brandId: row.brandId,
          detail: { feedbackId },
        },
        { at: now },
      ),
    ]);
    await announceChange(c.env, clientShareChange(row.brandId));
    const rows = await db
      .select()
      .from(clientFeedback)
      .where(eq(clientFeedback.contentId, row.id))
      .orderBy(asc(clientFeedback.createdAt), asc(clientFeedback.id))
      .limit(500);
    const viewer = principal?.kind === "user" ? principal.userId : null;
    return c.json(
      ClientFeedbackList.parse({ items: await toClientFeedback(db, rows, viewer) }),
      201,
    );
  },
);

clientShareRoutes.openapi(
  createRoute({
    method: "get",
    path: "/api/client-feedback",
    tags,
    summary:
      "Customer notes, decisions and agency replies across posts (owner inbox, newest first)",
    request: { query: ClientFeedbackInboxQuery },
    responses: { 200: json(ClientFeedbackPage, "A page."), 400: errors[400], 403: forbidden },
  }),
  async (c) => {
    const q = c.req.valid("query");
    const db = createDb(c.env.DB);
    const where: SQL[] = [];
    if (q.brandId) where.push(eq(clientFeedback.brandId, q.brandId));
    // An Admin: its brands' notes only, in the SQL (lib/admin-scope.ts).
    pushScope(c, where, clientFeedback.brandId);
    if (q.contentId) where.push(eq(clientFeedback.contentId, q.contentId));
    if (q.cursor) where.push(lt(clientFeedback.id, q.cursor));
    const rows = await db
      .select()
      .from(clientFeedback)
      .where(and(...where))
      .orderBy(desc(clientFeedback.id))
      .limit(q.limit + 1);
    const hasMore = rows.length > q.limit;
    const page = hasMore ? rows.slice(0, q.limit) : rows;
    const principal = c.get("principal");
    return c.json(
      ClientFeedbackPage.parse({
        items: await toClientFeedback(
          db,
          page,
          principal?.kind === "user" ? principal.userId : null,
        ),
        nextCursor: hasMore ? (page.at(-1)?.id ?? null) : null,
      }),
      200,
    );
  },
);
