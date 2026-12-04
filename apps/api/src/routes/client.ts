import { createRoute, z } from "@hono/zod-openapi";
import {
  ApiErrorBody,
  AssetThumbnailQuery,
  CLIENT_CALENDAR_MAX_DAYS,
  ClientApprove,
  ClientBrandList,
  ClientCalendar,
  ClientCalendarQuery,
  ClientContent,
  ClientContentList,
  ClientContentListQuery,
  type ClientContentState,
  ClientFeedbackCreate,
  ClientFeedbackList,
  ClientPerformance,
  ClientPerformanceQuery,
  ClientUpload,
  ClientUploadFields,
  ClientUploadList,
  ClientUploadListQuery,
  EntityId,
  WECRA_DOCUMENT_MIME,
} from "@studio/contract";
import { and, asc, desc, eq, gte, inArray, isNull, lt, lte, or, type SQL, sql } from "drizzle-orm";
import type { BatchItem } from "drizzle-orm/batch";
import { createDb, type Db } from "../db/client.ts";
import {
  assets,
  clientFeedback,
  clientShares,
  clientUploads,
  contents,
  contentVersions,
  postInsights,
  schedules,
} from "../db/schema.ts";
import { type AuditActor, auditActor, auditStatement } from "../lib/audit.ts";
import { announceChange, clientShareChange } from "../lib/changes.ts";
import {
  CLIENT_DECISION,
  clientMetrics,
  clientStateCondition,
  coversOf,
  interactionsOf,
  shareVersion,
  toClientContent,
  toClientFeedback,
  toClientSummaries,
} from "../lib/client-portal.ts";
import {
  brandLogoIds,
  type ClientScope,
  clientScope,
  limitClientWrite,
  loadVisibleAsset,
  loadVisibleContent,
  requireClient,
  scopeBrands,
  scopedBrands,
  syncAutoShares,
  visibleContentCondition,
} from "../lib/client-scope.ts";
import { ApiProblem, badRequest, conflict, validationProblem } from "../lib/errors.ts";
import { newId } from "../lib/ids.ts";
import { decodeTimeCursor, encodeTimeCursor } from "../lib/pagination.ts";
import { createRouter, errors, json, jsonBody } from "../lib/router.ts";
import {
  readUploadForm,
  serveAssetContent,
  serveAssetThumbnail,
  storeAsset,
  uploadMimeRule,
} from "./assets.ts";

/*
 * The customer surface (Aşama 5): what a `client` account sees and does from the customer app.
 * Reached only by client sessions (`CLIENT_ROUTES` in middleware/access.ts and `requireClient`
 * here), every query scoped to the session's brands in SQL (lib/client-scope.ts). Responses are
 * the reduced shapes of @studio/contract `client-portal.ts`. Writes (decisions, notes, uploads)
 * are audit-logged in the same batch and limited per account (`limitClientWrite`).
 */

const tags = ["Client"];

const forbidden = json(ApiErrorBody, "Not a client session (`forbidden`).");
const notFoundRes = json(ApiErrorBody, "Not visible to this account (`not_found`).");
const conflictRes = json(ApiErrorBody, "Decision not possible now (`conflict`, `hash_mismatch`).");
const limitedRes = json(ApiErrorBody, "Too many writes (`rate_limited`).");

const ContentParams = z.object({ id: EntityId });

/** Kinds of files a customer may send (no fonts, canvas bundles or SVG). */
const UPLOAD_KINDS = ["image", "video", "audio", "document"] as const;
const REFUSED_UPLOAD_MIMES = [WECRA_DOCUMENT_MIME, "image/svg+xml"];

export const clientRoutes = createRouter();
clientRoutes.use("/api/client/*", requireClient);

