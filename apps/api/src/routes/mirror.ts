import { createRoute } from "@hono/zod-openapi";
import {
  ApiErrorBody,
  DEFAULT_TENANT_ID,
  MirrorBatch,
  MirrorBatchResult,
  MirrorChanges,
  MirrorChangesQuery,
  MirrorMediaCheck,
  MirrorMediaMissing,
  MirrorTokenCreate,
  MirrorTokenIssued,
  MirrorTokenList,
} from "@studio/contract";
import { and, desc, eq, isNull } from "drizzle-orm";
import type { Context, MiddlewareHandler } from "hono";
import { createDb } from "../db/client.ts";
import { mirrorTokens } from "../db/schema.ts";
import { auditActor, auditStatement } from "../lib/audit.ts";
import { announceChange } from "../lib/changes.ts";
import { badRequest, errorBody, notFound } from "../lib/errors.ts";
import { newId } from "../lib/ids.ts";
import { applyMirrorBatch } from "../lib/mirror/cloud-apply.ts";
import { mirrorChanges } from "../lib/mirror/feed.ts";
import { mintMirrorToken, toMirrorToken } from "../lib/mirror/tokens.ts";
import { isCloud } from "../lib/mode.ts";
import { type AppEnv, createRouter, errors, IdParams, json, jsonBody } from "../lib/router.ts";
import { requireLocal, requireOwner } from "../middleware/access.ts";
import { kickPublisher } from "../publisher/kick.ts";
import { hubStub } from "./jobs.ts";

/*
 * The cloud's mirror endpoints (Aşama 4; contract mirror.ts). /api/mirror/* exists in cloud mode
 * only and takes only a mirror token (middleware/access.ts checks both before any handler here).
 * The owner mints, lists and revokes mirror tokens at /api/mirror-tokens (cloud mode only: a
 * mirror token is the cloud's, the Mac keeps it in its vault).
 */

const tags = ["Mirror"];
const forbidden = json(ApiErrorBody, "Not the owner (`forbidden`, `reauth_required`).");

export const mirrorRoutes = createRouter();

/** Only the mirror principal reaches /api/mirror/* (access.ts); checked again, cheaply. */
const requireMirror: MiddlewareHandler<AppEnv> = async (c, next) => {
  if (!isCloud(c.env)) {
    return c.json(errorBody("not_found", "Aynalama uçları yalnızca bulut kipinde var."), 404);
  }
  if (c.get("principal")?.kind !== "mirror") {
    return c.json(errorBody("forbidden", "Aynalama uçları yalnızca aynalama anahtarı alır."), 403);
  }
  await next();
};
mirrorRoutes.use("/api/mirror/*", requireMirror);

const cloudOnly: MiddlewareHandler<AppEnv> = async (c, next) => {
  if (!isCloud(c.env)) {
    return c.json(errorBody("not_found", "Aynalama anahtarları yalnızca bulutta var."), 404);
  }
  await next();
};
mirrorRoutes.use("/api/mirror-tokens", cloudOnly);
mirrorRoutes.use("/api/mirror-tokens/*", cloudOnly);
mirrorRoutes.use("/api/mirror-tokens", async (c, next) =>
  c.req.method === "POST" ? requireLocal(c, next) : requireOwner(c, next),
);
mirrorRoutes.use("/api/mirror-tokens/*", requireOwner);

// --- media -------------------------------------------------------------------------------------

/** The keys a mirror may write: the brands' asset files (never the publisher's own `publish/`). */
export function isMirrorMediaKey(key: string): boolean {
  return (
    key.length <= 512 &&
    /^brands\/[A-Za-z0-9_-]{1,128}\/[A-Za-z0-9._/-]+$/.test(key) &&
    !key.split("/").some((part) => part === "" || part === "." || part === "..")
  );
}

/** R2 already holds `key` with this content (its recorded SHA-256, or else its size). */
async function storedAlready(
  bucket: R2Bucket,
  ref: { key: string; sha256: string; bytes: number },
): Promise<boolean> {
  const head = await bucket.head(ref.key);
  if (!head) return false;
  const recorded = head.customMetadata?.sha256;
  if (recorded) return recorded === ref.sha256;
  return head.size === ref.bytes;
}

mirrorRoutes.openapi(
  createRoute({
    method: "post",
    path: "/api/mirror/media/check",
    tags,
    summary: "Which media files the cloud does not hold yet (by hash, else by size)",
    request: { body: jsonBody(MirrorMediaCheck) },
    responses: { 200: json(MirrorMediaMissing, "Keys to upload."), 400: errors[400] },
  }),
  async (c) => {
    const { items } = c.req.valid("json");
    const missing: string[] = [];
    for (const item of items) {
      if (!isMirrorMediaKey(item.key)) throw badRequest(`geçersiz medya anahtarı: ${item.key}`);
      if (!(await storedAlready(c.env.MEDIA, item))) missing.push(item.key);
    }
    return c.json({ missing }, 200);
  },
);

