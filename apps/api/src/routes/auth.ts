import { createRoute, z } from "@hono/zod-openapi";
import {
  AccountDeleteRequest,
  ApiErrorBody,
  AUTH_REAUTH_WINDOW_MS,
  AuthMe,
  AuthSessionList,
  BootstrapRequest,
  DEFAULT_TENANT_ID,
  EntityId,
  INVITE_TOKEN_RE,
  InviteAcceptRequest,
  InviteInspection,
  InviteInspectRequest,
  LoginRequest,
  maskEmail,
  PasswordChange,
  ReauthRequest,
  ReauthResult,
  SessionIssued,
} from "@studio/contract";
import { and, desc, eq, gt, isNull, ne, sql } from "drizzle-orm";
import type { Context } from "hono";
import { createDb, type Db } from "../db/client.ts";
import { userInvites, userSessions, users } from "../db/schema.ts";
import { tokensMatch } from "../hub/auth.ts";
import {
  accessInfo,
  brandIdsOf,
  findLiveInvite,
  newSession,
  revokeSessions,
  toAuthSession,
  toUser,
  type UserRow,
} from "../lib/accounts.ts";
import { auditStatement } from "../lib/audit.ts";
import { sha256Hex } from "../lib/crypto.ts";
import { errorBody, notFound } from "../lib/errors.ts";
import { newId } from "../lib/ids.ts";
import { isCloud } from "../lib/mode.ts";
import { dummyPasswordHash, hashPassword, verifyPassword } from "../lib/passwords.ts";
import { clear, RULES, release, reserve, sweep } from "../lib/rate-limit.ts";
import { type AppEnv, createRouter, errors, json, jsonBody } from "../lib/router.ts";
import { clientAddress, requireUser } from "../middleware/access.ts";
import { closeAccountStreams } from "./jobs.ts";

/*
 * Sign-in, invites and the caller's own sessions (paket 1.1). The clients are apps (Mac,
 * iPhone, web, the customer app), so a session is a bearer token (`sus_…`), not a cookie: no
 * CSRF or Turnstile here. Every failed sign-in looks the same ("e-posta ya da parola hatalı"),
 * whether the account exists, has no password yet, is disabled or the password is wrong, and
 * costs the same PBKDF2 work. Rate limits: src/lib/rate-limit.ts.
 */

const tags = ["Accounts"];

const WRONG_LOGIN = "E-posta ya da parola hatalı.";
const BAD_INVITE = "Davet bağlantısı geçersiz, kullanılmış ya da süresi dolmuş.";
const TOO_MANY = "Çok fazla başarısız deneme. Biraz bekleyip yeniden deneyin.";

const unauthorized = json(ApiErrorBody, "Wrong credentials or invite (`unauthorized`).");
const rateLimited = json(ApiErrorBody, "Too many failed attempts (`rate_limited`, Retry-After).");
const forbidden = json(ApiErrorBody, "Not an account session (`forbidden`).");

function tooMany(c: Context<AppEnv>, retryAfterSeconds: number) {
  return c.json(errorBody("rate_limited", TOO_MANY), 429, {
    "Retry-After": String(retryAfterSeconds),
  });
}

/** The account session making the request (`requireUser` ran before). */
function sessionOf(c: Context<AppEnv>) {
  const principal = c.get("principal");
  if (principal?.kind !== "user") throw new Error("requireUser did not run");
  return principal;
}

async function issued(db: Db, user: UserRow, token: string, expiresAt: Date) {
  return SessionIssued.parse({
    token,
    expiresAt: expiresAt.toISOString(),
    user: toUser(user, await brandIdsOf(db, user.id)),
  });
}

export const authRoutes = createRouter();