/** Customer feedback statements and their audit entry, run only if `guard` changed a row. */
function feedbackInsert(
  db: Db,
  values: typeof clientFeedback.$inferInsert,
  opts: { whenChanged?: boolean } = {},
): BatchItem<"sqlite"> {
  if (!opts.whenChanged) return db.insert(clientFeedback).values(values);
  // INSERT … SELECT lists every column in the table's order (schema.ts): keep these in step.
  return db.insert(clientFeedback).select(
    sql`select ${values.id}, ${values.contentId}, ${values.brandId}, ${values.versionId ?? null},
      ${values.userId ?? null}, ${values.authorKind}, ${values.authorName}, ${values.kind},
      ${values.body}, ${values.slideIndex ?? null}, ${values.x ?? null}, ${values.y ?? null},
      ${(values.createdAt as Date).getTime()}
    where changes() > 0`,
  );
}

function assertPin(input: { slideIndex?: number | undefined }, slideCount: number) {
  if (input.slideIndex !== undefined && input.slideIndex >= slideCount) {
    throw badRequest("Bu postta o numarada bir slayt yok.", [
      { path: "slideIndex", message: `0–${slideCount - 1}` },
    ]);
  }
}

function author(actor: AuditActor) {
  return { userId: actor.id, authorKind: "client" as const, authorName: actor.label ?? "Müşteri" };
}

// --- brands ----------------------------------------------------------------------------------

clientRoutes.openapi(
  createRoute({
    method: "get",
    path: "/api/client/brands",
    tags,
    summary: "The customer's brands (name, logo)",
    responses: { 200: json(ClientBrandList, "Oldest first."), 403: forbidden },
  }),
  async (c) => {
    const scope = clientScope(c);
    const rows = await scopeBrands(createDb(c.env.DB), scope);
    const items = await Promise.all(
      rows.map(async (b) => ({
        id: b.id,
        name: b.name,
        logoAssetId: (await brandLogoIds(c.env.MEDIA, b.id))[0] ?? null,
      })),
    );
    return c.json(ClientBrandList.parse({ items }), 200);
  },
);

// --- posts -----------------------------------------------------------------------------------

clientRoutes.openapi(
  createRoute({
    method: "get",
    path: "/api/client/contents",
    tags,
    summary: "Posts the owner sent the customer (newest sent first)",
    description:
      "Only posts sent with `POST /api/contents/{id}/client-share`, in the version sent, of the " +
      "account's brands. `brandId` outside them: 404. `state` filters by the customer-facing state.",
    request: { query: ClientContentListQuery },
    responses: {
      200: json(ClientContentList, "A page."),
      400: errors[400],
      403: forbidden,
      404: notFoundRes,
    },
  }),
  async (c) => {
    const scope = clientScope(c);
    const q = c.req.valid("query");
    const brandIds = scopedBrands(scope, q.brandId);
    return c.json(await listVisibleContents(createDb(c.env.DB), brandIds, q), 200);
  },
);

/**
 * Posts customers of `brandIds` see (newest sent first): the customer list, and the agent's view in
 * a customer conversation (worker-runs.ts, the conversation's brand only).
 */
export async function listVisibleContents(
  db: Db,
  brandIds: string[],
  q: { state?: ClientContentState | undefined; cursor?: string | undefined; limit: number },
): Promise<ClientContentList> {
  if (brandIds.length === 0) return { items: [], nextCursor: null };
  await syncAutoShares(db, brandIds);
  const where = [visibleContentCondition(brandIds)];
  if (q.state) where.push(clientStateCondition(q.state));
  if (q.cursor) {
    const cur = decodeTimeCursor(q.cursor);
    if (!cur) throw badRequest("Geçersiz sayfa imleci.", [{ path: "cursor", message: "bad" }]);
    where.push(
      or(
        lt(clientShares.sharedAt, new Date(cur.ms)),
        and(eq(clientShares.sharedAt, new Date(cur.ms)), lt(clientShares.contentId, cur.id)),
      ) as SQL,
    );
  }
  const rows = await db
    .select({
      content: contents,
      share: clientShares,
      version: { version: contentVersions.version, slideCount: contentVersions.slideCount },
    })
    .from(contents)
    .innerJoin(clientShares, eq(clientShares.contentId, contents.id))
    .innerJoin(contentVersions, eq(contentVersions.id, clientShares.versionId))
    .where(and(...where))
    .orderBy(desc(clientShares.sharedAt), desc(clientShares.contentId))
    .limit(q.limit + 1);
  const hasMore = rows.length > q.limit;
  const page = hasMore ? rows.slice(0, q.limit) : rows;
  const last = page.at(-1);
  return ClientContentList.parse({
    items: await toClientSummaries(db, page),
    nextCursor:
      hasMore && last
        ? encodeTimeCursor(last.share.sharedAt.getTime(), last.share.contentId)
        : null,
  });
}

