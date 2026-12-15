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
  isPlaceholderEmail,
  LoginRequest,
  loginIdentifierOf,
  maskEmail,
  PasswordChange,
  ReauthRequest,
  ReauthResult,
  SessionIssued,
  WebSession,
} from "@studio/contract";
import { and, desc, eq, gt, isNull, ne, sql } from "drizzle-orm";
import type { Context } from "hono";
import { createDb, type Db } from "../db/client.ts";
import { userInvites, userSessions, users } from "../db/schema.ts";
import { tokensMatch } from "../hub/auth.ts";
import {
  accessInfo,
  accountForIdentifier,
  accountSubject,
  brandIdsOf,
  findLiveInvite,
  newSession,
  otherEnabledOwnerExists,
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
import {
  clearedSessionCookie,
  csrfTokenFor,
  pageRequest,
  sessionCookie,
} from "../lib/web-session.ts";
import { clientAddress, requireUser } from "../middleware/access.ts";
import { allowedWebOrigins } from "../middleware/cors.ts";
import { closeAccountStreams } from "./jobs.ts";

/*
 * Sign-in, invites and the caller's own sessions (paket 1.1). The native clients (Mac, iPhone,
 * the customer app) use a bearer token (`sus_…`), not a cookie. The web app (cloud mode, Aşama 6)
 * signs in through `/api/auth/web/*` at the end of this file: the same session, kept in an
 * HttpOnly cookie with a CSRF token (lib/web-session.ts). Sign-in takes a username or an e-mail
 * (`identifier`; older clients send `email`). Every failed sign-in looks the same ("Kullanıcı adı
 * ya da parola hatalı."), whether the account exists, has no password yet, is disabled or the
 * password is wrong, and costs the same PBKDF2 work. Rate limits: src/lib/rate-limit.ts (per
 * client address, and per account: the username and the e-mail of one account share a counter).
 */

const tags = ["Accounts"];

const WRONG_LOGIN = "Kullanıcı adı ya da parola hatalı.";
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

/** A new session (sign-in, accepted invite): the bearer routes return it, the web routes set it. */
interface SignedIn {
  user: UserRow;
  token: string;
  expiresAt: Date;
}

/** Why a sign-in or an invite failed (the same answers on the bearer and the web routes). */
type SignInFailure =
  | { failure: "rate_limited"; retryAfterSeconds: number }
  | { failure: "unauthorized"; message: string };

function failedSignIn(c: Context<AppEnv>, f: SignInFailure) {
  if (f.failure === "rate_limited") return tooMany(c, f.retryAfterSeconds);
  return c.json(errorBody("unauthorized", f.message), 401);
}

/** Username (or e-mail) and password: the session, or why not (401, 429). */
async function passwordSignIn(
  c: Context<AppEnv>,
  input: z.infer<typeof LoginRequest>,
): Promise<SignedIn | SignInFailure> {
  const db = createDb(c.env.DB);
  const now = Date.now();
  const ip = clientAddress(c);

  const byClient = await reserve(db, RULES.loginClient, ip, now);
  if (!byClient.ok)
    return { failure: "rate_limited", retryAfterSeconds: byClient.retryAfterSeconds };
  // The account is looked up first, so its counter is one whichever name was typed.
  const { user, subject } = await accountForIdentifier(db, loginIdentifierOf(input));
  const byAccount = await reserve(db, RULES.loginAccount, subject, now);
  if (!byAccount.ok) {
    await release(db, RULES.loginClient, ip);
    return { failure: "rate_limited", retryAfterSeconds: byAccount.retryAfterSeconds };
  }

  const usable = user?.passwordHash && !user.disabledAt ? user : null;
  // Same PBKDF2 cost for unknown, uninvited, disabled and real accounts.
  const ok = await verifyPassword(
    input.password,
    usable?.passwordHash ?? (await dummyPasswordHash()),
  );
  if (!usable || !ok) {
    await sweep(db, now);
    return { failure: "unauthorized", message: WRONG_LOGIN };
  }

  await Promise.all([clear(db, RULES.loginAccount, subject), release(db, RULES.loginClient, ip)]);
  const session = await newSession(db, usable.id, input, now);
  await db.batch([session.sweep, session.insert]);
  return { user: usable, token: session.issued.token, expiresAt: session.issued.expiresAt };
}

/** An invite's password: the session, or why not (401, 429). */
async function inviteSignIn(
  c: Context<AppEnv>,
  input: z.infer<typeof InviteAcceptRequest>,
): Promise<SignedIn | SignInFailure> {
  const db = createDb(c.env.DB);
  const now = Date.now();
  const ip = clientAddress(c);
  const slot = await reserve(db, RULES.inviteClient, ip, now);
  if (!slot.ok) return { failure: "rate_limited", retryAfterSeconds: slot.retryAfterSeconds };
  const wrong = async (): Promise<SignInFailure> => {
    await sweep(db, now);
    return { failure: "unauthorized", message: BAD_INVITE };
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
      .set({ passwordHash, passwordSetAt: new Date(now), updatedAt: new Date(now) })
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
  return { user, token: session.issued.token, expiresAt: session.issued.expiresAt };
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
    summary: "Sign in with a username (or e-mail) and password (public, rate-limited)",
    description:
      "`identifier` is a username (compared in lower case) or, with `@`, an e-mail; older clients send `email` instead (a username works there too). Returns a session token (`sus_…`, shown only here) for `Authorization: Bearer`. 30 days, sliding. A wrong password, an unknown account, an account without a password and a disabled account all answer the same 401. Only failed attempts count towards the limits (per account and per client address; the username and the e-mail of one account share its counter); a successful sign-in clears the account's counter.",
    request: { body: jsonBody(LoginRequest) },
    responses: {
      200: json(SessionIssued, "Signed in."),
      400: errors[400],
      401: unauthorized,
      429: rateLimited,
    },
  }),
  async (c) => {
    const result = await passwordSignIn(c, c.req.valid("json"));
    if ("failure" in result) return failedSignIn(c, result);
    const db = createDb(c.env.DB);
    return c.json(await issued(db, result.user, result.token, result.expiresAt), 200);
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
        email: isPlaceholderEmail(live.user.email) ? null : maskEmail(live.user.email),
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
    const result = await inviteSignIn(c, c.req.valid("json"));
    if ("failure" in result) return failedSignIn(c, result);
    const db = createDb(c.env.DB);
    return c.json(await issued(db, result.user, result.token, result.expiresAt), 200);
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
    const slot = await reserve(db, RULES.loginAccount, accountSubject(user.id), now);
    if (!slot.ok) return tooMany(c, slot.retryAfterSeconds);
    if (!(await verifyPassword(input.currentPassword, user.passwordHash))) {
      return c.json(errorBody("unauthorized", "Mevcut parola hatalı."), 401);
    }
    await clear(db, RULES.loginAccount, accountSubject(user.id));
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
        .set({
          passwordHash: await hashPassword(input.newPassword),
          passwordSetAt: new Date(now),
          updatedAt: new Date(now),
        })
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
    const slot = await reserve(db, RULES.loginAccount, accountSubject(user.id), now);
    if (!slot.ok) return tooMany(c, slot.retryAfterSeconds);
    if (!(await verifyPassword(password, user.passwordHash))) {
      return c.json(errorBody("unauthorized", "Parola hatalı."), 401);
    }
    await clear(db, RULES.loginAccount, accountSubject(user.id));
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
    const slot = await reserve(db, RULES.loginAccount, accountSubject(user.id), now);
    if (!slot.ok) return tooMany(c, slot.retryAfterSeconds);
    if (!(await verifyPassword(password, user.passwordHash))) {
      return c.json(errorBody("unauthorized", "Parola hatalı."), 401);
    }
    await clear(db, RULES.loginAccount, accountSubject(user.id));
    const actor = {
      kind: "user" as const,
      id: user.id,
      label: user.name,
      tenantId: user.tenantId,
    };
    const statements = [
      // The last enabled owner of its tenant stays: the delete runs only while another enabled
      // owner of the same tenant exists (lib/accounts.ts, son sahip).
      user.role === "owner"
        ? db
            .delete(users)
            .where(and(eq(users.id, user.id), otherEnabledOwnerExists(user.id, user.tenantId)))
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
        // Every column of `users`, in the table's order (username, password_set_at, role_id last).
        sql`select ${id}, ${DEFAULT_TENANT_ID}, ${input.email}, ${input.name}, 'owner',
          ${passwordHash}, null, ${now}, ${now}, null, ${now}, null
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

// --- the web app's cookie session (cloud mode only; lib/web-session.ts, Aşama 6) ----------------
//
// The same sign-in, invite and session rules as above; the session token goes into the
// `__Host-studio_session` cookie (HttpOnly, never in the body) and the page gets its CSRF token.

const webOnlyFromPage = json(ApiErrorBody, "Not the web app's own page (`forbidden`).");

authRoutes.use("/api/auth/web/*", async (c, next) => {
  if (!isCloud(c.env)) {
    return c.json(errorBody("not_found", `no route for ${c.req.method} ${c.req.path}`), 404);
  }
  await next();
});
// Login CSRF: only the page itself may sign this browser in (no session, so no CSRF token yet).
for (const path of ["/api/auth/web/login", "/api/auth/web/invites/accept"]) {
  authRoutes.use(path, async (c, next) => {
    if (!pageRequest(c.req, allowedWebOrigins(c.env))) {
      return c.json(
        errorBody("forbidden", "Bu giriş yalnızca Studio'nun web sayfasından yapılabilir."),
        403,
      );
    }
    await next();
  });
}
authRoutes.use("/api/auth/web/session", requireUser);
authRoutes.use("/api/auth/web/logout", requireUser);

/** The page's answer for a new web session: the cookie, and the CSRF token in the body. */
async function webSessionAnswer(c: Context<AppEnv>, signedIn: SignedIn) {
  const db = createDb(c.env.DB);
  return c.json(
    WebSession.parse({
      csrfToken: await csrfTokenFor(signedIn.token),
      expiresAt: signedIn.expiresAt.toISOString(),
      user: toUser(signedIn.user, await brandIdsOf(db, signedIn.user.id)),
    }),
    200,
    {
      "Set-Cookie": sessionCookie(signedIn.token, signedIn.expiresAt),
      "Cache-Control": "no-store",
    },
  );
}

authRoutes.openapi(
  createRoute({
    method: "post",
    path: "/api/auth/web/login",
    tags,
    summary: "The web app's sign-in (cloud mode; public, rate-limited, the page's origin only)",
    description:
      "Like `POST /api/auth/login`, but the session token goes into an `HttpOnly; Secure; SameSite=Strict` `__Host-studio_session` cookie and the body carries a CSRF token for `X-Studio-CSRF`. Only from the web app's own page (`Sec-Fetch-Site: same-origin` and an allowed `Origin`), 403 otherwise; 404 in local mode.",
    request: { body: jsonBody(LoginRequest) },
    responses: {
      200: json(WebSession, "Signed in; `Set-Cookie` holds the session."),
      400: errors[400],
      401: unauthorized,
      403: webOnlyFromPage,
      404: errors[404],
      429: rateLimited,
    },
  }),
  async (c) => {
    const result = await passwordSignIn(c, { ...c.req.valid("json"), platform: "web" });
    if ("failure" in result) return failedSignIn(c, result);
    return webSessionAnswer(c, result);
  },
);

authRoutes.openapi(
  createRoute({
    method: "post",
    path: "/api/auth/web/invites/accept",
    tags,
    summary: "The web app's invite acceptance (cloud mode; public, rate-limited, page only)",
    description:
      "Like `POST /api/auth/invites/accept` (single use; the account's other sessions end), with the session in the `__Host-studio_session` cookie and a CSRF token in the body. Only from the web app's own page; 404 in local mode.",
    request: { body: jsonBody(InviteAcceptRequest) },
    responses: {
      200: json(WebSession, "Password set, signed in; `Set-Cookie` holds the session."),
      400: errors[400],
      401: unauthorized,
      403: webOnlyFromPage,
      404: errors[404],
      429: rateLimited,
    },
  }),
  async (c) => {
    const result = await inviteSignIn(c, { ...c.req.valid("json"), platform: "web" });
    if ("failure" in result) return failedSignIn(c, result);
    return webSessionAnswer(c, result);
  },
);

authRoutes.openapi(
  createRoute({
    method: "get",
    path: "/api/auth/web/session",
    tags,
    summary: "The web app's session: a fresh CSRF token (cloud mode)",
    description:
      "For a request let in with the session cookie: the CSRF token, the session's end and the account. Renews the cookie's lifetime (the session slides). A bearer session answers 403; no or an ended session 401 (the cookie is cleared).",
    responses: {
      200: json(WebSession, "The session."),
      403: forbidden,
      404: errors[404],
    },
  }),
  async (c) => {
    const principal = sessionOf(c);
    const token = c.get("webSessionToken");
    if (!token) {
      return c.json(errorBody("forbidden", "Bu oturum tarayıcı çerezine bağlı değil."), 403);
    }
    const db = createDb(c.env.DB);
    const [user, session] = await Promise.all([
      db.query.users.findFirst({ where: eq(users.id, principal.userId) }),
      db.query.userSessions.findFirst({ where: eq(userSessions.id, principal.sessionId) }),
    ]);
    if (!user || !session) throw notFound("session", principal.sessionId);
    return c.json(
      WebSession.parse({
        csrfToken: await csrfTokenFor(token),
        expiresAt: session.expiresAt.toISOString(),
        user: toUser(user, await brandIdsOf(db, user.id)),
      }),
      200,
      {
        "Set-Cookie": sessionCookie(token, session.expiresAt),
        "Cache-Control": "no-store",
      },
    );
  },
);

authRoutes.openapi(
  createRoute({
    method: "post",
    path: "/api/auth/web/logout",
    tags,
    summary: "End the web app's session and clear its cookie (cloud mode)",
    responses: { 204: { description: "Signed out." }, 403: forbidden, 404: errors[404] },
  }),
  async (c) => {
    const principal = sessionOf(c);
    await createDb(c.env.DB)
      .update(userSessions)
      .set({ revokedAt: new Date() })
      .where(and(eq(userSessions.id, principal.sessionId), isNull(userSessions.revokedAt)));
    await closeAccountStreams(c.env, { sessionIds: [principal.sessionId] });
    return c.body(null, 204, {
      "Set-Cookie": clearedSessionCookie(),
      "Cache-Control": "no-store",
    });
  },
);
