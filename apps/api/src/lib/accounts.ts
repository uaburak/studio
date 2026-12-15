import {
  type AccessCapability,
  type AccessInfo,
  AUTH_INVITE_TTL_MS,
  AUTH_SESSION_SLIDE_MS,
  AUTH_SESSION_TTL_MS,
  type AuthSession,
  DEFAULT_TENANT_ID,
  INVITE_TOKEN_PREFIX,
  isPlaceholderEmail,
  normalizeLoginIdentifier,
  normalizeUsername,
  placeholderEmail,
  type RoleKind,
  type RolePermissions,
  SESSION_TOKEN_PREFIX,
  SESSION_TOKEN_RE,
  type SessionPlatform,
  USER_ROLE_LABELS,
  type User,
  type UserRole,
} from "@studio/contract";
import { and, asc, eq, gt, inArray, isNull, lt, ne, or, sql } from "drizzle-orm";
import type { Db } from "../db/client.ts";
import { brands, userBrands, userInvites, userSessions, users } from "../db/schema.ts";
import { randomToken, sha256Hex } from "./crypto.ts";
import { conflict } from "./errors.ts";
import { newId } from "./ids.ts";
import { hashPassword } from "./passwords.ts";
import { resolveRole } from "./roles.ts";

/*
 * Accounts, sessions and invites (paket 1.1). Carried over from the customer panel branch
 * (`musteri-paneli`: portal/users.ts, portal/session.ts) onto drizzle and this API's tables,
 * with bearer tokens instead of cookies. Only SHA-256 hashes of tokens are stored.
 */

export type UserRow = typeof users.$inferSelect;
type SessionRow = typeof userSessions.$inferSelect;

/** Revoked or expired sessions are deleted this long after they ended. */
const SESSION_KEEP_MS = 30 * 24 * 3600_000;

export function userStatus(row: UserRow): User["status"] {
  if (row.disabledAt) return "disabled";
  return row.passwordHash ? "active" : "invited";
}