clientRoutes.openapi(
  createRoute({
    method: "get",
    path: "/api/client/contents/{id}",
    tags,
    summary: "One post: the shared version's slides, caption, state and publish times",
    request: { params: ContentParams },
    responses: { 200: json(ClientContent, "The post."), 403: forbidden, 404: notFoundRes },
  }),
  async (c) => {
    const scope = clientScope(c);
    const db = createDb(c.env.DB);
    const { content, share } = await loadVisibleContent(db, scope, c.req.valid("param").id);
    return c.json(ClientContent.parse(await toClientContent(db, content, share)), 200);
  },
);

clientRoutes.openapi(
  createRoute({
    method: "get",
    path: "/api/client/contents/{id}/feedback",
    tags,
    summary: "The post's note thread (customer notes, decisions, agency replies), oldest first",
    request: { params: ContentParams },
    responses: { 200: json(ClientFeedbackList, "The thread."), 403: forbidden, 404: notFoundRes },
  }),
  async (c) => {
    const scope = clientScope(c);
    const db = createDb(c.env.DB);
    const { content } = await loadVisibleContent(db, scope, c.req.valid("param").id);
    const rows = await db
      .select()
      .from(clientFeedback)
      .where(
        and(
          eq(clientFeedback.contentId, content.id),
          inArray(clientFeedback.brandId, scope.brandIds),
        ),
      )
      .orderBy(asc(clientFeedback.createdAt), asc(clientFeedback.id))
      .limit(500);
    return c.json(
      ClientFeedbackList.parse({ items: await toClientFeedback(db, rows, scope.userId) }),
      200,
    );
  },
);

async function decisionContext(c: Parameters<typeof clientScope>[0], scope: ClientScope) {
  const db = createDb(c.env.DB);
  const id = (c.req.param() as { id: string }).id;
  const { content, share } = await loadVisibleContent(db, scope, id);
  if (content.status === "published") {
    throw conflict("Post yayımlandı; artık karar verilemez. Not bırakabilirsiniz.");
  }
  if (share.mode !== "approval") {
    throw conflict("Bu post onayınıza değil, bilginize gönderildi. Not bırakabilirsiniz.");
  }
  return { db, content, share };
}

