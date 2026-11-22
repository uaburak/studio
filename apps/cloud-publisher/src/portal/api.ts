/**
 * Customer portal API, mounted at `/portal/api` (docs/MUSTERI-PANELI-PLANI.md, Faz 1).
 *
 * Public:   GET config · POST bootstrap (PORTAL_BOOTSTRAP_TOKEN) · POST invites/inspect ·
 *           POST invites/accept · POST auth/login
 * Session:  GET me · POST auth/logout · POST auth/logout-all · GET brands · GET brands/:brandId
 * Admin:    GET admin/users · POST admin/users · POST admin/users/:userId/{invite,disable,enable}
 *
 * The publisher's routes (/v1/*, /media/*, /health) are untouched; this app never reaches the
 * Scheduler Durable Object.
 */

import { Hono } from "hono";
import { z } from "zod";
import { isAuthorized } from "../crypto.ts";
import { portalAdminBrands } from "./admin-brands.ts";
import { portalChat } from "./chat/routes.ts";
import { collectPortalComments, portalComments } from "./comments.ts";
import { portalContent } from "./content.ts";
import { dummyPasswordHash, hashPassword, TOKEN_RE, verifyPassword } from "./crypto.ts";
import { csrf, requireRole, requireUser } from "./guard.ts";
import {
  clientIp,
  json,
  type PortalContext,
  type PortalEnv,
  portalError,
  readBody,
} from "./http.ts";
import { collectPortalMedia } from "./mirror.ts";
import { hit, RULES, reset } from "./rate-limit.ts";
import {
  clearSessionCookie,
  createSession,
  deleteSession,
  deleteUserSessions,
  sessionCookie,
} from "./session.ts";
import { verifyTurnstile } from "./turnstile.ts";
import {
  acceptInvite,
  brandsOf,
  createInvite,
  createUser,
  disableUser,
  enableUser,
  findLiveInvite,
  getUser,
  getUserByEmail,
  hasAdmin,
  INVITE_PATH,
  listUsers,
  normalizeEmail,
  publicUser,
} from "./users.ts";

export const portalApi = new Hono<PortalEnv>();

// --- schemas ---------------------------------------------------------------------------

const Email = z.string().trim().max(254).email("Geçerli bir e-posta girin.");
const Name = z.string().trim().min(1, "Ad gerekli.").max(120);
export const PASSWORD_MIN = 10;
const Password = z
  .string()
  .min(PASSWORD_MIN, `Şifre en az ${PASSWORD_MIN} karakter olmalı.`)
  .max(128, "Şifre en çok 128 karakter olabilir.");
const Token = z.string().regex(TOKEN_RE, "Geçersiz bağlantı.");
const TurnstileToken = z.string().max(2048).optional();

const BootstrapBody = z.object({ email: Email, name: Name, password: Password }).strict();
const LoginBody = z
  .object({
    email: z.string().max(254),
    password: z.string().max(128),
    turnstileToken: TurnstileToken,
  })
  .strict();
const InspectBody = z.object({ token: Token }).strict();
const AcceptBody = z
  .object({ token: Token, password: Password, turnstileToken: TurnstileToken })
  .strict();
const CreateUserBody = z
  .object({ email: Email, name: Name, role: z.enum(["admin", "customer"]).default("customer") })
  .strict();
const ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;

// --- helpers ---------------------------------------------------------------------------

const inviteUrl = (c: PortalContext, token: string) =>
  `${new URL(c.req.url).origin}${INVITE_PATH}${token}`;

async function startSession(c: PortalContext, userId: string): Promise<string> {
  const token = await createSession(c.env.PORTAL_DB, userId, {
    ip: clientIp(c),
    ua: c.req.header("user-agent"),
  });
  return sessionCookie(token);
}

async function turnstileGate(c: PortalContext, token: string | undefined) {
  const result = await verifyTurnstile(c.env, c.req.url, token, clientIp(c));
  if (result === "misconfigured") {
    console.error(JSON.stringify({ event: "portal_misconfigured", problem: "turnstile_secret" }));
    return portalError("misconfigured", "Giriş şu an kullanılamıyor.");
  }
  if (result === "failed")
    return portalError("turnstile_failed", "Doğrulama başarısız, tekrar deneyin.");
  return null;
}

const tooMany = () =>
  portalError("rate_limited", "Çok fazla deneme. Biraz sonra tekrar deneyin.", {
    headers: { "retry-after": "900" },
  });

// --- middleware ------------------------------------------------------------------------

portalApi.use("*", async (c, next) => {
  await next();
  c.res.headers.set("x-content-type-options", "nosniff");
  if (!c.res.headers.has("cache-control")) c.res.headers.set("cache-control", "no-store");
});

// Bootstrap is authorized by a bearer secret (no cookie), so CSRF does not apply to it.
portalApi.use("*", async (c, next) => {
  if (new URL(c.req.url).pathname.endsWith("/portal/api/bootstrap")) return next();
  return csrf(c, next);
});

// --- public ----------------------------------------------------------------------------

