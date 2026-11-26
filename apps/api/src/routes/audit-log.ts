import { createRoute } from "@hono/zod-openapi";
import { ApiErrorBody, AuditLogList, AuditLogQuery } from "@studio/contract";
import { and, desc, eq, lt, or, type SQL } from "drizzle-orm";
import { createDb } from "../db/client.ts";
import { auditLog } from "../db/schema.ts";
import { toAuditEntry } from "../lib/audit.ts";
import { badRequest } from "../lib/errors.ts";
import { decodeTimeCursor, encodeTimeCursor, toPage } from "../lib/pagination.ts";
import { createRouter, errors, json } from "../lib/router.ts";
import { requireOwner } from "../middleware/access.ts";

/*
 * Reading the audit log (paket 1.3): the owner only (the Mac, a paired phone or an `owner`
 * session). Entries are written by src/lib/audit.ts next to each change; kept indefinitely.
 */

const tags = ["Audit log"];

export const auditLogRoutes = createRouter();
auditLogRoutes.use("/api/audit-log", requireOwner);

auditLogRoutes.openapi(
  createRoute({
    method: "get",
    path: "/api/audit-log",
    tags,
    summary: "Who did what: recorded actions, newest first (owner)",
    description:
      "Approvals, schedules, publishing results, deletions, account connections, accounts, " +
      "devices, the cloud publisher, AI keys and the budget. Filters: `brandId`, `entityType` " +
      "(+ `entityId`), `action`. `detail` never carries a secret.",
    request: { query: AuditLogQuery },
    responses: {
      200: json(AuditLogList, "A page of entries."),
      400: errors[400],
      403: json(ApiErrorBody, "Not the owner (`forbidden`)."),
    },
  }),
  async (c) => {
    const q = c.req.valid("query");
    if (q.entityId && !q.entityType) {
      throw badRequest("entityId needs entityType", [
        { path: "entityType", message: "required with entityId" },
      ]);
    }
    const principal = c.get("principal");
    const where: SQL[] = [];
    // One tenant today (access.ts lets only its sessions through); filter anyway.
    if (principal?.kind === "user") where.push(eq(auditLog.tenantId, principal.tenantId));
    if (q.brandId) where.push(eq(auditLog.brandId, q.brandId));
    if (q.entityType) where.push(eq(auditLog.entityType, q.entityType));
    if (q.entityId) where.push(eq(auditLog.entityId, q.entityId));
    if (q.action) where.push(eq(auditLog.action, q.action));
    if (q.cursor) {
      const at = decodeTimeCursor(q.cursor);
      if (!at) throw badRequest("invalid cursor", [{ path: "cursor", message: "malformed" }]);
      const when = new Date(at.ms);
      const older = or(lt(auditLog.at, when), and(eq(auditLog.at, when), lt(auditLog.id, at.id)));
      if (older) where.push(older);
    }
    const rows = await createDb(c.env.DB)
      .select()
      .from(auditLog)
      .where(and(...where))
      .orderBy(desc(auditLog.at), desc(auditLog.id))
      .limit(q.limit + 1);
    return c.json(
      toPage(rows, q.limit, toAuditEntry, (r) => encodeTimeCursor(r.at.getTime(), r.id)),
      200,
    );
  },
);