clientRoutes.openapi(
  createRoute({
    method: "post",
    path: "/api/client/contents/{id}/approve",
    tags,
    summary: "Approve the version that was sent",
    description:
      "`contentHash` must be the hash of the version sent (the one shown); otherwise 409 " +
      "`hash_mismatch` (the owner sent a newer version meanwhile: reload). Already approved: " +
      "answers the post unchanged. Not for posts sent for information or already published (409).",
    request: { params: ContentParams, body: jsonBody(ClientApprove) },
    responses: {
      200: json(ClientContent, "The post, approved."),
      400: errors[400],
      403: forbidden,
      404: notFoundRes,
      409: conflictRes,
      429: limitedRes,
    },
  }),
  async (c) => {
    const scope = clientScope(c);
    limitClientWrite(scope);
    const input = c.req.valid("json");
    const { db, content, share } = await decisionContext(c, scope);
    if (input.contentHash !== share.contentHash) {
      throw new ApiProblem(
        "hash_mismatch",
        "Post bu arada değişti; yeni hâlini açıp yeniden deneyin.",
      );
    }
    if (share.state !== "approved") {
      const now = new Date();
      const actor = await auditActor(db, c.get("principal"));
      await db.batch([
        db
          .update(clientShares)
          .set({
            state: "approved",
            decidedAt: now,
            decidedBy: scope.userId,
            ...CLIENT_DECISION,
            updatedAt: now,
          })
          .where(
            and(
              eq(clientShares.contentId, content.id),
              eq(clientShares.versionId, share.versionId),
              sql`${clientShares.state} <> 'approved'`,
            ),
          ),
        auditStatement(
          db,
          actor,
          {
            action: "client.approve",
            entityType: "content",
            entityId: content.id,
            brandId: content.brandId,
            detail: { versionId: share.versionId, contentHash: share.contentHash },
          },
          { at: now, whenChanged: true },
        ),
        feedbackInsert(
          db,
          {
            id: newId(),
            contentId: content.id,
            brandId: content.brandId,
            versionId: share.versionId,
            ...author(actor),
            kind: "approved",
            body: input.comment ?? "",
            createdAt: now,
          },
          { whenChanged: true },
        ),
      ]);
      await announceChange(c.env, clientShareChange(content.brandId));
    }
    const fresh = await loadVisibleContent(db, scope, content.id);
    return c.json(ClientContent.parse(await toClientContent(db, fresh.content, fresh.share)), 200);
  },
);

clientRoutes.openapi(
  createRoute({
    method: "post",
    path: "/api/client/contents/{id}/request-changes",
    tags,
    summary: "Ask for changes on the version that was sent (a note, optionally pinned on a slide)",
    description:
      "The note goes to the agency (never to an AI agent). Also withdraws an earlier approval of " +
      "the same version. Not for posts sent for information or already published (409).",
    request: { params: ContentParams, body: jsonBody(ClientFeedbackCreate) },
    responses: {
      200: json(ClientContent, "The post."),
      400: errors[400],
      403: forbidden,
      404: notFoundRes,
      409: conflictRes,
      429: limitedRes,
    },
  }),
  async (c) => {
    const scope = clientScope(c);
    limitClientWrite(scope);
    const input = c.req.valid("json");
    const { db, content, share } = await decisionContext(c, scope);
    assertPin(input, (await shareVersion(db, share.versionId)).slideCount);
    const now = new Date();
    const actor = await auditActor(db, c.get("principal"));
    await db.batch([
      db
        .update(clientShares)
        .set({
          state: "changes_requested",
          decidedAt: now,
          decidedBy: scope.userId,
          ...CLIENT_DECISION,
          updatedAt: now,
        })
        .where(
          and(eq(clientShares.contentId, content.id), eq(clientShares.versionId, share.versionId)),
        ),
      auditStatement(
        db,
        actor,
        {
          action: "client.request_changes",
          entityType: "content",
          entityId: content.id,
          brandId: content.brandId,
          detail: { versionId: share.versionId, slideIndex: input.slideIndex ?? null },
        },
        { at: now, whenChanged: true },
      ),
      feedbackInsert(
        db,
        {
          id: newId(),
          contentId: content.id,
          brandId: content.brandId,
          versionId: share.versionId,
          ...author(actor),
          kind: "changes_requested",
          body: input.body,
          slideIndex: input.slideIndex ?? null,
          x: input.x ?? null,
          y: input.y ?? null,
          createdAt: now,
        },
        { whenChanged: true },
      ),
    ]);
    await announceChange(c.env, clientShareChange(content.brandId));
    const fresh = await loadVisibleContent(db, scope, content.id);
    return c.json(ClientContent.parse(await toClientContent(db, fresh.content, fresh.share)), 200);
  },
);

