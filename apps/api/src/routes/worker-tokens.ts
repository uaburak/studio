import { createRoute } from "@hono/zod-openapi";
import {
  ApiErrorBody,
  DEFAULT_TENANT_ID,
  WorkerTokenCreate,
  WorkerTokenIssued,
  WorkerTokenList,
} from "@studio/contract";
import { and, desc, eq, isNull } from "drizzle-orm";
import { createDb } from "../db/client.ts";
import { workerTokens } from "../db/schema.ts";
import { auditActor, auditStatement } from "../lib/audit.ts";
import { notFound } from "../lib/errors.ts";
import { newId } from "../lib/ids.ts";
import { createRouter, errors, IdParams, json, jsonBody } from "../lib/router.ts";
import { mintWorkerToken, toWorkerToken } from "../lib/worker-tokens.ts";
import { requireLocal, requireOwner } from "../middleware/access.ts";
import { hubStub } from "./jobs.ts";

/*
 * Worker tokens (cloud preparation; contract worker-token.ts). The owner mints one token per
 * worker (the Mac's worker, a cloud container) and can revoke each alone; revoking closes that
 * worker's hub socket at once. Minting is a sensitive action (`requireLocal`: the Mac itself in
 * local mode, an owner session with a recent password check in cloud mode): a worker token reads
 * every social account token it publishes with. Listing and revoking: the owner.
 */

const tags = ["Workers"];
const forbidden = json(ApiErrorBody, "Not the owner (`forbidden`, `reauth_required`).");

export const workerTokenRoutes = createRouter();

workerTokenRoutes.use("/api/workers/tokens", async (c, next) =>
  c.req.method === "POST" ? requireLocal(c, next) : requireOwner(c, next),
);
workerTokenRoutes.use("/api/workers/tokens/*", requireOwner);

async function connectedIds(env: Env): Promise<Set<string>> {
  try {
    return new Set(await hubStub(env).connectedWorkerTokens());
  } catch (error) {
    console.warn("api: could not read connected worker tokens:", (error as Error).message);
    return new Set();
  }
}

workerTokenRoutes.openapi(
  createRoute({
    method: "get",
    path: "/api/workers/tokens",
    tags,
    summary: "List worker tokens (owner)",
    responses: {
      200: json(WorkerTokenList, "Newest first, revoked ones included."),
      403: forbidden,
    },
  }),
  async (c) => {
    const rows = await createDb(c.env.DB)
      .select()
      .from(workerTokens)
      .where(eq(workerTokens.tenantId, DEFAULT_TENANT_ID))
      .orderBy(desc(workerTokens.createdAt), desc(workerTokens.id));
    const connected = await connectedIds(c.env);
    return c.json(
      WorkerTokenList.parse({ items: rows.map((r) => toWorkerToken(r, connected)) }),
      200,
    );
  },
);

workerTokenRoutes.openapi(
  createRoute({
    method: "post",
    path: "/api/workers/tokens",
    tags,
    summary: "Mint a worker token (the Mac, or an owner session after reauth)",
    description:
      "The token (`swt_…`) is returned only in this response; the server keeps its SHA-256. The worker sends it as `Authorization: Bearer` on /api/hub and /api/worker/*. Cloud mode: an owner session whose password was checked in the last 10 minutes (`403 reauth_required` otherwise).",
    request: { body: jsonBody(WorkerTokenCreate) },
    responses: {
      201: json(WorkerTokenIssued, "Minted; the token is shown only here."),
      400: errors[400],
      403: forbidden,
    },
  }),
  async (c) => {
    const { name } = c.req.valid("json");
    const db = createDb(c.env.DB);
    const principal = c.get("principal");
    const now = new Date();
    const id = newId();
    const minted = await mintWorkerToken();
    const actor = await auditActor(db, principal);
    await db.batch([
      db.insert(workerTokens).values({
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
          detail: { name },
        },
        { at: now },
      ),
    ]);
    const row = await db.query.workerTokens.findFirst({ where: eq(workerTokens.id, id) });
    if (!row) throw notFound("worker token", id);
    return c.json(
      WorkerTokenIssued.parse({ worker: toWorkerToken(row, new Set()), token: minted.token }),
      201,
    );
  },
);

workerTokenRoutes.openapi(
  createRoute({
    method: "delete",
    path: "/api/workers/tokens/{id}",
    tags,
    summary: "Revoke a worker token (owner)",
    description:
      "The token stops working at once and the worker's open hub socket closes; its running jobs are requeued when their leases run out. Revoking an already revoked token changes nothing.",
    request: { params: IdParams },
    responses: { 204: { description: "Revoked." }, 403: forbidden, 404: errors[404] },
  }),
  async (c) => {
    const { id } = c.req.valid("param");
    const db = createDb(c.env.DB);
    const row = await db.query.workerTokens.findFirst({
      where: and(eq(workerTokens.id, id), eq(workerTokens.tenantId, DEFAULT_TENANT_ID)),
    });
    if (!row) throw notFound("worker token", id);
    const now = new Date();
    const actor = await auditActor(db, c.get("principal"));
    await db.batch([
      db
        .update(workerTokens)
        .set({ revokedAt: now })
        .where(and(eq(workerTokens.id, id), isNull(workerTokens.revokedAt))),
      auditStatement(
        db,
        actor,
        {
          action: "worker_token.revoke",
          entityType: "worker_token",
          entityId: id,
          detail: { name: row.name },
        },
        { at: now, whenChanged: true },
      ),
    ]);
    await hubStub(c.env).closeWorkerTokenSockets(id);
    return c.body(null, 204);
  },
);