for (const path of [
  "/api/auth/me",
  "/api/auth/logout",
  "/api/auth/password",
  "/api/auth/reauth",
  "/api/auth/account/delete",
]) {
  authRoutes.use(path, requireUser);
}
authRoutes.use("/api/auth/sessions", requireUser);
// Cloud mode only: in local mode the route does not exist (404 before body validation).
authRoutes.use("/api/auth/bootstrap", async (c, next) => {
  if (!isCloud(c.env)) {
    return c.json(errorBody("not_found", `no route for ${c.req.method} ${c.req.path}`), 404);
  }
  await next();
});
authRoutes.use("/api/auth/sessions/*", requireUser);

authRoutes.openapi(
  createRoute({
    method: "post",
    path: "/api/auth/login",
    tags,
    summary: "Sign in with e-mail and password (public, rate-limited)",
    description:
      "Returns a session token (`sus_…`, shown only here) for `Authorization: Bearer`. 30 days, sliding. A wrong password, an unknown e-mail, an account without a password and a disabled account all answer the same 401. Only failed attempts count towards the limits (per e-mail and per client address); a successful sign-in clears the e-mail's counter.",
    request: { body: jsonBody(LoginRequest) },
    responses: {
      200: json(SessionIssued, "Signed in."),
      400: errors[400],
      401: unauthorized,
      429: rateLimited,
    },
  }),
  async (c) => {
    const input = c.req.valid("json");
    const db = createDb(c.env.DB);
    const now = Date.now();
    const ip = clientAddress(c);

    const byClient = await reserve(db, RULES.loginClient, ip, now);
    if (!byClient.ok) return tooMany(c, byClient.retryAfterSeconds);
    const byEmail = await reserve(db, RULES.loginEmail, input.email, now);
    if (!byEmail.ok) {
      await release(db, RULES.loginClient, ip);
      return tooMany(c, byEmail.retryAfterSeconds);
    }

    const user = await db.query.users.findFirst({ where: eq(users.email, input.email) });
    const usable = user?.passwordHash && !user.disabledAt ? user : null;
    // Same PBKDF2 cost for unknown, uninvited, disabled and real accounts.
    const ok = await verifyPassword(
      input.password,
      usable?.passwordHash ?? (await dummyPasswordHash()),
    );
    if (!usable || !ok) {
      await sweep(db, now);
      return c.json(errorBody("unauthorized", WRONG_LOGIN), 401);
    }

    await Promise.all([
      clear(db, RULES.loginEmail, input.email),
      release(db, RULES.loginClient, ip),
    ]);
    const session = await newSession(db, usable.id, input, now);
    await db.batch([session.sweep, session.insert]);
    return c.json(await issued(db, usable, session.issued.token, session.issued.expiresAt), 200);
  },
);

authRoutes.openapi(
  createRoute({
    method: "post",
    path: "/api/auth/invites/inspect",
    tags,
    summary: "Check an invite before accepting it (public, rate-limited)",
    description:
      "Says whether the invite is still usable and for whom (name, masked e-mail). Unknown, used and expired invites count towards the client address's limit.",
    request: { body: jsonBody(InviteInspectRequest) },
    responses: {
      200: json(InviteInspection, "The invite."),
      400: errors[400],
      429: rateLimited,
    },
  }),
  async (c) => {
    const { token } = c.req.valid("json");
    const db = createDb(c.env.DB);
    const now = Date.now();
    const ip = clientAddress(c);
    const slot = await reserve(db, RULES.inviteClient, ip, now);
    if (!slot.ok) return tooMany(c, slot.retryAfterSeconds);
    const live = INVITE_TOKEN_RE.test(token)
      ? await findLiveInvite(db, await sha256Hex(token), now)
      : null;
    if (!live) {
      await sweep(db, now);
      return c.json(
        InviteInspection.parse({ valid: false, name: null, email: null, expiresAt: null }),
        200,
      );
    }
    await release(db, RULES.inviteClient, ip);
    return c.json(
      InviteInspection.parse({
        valid: true,
        name: live.user.name,
        email: maskEmail(live.user.email),
        expiresAt: live.invite.expiresAt.toISOString(),
      }),
      200,
    );
  },
);