clientRoutes.openapi(
  createRoute({
    method: "post",
    path: "/api/client/contents/{id}/comments",
    tags,
    summary: "Leave a note on a post (optionally pinned on a slide)",
    request: { params: ContentParams, body: jsonBody(ClientFeedbackCreate) },
    responses: {
      201: json(ClientFeedbackList, "The thread with the new note."),
      400: errors[400],
      403: forbidden,
      404: notFoundRes,
      429: limitedRes,
    },
  }),
  async (c) => {
    const scope = clientScope(c);
    limitClientWrite(scope);
    const input = c.req.valid("json");
    const db = createDb(c.env.DB);
    const { content, share } = await loadVisibleContent(db, scope, c.req.valid("param").id);
    assertPin(input, (await shareVersion(db, share.versionId)).slideCount);
    const now = new Date();
    const actor = await auditActor(db, c.get("principal"));
    const id = newId();
    await db.batch([
      feedbackInsert(db, {
        id,
        contentId: content.id,
        brandId: content.brandId,
        versionId: share.versionId,
        ...author(actor),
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
          action: "client.comment",
          entityType: "content",
          entityId: content.id,
          brandId: content.brandId,
          detail: { feedbackId: id, versionId: share.versionId },
        },
        { at: now },
      ),
    ]);
    await announceChange(c.env, clientShareChange(content.brandId));
    const rows = await db
      .select()
      .from(clientFeedback)
      .where(
        and(
          eq(clientFeedback.contentId, content.id),
          inArray(clientFeedback.brandId, scope.brandIds),
        ),
      )
      .orderBy(asc(clientFeedback.createdAt), asc(clientFeedback.id))
      .limit(500);
    return c.json(
      ClientFeedbackList.parse({ items: await toClientFeedback(db, rows, scope.userId) }),
      201,
    );
  },
);

// --- calendar --------------------------------------------------------------------------------

clientRoutes.openapi(
  createRoute({
    method: "get",
    path: "/api/client/calendar",
    tags,
    summary: "Scheduled and published times of the posts sent to the customer",
    description: `Default window: 30 days back to 60 days ahead; at most ${CLIENT_CALENDAR_MAX_DAYS} days. Cancelled and failed publishes are left out.`,
    request: { query: ClientCalendarQuery },
    responses: {
      200: json(ClientCalendar, "Oldest first."),
      400: errors[400],
      403: forbidden,
      404: notFoundRes,
    },
  }),
  async (c) => {
    const scope = clientScope(c);
    const q = c.req.valid("query");
    const brandIds = scopedBrands(scope, q.brandId);
    return c.json(await visibleCalendar(createDb(c.env.DB), brandIds, q), 200);
  },
);

/** The publishing calendar customers of `brandIds` see (also the agent in a customer chat). */
export async function visibleCalendar(
  db: Db,
  brandIds: string[],
  q: { from?: string | undefined; to?: string | undefined },
): Promise<ClientCalendar> {
  const now = Date.now();
  const from = q.from ? new Date(q.from) : new Date(now - 30 * 86_400_000);
  const to = q.to ? new Date(q.to) : new Date(now + 60 * 86_400_000);
  if (to.getTime() < from.getTime()) {
    throw badRequest("Bitiş başlangıçtan önce olamaz.", [{ path: "to", message: "before from" }]);
  }
  if (to.getTime() - from.getTime() > CLIENT_CALENDAR_MAX_DAYS * 86_400_000) {
    throw badRequest(`Takvim en çok ${CLIENT_CALENDAR_MAX_DAYS} günlük aralık gösterir.`, [
      { path: "to", message: "window too long" },
    ]);
  }
  const body = { from: from.toISOString(), to: to.toISOString(), items: [] as unknown[] };
  if (brandIds.length === 0) return ClientCalendar.parse(body);
  await syncAutoShares(db, brandIds);
  const rows = await db
    .select({
      contentId: contents.id,
      brandId: contents.brandId,
      type: contents.type,
      title: clientShares.title,
      versionId: clientShares.versionId,
      platform: schedules.platform,
      scheduledAt: schedules.scheduledAt,
      status: schedules.status,
    })
    .from(schedules)
    .innerJoin(contents, eq(contents.id, schedules.contentId))
    .innerJoin(clientShares, eq(clientShares.contentId, contents.id))
    .where(
      and(
        visibleContentCondition(brandIds),
        inArray(schedules.brandId, brandIds),
        inArray(schedules.status, ["pending", "publishing", "published"]),
        gte(schedules.scheduledAt, from),
        lte(schedules.scheduledAt, to),
      ),
    )
    .orderBy(asc(schedules.scheduledAt), asc(schedules.id))
    .limit(1000);
  const covers = await coversOf(
    db,
    rows.map((r) => r.versionId),
  );
  body.items = rows.map((r) => ({
    contentId: r.contentId,
    brandId: r.brandId,
    type: r.type,
    title: r.title,
    platform: r.platform,
    scheduledAt: r.scheduledAt.toISOString(),
    status: r.status === "published" ? "published" : "scheduled",
    coverAssetId: covers.get(r.versionId) ?? null,
  }));
  return ClientCalendar.parse(body);
}