mirrorRoutes.put("/api/mirror/media/:key", async (c) => {
  const key = c.req.param("key");
  if (!isMirrorMediaKey(key)) {
    return c.json(errorBody("validation_error", "geçersiz medya anahtarı"), 400);
  }
  const sha256 = c.req.header("x-studio-sha256")?.toLowerCase() ?? "";
  if (!/^[0-9a-f]{64}$/.test(sha256)) {
    return c.json(errorBody("validation_error", "x-studio-sha256 başlığı gerekli"), 400);
  }
  const length = Number(c.req.header("content-length") ?? "");
  if (await storedAlready(c.env.MEDIA, { key, sha256, bytes: length })) {
    await c.req.raw.body?.cancel();
    return c.json({ key, stored: false, skipped: true }, 200);
  }
  const body = c.req.raw.body;
  if (!body) return c.json(errorBody("validation_error", "boş dosya"), 400);
  try {
    // R2 checks the SHA-256 itself: a damaged upload is refused, never stored.
    await c.env.MEDIA.put(key, body, {
      httpMetadata: { contentType: c.req.header("content-type") ?? "application/octet-stream" },
      customMetadata: { sha256 },
      sha256,
    });
  } catch (error) {
    console.warn(`mirror: could not store ${key}`, error);
    return c.json(errorBody("validation_error", "dosya kaydedilemedi (özet tutmadı?)"), 400);
  }
  return c.json({ key, stored: true, skipped: false }, 200);
});

/** A customer's upload, for the Mac (only files of `client_uploads`). */
mirrorRoutes.get("/api/mirror/media/:key", async (c) => {
  const key = c.req.param("key");
  const upload = await c.env.DB.prepare(
    "SELECT a.mime_type AS mime FROM assets a JOIN client_uploads u ON u.asset_id = a.id WHERE a.object_key = ?",
  )
    .bind(key)
    .first<{ mime: string }>();
  if (!upload) return c.json(errorBody("not_found", "no customer upload with this key"), 404);
  const object = await c.env.MEDIA.get(key);
  if (!object) return c.json(errorBody("not_found", "the file is missing"), 404);
  return new Response(object.body, {
    headers: {
      "content-type": upload.mime,
      "content-length": String(object.size),
      ...(object.customMetadata?.sha256 ? { "x-studio-sha256": object.customMetadata.sha256 } : {}),
    },
  });
});

// --- rows --------------------------------------------------------------------------------------

mirrorRoutes.openapi(
  createRoute({
    method: "post",
    path: "/api/mirror/batch",
    tags,
    summary: "The Mac's rows: idempotent upserts, whole child sets and deletions",
    description:
      "Whitelisted tables and columns only (contract mirror.ts). Each item is written on its own; " +
      "one that cannot be written is listed in `rejected` and the rest still go in. Conflict " +
      "rules: the Mac owns posts, versions and slides; the cloud owns customer decisions, notes " +
      "and publish results; a schedule's time goes by its revision, a cancel is final and a " +
      "publish under way keeps the cloud's record.",
    request: { body: jsonBody(MirrorBatch) },
    responses: { 200: json(MirrorBatchResult, "Applied."), 400: errors[400] },
  }),
  async (c) => {
    const { items } = c.req.valid("json");
    const result = await applyMirrorBatch(c.env.DB, items, Date.now(), c.env.MEDIA);
    // The cloud's apps refresh; the mirror itself is not told about its own writes.
    for (const brandId of result.scheduleBrands) {
      await announceChange(c.env, { clients: ["schedules"], brandId, mirror: false });
    }
    for (const brandId of result.shareBrands) {
      await announceChange(c.env, { clients: ["client-shares"], brandId, mirror: false });
    }
    if (result.scheduleBrands.size > 0) await kickPublisher(c.env);
    const { scheduleBrands: _s, shareBrands: _b, ...body } = result;
    return c.json(MirrorBatchResult.parse(body), 200);
  },
);

mirrorRoutes.openapi(
  createRoute({
    method: "get",
    path: "/api/mirror/changes",
    tags,
    summary: "What changed in the cloud since a cursor (for the Mac)",
    request: { query: MirrorChangesQuery },
    responses: { 200: json(MirrorChanges, "A page of changes."), 400: errors[400] },
  }),
  async (c) => {
    const q = c.req.valid("query");

    const limit = Math.min(q.limit ?? 200, 400);
    return c.json(await mirrorChanges(c.env.DB, q.since, limit), 200);
  },
);