authRoutes.openapi(
  createRoute({
    method: "post",
    path: "/api/auth/invites/accept",
    tags,
    summary: "Accept an invite: set the password and sign in (public, rate-limited)",
    description:
      "Single use: of two concurrent accepts only one wins. Sets the account's password (an invite doubles as a password reset), ends all its other sessions and returns a new one.",
    request: { body: jsonBody(InviteAcceptRequest) },
    responses: {
      200: json(SessionIssued, "Password set, signed in."),
      400: errors[400],
      401: unauthorized,
      429: rateLimited,
    },
  }),
  async (c) => {
    const input = c.req.valid("json");
    const db = createDb(c.env.DB);
    const now = Date.now();
    const ip = clientAddress(c);
    const slot = await reserve(db, RULES.inviteClient, ip, now);
    if (!slot.ok) return tooMany(c, slot.retryAfterSeconds);
    const wrong = async () => {
      await sweep(db, now);
      return c.json(errorBody("unauthorized", BAD_INVITE), 401);
    };
    if (!INVITE_TOKEN_RE.test(input.token)) return wrong();
    const tokenHash = await sha256Hex(input.token);
    const live = await findLiveInvite(db, tokenHash, now);
    if (!live) return wrong();
    const passwordHash = await hashPassword(input.password);

    // The conditional update is the acceptance: a concurrent second accept finds used_at set.
    const claimed = await db
      .update(userInvites)
      .set({ usedAt: new Date(now) })
      .where(
        and(
          eq(userInvites.id, live.invite.id),
          isNull(userInvites.usedAt),
          gt(userInvites.expiresAt, new Date(now)),
        ),
      )
      .returning({ userId: userInvites.userId });
    const userId = claimed[0]?.userId;
    if (!userId) return wrong();

    const session = await newSession(db, userId, input, now);
    await db.batch([
      db
        .update(users)
        .set({ passwordHash, updatedAt: new Date(now) })
        .where(eq(users.id, userId)),
      revokeSessions(db, userId, now),
      session.sweep,
      session.insert,
      auditStatement(
        db,
        {
          kind: "user",
          id: userId,
          label: live.user.name,
          tenantId: live.user.tenantId,
        },
        {
          action: "user.invite_accept",
          entityType: "user",
          entityId: userId,
          detail: { name: live.user.name, role: live.user.role, platform: input.platform },
        },
        { at: new Date(now) },
      ),
    ]);
    await release(db, RULES.inviteClient, ip);
    // The account's earlier sessions ended above; the new one has opened nothing yet.
    await closeAccountStreams(c.env, { userId });
    const user = await db.query.users.findFirst({ where: eq(users.id, userId) });
    if (!user) throw notFound("user", userId);
    return c.json(await issued(db, user, session.issued.token, session.issued.expiresAt), 200);
  },
);

authRoutes.openapi(
  createRoute({
    method: "get",
    path: "/api/auth/me",
    tags,
    summary: "The signed-in account and this session",
    responses: { 200: json(AuthMe, "The account."), 403: forbidden },
  }),
  async (c) => {
    const principal = sessionOf(c);
    const db = createDb(c.env.DB);
    const [user, session] = await Promise.all([
      db.query.users.findFirst({ where: eq(users.id, principal.userId) }),
      db.query.userSessions.findFirst({ where: eq(userSessions.id, principal.sessionId) }),
    ]);
    if (!user || !session) throw notFound("session", principal.sessionId);
    const brandIds = await brandIdsOf(db, user.id);
    return c.json(
      AuthMe.parse({
        user: toUser(user, brandIds),
        session: toAuthSession(session, principal.sessionId),
        access: await accessInfo(db, user, brandIds),
      }),
      200,
    );
  },
);

authRoutes.openapi(
  createRoute({
    method: "post",
    path: "/api/auth/logout",
    tags,
    summary: "End this session",
    responses: { 204: { description: "Signed out." }, 403: forbidden },
  }),
  async (c) => {
    const principal = sessionOf(c);
    await createDb(c.env.DB)
      .update(userSessions)
      .set({ revokedAt: new Date() })
      .where(and(eq(userSessions.id, principal.sessionId), isNull(userSessions.revokedAt)));
    await closeAccountStreams(c.env, { sessionIds: [principal.sessionId] });
    return c.body(null, 204);
  },
);