portalApi.get("/config", (c) => json({ turnstileSiteKey: c.env.TURNSTILE_SITE_KEY || null }));

/**
 * One-time creation of the first admin. Works only while no admin exists and only with
 * PORTAL_BOOTSTRAP_TOKEN; otherwise it answers 404 as if it did not exist.
 */
portalApi.post("/bootstrap", async (c) => {
  if (!(await hit(c.env.PORTAL_DB, RULES.bootstrapIp, clientIp(c)))) return tooMany();
  const authorized = await isAuthorized(
    c.env.PORTAL_BOOTSTRAP_TOKEN,
    c.req.header("authorization") ?? null,
  );
  if (!authorized || (await hasAdmin(c.env.PORTAL_DB))) {
    return portalError("not_found", "Bulunamadı.");
  }
  const body = await readBody(c, BootstrapBody);
  if (!body.ok) return body.response;
  const user = await createUser(c.env.PORTAL_DB, {
    role: "admin",
    email: body.data.email,
    name: body.data.name,
    passwordHash: await hashPassword(body.data.password),
  });
  if (!user) return portalError("conflict", "Bu e-posta zaten kayıtlı.");
  console.log(JSON.stringify({ event: "portal_bootstrap", userId: user.id }));
  return json({ user: publicUser(user) }, 201);
});

portalApi.post("/invites/inspect", async (c) => {
  if (!(await hit(c.env.PORTAL_DB, RULES.inviteIp, clientIp(c)))) return tooMany();
  const body = await readBody(c, InspectBody);
  if (!body.ok)
    return portalError("invite_invalid", "Davet bağlantısı geçersiz ya da süresi dolmuş.");
  const invite = await findLiveInvite(c.env.PORTAL_DB, body.data.token);
  if (!invite)
    return portalError("invite_invalid", "Davet bağlantısı geçersiz ya da süresi dolmuş.");
  return json({ name: invite.user.name, email: invite.user.email });
});

portalApi.post("/invites/accept", async (c) => {
  if (!(await hit(c.env.PORTAL_DB, RULES.inviteIp, clientIp(c)))) return tooMany();
  const body = await readBody(c, AcceptBody);
  if (!body.ok) return body.response;
  const gate = await turnstileGate(c, body.data.turnstileToken);
  if (gate) return gate;
  const db = c.env.PORTAL_DB;
  const invite = await findLiveInvite(db, body.data.token);
  if (!invite)
    return portalError("invite_invalid", "Davet bağlantısı geçersiz ya da süresi dolmuş.");
  const passwordHash = await hashPassword(body.data.password);
  if (!(await acceptInvite(db, invite, passwordHash))) {
    return portalError("invite_invalid", "Davet bağlantısı geçersiz ya da süresi dolmuş.");
  }
  console.log(JSON.stringify({ event: "portal_invite_accepted", userId: invite.user.id }));
  const cookie = await startSession(c, invite.user.id);
  const user = await getUser(db, invite.user.id);
  return json({ user: user ? publicUser(user) : null }, 200, { "set-cookie": cookie });
});

portalApi.post("/auth/login", async (c) => {
  const db = c.env.PORTAL_DB;
  const body = await readBody(c, LoginBody);
  if (!body.ok) return body.response;
  const email = normalizeEmail(body.data.email);
  // Both counters advance on every attempt; the e-mail one resets on success.
  const [ipOk, emailOk] = await Promise.all([
    hit(db, RULES.loginIp, clientIp(c)),
    hit(db, RULES.loginEmail, email),
  ]);
  if (!ipOk || !emailOk) return tooMany();
  const gate = await turnstileGate(c, body.data.turnstileToken);
  if (gate) return gate;

  const user = await getUserByEmail(db, email);
  // Same PBKDF2 cost and the same answer for unknown, uninvited, disabled or wrong password.
  const matches = await verifyPassword(
    body.data.password,
    user?.password_hash ?? (await dummyPasswordHash()),
  );
  if (!user?.password_hash || user.disabled_at || !matches) {
    return portalError("invalid_credentials", "E-posta ya da şifre hatalı.");
  }
  await reset(db, RULES.loginEmail, email);
  const cookie = await startSession(c, user.id);
  return json({ user: publicUser(user) }, 200, { "set-cookie": cookie });
});

// --- signed in -------------------------------------------------------------------------

portalApi.use("/auth/logout", requireUser);
portalApi.use("/auth/logout-all", requireUser);
portalApi.use("/me", requireUser);
portalApi.use("/brands", requireUser);
portalApi.use("/brands/*", requireUser);
portalApi.use("/admin/*", requireUser, requireRole("admin"));

portalApi.post("/auth/logout", async (c) => {
  await deleteSession(c.env.PORTAL_DB, c.get("session").id);
  return json({ ok: true }, 200, { "set-cookie": clearSessionCookie() });
});

portalApi.post("/auth/logout-all", async (c) => {
  await deleteUserSessions(c.env.PORTAL_DB, c.get("user").id);
  return json({ ok: true }, 200, { "set-cookie": clearSessionCookie() });
});