// --- results ---------------------------------------------------------------------------------

clientRoutes.openapi(
  createRoute({
    method: "get",
    path: "/api/client/performance",
    tags,
    summary: "Results of the last `days` days: totals over published posts and the best ones",
    description:
      "Totals count every published post of the account's brands (public posts); the `top` list " +
      "names only posts the owner sent the customer.",
    request: { query: ClientPerformanceQuery },
    responses: {
      200: json(ClientPerformance, "Results."),
      400: errors[400],
      403: forbidden,
      404: notFoundRes,
    },
  }),
  async (c) => {
    const scope = clientScope(c);
    const q = c.req.valid("query");
    const brandIds = scopedBrands(scope, q.brandId);
    const to = new Date();
    const from = new Date(to.getTime() - q.days * 86_400_000);
    const empty = {
      from: from.toISOString(),
      to: to.toISOString(),
      posts: 0,
      totals: clientMetrics({}),
      top: [],
    };
    if (brandIds.length === 0) return c.json(ClientPerformance.parse(empty), 200);
    const db = createDb(c.env.DB);
    await syncAutoShares(db, brandIds);
    const rows = await db
      .select({
        contentId: postInsights.contentId,
        platform: postInsights.platform,
        metrics: postInsights.metrics,
        publishedAt: schedules.publishedAt,
        permalink: schedules.permalink,
        type: contents.type,
        shareBrandId: clientShares.brandId,
        shareVersionId: clientShares.versionId,
        shareTitle: clientShares.title,
      })
      .from(postInsights)
      .innerJoin(schedules, eq(schedules.id, postInsights.scheduleId))
      .innerJoin(contents, eq(contents.id, postInsights.contentId))
      .leftJoin(
        clientShares,
        and(eq(clientShares.contentId, postInsights.contentId), eq(clientShares.hidden, false)),
      )
      .where(
        and(
          inArray(postInsights.brandId, brandIds),
          inArray(contents.brandId, brandIds),
          isNull(contents.deletedAt),
          eq(schedules.status, "published"),
          gte(schedules.publishedAt, from),
        ),
      )
      .limit(2000);
    const totals: Record<string, number> = {};
    const seen = new Set<string>();
    for (const r of rows) {
      for (const [k, v] of Object.entries(r.metrics ?? {})) {
        if (typeof v === "number") totals[k] = (totals[k] ?? 0) + v;
      }
      seen.add(r.contentId);
    }
    const visible = rows
      .filter((r) => r.shareBrandId !== null && brandIds.includes(r.shareBrandId))
      .sort((a, b) => interactionsOf(b.metrics) - interactionsOf(a.metrics))
      .slice(0, 5);
    const covers = await coversOf(
      db,
      visible.map((r) => r.shareVersionId as string),
    );
    return c.json(
      ClientPerformance.parse({
        ...empty,
        posts: seen.size,
        totals: clientMetrics(Object.keys(totals).length ? totals : {}),
        top: visible.map((r) => ({
          contentId: r.contentId,
          type: r.type,
          title: r.shareTitle,
          platform: r.platform,
          publishedAt: r.publishedAt ? r.publishedAt.toISOString() : null,
          permalink: r.permalink,
          coverAssetId: covers.get(r.shareVersionId as string) ?? null,
          metrics: clientMetrics(r.metrics),
        })),
      }),
      200,
    );
  },
);