authRoutes.openapi(
  createRoute({
    method: "get",
    path: "/api/auth/sessions",
    tags,
    summary: "The account's live sessions",
    responses: { 200: json(AuthSessionList, "Newest first."), 403: forbidden },
  }),
  async (c) => {
    const principal = sessionOf(c);
    const rows = await createDb(c.env.DB)
      .select()
      .from(userSessions)
      .where(
        and(
          eq(userSessions.userId, principal.userId),
          isNull(userSessions.revokedAt),
          gt(userSessions.expiresAt, new Date()),
        ),
      )
      .orderBy(desc(userSessions.createdAt), desc(userSessions.id));
    return c.json(
      AuthSessionList.parse({ items: rows.map((r) => toAuthSession(r, principal.sessionId)) }),
      200,
    );
  },
);

authRoutes.openapi(
  createRoute({
    method: "delete",
    path: "/api/auth/sessions/{id}",
    tags,
    summary: "End one of the account's sessions",
    description: "Only the caller's own sessions; someone else's answers 404.",
    request: { params: z.object({ id: EntityId }) },
    responses: { 204: { description: "Ended." }, 403: forbidden, 404: errors[404] },
  }),
  async (c) => {
    const principal = sessionOf(c);
    const { id } = c.req.valid("param");
    const db = createDb(c.env.DB);
    const row = await db.query.userSessions.findFirst({
      where: and(eq(userSessions.id, id), eq(userSessions.userId, principal.userId)),
    });
    if (!row) throw notFound("session", id);
    await db
      .update(userSessions)
      .set({ revokedAt: new Date() })
      .where(and(eq(userSessions.id, id), isNull(userSessions.revokedAt)));
    await closeAccountStreams(c.env, { sessionIds: [id] });
    return c.body(null, 204);
  },
);

authRoutes.openapi(
  createRoute({
    method: "post",
    path: "/api/auth/password",
    tags,
    summary: "Change the password",
    description:
      "Needs the current password (wrong ones count towards the account's sign-in limit). Every other session of the account ends; this one stays.",
    request: { body: jsonBody(PasswordChange) },
    responses: {
      204: { description: "Changed." },
      400: errors[400],
      401: unauthorized,
      403: forbidden,
      429: rateLimited,
    },
  }),
  async (c) => {
    const principal = sessionOf(c);
    const input = c.req.valid("json");
    const db = createDb(c.env.DB);
    const now = Date.now();
    const user = await db.query.users.findFirst({ where: eq(users.id, principal.userId) });
    if (!user?.passwordHash) throw notFound("user", principal.userId);
    // A stolen session must not become a way to guess the password: same counter as sign-in.
    const slot = await reserve(db, RULES.loginEmail, user.email, now);
    if (!slot.ok) return tooMany(c, slot.retryAfterSeconds);
    if (!(await verifyPassword(input.currentPassword, user.passwordHash))) {
      return c.json(errorBody("unauthorized", "Mevcut parola hatalı."), 401);
    }
    await clear(db, RULES.loginEmail, user.email);
    const ending = await db
      .select({ id: userSessions.id })
      .from(userSessions)
      .where(
        and(
          eq(userSessions.userId, user.id),
          isNull(userSessions.revokedAt),
          ne(userSessions.id, principal.sessionId),
        ),
      );
    await db.batch([
      db
        .update(users)
        .set({ passwordHash: await hashPassword(input.newPassword), updatedAt: new Date(now) })
        .where(eq(users.id, user.id)),
      revokeSessions(db, user.id, now, principal.sessionId),
    ]);
    await closeAccountStreams(c.env, { sessionIds: ending.map((s) => s.id) });
    return c.body(null, 204);
  },
);

