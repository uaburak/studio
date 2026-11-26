import {
  DEFAULT_TENANT_ID,
  WORKER_TOKEN_PREFIX,
  WORKER_TOKEN_RE,
  type WorkerToken,
} from "@studio/contract";
import { eq } from "drizzle-orm";
import { createDb } from "../db/client.ts";
import { workerTokens } from "../db/schema.ts";
import { authenticateWorker, bearerToken } from "../hub/auth.ts";
import { randomToken, sha256Hex } from "./crypto.ts";
import { isCloud, type ModeEnv } from "./mode.ts";

/*
 * Worker credentials (cloud preparation). Two kinds:
 *
 * - `swt_…` tokens from `worker_tokens` (one per worker, revocable, minted by the owner): looked up
 *   by SHA-256, never stored in the clear. Accepted in both modes.
 * - the shared `WORKER_TOKEN` environment secret the Mac app hands its worker: LOCAL MODE ONLY,
 *   exactly as before. In cloud mode it is not accepted, whatever the environment holds.
 *
 * The table is read only when the bearer token has the `swt_` prefix, so a local API whose
 * database has not reached migration 0034 keeps serving its worker.
 */

export type WorkerTokenRow = typeof workerTokens.$inferSelect;

/** Who a worker request is. `workerTokenId` null: the shared local `WORKER_TOKEN`. */
export interface WorkerIdentity {
  workerTokenId: string | null;
  tenantId: string;
  /** The token's name ("Mac", "Bulut worker"); null for the shared local token. */
  name: string | null;
}

export type WorkerAuth =
  | { result: "ok"; worker: WorkerIdentity }
  | { result: "not_configured" }
  | { result: "denied" };

/** Do not write `last_seen_at` more often than this per token. */
const LAST_SEEN_RESOLUTION_MS = 60_000;

export const LEGACY_WORKER: WorkerIdentity = {
  workerTokenId: null,
  tenantId: DEFAULT_TENANT_ID,
  name: null,
};

/**
 * `swt_` + 43 base64url characters. Only such a token reads `worker_tokens`; anything else (a
 * device token, the shared WORKER_TOKEN) never does.
 */
export function isWorkerTokenShape(token: string): boolean {
  return WORKER_TOKEN_RE.test(token);
}

/** A live (not revoked) worker token behind `token`, or null. Touches `last_seen_at`. */
export async function resolveWorkerToken(
  db: D1Database,
  token: string,
  now = Date.now(),
): Promise<WorkerIdentity | null> {
  if (!WORKER_TOKEN_RE.test(token)) return null;
  const database = createDb(db);
  const row = await database.query.workerTokens.findFirst({
    where: eq(workerTokens.tokenHash, await sha256Hex(token)),
  });
  if (!row || row.revokedAt) return null;
  if (!row.lastSeenAt || now - row.lastSeenAt.getTime() > LAST_SEEN_RESOLUTION_MS) {
    await database
      .update(workerTokens)
      .set({ lastSeenAt: new Date(now) })
      .where(eq(workerTokens.id, row.id));
  }
  return { workerTokenId: row.id, tenantId: row.tenantId, name: row.name };
}

/**
 * The worker check behind /api/hub, /api/worker/* and the `worker` principal. `not_configured`
 * only in local mode, when no `WORKER_TOKEN` is set and the caller did not send an `swt_` token
 * (the routes answer 503 then, as before).
 */
export async function authenticateWorkerRequest(
  env: ModeEnv & { DB: D1Database; WORKER_TOKEN?: string | undefined },
  authorization: string | undefined | null,
): Promise<WorkerAuth> {
  const token = bearerToken(authorization);
  if (token !== null && isWorkerTokenShape(token)) {
    const worker = await resolveWorkerToken(env.DB, token);
    return worker ? { result: "ok", worker } : { result: "denied" };
  }
  if (isCloud(env)) return { result: "denied" };
  const legacy = await authenticateWorker(env.WORKER_TOKEN, authorization);
  if (legacy === "ok") return { result: "ok", worker: LEGACY_WORKER };
  return { result: legacy };
}

/** A fresh token (shown once) and the hash to store. */
export async function mintWorkerToken(): Promise<{ token: string; tokenHash: string }> {
  const token = `${WORKER_TOKEN_PREFIX}${randomToken(32)}`;
  return { token, tokenHash: await sha256Hex(token) };
}

export function toWorkerToken(row: WorkerTokenRow, connected: ReadonlySet<string>): WorkerToken {
  return {
    id: row.id,
    name: row.name,
    createdBy: row.createdBy,
    createdAt: row.createdAt.toISOString(),
    lastSeenAt: row.lastSeenAt ? row.lastSeenAt.toISOString() : null,
    revokedAt: row.revokedAt ? row.revokedAt.toISOString() : null,
    connected: !row.revokedAt && connected.has(row.id),
  };
}
