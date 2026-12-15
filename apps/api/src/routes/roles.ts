import { createRoute } from "@hono/zod-openapi";
import {
  ApiErrorBody,
  cleanPermissions,
  DEFAULT_TENANT_ID,
  Role,
  RoleList,
  RoleUpdate,
} from "@studio/contract";
import { and, asc, eq } from "drizzle-orm";
import { createDb, type Db } from "../db/client.ts";
import { roles, users } from "../db/schema.ts";
import { auditActor, auditStatement } from "../lib/audit.ts";
import { notFound } from "../lib/errors.ts";
import { type RoleRow, roleUserCounts, toRole } from "../lib/roles.ts";
import { createRouter, errors, IdParams, json, jsonBody } from "../lib/router.ts";
import { requireOwner } from "../middleware/access.ts";
import { closeAccountStreams } from "./jobs.ts";

/*
 * Roles (0190, Ayarlar → Kullanıcılar ve roller), for the owner only: the two fixed roles, Admin
 * and Müşteri, and their permissions (contract roles.ts). Only the permissions change. Every
 * request of an Admin or customer session is checked against them (middleware/access.ts).
 */

const tags = ["Roles"];
const forbidden = json(ApiErrorBody, "Not the owner.");

export const roleRoutes = createRouter();
roleRoutes.use("/api/roles", requireOwner);
roleRoutes.use("/api/roles/*", requireOwner);

async function requireRole(db: Db, id: string): Promise<RoleRow> {
  const [row] = await db
    .select()
    .from(roles)
    .where(and(eq(roles.id, id), eq(roles.tenantId, DEFAULT_TENANT_ID)))
    .limit(1);
  if (!row) throw notFound("role", id);
  return row;
}

async function one(db: Db, id: string): Promise<Role> {
  const counts = await roleUserCounts(db);
  return toRole(await requireRole(db, id), counts.get(id) ?? 0);
}

roleRoutes.openapi(
  createRoute({
    method: "get",
    path: "/api/roles",
    tags,
    summary: "Roles of the agency and customer sides (owner)",
    responses: { 200: json(RoleList, "Built-in roles first, then by name."), 403: forbidden },
  }),
  async (c) => {
    const db = createDb(c.env.DB);
    const rows = await db
      .select()
      .from(roles)
      .where(eq(roles.tenantId, DEFAULT_TENANT_ID))
      .orderBy(asc(roles.kind), asc(roles.createdAt), asc(roles.name));
    const counts = await roleUserCounts(db);
    const items = rows
      .map((r) => toRole(r, counts.get(r.id) ?? 0))
      .sort((a, b) => Number(b.system) - Number(a.system));
    return c.json({ items }, 200);
  },
);

roleRoutes.openapi(
  createRoute({
    method: "patch",
    path: "/api/roles/{id}",
    tags,
    summary: "Change a role's permissions (owner)",
    description:
      "`permissions` replaces the whole set. Takes effect on the next request of every account with the role.",
    request: { params: IdParams, body: jsonBody(RoleUpdate) },
    responses: {
      200: json(Role, "The role."),
      400: errors[400],
      403: forbidden,
      404: errors[404],
    },
  }),
  async (c) => {
    const { id } = c.req.valid("param");
    const input = c.req.valid("json");
    const db = createDb(c.env.DB);
    const current = await requireRole(db, id);
    const now = new Date();
    const permissions = cleanPermissions(current.kind, input.permissions);
    const actor = await auditActor(db, c.get("principal"));
    await db.batch([
      db
        .update(roles)
        .set({ permissions: JSON.stringify(permissions), updatedAt: now })
        .where(eq(roles.id, id)),
      auditStatement(
        db,
        actor,
        {
          action: "role.update",
          entityType: "role",
          entityId: id,
          detail: { name: current.name, permissions },
        },
        { at: now },
      ),
    ]);
    // Open streams of its accounts were authorized under the old permissions.
    const holders = await db
      .select({ id: users.id })
      .from(users)
      .where(and(eq(users.tenantId, DEFAULT_TENANT_ID), eq(users.role, current.kind)));
    for (const h of holders) await closeAccountStreams(c.env, { userId: h.id });
    return c.json(await one(db, id), 200);
  },
);