authRoutes.openapi(
  createRoute({
    method: "post",
    path: "/api/auth/reauth",
    tags,
    summary: "Check the password again (step-up for sensitive actions)",
    description:
      "Records that this session's password was just checked. In cloud mode the sensitive actions (finishing an account OAuth, putting a token, the cloud publisher, owner accounts, worker tokens) need an owner session checked within the last 10 minutes; they answer `403 reauth_required` otherwise. Wrong passwords count towards the account's sign-in limit.",
    request: { body: jsonBody(ReauthRequest) },
    responses: {
      200: json(ReauthResult, "Checked."),
      400: errors[400],
      401: unauthorized,
      403: forbidden,
      429: rateLimited,
    },
  }),
  async (c) => {
    const principal = sessionOf(c);
    const { password } = c.req.valid("json");
    const db = createDb(c.env.DB);
    const now = Date.now();
    const user = await db.query.users.findFirst({ where: eq(users.id, principal.userId) });
    if (!user?.passwordHash) throw notFound("user", principal.userId);
    // A stolen session must not become a way to guess the password: same counter as sign-in.
    const slot = await reserve(db, RULES.loginEmail, user.email, now);
    if (!slot.ok) return tooMany(c, slot.retryAfterSeconds);
    if (!(await verifyPassword(password, user.passwordHash))) {
      return c.json(errorBody("unauthorized", "Parola hatalı."), 401);
    }
    await clear(db, RULES.loginEmail, user.email);
    await db
      .update(userSessions)
      .set({ reauthedAt: new Date(now) })
      .where(and(eq(userSessions.id, principal.sessionId), isNull(userSessions.revokedAt)));
    return c.json(
      ReauthResult.parse({
        reauthenticatedAt: new Date(now).toISOString(),
        validUntil: new Date(now + AUTH_REAUTH_WINDOW_MS).toISOString(),
      }),
      200,
    );
  },
);

authRoutes.openapi(
  createRoute({
    method: "post",
    path: "/api/auth/account/delete",
    tags,
    summary: "Delete the signed-in account for good (any role)",
    description:
      "Account deletion for the App Store and KVKK: needs the current password (wrong ones count towards the account's sign-in limit). Deletes the account, its sessions, invites and brand links; notes and approvals it wrote stay with the brand (without the link to the account). The last enabled `owner` cannot delete itself (409).",
    request: { body: jsonBody(AccountDeleteRequest) },
    responses: {
      204: { description: "Deleted." },
      400: errors[400],
      401: unauthorized,
      403: forbidden,
      409: errors[409],
      429: rateLimited,
    },
  }),
  async (c) => {
    const principal = sessionOf(c);
    const { password } = c.req.valid("json");
    const db = createDb(c.env.DB);
    const now = Date.now();
    const user = await db.query.users.findFirst({ where: eq(users.id, principal.userId) });
    if (!user?.passwordHash) throw notFound("user", principal.userId);
    // A stolen session must not become a way to guess the password: same counter as sign-in.
    const slot = await reserve(db, RULES.loginEmail, user.email, now);
    if (!slot.ok) return tooMany(c, slot.retryAfterSeconds);
    if (!(await verifyPassword(password, user.passwordHash))) {
      return c.json(errorBody("unauthorized", "Parola hatalı."), 401);
    }
    await clear(db, RULES.loginEmail, user.email);
    const actor = {
      kind: "user" as const,
      id: user.id,
      label: user.name,
      tenantId: user.tenantId,
    };
    const statements = [
      // The last enabled owner stays: the delete runs only while another enabled owner exists.
      user.role === "owner"
        ? db
            .delete(users)
            .where(
              and(
                eq(users.id, user.id),
                sql`exists (select 1 from ${users} o where o.role = 'owner' and o.id <> ${user.id} and o.disabled_at is null)`,
              ),
            )
        : db.delete(users).where(eq(users.id, user.id)),
      auditStatement(
        db,
        actor,
        {
          action: "user.self_delete",
          entityType: "user",
          entityId: user.id,
          detail: { name: user.name, role: user.role },
        },
        { at: new Date(now), whenChanged: true },
      ),
    ] as const;
    await db.batch(statements);
    const still = await db.query.users.findFirst({
      columns: { id: true },
      where: eq(users.id, user.id),
    });
    if (still) {
      return c.json(
        errorBody(
          "conflict",
          "Son sahip hesabı kendini silemez; önce başka bir sahip hesabı ekleyin.",
        ),
        409,
      );
    }
    await closeAccountStreams(c.env, { userId: user.id });
    return c.body(null, 204);
  },
);