/** The mirror's nudge socket: `studio.changed` `mirror` when the change feed has news. */
mirrorRoutes.get("/api/mirror/stream", async (c: Context<AppEnv>) => {
  if (c.req.header("Upgrade")?.toLowerCase() !== "websocket") {
    return c.text("Expected WebSocket upgrade", 426);
  }
  const principal = c.get("principal");
  if (principal?.kind !== "mirror") return c.text("mirror token required", 401);
  const target = new URL("https://hub.internal/mirror");
  target.searchParams.set("token", principal.mirrorTokenId);
  return hubStub(c.env).fetch(target.toString(), { headers: c.req.raw.headers });
});

// --- the owner's mirror tokens -------------------------------------------------------------------

mirrorRoutes.openapi(
  createRoute({
    method: "get",
    path: "/api/mirror-tokens",
    tags,
    summary: "List mirror tokens (owner, cloud mode)",
    responses: { 200: json(MirrorTokenList, "Newest first."), 403: forbidden },
  }),
  async (c) => {
    const rows = await createDb(c.env.DB)
      .select()
      .from(mirrorTokens)
      .where(eq(mirrorTokens.tenantId, DEFAULT_TENANT_ID))
      .orderBy(desc(mirrorTokens.createdAt), desc(mirrorTokens.id));
    return c.json(MirrorTokenList.parse({ items: rows.map(toMirrorToken) }), 200);
  },
);

mirrorRoutes.openapi(
  createRoute({
    method: "post",
    path: "/api/mirror-tokens",
    tags,
    summary: "Mint a mirror token (owner after a password check, cloud mode)",
    description:
      "The token (`smt_…`) is returned only here; the cloud keeps its SHA-256. It reaches " +
      "/api/mirror/* and nothing else. Save it on the Mac (PUT /api/publishing/mirror there).",
    request: { body: jsonBody(MirrorTokenCreate) },
    responses: { 201: json(MirrorTokenIssued, "Minted."), 400: errors[400], 403: forbidden },
  }),
  async (c) => {
    const { name } = c.req.valid("json");
    const db = createDb(c.env.DB);
    const principal = c.get("principal");
    const now = new Date();
    const id = newId();
    const minted = await mintMirrorToken();
    const actor = await auditActor(db, principal);
    await db.batch([
      db.insert(mirrorTokens).values({
        id,
        tenantId: DEFAULT_TENANT_ID,
        name,
        tokenHash: minted.tokenHash,
        createdBy: principal?.kind === "user" ? principal.userId : null,
        createdAt: now,
      }),
      auditStatement(
        db,
        actor,
        {
          action: "worker_token.create",
          entityType: "worker_token",
          entityId: id,
          detail: { name, kind: "mirror" },
        },
        { at: now },
      ),
    ]);
    const row = await db.query.mirrorTokens.findFirst({ where: eq(mirrorTokens.id, id) });
    if (!row) throw notFound("mirror token", id);
    return c.json(
      MirrorTokenIssued.parse({ mirror: toMirrorToken(row), token: minted.token }),
      201,
    );
  },
);

mirrorRoutes.openapi(
  createRoute({
    method: "delete",
    path: "/api/mirror-tokens/{id}",
    tags,
    summary: "Revoke a mirror token (owner, cloud mode)",
    request: { params: IdParams },
    responses: { 204: { description: "Revoked." }, 403: forbidden, 404: errors[404] },
  }),
  async (c) => {
    const { id } = c.req.valid("param");
    const db = createDb(c.env.DB);
    const row = await db.query.mirrorTokens.findFirst({
      where: and(eq(mirrorTokens.id, id), eq(mirrorTokens.tenantId, DEFAULT_TENANT_ID)),
    });
    if (!row) throw notFound("mirror token", id);
    const now = new Date();
    const actor = await auditActor(db, c.get("principal"));
    await db.batch([
      db
        .update(mirrorTokens)
        .set({ revokedAt: now })
        .where(and(eq(mirrorTokens.id, id), isNull(mirrorTokens.revokedAt))),
      auditStatement(
        db,
        actor,
        {
          action: "worker_token.revoke",
          entityType: "worker_token",
          entityId: id,
          detail: { name: row.name, kind: "mirror" },
        },
        { at: now, whenChanged: true },
      ),
    ]);
    await hubStub(c.env).closeMirrorTokenSockets(id);
    return c.body(null, 204);
  },
);