// --- uploads ---------------------------------------------------------------------------------

clientRoutes.openapi(
  createRoute({
    method: "get",
    path: "/api/client/uploads",
    tags,
    summary: "Files the brand's customers sent (newest first)",
    request: { query: ClientUploadListQuery },
    responses: {
      200: json(ClientUploadList, "A page."),
      400: errors[400],
      403: forbidden,
      404: notFoundRes,
    },
  }),
  async (c) => {
    const scope = clientScope(c);
    const q = c.req.valid("query");
    const brandIds = scopedBrands(scope, q.brandId);
    if (brandIds.length === 0) return c.json({ items: [], nextCursor: null }, 200);
    const db = createDb(c.env.DB);
    const where = [
      inArray(clientUploads.brandId, brandIds),
      inArray(assets.brandId, brandIds),
      isNull(assets.deletedAt),
    ];
    if (q.cursor) where.push(lt(clientUploads.assetId, q.cursor));
    const rows = await db
      .select({ upload: clientUploads, asset: assets })
      .from(clientUploads)
      .innerJoin(assets, eq(assets.id, clientUploads.assetId))
      .where(and(...where))
      .orderBy(desc(clientUploads.assetId))
      .limit(q.limit + 1);
    const hasMore = rows.length > q.limit;
    const page = hasMore ? rows.slice(0, q.limit) : rows;
    return c.json(
      ClientUploadList.parse({
        items: page.map((r) => toClientUpload(r.upload, r.asset, scope.userId)),
        nextCursor: hasMore ? (page.at(-1)?.upload.assetId ?? null) : null,
      }),
      200,
    );
  },
);

function toClientUpload(
  upload: typeof clientUploads.$inferSelect,
  asset: typeof assets.$inferSelect,
  viewer: string,
): ClientUpload {
  return {
    id: asset.id,
    brandId: asset.brandId,
    kind: asset.kind as ClientUpload["kind"],
    mimeType: asset.mimeType,
    bytes: asset.bytes,
    originalFilename: asset.originalFilename,
    note: upload.note,
    mine: upload.userId === viewer,
    createdAt: upload.createdAt.toISOString(),
  };
}

const UploadForm = z.object({
  file: z.string().meta({ format: "binary", description: "Picture, video, audio or document." }),
  brandId: EntityId,
  note: z.string().optional(),
});

clientRoutes.openAPIRegistry.registerPath({
  method: "post",
  path: "/api/client/uploads",
  tags,
  summary: "Send a file to the brand (multipart/form-data: file, brandId, note)",
  description:
    "Pictures, videos, audio and documents (PDF); no fonts, SVG or canvas bundles (415). Same " +
    "size limits as the owner's uploads (413). 60 files an hour per account.",
  request: {
    body: { required: true, content: { "multipart/form-data": { schema: UploadForm } } },
  },
  responses: {
    201: json(ClientUpload, "Stored."),
    400: errors[400],
    403: forbidden,
    404: notFoundRes,
    413: json(ApiErrorBody, "File too large (`payload_too_large`)."),
    415: json(ApiErrorBody, "Type not allowed (`unsupported_media_type`)."),
    429: limitedRes,
  },
});

