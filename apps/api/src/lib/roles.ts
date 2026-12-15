import {
  cleanPermissions,
  DEFAULT_TENANT_ID,
  fullPermissions,
  type Role,
  type RoleKind,
  type RolePermissions,
  SYSTEM_ROLE_IDS,
} from "@studio/contract";
import { and, eq, sql } from "drizzle-orm";
import type { Db } from "../db/client.ts";
import { roles, users } from "../db/schema.ts";

/*
 * ROLES (0190, "Roller ve yetkiler"): what an agency (`member`) or customer (`client`) account
 * may do, area by area (contract roles.ts). `users.role_id` null = the side's built-in role
 * (SYSTEM_ROLE_IDS). The owner has no role: everything.
 */

export type RoleRow = typeof roles.$inferSelect;

export function parsePermissions(kind: RoleKind, text: string): RolePermissions {
  try {
    const raw = JSON.parse(text) as unknown;
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
    return cleanPermissions(kind, raw as RolePermissions);
  } catch {
    return {};
  }
}

export function toRole(row: RoleRow, userCount: number): Role {
  return {
    id: row.id,
    name: row.name,
    description: row.description,
    kind: row.kind,
    system: row.system,
    permissions: parsePermissions(row.kind, row.permissions),
    userCount,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

export interface ResolvedRole {
  id: string;
  name: string;
  permissions: RolePermissions;
}

/**
 * The role an account of `kind` works with: its own (`roleId`), else the built-in one of its side
 * (when the migration's row is missing, e.g. another tenant: every action, as before roles).
 */
export async function resolveRole(
  db: Db,
  kind: RoleKind,
  roleId: string | null,
  tenantId: string,
): Promise<ResolvedRole> {
  for (const id of roleId ? [roleId, SYSTEM_ROLE_IDS[kind]] : [SYSTEM_ROLE_IDS[kind]]) {
    const [row] = await db
      .select()
      .from(roles)
      .where(and(eq(roles.id, id), eq(roles.tenantId, tenantId), eq(roles.kind, kind)))
      .limit(1);
    if (row)
      return { id: row.id, name: row.name, permissions: parsePermissions(kind, row.permissions) };
  }
  return {
    id: SYSTEM_ROLE_IDS[kind],
    name: kind === "member" ? "Admin" : "Müşteri",
    permissions: fullPermissions(kind),
  };
}

/** Accounts per role (null role_id counts for the side's built-in role). */
export async function roleUserCounts(db: Db): Promise<Map<string, number>> {
  const rows = await db
    .select({
      roleId: sql<string>`coalesce(${users.roleId}, case ${users.role} when 'member' then ${SYSTEM_ROLE_IDS.member} else ${SYSTEM_ROLE_IDS.client} end)`,
      n: sql<number>`count(*)`,
    })
    .from(users)
    .where(and(eq(users.tenantId, DEFAULT_TENANT_ID), sql`${users.role} <> 'owner'`))
    .groupBy(sql`1`);
  return new Map(rows.map((r) => [r.roleId, Number(r.n)]));
}
