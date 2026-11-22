/**
 * Sessions: a random 256-bit token lives only in the cookie; D1 holds its SHA-256.
 * Lifetime is 30 days, sliding (renewed at most once an hour). Disabled users' sessions
 * are deleted when they are disabled, and the lookup also refuses them.
 */

import { randomToken, sha256Hex, TOKEN_RE } from "./crypto.ts";
import type { PortalSession, PortalUser, Role } from "./http.ts";

export const SESSION_COOKIE = "__Host-portal_session";
export const SESSION_TTL_MS = 30 * 24 * 3600_000;
/** How often a used session's expiry is pushed forward. */
export const SESSION_SLIDE_MS = 3600_000;

export function sessionCookie(token: string, maxAgeMs = SESSION_TTL_MS): string {
  return `${SESSION_COOKIE}=${token}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=${Math.floor(maxAgeMs / 1000)}`;
}

export const clearSessionCookie = () =>
  `${SESSION_COOKIE}=; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=0`;

export function readSessionToken(cookieHeader: string | undefined): string | null {
  if (!cookieHeader) return null;
  for (const part of cookieHeader.split(";")) {
    const [name, ...rest] = part.trim().split("=");
    if (name === SESSION_COOKIE) {
      const value = rest.join("=");
      return TOKEN_RE.test(value) ? value : null;
    }
  }
  return null;
}

export async function createSession(
  db: D1Database,
  userId: string,
  meta: { ip: string; ua: string | undefined },
  now = Date.now(),
): Promise<string> {
  const token = randomToken();
  await db
    .prepare(
      `INSERT INTO portal_sessions (id, user_id, token_hash, created_at, last_seen_at, expires_at, ip, ua)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .bind(
      crypto.randomUUID(),
      userId,
      await sha256Hex(token),
      now,
      now,
      now + SESSION_TTL_MS,
      meta.ip,
      meta.ua?.slice(0, 256) ?? null,
    )
    .run();
  return token;
}

export interface ResolvedSession {
  user: PortalUser;
  session: PortalSession;
  /** Set when the expiry was pushed forward: the cookie should be re-issued. */
  renewed: boolean;
}

export async function resolveSession(
  db: D1Database,
  token: string,
  now = Date.now(),
): Promise<ResolvedSession | null> {
  const row = await db
    .prepare(
      `SELECT s.id, s.user_id, s.expires_at, s.last_seen_at, u.role, u.email, u.name
       FROM portal_sessions s JOIN portal_users u ON u.id = s.user_id
       WHERE s.token_hash = ? AND s.expires_at > ? AND u.disabled_at IS NULL
         AND u.password_hash IS NOT NULL`,
    )
    .bind(await sha256Hex(token), now)
    .first<{
      id: string;
      user_id: string;
      expires_at: number;
      last_seen_at: number;
      role: Role;
      email: string;
      name: string;
    }>();
  if (!row) return null;
  let expiresAt = row.expires_at;
  let renewed = false;
  if (now - row.last_seen_at >= SESSION_SLIDE_MS) {
    expiresAt = now + SESSION_TTL_MS;
    renewed = true;
    await db
      .prepare("UPDATE portal_sessions SET last_seen_at = ?, expires_at = ? WHERE id = ?")
      .bind(now, expiresAt, row.id)
      .run();
  }
  return {
    user: { id: row.user_id, role: row.role, email: row.email, name: row.name },
    session: { id: row.id, userId: row.user_id, expiresAt },
    renewed,
  };
}

export async function deleteSession(db: D1Database, sessionId: string) {
  await db.prepare("DELETE FROM portal_sessions WHERE id = ?").bind(sessionId).run();
}

export async function deleteUserSessions(db: D1Database, userId: string) {
  await db.prepare("DELETE FROM portal_sessions WHERE user_id = ?").bind(userId).run();
}