clientRoutes.post("/api/client/uploads", async (c) => {
  const scope = clientScope(c);
  const { file, fields } = await readUploadForm(c);
  const parsed = ClientUploadFields.safeParse(fields);
  if (!parsed.success) throw validationProblem(parsed.error, "form fields");
  const [brandId] = scopedBrands(scope, parsed.data.brandId);
  if (!brandId) throw badRequest("Marka gerekli.");
  const rules = { allowedDefaultKinds: UPLOAD_KINDS, refusedMimeTypes: REFUSED_UPLOAD_MIMES };
  uploadMimeRule(file, rules);
  limitClientWrite(scope, "upload");
  const db = createDb(c.env.DB);
  const row = await storeAsset(c.env, db, { file, brandId, source: "upload", ...rules });
  const now = new Date();
  try {
    const actor = await auditActor(db, c.get("principal"));
    await db.batch([
      db.insert(clientUploads).values({
        assetId: row.id,
        brandId,
        userId: scope.userId,
        note: parsed.data.note,
        createdAt: now,
      }),
      auditStatement(
        db,
        actor,
        {
          action: "client.upload",
          entityType: "asset",
          entityId: row.id,
          brandId,
          detail: { mimeType: row.mimeType, bytes: row.bytes },
        },
        { at: now },
      ),
    ]);
  } catch (err) {
    await db
      .delete(assets)
      .where(eq(assets.id, row.id))
      .catch(() => undefined);
    await c.env.MEDIA.delete(row.objectKey).catch(() => undefined);
    throw err;
  }
  // The Mac's mirror copies customer uploads (cloud mode; lib/mirror).
  await announceChange(c.env, { mirror: true });
  const upload = {
    assetId: row.id,
    brandId,
    userId: scope.userId,
    note: parsed.data.note,
    createdAt: now,
  };
  return c.json(ClientUpload.parse(toClientUpload(upload, row, scope.userId)), 201);
});

// --- media -----------------------------------------------------------------------------------

const MediaParams = z.object({ id: EntityId });

clientRoutes.openapi(
  createRoute({
    method: "get",
    path: "/api/client/media/{id}",
    tags,
    summary: "Download a file the customer may see (Range, If-None-Match)",
    description:
      "Only: renders and reel videos / covers of the versions sent to the customer, files the " +
      "brand's customers uploaded, the brand kit's logos. Any other id (another brand's, an " +
      "internal file): 404.",
    request: { params: MediaParams },
    responses: {
      200: {
        description: "The file bytes.",
        content: { "application/octet-stream": { schema: z.string().meta({ format: "binary" }) } },
      },
      206: { description: "Partial content (Range request)." },
      304: { description: "Not modified." },
      403: forbidden,
      404: notFoundRes,
      416: { description: "Range not satisfiable." },
    },
  }),
  async (c) => {
    const scope = clientScope(c);
    const row = await loadVisibleAsset(
      createDb(c.env.DB),
      c.env.MEDIA,
      scope,
      c.req.valid("param").id,
    );
    return serveAssetContent(c, row);
  },
);

clientRoutes.openapi(
  createRoute({
    method: "get",
    path: "/api/client/media/{id}/thumbnail",
    tags,
    summary: "A resized WebP copy of a picture the customer may see",
    request: { params: MediaParams, query: AssetThumbnailQuery },
    responses: {
      200: {
        description: "The thumbnail.",
        content: { "image/webp": { schema: z.string().meta({ format: "binary" }) } },
      },
      304: { description: "Not modified." },
      403: forbidden,
      404: notFoundRes,
      415: json(ApiErrorBody, "Not a picture that can be resized (`unsupported_media_type`)."),
    },
  }),
  async (c) => {
    const scope = clientScope(c);
    const row = await loadVisibleAsset(
      createDb(c.env.DB),
      c.env.MEDIA,
      scope,
      c.req.valid("param").id,
    );
    return serveAssetThumbnail(c, row, c.req.valid("query").w);
  },
);
