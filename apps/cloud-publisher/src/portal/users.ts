/** Portal users and invites (D1). */

import { randomToken, sha256Hex } from "./crypto.ts";
import type { Role } from "./http.ts";
import { deleteUserSessions } from "./session.ts";

export const INVITE_TTL_MS = 72 * 3600_000;
/** Where the web app opens an invite. The token sits in the fragment: never sent to a server. */
export const INVITE_PATH = "/app/davet#";

export interface UserRow {
  id: string;
  role: Role;
  email: string;
  name: string;
  password_hash: string | null;
  disabled_at: number | null;
  created_at: number;
}

/** What admins see about a user (never the hash). */
export function publicUser(row: UserRow) {
  return {
    id: row.id,
    role: row.role,
    email: row.email,
    name: row.name,
    status: row.disabled_at ? "disabled" : row.password_hash ? "active" : "invited",
    createdAt: new Date(row.created_at).toISOString(),
  } as const;
}

export const normalizeEmail = (email: string) => email.trim().toLowerCase();

export async function getUser(db: D1Database, id: string) {
  return db.prepare("SELECT * FROM portal_users WHERE id = ?").bind(id).first<UserRow>();
}

export async function getUserByEmail(db: D1Database, email: string) {
  return db
    .prepare("SELECT * FROM portal_users WHERE email = ?")
    .bind(normalizeEmail(email))
    .first<UserRow>();
}

export async function listUsers(db: D1Database) {
  const rows = await db
    .prepare("SELECT * FROM portal_users ORDER BY created_at, id")
    .all<UserRow>();
  return rows.results;
}

export async function hasAdmin(db: D1Database) {
  const row = await db.prepare("SELECT 1 AS one FROM portal_users WHERE role = 'admin'").first();
  return row !== null;
}

/** Inserts a user; null when the e-mail is taken. */
export async function createUser(
  db: D1Database,
  input: { role: Role; email: string; name: string; passwordHash?: string | null },
  now = Date.now(),
): Promise<UserRow | null> {
  const id = crypto.randomUUID();
  const result = await db
    .prepare(
      `INSERT INTO portal_users (id, role, email, name, password_hash, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT (email) DO NOTHING`,
    )
    .bind(
      id,
      input.role,
      normalizeEmail(input.email),
      input.name.trim(),
      input.passwordHash ?? null,
      now,
      now,
    )
    .run();
  if (!result.meta.changes) return null;
  return getUser(db, id);
}

/** Creates a fresh invite; any earlier unused invite of this user stops working. */
export async function createInvite(
  db: D1Database,
  userId: string,
  createdBy: string | null,
  now = Date.now(),
): Promise<{ token: string; expiresAt: number }> {
  const token = randomToken();
  const expiresAt = now + INVITE_TTL_MS;
  await db.batch([
    db
      .prepare("UPDATE portal_invites SET used_at = ? WHERE user_id = ? AND used_at IS NULL")
      .bind(now, userId),
    db
      .prepare(
        `INSERT INTO portal_invites (id, user_id, token_hash, created_by, created_at, expires_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .bind(crypto.randomUUID(), userId, await sha256Hex(token), createdBy, now, expiresAt),
  ]);
  return { token, expiresAt };
}

export interface LiveInvite {
  inviteId: string;
  user: UserRow;
}

/** An unused, unexpired invite of an enabled user, or null. */
export async function findLiveInvite(
  db: D1Database,
  token: string,
  now = Date.now(),
): Promise<LiveInvite | null> {
  const row = await db
    .prepare(
      `SELECT i.id AS invite_id, u.* FROM portal_invites i JOIN portal_users u ON u.id = i.user_id
       WHERE i.token_hash = ? AND i.used_at IS NULL AND i.expires_at > ? AND u.disabled_at IS NULL`,
    )
    .bind(await sha256Hex(token), now)
    .first<UserRow & { invite_id: string }>();
  if (!row) return null;
  const { invite_id, ...user } = row;
  return { inviteId: invite_id, user };
}

/**
 * Uses the invite and sets the password in one batch. The `used_at IS NULL` guard makes
 * a second, concurrent accept a no-op (returns false). Every existing session of the user
 * is dropped: an invite doubles as a password reset.
 */
export async function acceptInvite(
  db: D1Database,
  invite: LiveInvite,
  passwordHash: string,
  now = Date.now(),
): Promise<boolean> {
  const used = await db
    .prepare("UPDATE portal_invites SET used_at = ? WHERE id = ? AND used_at IS NULL")
    .bind(now, invite.inviteId)
    .run();
  if (!used.meta.changes) return false;
  await deleteUserSessions(db, invite.user.id);
  await db
    .prepare("UPDATE portal_users SET password_hash = ?, updated_at = ? WHERE id = ?")
    .bind(passwordHash, now, invite.user.id)
    .run();
  return true;
}

/** Disables a user: their sessions end at once and their open invites stop working. */
export async function disableUser(db: D1Database, userId: string, now = Date.now()) {
  await db.batch([
    db
      .prepare("UPDATE portal_users SET disabled_at = ?, updated_at = ? WHERE id = ?")
      .bind(now, now, userId),
    db.prepare("DELETE FROM portal_sessions WHERE user_id = ?").bind(userId),
    db
      .prepare("UPDATE portal_invites SET used_at = ? WHERE user_id = ? AND used_at IS NULL")
      .bind(now, userId),
  ]);
}

export async function enableUser(db: D1Database, userId: string, now = Date.now()) {
  await db
    .prepare("UPDATE portal_users SET disabled_at = NULL, updated_at = ? WHERE id = ?")
    .bind(now, userId)
    .run();
}

export async function brandsOf(db: D1Database, userId: string) {
  const rows = await db
    .prepare(
      `SELECT b.id, b.name FROM portal_customers c JOIN portal_brands b ON b.id = c.brand_id
       WHERE c.user_id = ? ORDER BY b.name, b.id`,
    )
    .bind(userId)
    .all<{ id: string; name: string }>();
  return rows.results;
}
