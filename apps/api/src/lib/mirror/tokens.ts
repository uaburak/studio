import { MIRROR_TOKEN_PREFIX, MIRROR_TOKEN_RE, type MirrorToken } from "@studio/contract";
import { eq } from "drizzle-orm";
import { createDb } from "../../db/client.ts";
import { mirrorTokens } from "../../db/schema.ts";
import { randomToken, sha256Hex } from "../crypto.ts";

/*
 * Mirror tokens (`smt_…`, 0130): the Mac's credential for the cloud's /api/mirror/* endpoints and
 * for nothing else (middleware/access.ts enforces both directions). One per Mac, minted by the
 * owner after a password check, revocable; only the SHA-256 is stored. The table is read only for
 * an `smt_` bearer token.
 */

export type MirrorTokenRow = typeof mirrorTokens.$inferSelect;

export interface MirrorIdentity {
  mirrorTokenId: string;
  tenantId: string;
  name: string;
}

const LAST_SEEN_RESOLUTION_MS = 60_000;

/** `smt_` + 43 base64url characters. */
export function isMirrorTokenShape(token: string): boolean {
  return MIRROR_TOKEN_RE.test(token);
}

/** Looks like a mirror token at all (its prefix): refused everywhere but /api/mirror/*. */
export function hasMirrorPrefix(token: string): boolean {
  return token.startsWith(MIRROR_TOKEN_PREFIX);
}

/** A live (not revoked) mirror token behind `token`, or null. Touches `last_seen_at`. */
export async function resolveMirrorToken(
  db: D1Database,
  token: string,
  now = Date.now(),
): Promise<MirrorIdentity | null> {
  if (!isMirrorTokenShape(token)) return null;
  const database = createDb(db);
  const row = await database.query.mirrorTokens.findFirst({
    where: eq(mirrorTokens.tokenHash, await sha256Hex(token)),
  });
  if (!row || row.revokedAt) return null;
  if (!row.lastSeenAt || now - row.lastSeenAt.getTime() > LAST_SEEN_RESOLUTION_MS) {
    await database
      .update(mirrorTokens)
      .set({ lastSeenAt: new Date(now) })
      .where(eq(mirrorTokens.id, row.id));
  }
  return { mirrorTokenId: row.id, tenantId: row.tenantId, name: row.name };
}

/**
 * A Mac mirrors to this cloud: a live mirror token that was used at least once (the Mac's loop
 * touches `last_seen_at`). Production requests then go to `mac_requests`; before that (the Mac
 * still connects as a worker) they stay `content.generate` jobs.
 */
export async function mirrorActive(db: D1Database): Promise<boolean> {
  const row = await db
    .prepare(
      "SELECT 1 AS ok FROM mirror_tokens WHERE revoked_at IS NULL AND last_seen_at IS NOT NULL LIMIT 1",
    )
    .first();
  return row !== null;
}

export async function mintMirrorToken(): Promise<{ token: string; tokenHash: string }> {
  const token = `${MIRROR_TOKEN_PREFIX}${randomToken(32)}`;
  return { token, tokenHash: await sha256Hex(token) };
}

export function toMirrorToken(row: MirrorTokenRow): MirrorToken {
  const iso = (d: Date | null) => (d ? d.toISOString() : null);
  return {
    id: row.id,
    name: row.name,
    createdBy: row.createdBy,
    createdAt: row.createdAt.toISOString(),
    lastSeenAt: iso(row.lastSeenAt),
    revokedAt: iso(row.revokedAt),
  };
}
