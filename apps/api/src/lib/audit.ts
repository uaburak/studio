import {
  type AuditAction,
  type AuditActorKind,
  type AuditEntityType,
  AuditEntry,
  DEFAULT_TENANT_ID,
} from "@studio/contract";
import { eq, sql } from "drizzle-orm";
import type { BatchItem } from "drizzle-orm/batch";
import type { Db } from "../db/client.ts";
import { auditLog, devices, users } from "../db/schema.ts";
import type { Principal } from "../middleware/access.ts";
import { newId } from "./ids.ts";

/*
 * Audit log (paket 1.3). Every recorded action goes into `audit_log` in the SAME D1 batch as the
 * write it describes (a batch is one transaction): the entry never exists without the change, nor
 * the change without the entry. Where the write is conditional (compare-and-set), the entry is
 * built with `whenChanged` and placed right after that statement: it is inserted only when the
 * statement changed a row (`changes() > 0`, evaluated on the same connection inside the batch).
 *
 * The actor is resolved from the request's principal: the Mac itself (`local`), a paired device
 * (its name), an account session (the account's name; only `sus_` requests read `users`) or the
 * worker. The label is copied, so the entry stays readable after the device or account is gone.
 *
 * `detail` is small and NEVER carries a secret: `safeDetail` drops any key that looks like one
 * and caps the size. Retention: none yet, entries are kept indefinitely.
 */

export interface AuditActor {
  kind: AuditActorKind;
  id: string | null;
  label: string | null;
  tenantId: string;
}

export interface AuditFact {
  action: AuditAction;
  entityType: AuditEntityType;
  entityId: string | null;
  brandId?: string | null;
  detail?: Record<string, unknown>;
}

export const MAC_ACTOR: AuditActor = {
  kind: "local",
  id: null,
  label: "Mac",
  tenantId: DEFAULT_TENANT_ID,
};

export const WORKER_ACTOR: AuditActor = {
  kind: "worker",
  id: null,
  label: "Worker",
  tenantId: DEFAULT_TENANT_ID,
};

/** A paired device as the actor (pairing itself: the new device is who claimed it). */
export function deviceActor(device: { id: string; name: string }): AuditActor {
  return { kind: "device", id: device.id, label: device.name, tenantId: DEFAULT_TENANT_ID };
}

/**
 * The actor of a worker route (`/api/worker/*`): the worker token's id and name when the worker
 * used its own token (`swt_…`), otherwise the shared "Worker".
 */
export function workerActorOf(principal: Principal | undefined): AuditActor {
  if (principal?.kind !== "worker" || !principal.workerTokenId) return WORKER_ACTOR;
  return {
    kind: "worker",
    id: principal.workerTokenId,
    label: principal.name ?? WORKER_ACTOR.label,
    tenantId: principal.tenantId,
  };
}

/** The actor behind a request. Public routes (no principal) count as the Mac. */
export async function auditActor(db: Db, principal: Principal | undefined): Promise<AuditActor> {
  switch (principal?.kind) {
    case "device": {
      const row = await db.query.devices.findFirst({
        columns: { name: true },
        where: eq(devices.id, principal.deviceId),
      });
      return deviceActor({ id: principal.deviceId, name: row?.name ?? "" });
    }
    case "user": {
      const row = await db.query.users.findFirst({
        columns: { name: true },
        where: eq(users.id, principal.userId),
      });
      return {
        kind: "user",
        id: principal.userId,
        label: row?.name ?? null,
        tenantId: principal.tenantId,
      };
    }
    case "worker":
      return workerActorOf(principal);
    // The Mac's mirror (cloud mode): recorded as a worker with the mirror token's name.
    case "mirror":
      return {
        kind: "worker",
        id: principal.mirrorTokenId,
        label: principal.name,
        tenantId: principal.tenantId,
      };
    default:
      return MAC_ACTOR;
  }
}

/** Keys that could hold a secret never reach `detail`, at any depth. */
const SECRET_KEY = /token|secret|password|passwd|ciphertext|credential|hint|apikey|api_key|^key$/i;
/** Larger details are replaced by a marker (an entry is a fact, not a payload). */
const MAX_DETAIL_CHARS = 2000;

export function safeDetail(detail: Record<string, unknown> | undefined): Record<string, unknown> {
  const clean = (value: unknown, depth: number): unknown => {
    if (Array.isArray(value)) return value.slice(0, 50).map((v) => clean(v, depth + 1));
    if (value && typeof value === "object") {
      if (depth > 3) return null;
      const out: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(value)) {
        if (SECRET_KEY.test(k) || v === undefined) continue;
        out[k] = clean(v, depth + 1);
      }
      return out;
    }
    if (typeof value === "string") return value.length > 300 ? `${value.slice(0, 300)}…` : value;
    return value;
  };
  const out = (clean(detail ?? {}, 0) ?? {}) as Record<string, unknown>;
  return JSON.stringify(out).length > MAX_DETAIL_CHARS ? { truncated: true } : out;
}

/**
 * The statement recording `fact` (to run in the batch of the write itself). `whenChanged`: only
 * if the statement right before it in the batch changed a row.
 */
export function auditStatement(
  db: Db,
  actor: AuditActor,
  fact: AuditFact,
  opts: { at?: Date; whenChanged?: boolean } = {},
): BatchItem<"sqlite"> {
  const row = {
    id: newId(),
    tenantId: actor.tenantId,
    at: opts.at ?? new Date(),
    actorKind: actor.kind,
    actorId: actor.id,
    actorLabel: actor.label,
    action: fact.action,
    brandId: fact.brandId ?? null,
    entityType: fact.entityType,
    entityId: fact.entityId,
    detail: safeDetail(fact.detail),
  };
  if (!opts.whenChanged) return db.insert(auditLog).values(row);
  // INSERT … SELECT lists every column in the table's order (schema.ts): keep these in step.
  return db.insert(auditLog).select(
    sql`select ${row.id}, ${row.tenantId}, ${row.at.getTime()}, ${row.actorKind}, ${row.actorId},
      ${row.actorLabel}, ${row.action}, ${row.brandId}, ${row.entityType}, ${row.entityId},
      ${JSON.stringify(row.detail)}
    where changes() > 0`,
  );
}

export function toAuditEntry(row: typeof auditLog.$inferSelect): AuditEntry {
  return AuditEntry.parse({
    id: row.id,
    tenantId: row.tenantId,
    at: row.at.toISOString(),
    actor: { kind: row.actorKind, id: row.actorId, label: row.actorLabel },
    action: row.action,
    brandId: row.brandId,
    entityType: row.entityType,
    entityId: row.entityId,
    detail: row.detail ?? {},
  });
}