export function toUser(row: UserRow, brandIds: string[]): User {
  return {
    id: row.id,
    tenantId: row.tenantId,
    email: isPlaceholderEmail(row.email) ? null : row.email,
    username: row.username ?? null,
    name: row.name,
    role: row.role,
    status: userStatus(row),
    brandIds: row.role === "owner" ? [] : [...brandIds].sort(),
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

export function toAuthSession(row: SessionRow, currentId: string | null): AuthSession {
  return {
    id: row.id,
    deviceName: row.deviceName,
    platform: row.platform,
    createdAt: row.createdAt.toISOString(),
    lastSeenAt: row.lastSeenAt.toISOString(),
    expiresAt: row.expiresAt.toISOString(),
    current: row.id === currentId,
  };
}

export async function brandIdsOf(db: Db, userId: string): Promise<string[]> {
  const rows = await db
    .select({ brandId: userBrands.brandId })
    .from(userBrands)
    .where(eq(userBrands.userId, userId));
  return rows.map((r) => r.brandId);
}

/** Users with their brand ids, in two queries. */
export async function withBrands(db: Db, rows: UserRow[]): Promise<User[]> {
  if (rows.length === 0) return [];
  const links = await db
    .select()
    .from(userBrands)
    .where(
      inArray(
        userBrands.userId,
        rows.map((r) => r.id),
      ),
    );
  const byUser = new Map<string, string[]>();
  for (const link of links) {
    const list = byUser.get(link.userId) ?? [];
    list.push(link.brandId);
    byUser.set(link.userId, list);
  }
  return rows.map((r) => toUser(r, byUser.get(r.id) ?? []));
}

// --- usernames and sign-in identifiers (2026-12-04) ---------------------------------------------

/** SQL: the account whose username is `username` (any case); uses `users_username_unique`. */
export function usernameIs(username: string) {
  return sql`lower(${users.username}) = ${normalizeUsername(username)}`;
}

/** Another account (not `exceptId`) already signs in with this username (any case). */
export async function usernameTaken(db: Db, username: string, exceptId?: string): Promise<boolean> {
  const row = await db
    .select({ id: users.id })
    .from(users)
    .where(and(usernameIs(username), exceptId ? ne(users.id, exceptId) : undefined))
    .limit(1);
  return row.length > 0;
}

/**
 * The account a sign-in identifier names (a username, or an e-mail when it has `@`), and the
 * subject of its failure counter: the account's id when there is one (so the username and the
 * e-mail of one account share a counter), otherwise the normalized identifier. A placeholder
 * e-mail never names an account.
 */
export async function accountForIdentifier(
  db: Db,
  raw: string,
): Promise<{ user: UserRow | undefined; subject: string }> {
  const ident = normalizeLoginIdentifier(raw);
  let user: UserRow | undefined;
  if (ident.kind === "email") {
    if (!isPlaceholderEmail(ident.value)) {
      user = await db.query.users.findFirst({ where: eq(users.email, ident.value) });
    }
  } else if (ident.value.length > 0) {
    user = await db.query.users.findFirst({ where: usernameIs(ident.value) });
  }
  return { user, subject: user ? accountSubject(user.id) : `${ident.kind}:${ident.value}` };
}

/** The failure counter's subject of an existing account (sign-in, password checks). */
export function accountSubject(userId: string): string {
  return `user:${userId}`;
}

export const USERNAME_TAKEN_MESSAGE = "Bu kullanıcı adı zaten kullanılıyor.";
export const EMAIL_TAKEN_MESSAGE = "Bu e-posta ile bir hesap zaten var.";

/**
 * The row of a new account (`POST /api/users`, `POST /api/brands/{id}/users`). With a password it
 * is `active` at once; without one it waits for its invite. A username-only account gets the
 * placeholder e-mail. 409 when the e-mail or the username (any case) is taken; a concurrent
 * duplicate is stopped by the UNIQUE indexes (also 409, lib/errors.ts).
 */
export async function newAccountRow(
  db: Db,
  id: string,
  input: {
    name: string;
    role: UserRole;
    username?: string | undefined;
    email?: string | undefined;
    password?: string | undefined;
  },
  now: number,
): Promise<typeof users.$inferInsert> {
  if (input.email !== undefined) {
    const taken = await db.query.users.findFirst({
      columns: { id: true },
      where: eq(users.email, input.email),
    });
    if (taken) throw conflict(EMAIL_TAKEN_MESSAGE);
  }
  if (input.username !== undefined && (await usernameTaken(db, input.username))) {
    throw conflict(USERNAME_TAKEN_MESSAGE);
  }
  const passwordHash = input.password !== undefined ? await hashPassword(input.password) : null;
  return {
    id,
    tenantId: DEFAULT_TENANT_ID,
    email: input.email ?? placeholderEmail(id),
    username: input.username ?? null,
    name: input.name,
    role: input.role,
    passwordHash,
    passwordSetAt: passwordHash ? new Date(now) : null,
    createdAt: new Date(now),
    updatedAt: new Date(now),
  };
}

/**
 * Statements that give an account a new password set by someone else (the owner, a brand's
 * Admin): every session ends and open invites stop working, so only the new password signs in.
 */
export async function setPasswordStatements(db: Db, userId: string, password: string, now: number) {
  const passwordHash = await hashPassword(password);
  return [
    db
      .update(users)
      .set({ passwordHash, passwordSetAt: new Date(now), updatedAt: new Date(now) })
      .where(eq(users.id, userId)),
    revokeSessions(db, userId, now),
    retireInvites(db, userId, now),
  ] as const;
}

// --- what the account may do (`AuthMe.access`) --------------------------------------------------

const ROLE_CAPABILITIES: Record<UserRole, AccessCapability[]> = {
  owner: [
    "owner.settings",
    "brands.create",
    "studio",
    "users.manage",
    "brand.clients.manage",
    "brand.admins.manage",
    "brand.spend.read",
    "brand.spend.cap",
  ],
  // Since 2026-12-14 the owner alone manages accounts (Kullanıcılar ve Yetkiler).
  member: ["studio", "brand.spend.read"],
  client: ["client"],
};

/**
 * The account's role, label, brands (with names) and capabilities, for the apps to shape their
 * UI. Only accounts of the default tenant get the owner's or an admin's capabilities (the others
 * reach /api/auth/* only: access.ts TENANT RULE).
 */
export async function accessInfo(db: Db, row: UserRow, brandIds: string[]): Promise<AccessInfo> {
  const defaultTenant = row.tenantId === DEFAULT_TENANT_ID;
  const owner = row.role === "owner";
  const named =
    owner || brandIds.length === 0
      ? []
      : await db
          .select({ id: brands.id, name: brands.name })
          .from(brands)
          .where(and(inArray(brands.id, brandIds), eq(brands.tenantId, row.tenantId)))
          .orderBy(asc(brands.createdAt), asc(brands.id));
  const role =
    owner || !defaultTenant
      ? null
      : await resolveRole(db, row.role as RoleKind, row.roleId, row.tenantId);
  return {
    role: row.role,
    roleLabel: USER_ROLE_LABELS[row.role],
    allBrands: owner && defaultTenant,
    brands: named,
    capabilities: defaultTenant ? [...ROLE_CAPABILITIES[row.role]] : [],
    ...(role ? { permissions: role.permissions, roleName: role.name } : {}),
  };
}

// --- sessions -----------------------------------------------------------------------------------

export interface ResolvedSession {
  userId: string;
  tenantId: string;
  role: UserRole;
  brandIds: "all" | string[];
  sessionId: string;
  /** When the password was last checked on this session (ms; null: never recorded). */
  reauthAt: number | null;
  /** What the account's role allows (roles.ts); null for the owner (everything). */
  permissions: RolePermissions | null;
}

/**
 * The live session behind a `sus_` token: not revoked, not expired, its account enabled and with
 * a password. Pushes the expiry forward at most once per AUTH_SESSION_SLIDE_MS.
 */
export async function resolveSession(
  db: Db,
  token: string,
  now = Date.now(),
): Promise<ResolvedSession | null> {
  if (!SESSION_TOKEN_RE.test(token)) return null;
  const rows = await db
    .select({ session: userSessions, user: users })
    .from(userSessions)
    .innerJoin(users, eq(users.id, userSessions.userId))
    .where(
      and(
        eq(userSessions.tokenHash, await sha256Hex(token)),
        isNull(userSessions.revokedAt),
        gt(userSessions.expiresAt, new Date(now)),
        isNull(users.disabledAt),
      ),
    )
    .limit(1);
  const row = rows[0];
  if (!row?.user.passwordHash) return null;
  if (now - row.session.lastSeenAt.getTime() >= AUTH_SESSION_SLIDE_MS) {
    await db
      .update(userSessions)
      .set({ lastSeenAt: new Date(now), expiresAt: new Date(now + AUTH_SESSION_TTL_MS) })
      .where(and(eq(userSessions.id, row.session.id), isNull(userSessions.revokedAt)));
  }
  return {
    userId: row.user.id,
    tenantId: row.user.tenantId,
    role: row.user.role,
    brandIds: row.user.role === "owner" ? "all" : await brandIdsOf(db, row.user.id),
    sessionId: row.session.id,
    reauthAt: row.session.reauthedAt ? row.session.reauthedAt.getTime() : null,
    permissions:
      row.user.role === "owner"
        ? null
        : (await resolveRole(db, row.user.role as RoleKind, row.user.roleId, row.user.tenantId))
            .permissions,
  };
}

export interface IssuedSession {
  token: string;
  expiresAt: Date;
  sessionId: string;
}

/**
 * Statements that start a session (to run inside a batch with other writes). Every caller has just
 * checked the password (sign-in, invite, bootstrap), so the session counts as freshly
 * re-authenticated (cloud mode's step-up).
 */
export async function newSession(
  db: Db,
  userId: string,
  meta: { deviceName: string; platform: SessionPlatform },
  now = Date.now(),
) {
  const token = `${SESSION_TOKEN_PREFIX}${randomToken(32)}`;
  const id = newId();
  const expiresAt = new Date(now + AUTH_SESSION_TTL_MS);
  const insert = db.insert(userSessions).values({
    id,
    userId,
    tokenHash: await sha256Hex(token),
    deviceName: meta.deviceName,
    platform: meta.platform,
    createdAt: new Date(now),
    lastSeenAt: new Date(now),
    expiresAt,
    reauthedAt: new Date(now),
  });
  // Housekeeping: this user's sessions that ended long ago.
  const sweep = db
    .delete(userSessions)
    .where(
      and(
        eq(userSessions.userId, userId),
        or(
          lt(userSessions.expiresAt, new Date(now - SESSION_KEEP_MS)),
          lt(userSessions.revokedAt, new Date(now - SESSION_KEEP_MS)),
        ),
      ),
    );
  return { issued: { token, expiresAt, sessionId: id } satisfies IssuedSession, insert, sweep };
}

/** Ends every live session of the user (optionally all but one). */
export function revokeSessions(db: Db, userId: string, now: number, exceptSessionId?: string) {
  return db
    .update(userSessions)
    .set({ revokedAt: new Date(now) })
    .where(
      and(
        eq(userSessions.userId, userId),
        isNull(userSessions.revokedAt),
        exceptSessionId ? ne(userSessions.id, exceptSessionId) : undefined,
      ),
    );
}

// --- the last owner -----------------------------------------------------------------------------

/*
 * Son sahip kuralı: bir kez sahip hesabı kurulduktan sonra en az bir ETKİN sahip hesabı kalır.
 * Silmek, rolünü düşürmek ya da devre dışı bırakmak, ancak başka bir etkin sahip varken olur.
 * Yoksa bulut kipinde kimse sahip olarak giremez; rol de silinirse tek seferlik ilk kurulum
 * (POST /api/auth/bootstrap) yeniden açılır. Kural iki kipte de geçerli (kendi hesabını silme ucu
 * da aynı kuralı uygular).
 *
 * Kural SQL'in içinde: aşağıdaki koşul, hesabı değiştiren ifadenin WHERE'ine eklenir, böylece iki
 * eşzamanlı istek (iki sahibin birbirini silmesi) bile son sahibi götüremez. Ön denetim
 * (`isLastEnabledOwner`) yalnızca yan etkisiz, anlaşılır bir 409 içindir.
 */

export const LAST_OWNER_MESSAGE =
  "Son etkin sahip hesabı silinemez, rolü değiştirilemez ya da devre dışı bırakılamaz; önce başka bir sahip hesabı ekleyin.";

/**
 * SQL: an enabled `owner` account other than `userId` exists in the same tenant. Owners of another
 * tenant do not count: they cannot sign in to this one, so this one would be left without an owner.
 */
export function otherEnabledOwnerExists(userId: string, tenantId: string) {
  return sql`exists (select 1 from ${users} o where o.role = 'owner' and o.id <> ${userId} and o.tenant_id = ${tenantId} and o.disabled_at is null)`;
}

/** Whether an enabled `owner` account other than `userId` exists in `tenantId` (the pre-check). */
export async function hasOtherEnabledOwner(
  db: Db,
  userId: string,
  tenantId: string,
): Promise<boolean> {
  const other = await db
    .select({ id: users.id })
    .from(users)
    .where(
      and(
        eq(users.role, "owner"),
        ne(users.id, userId),
        eq(users.tenantId, tenantId),
        isNull(users.disabledAt),
      ),
    )
    .limit(1);
  return other.length > 0;
}

/** Whether `row` is an enabled owner with no other enabled owner beside it in its tenant. */
export async function isLastEnabledOwner(db: Db, row: UserRow): Promise<boolean> {
  if (row.role !== "owner" || row.disabledAt) return false;
  return !(await hasOtherEnabledOwner(db, row.id, row.tenantId));
}

// --- invites ------------------------------------------------------------------------------------

/**
 * A fresh invite: the user's earlier unused invites stop working. Returns the token (shown once)
 * and the statements to run in one batch.
 */
export async function newInvite(
  db: Db,
  userId: string,
  createdBy: string | null,
  now = Date.now(),
) {
  const token = `${INVITE_TOKEN_PREFIX}${randomToken(32)}`;
  const expiresAt = new Date(now + AUTH_INVITE_TTL_MS);
  const retire = db
    .update(userInvites)
    .set({ usedAt: new Date(now) })
    .where(and(eq(userInvites.userId, userId), isNull(userInvites.usedAt)));
  const insert = db.insert(userInvites).values({
    id: newId(),
    userId,
    codeHash: await sha256Hex(token),
    createdBy,
    createdAt: new Date(now),
    expiresAt,
  });
  return { token, expiresAt, retire, insert };
}

/** Marks the user's unused invites used (disabling an account). */
export function retireInvites(db: Db, userId: string, now: number) {
  return db
    .update(userInvites)
    .set({ usedAt: new Date(now) })
    .where(and(eq(userInvites.userId, userId), isNull(userInvites.usedAt)));
}

/** An unused, unexpired invite of an enabled account, with that account. */
export async function findLiveInvite(db: Db, tokenHash: string, now = Date.now()) {
  const rows = await db
    .select({ invite: userInvites, user: users })
    .from(userInvites)
    .innerJoin(users, eq(users.id, userInvites.userId))
    .where(
      and(
        eq(userInvites.codeHash, tokenHash),
        isNull(userInvites.usedAt),
        gt(userInvites.expiresAt, new Date(now)),
        isNull(users.disabledAt),
      ),
    )
    .limit(1);
  return rows[0] ?? null;
}