authRoutes.openapi(
  createRoute({
    method: "post",
    path: "/api/auth/bootstrap",
    tags,
    summary: "Create the first owner (cloud mode only, once; public, rate-limited)",
    description:
      "Only while the deployment has no `owner` account yet, proven by the `STUDIO_BOOTSTRAP_TOKEN` secret (compared in constant time). Creates the owner in the default tenant and signs it in. Answers 409 as soon as any owner exists (whatever the token), 401 for a wrong token (counted per client address) and 404 in local mode, where the Mac itself manages owners.",
    request: { body: jsonBody(BootstrapRequest) },
    responses: {
      200: json(SessionIssued, "The owner, signed in."),
      400: errors[400],
      401: unauthorized,
      404: errors[404],
      409: errors[409],
      429: rateLimited,
    },
  }),
  async (c) => {
    const input = c.req.valid("json");
    const db = createDb(c.env.DB);
    const now = Date.now();
    const ip = clientAddress(c);
    const slot = await reserve(db, RULES.bootstrapClient, ip, now);
    if (!slot.ok) return tooMany(c, slot.retryAfterSeconds);
    if (await ownerExists(db)) {
      await release(db, RULES.bootstrapClient, ip);
      return c.json(errorBody("conflict", "Sahip hesabı zaten kurulmuş."), 409);
    }
    const expected = c.env.STUDIO_BOOTSTRAP_TOKEN?.trim();
    // Same work whether the secret is set or not; an unset secret never matches.
    const matches = await tokensMatch(expected || "\u0000unset", input.bootstrapToken);
    if (!expected || !matches) {
      await sweep(db, now);
      return c.json(errorBody("unauthorized", "Kurulum anahtarı hatalı."), 401);
    }
    const taken = await db.query.users.findFirst({ where: eq(users.email, input.email) });
    if (taken) {
      await release(db, RULES.bootstrapClient, ip);
      return c.json(errorBody("conflict", "Bu e-posta ile bir hesap zaten var."), 409);
    }

    const id = newId();
    const passwordHash = await hashPassword(input.password);
    const actor = { kind: "user" as const, id, label: input.name, tenantId: DEFAULT_TENANT_ID };
    // One statement decides: the owner is inserted only while no owner exists, so of two
    // concurrent bootstraps only one creates an account; its audit entry follows only then.
    await db.batch([
      db.insert(users).select(
        sql`select ${id}, ${DEFAULT_TENANT_ID}, ${input.email}, ${input.name}, 'owner',
          ${passwordHash}, null, ${now}, ${now}
        where not exists (select 1 from ${users} where ${users.role} = 'owner')`,
      ),
      auditStatement(
        db,
        actor,
        {
          action: "user.create",
          entityType: "user",
          entityId: id,
          detail: { name: input.name, role: "owner", brandIds: [], bootstrap: true },
        },
        { at: new Date(now), whenChanged: true },
      ),
    ]);
    await release(db, RULES.bootstrapClient, ip);
    const user = await db.query.users.findFirst({ where: eq(users.id, id) });
    if (!user) return c.json(errorBody("conflict", "Sahip hesabı zaten kurulmuş."), 409);
    const session = await newSession(db, user.id, input, now);
    await db.batch([session.sweep, session.insert]);
    return c.json(await issued(db, user, session.issued.token, session.issued.expiresAt), 200);
  },
);

async function ownerExists(db: Db): Promise<boolean> {
  const row = await db.query.users.findFirst({
    columns: { id: true },
    where: eq(users.role, "owner"),
  });
  return row !== undefined;
}