portalApi.get("/me", async (c) => {
  const user = c.get("user");
  const brands = user.role === "customer" ? await brandsOf(c.env.PORTAL_DB, user.id) : [];
  return json({ user, brands });
});

portalApi.get("/brands", async (c) => {
  const user = c.get("user");
  if (user.role === "customer") return json({ brands: await brandsOf(c.env.PORTAL_DB, user.id) });
  const rows = await c.env.PORTAL_DB.prepare(
    "SELECT id, name FROM portal_brands ORDER BY name, id",
  ).all<{ id: string; name: string }>();
  return json({ brands: rows.results });
});

// Brand profile, plans and posts (mirrored from the Mac): src/portal/content.ts.
portalApi.route("/", portalContent);
// Comments and revision requests, admin inbox: src/portal/comments.ts.
portalApi.route("/", portalComments);
// Customer chat (Gemini, no tools), admin chat config and transcripts: src/portal/chat/.
portalApi.route("/", portalChat);

// --- admin -----------------------------------------------------------------------------

portalApi.get("/admin/users", async (c) => {
  const users = await listUsers(c.env.PORTAL_DB);
  return json({ users: users.map(publicUser) });
});

portalApi.post("/admin/users", async (c) => {
  const body = await readBody(c, CreateUserBody);
  if (!body.ok) return body.response;
  const db = c.env.PORTAL_DB;
  const user = await createUser(db, body.data);
  if (!user) return portalError("conflict", "Bu e-posta zaten kayıtlı.");
  const invite = await createInvite(db, user.id, c.get("user").id);
  console.log(JSON.stringify({ event: "portal_user_created", userId: user.id, role: user.role }));
  return json(
    {
      user: publicUser(user),
      invite: {
        url: inviteUrl(c, invite.token),
        expiresAt: new Date(invite.expiresAt).toISOString(),
      },
    },
    201,
  );
});

async function targetUser(c: PortalContext) {
  const id = c.req.param("userId") ?? "";
  return ID_RE.test(id) ? getUser(c.env.PORTAL_DB, id) : null;
}

/** New invite link; also how an admin resets a forgotten password (no e-mail yet). */
portalApi.post("/admin/users/:userId/invite", async (c) => {
  const user = await targetUser(c);
  if (!user) return portalError("not_found", "Bulunamadı.");
  if (user.disabled_at) return portalError("conflict", "Kullanıcı devre dışı.");
  const invite = await createInvite(c.env.PORTAL_DB, user.id, c.get("user").id);
  return json({
    invite: {
      url: inviteUrl(c, invite.token),
      expiresAt: new Date(invite.expiresAt).toISOString(),
    },
  });
});

portalApi.post("/admin/users/:userId/disable", async (c) => {
  const user = await targetUser(c);
  if (!user) return portalError("not_found", "Bulunamadı.");
  if (user.id === c.get("user").id) {
    return portalError("conflict", "Kendi hesabınızı devre dışı bırakamazsınız.");
  }
  await disableUser(c.env.PORTAL_DB, user.id);
  console.log(JSON.stringify({ event: "portal_user_disabled", userId: user.id }));
  const updated = await getUser(c.env.PORTAL_DB, user.id);
  return json({ user: updated ? publicUser(updated) : null });
});

portalApi.post("/admin/users/:userId/enable", async (c) => {
  const user = await targetUser(c);
  if (!user) return portalError("not_found", "Bulunamadı.");
  await enableUser(c.env.PORTAL_DB, user.id);
  const updated = await getUser(c.env.PORTAL_DB, user.id);
  return json({ user: updated ? publicUser(updated) : null });
});

// Customer ↔ brand links: src/portal/admin-brands.ts.
portalApi.route("/admin", portalAdminBrands);

portalApi.notFound(() => portalError("not_found", "Bulunamadı."));

portalApi.onError((err) => {
  // Never echo internals (or anything a request carried, e.g. a password).
  console.error(JSON.stringify({ event: "portal_unhandled", name: err.name }));
  return Response.json(
    { error: { code: "internal_error", message: "Beklenmeyen bir hata oluştu." } },
    { status: 500, headers: { "cache-control": "no-store" } },
  );
});

/**
 * Cron housekeeping: expired sessions, stale invites, rate-limit windows and mirrored images
 * nothing references any more.
 */
export async function portalCleanup(env: Pick<Env, "PORTAL_DB" | "MEDIA">, now = Date.now()) {
  const db = env.PORTAL_DB;
  await db.batch([
    db.prepare("DELETE FROM portal_sessions WHERE expires_at <= ?").bind(now),
    db.prepare("DELETE FROM portal_invites WHERE expires_at <= ?").bind(now - 30 * 86_400_000),
    db.prepare("DELETE FROM portal_rate_limits WHERE window_start <= ?").bind(now - 86_400_000),
  ]);
  await collectPortalMedia(env, now);
  await collectPortalComments(env);
}
