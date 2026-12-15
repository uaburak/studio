import { z } from "zod";
import { EntityId, Timestamp } from "./common.ts";
import { RolePermissions } from "./roles.ts";

/*
 * Accounts (paket 1.1: kimlik temeli). Today Studio has one owner who works through the Mac
 * itself (`local`) and paired phones (`device`). This adds people with accounts, so the same API
 * can later run in the cloud and serve the Mac, the iPhone, the web and a separate customer app.
 *
 *   public:  POST /api/auth/login               {identifier, password, deviceName, platform}
 *                                                (`identifier`: a username or an e-mail; older
 *                                                clients send `email`, still accepted)
 *                                                -> { token, expiresAt, user }   (rate-limited)
 *            POST /api/auth/invites/inspect     {token} -> { valid, name, email (masked) }
 *            POST /api/auth/invites/accept      {token, password, deviceName, platform}
 *                                                -> { token, expiresAt, user }   (rate-limited)
 *   session: GET  /api/auth/me · POST /api/auth/logout · GET /api/auth/sessions ·
 *            DELETE /api/auth/sessions/{id} · POST /api/auth/password
 *   owner:   GET/POST /api/users · PATCH/DELETE /api/users/{id} · POST /api/users/{id}/invite
 *            (the Mac, a paired phone or an `owner` session; `owner` accounts only from the Mac)
 *
 * Sessions: `Authorization: Bearer sus_…` (an opaque 256-bit token; the server keeps only its
 * SHA-256). 30 days, sliding. Invites (`sui_…`, also 256 bits) are single use, 72 hours, and are
 * also how a password is reset. An `owner` session of the default tenant (paket 1.3) may do what
 * a paired phone may (every data route, owner settings; never the Mac-only routes). Until brand
 * scoping arrives (paket 1.2) a `member` or `client` session, and a session of any other tenant,
 * reaches ONLY /api/auth/* and /api/health; every other route answers 403 for it.
 */

/** The tenant every brand and account belongs to until there is more than one. */
export const DEFAULT_TENANT_ID = "00000000-0000-7000-8000-000000000001";

export const SESSION_TOKEN_PREFIX = "sus_";
export const INVITE_TOKEN_PREFIX = "sui_";
/** Session lifetime; pushed forward on use (at most once per AUTH_SESSION_SLIDE_MS). */
export const AUTH_SESSION_TTL_MS = 30 * 24 * 3600_000;
export const AUTH_SESSION_SLIDE_MS = 3600_000;
export const AUTH_INVITE_TTL_MS = 72 * 3600_000;
export const AUTH_PASSWORD_MIN = 8;
export const AUTH_PASSWORD_MAX = 128;

/** Fixed window of the failure counters below. */
export const AUTH_RATE_WINDOW_MS = 15 * 60_000;
/**
 * Failed sign-ins (or password checks) allowed per account in a window. The counter is keyed by
 * the account found (its id), so a username and an e-mail of the same account share it; an
 * identifier that matches no account is counted by its normalized form.
 */
export const AUTH_MAX_FAILURES_PER_ACCOUNT = 10;
/** Failed sign-ins allowed per client address in a window (offices share one address). */
export const AUTH_MAX_FAILURES_PER_CLIENT = 30;
/** Unknown, used or expired invite tokens allowed per client address in a window. */
export const AUTH_MAX_INVITE_FAILURES_PER_CLIENT = 20;

const tokenRe = (prefix: string) => new RegExp(`^${prefix}[A-Za-z0-9_-]{43}$`);
export const SESSION_TOKEN_RE = tokenRe(SESSION_TOKEN_PREFIX);
export const INVITE_TOKEN_RE = tokenRe(INVITE_TOKEN_PREFIX);

export const SessionToken = z
  .string()
  .regex(SESSION_TOKEN_RE, "session token is sus_ + 43 base64url characters")
  .meta({ id: "SessionToken" });

export const InviteToken = z
  .string()
  .regex(INVITE_TOKEN_RE, "invite token is sui_ + 43 base64url characters")
  .meta({ id: "InviteToken" });

/** owner sees every brand; member and client only the brands they are given. */
export const UserRole = z.enum(["owner", "member", "client"]).meta({ id: "UserRole" });
export type UserRole = z.infer<typeof UserRole>;

/** invited: no password yet (the invite was not accepted); disabled: cannot sign in. */
export const UserStatus = z.enum(["invited", "active", "disabled"]).meta({ id: "UserStatus" });
export type UserStatus = z.infer<typeof UserStatus>;

export const SessionPlatform = z
  .enum(["ios", "ipados", "macos", "web", "android", "other"])
  .meta({ id: "SessionPlatform" });
export type SessionPlatform = z.infer<typeof SessionPlatform>;

export const Email = z.string().trim().toLowerCase().max(254).pipe(z.email()).meta({ id: "Email" });

export const Password = z
  .string()
  .min(AUTH_PASSWORD_MIN, `parola en az ${AUTH_PASSWORD_MIN} karakter olmalı`)
  .max(AUTH_PASSWORD_MAX, `parola en çok ${AUTH_PASSWORD_MAX} karakter olabilir`)
  .meta({ id: "Password" });

const DeviceName = z.string().trim().min(1).max(80);

// --- usernames (2026-12-04) ---------------------------------------------------------------------

/*
 * USERNAMES. The owner creates accounts with a username and a password (no invite, no e-mail),
 * e.g. `Burak1` / `1234567s`; whoever knows them signs in. A username is shown as it was typed and
 * compared in lower case: `Burak1` and `burak1` are the same account, and only one may exist.
 * Allowed: ASCII letters, digits, `.`, `_`, `-`, 3–40 characters; never `@` (an identifier with
 * `@` is an e-mail). Turkish letters are refused with a clear message: lower-casing `İ` / `I` is
 * locale dependent (JavaScript, SQLite and Swift disagree), so only ASCII is case-folded.
 *
 * `users.email` is NOT NULL and unique in the database. An account opened with a username only
 * stores a reserved placeholder there (`<id>@kullanici-adi.invalid`, RFC 2606 `.invalid`); the API
 * answers `email: null` for it and never signs anyone in through it.
 */
export const USERNAME_MIN = 3;
export const USERNAME_MAX = 40;
export const USERNAME_RE = /^[A-Za-z0-9._-]+$/;
const TURKISH_LETTERS_RE = /[çÇğĞıİöÖşŞüÜ]/;
export const USERNAME_CHARSET_MESSAGE =
  "Kullanıcı adında yalnızca İngilizce harfler (a–z), rakamlar, nokta, alt çizgi ve tire olabilir.";
export const USERNAME_TURKISH_MESSAGE =
  "Kullanıcı adında Türkçe karakter (ç, ğ, ı, İ, ö, ş, ü) kullanılamaz; örneğin ş yerine s yazın.";

export const Username = z
  .string()
  .trim()
  .min(USERNAME_MIN, `kullanıcı adı en az ${USERNAME_MIN} karakter olmalı`)
  .max(USERNAME_MAX, `kullanıcı adı en çok ${USERNAME_MAX} karakter olabilir`)
  .superRefine((value, ctx) => {
    if (USERNAME_RE.test(value)) return;
    ctx.addIssue({
      code: "custom",
      message: TURKISH_LETTERS_RE.test(value) ? USERNAME_TURKISH_MESSAGE : USERNAME_CHARSET_MESSAGE,
    });
  })
  .meta({ id: "Username" });

/** The form a username is compared in (ASCII lower case). */
export function normalizeUsername(username: string): string {
  // Only ASCII is allowed, so this is locale independent (no `İ` / `ı` surprises).
  return username.trim().replace(/[A-Z]/g, (ch) => ch.toLowerCase());
}

/** The reserved domain of the placeholder e-mail of a username-only account. */
export const PLACEHOLDER_EMAIL_DOMAIN = "kullanici-adi.invalid";

/** `users.email` of an account opened with a username only. */
export function placeholderEmail(userId: string): string {
  return `${userId.toLowerCase()}@${PLACEHOLDER_EMAIL_DOMAIN}`;
}

export function isPlaceholderEmail(email: string): boolean {
  return email.toLowerCase().endsWith(`@${PLACEHOLDER_EMAIL_DOMAIN}`);
}

/**
 * What a sign-in form typed, normalized: with `@` an e-mail (trimmed, lower case), otherwise a
 * username (trimmed, ASCII lower case). Never fails: something that cannot be an account simply
 * matches none (the same "wrong username or password" answer).
 */
export function normalizeLoginIdentifier(raw: string): {
  kind: "email" | "username";
  value: string;
} {
  const trimmed = raw.trim();
  if (trimmed.includes("@")) return { kind: "email", value: trimmed.toLowerCase() };
  return { kind: "username", value: normalizeUsername(trimmed) };
}

export const User = z
  .object({
    id: EntityId,
    tenantId: EntityId,
    /** null: the account was opened with a username only (no e-mail). */
    email: z.string().nullable(),
    /** Shown as typed; sign-in compares it in lower case. null (or absent: an older server): none. */
    username: z.string().nullable().optional(),
    name: z.string(),
    role: UserRole,
    status: UserStatus,
    /** Brands a member or client may see. Always empty for `owner` (who sees every brand). */
    brandIds: z.array(EntityId),
    createdAt: Timestamp,
    updatedAt: Timestamp,
  })
  .meta({ id: "User", description: "An account (never its password)." });
export type User = z.infer<typeof User>;

export const UserList = z.object({ items: z.array(User) }).meta({ id: "UserList" });
export type UserList = z.infer<typeof UserList>;

/** `GET /api/users?role&brandId`: e.g. the customer accounts of one brand. */
export const UserListQuery = z.object({
  role: UserRole.optional(),
  brandId: EntityId.optional(),
});
export type UserListQuery = z.input<typeof UserListQuery>;

/**
 * How a new account can sign in: a password now (active at once; needs a username or an e-mail),
 * or no password and an e-mail (an invite, as before).
 */
function credentialsCheck(
  value: {
    username?: string | undefined;
    email?: string | undefined;
    password?: string | undefined;
  },
  ctx: z.RefinementCtx,
) {
  if (value.username === undefined && value.email === undefined) {
    ctx.addIssue({
      code: "custom",
      path: ["username"],
      message: "kullanıcı adı ya da e-posta gerekli",
    });
  } else if (value.password === undefined && value.email === undefined) {
    ctx.addIssue({
      code: "custom",
      path: ["password"],
      message: "kullanıcı adıyla açılan hesaba parola gerekli (davet yalnızca e-postayla)",
    });
  }
}

export const UserCreate = z
  .object({
    name: z.string().trim().min(1).max(120),
    /** Sign-in name (unique, case-insensitive). With `password`: no e-mail needed. */
    username: Username.optional(),
    /** Without `password`: required, and the account gets an invite. */
    email: Email.optional(),
    /** Given: the account is `active` at once, no invite. Never echoed or logged. */
    password: Password.optional(),
    /** `owner` only from the Mac itself. */
    role: UserRole,
    /** Ignored for `owner`. */
    brandIds: z.array(EntityId).max(500).default([]),
  })
  .superRefine(credentialsCheck)
  .meta({ id: "UserCreate" });
export type UserCreate = z.input<typeof UserCreate>;

export const UserUpdate = z
  .object({
    name: z.string().trim().min(1).max(120).optional(),
    /** Changing to or from `owner` only from the Mac itself. */
    role: UserRole.optional(),
    /** Replaces the whole set. */
    brandIds: z.array(EntityId).max(500).optional(),
    /** true: cannot sign in, every session ends, open invites stop working. */
    disabled: z.boolean().optional(),
    /** Give or change the sign-in name; null removes it (only from an account with an e-mail). */
    username: Username.nullable().optional(),
  })
  .meta({ id: "UserUpdate" });
export type UserUpdate = z.input<typeof UserUpdate>;

export const InviteIssued = z
  .object({
    /** For the app link. Shown only in this response; the server keeps its hash. */
    token: InviteToken,
    expiresAt: Timestamp,
  })
  .meta({ id: "InviteIssued" });
export type InviteIssued = z.infer<typeof InviteIssued>;

export const UserWithInvite = z
  .object({ user: User, invite: InviteIssued })
  .meta({ id: "UserWithInvite" });
export type UserWithInvite = z.infer<typeof UserWithInvite>;

/** `POST /api/users`: the account, and its invite when it was opened without a password. */
export const UserCreated = z
  .object({ user: User, invite: InviteIssued.nullable() })
  .meta({ id: "UserCreated" });
export type UserCreated = z.infer<typeof UserCreated>;

/**
 * `POST /api/users/{id}/password` (and the brand tab's): the owner (or a brand's Admin, for its
 * customers) sets a new password. The account becomes `active`, its sessions end and its open
 * invites stop working.
 */
export const UserPasswordSet = z.object({ password: Password }).meta({ id: "UserPasswordSet" });
export type UserPasswordSet = z.input<typeof UserPasswordSet>;

const LoginIdentifier = z.string().trim().min(1).max(254);

export const LoginRequest = z
  .object({
    /** A username or an e-mail (with `@`). */
    identifier: LoginIdentifier.optional(),
    /** Older clients: the e-mail. Used when `identifier` is absent (a username works here too). */
    email: LoginIdentifier.optional(),
    password: z.string().min(1).max(AUTH_PASSWORD_MAX),
    deviceName: DeviceName,
    platform: SessionPlatform.default("other"),
  })
  .superRefine((value, ctx) => {
    if (value.identifier === undefined && value.email === undefined) {
      ctx.addIssue({
        code: "custom",
        path: ["identifier"],
        message: "kullanıcı adı ya da e-posta gerekli",
      });
    }
  })
  .meta({ id: "LoginRequest" });

/** The identifier a sign-in request carries (`identifier`, else the older `email`). */
export function loginIdentifierOf(input: {
  identifier?: string | undefined;
  email?: string | undefined;
}): string {
  return input.identifier ?? input.email ?? "";
}
export type LoginRequest = z.input<typeof LoginRequest>;

export const SessionIssued = z
  .object({
    /** `Authorization: Bearer <token>`. Shown only here; the server keeps its hash. */
    token: SessionToken,
    expiresAt: Timestamp,
    user: User,
  })
  .meta({ id: "SessionIssued" });
export type SessionIssued = z.infer<typeof SessionIssued>;

export const InviteInspectRequest = z
  .object({ token: z.string().min(1).max(256) })
  .meta({ id: "InviteInspectRequest" });
export type InviteInspectRequest = z.input<typeof InviteInspectRequest>;

export const InviteInspection = z
  .object({
    valid: z.boolean(),
    /** Present when valid. */
    name: z.string().nullable(),
    /** Masked ("d***@example.com"); present when valid. */
    email: z.string().nullable(),
    expiresAt: Timestamp.nullable(),
  })
  .meta({ id: "InviteInspection" });
export type InviteInspection = z.infer<typeof InviteInspection>;

export const InviteAcceptRequest = z
  .object({
    token: z.string().min(1).max(256),
    password: Password,
    deviceName: DeviceName,
    platform: SessionPlatform.default("other"),
  })
  .meta({ id: "InviteAcceptRequest" });
export type InviteAcceptRequest = z.input<typeof InviteAcceptRequest>;

export const AuthSession = z
  .object({
    id: EntityId,
    deviceName: z.string(),
    platform: SessionPlatform,
    createdAt: Timestamp,
    lastSeenAt: Timestamp,
    expiresAt: Timestamp,
    /** The session making this request. */
    current: z.boolean(),
  })
  .meta({ id: "AuthSession" });
export type AuthSession = z.infer<typeof AuthSession>;

export const AuthSessionList = z
  .object({ items: z.array(AuthSession) })
  .meta({ id: "AuthSessionList", description: "The caller's live sessions, newest first." });
export type AuthSessionList = z.infer<typeof AuthSessionList>;

/*
 * ROLES (2026-11-27). Stored values stay `owner | member | client` (the `users.role` CHECK of
 * migration 0031); what people see:
 *   - `owner`  = "Süper admin": everything.
 *   - `member` = "Admin": the owner's surface, limited to the brands given to the account
 *                (apps/api src/lib/admin-scope.ts); may add / remove / re-invite customers of
 *                those brands only.
 *   - `client` = "Müşteri": the customer surface (/api/client/*).
 */
export const USER_ROLE_LABELS = {
  owner: "Süper admin",
  member: "Admin",
  client: "Müşteri",
} as const satisfies Record<UserRole, string>;

/**
 * What the signed-in account may do (`AuthMe.access.capabilities`), for the apps to show or hide
 * whole sections. The server enforces every one of them on its own; this is only a hint.
 */
export const AccessCapability = z
  .enum([
    /** Every brand, the owner's settings, accounts, worker tokens, devices, audit log. */
    "owner.settings",
    /** Open new brands. */
    "brands.create",
    /** The owner's surface (contents, chat, plans, media, publishing…) for `access.brands`. */
    "studio",
    /** Accounts of every role, every brand (`/api/users`). */
    "users.manage",
    /** Customer accounts of a brand (`/api/brands/{id}/users`): the owner's only since 2026-12-14. */
    "brand.clients.manage",
    /** Admin accounts of a brand (`/api/brands/{id}/users` with role `member`). */
    "brand.admins.manage",
    /** Read a brand's AI spend and cap (`/api/brands/{id}/ai-spend`). */
    "brand.spend.read",
    /** Set a brand's monthly AI cap (`PUT /api/brands/{id}/ai-cap`). */
    "brand.spend.cap",
    /** The customer surface (/api/client/*). */
    "client",
  ])
  .meta({ id: "AccessCapability" });
export type AccessCapability = z.infer<typeof AccessCapability>;

export const AccessBrand = z.object({ id: EntityId, name: z.string() }).meta({ id: "AccessBrand" });
export type AccessBrand = z.infer<typeof AccessBrand>;

export const AccessInfo = z
  .object({
    role: UserRole,
    /** "Süper admin" | "Admin" | "Müşteri" (USER_ROLE_LABELS). */
    roleLabel: z.string(),
    /** True for `owner`: every brand (then `brands` is empty; list them with GET /api/brands). */
    allBrands: z.boolean(),
    /** The brands the account is limited to (name included), oldest first. */
    brands: z.array(AccessBrand),
    capabilities: z.array(AccessCapability),
    /**
     * What the account's role allows, area by area (roles.ts); absent for the owner (everything)
     * and from an older server (then: the side's built-in role).
     */
    permissions: RolePermissions.optional(),
    /** The role's name ("İçerik editörü"…); absent like `permissions`. */
    roleName: z.string().optional(),
  })
  .meta({ id: "AccessInfo" });
export type AccessInfo = z.infer<typeof AccessInfo>;

export const AuthMe = z
  .object({ user: User, session: AuthSession, access: AccessInfo })
  .meta({ id: "AuthMe" });
export type AuthMe = z.infer<typeof AuthMe>;

// --- brand users (marka ayrıntısı → "Kullanıcılar") ---------------------------------------------

/** Roles a brand's users tab can add: "Admin" (`member`, owner only) or "Müşteri" (`client`). */
export const BrandUserRole = z.enum(["member", "client"]).meta({ id: "BrandUserRole" });
export type BrandUserRole = z.infer<typeof BrandUserRole>;

export const BrandUser = User.extend({
  /** USER_ROLE_LABELS[role]. */
  roleLabel: z.string(),
}).meta({ id: "BrandUser" });
export type BrandUser = z.infer<typeof BrandUser>;

export const BrandUserList = z.object({ items: z.array(BrandUser) }).meta({
  id: "BrandUserList",
  description: "The brand's admin and customer accounts, oldest first.",
});
export type BrandUserList = z.infer<typeof BrandUserList>;

export const BrandUserCreate = z
  .object({
    name: z.string().trim().min(1).max(120),
    /** Sign-in name (unique, case-insensitive). With `password`: no e-mail needed. */
    username: Username.optional(),
    /** Without `password`: required, and the account gets an invite. */
    email: Email.optional(),
    /** Given: the account is `active` at once, no invite. Never echoed or logged. */
    password: Password.optional(),
    role: BrandUserRole,
  })
  .superRefine(credentialsCheck)
  .meta({ id: "BrandUserCreate" });
export type BrandUserCreate = z.input<typeof BrandUserCreate>;

export const BrandUserUpdate = z.object({ role: BrandUserRole }).meta({ id: "BrandUserUpdate" });
export type BrandUserUpdate = z.input<typeof BrandUserUpdate>;

export const BrandUserWithInvite = z
  .object({ user: BrandUser, invite: InviteIssued })
  .meta({ id: "BrandUserWithInvite" });
export type BrandUserWithInvite = z.infer<typeof BrandUserWithInvite>;

/** `POST /api/brands/{id}/users`: the account, and its invite when opened without a password. */
export const BrandUserCreated = z
  .object({ user: BrandUser, invite: InviteIssued.nullable() })
  .meta({ id: "BrandUserCreated" });
export type BrandUserCreated = z.infer<typeof BrandUserCreated>;

export const PasswordChange = z
  .object({
    currentPassword: z.string().min(1).max(AUTH_PASSWORD_MAX),
    newPassword: Password,
  })
  .meta({ id: "PasswordChange" });
export type PasswordChange = z.input<typeof PasswordChange>;

// --- cloud mode: step-up and the first owner ----------------------------------------------------

/**
 * Cloud mode (API `STUDIO_MODE=cloud`): the actions that only the Mac itself may do in local mode
 * (finishing an account OAuth, putting a token, the cloud publisher, `owner` accounts, worker
 * tokens) are open to an `owner` session whose password was checked at most this long ago (at
 * sign-in or with `POST /api/auth/reauth`). Otherwise `403 reauth_required`.
 */
export const AUTH_REAUTH_WINDOW_MS = 10 * 60_000;

export const ReauthRequest = z
  .object({ password: z.string().min(1).max(AUTH_PASSWORD_MAX) })
  .meta({ id: "ReauthRequest" });
export type ReauthRequest = z.input<typeof ReauthRequest>;

export const ReauthResult = z
  .object({
    /** When the password was checked. */
    reauthenticatedAt: Timestamp,
    /** Sensitive actions are open to this session until then. */
    validUntil: Timestamp,
  })
  .meta({ id: "ReauthResult" });
export type ReauthResult = z.infer<typeof ReauthResult>;

/**
 * `POST /api/auth/bootstrap` (cloud mode only, once): the first `owner` of the default tenant,
 * proven by the deployment's `STUDIO_BOOTSTRAP_TOKEN` secret. 409 as soon as any owner exists.
 */
export const BootstrapRequest = z
  .object({
    bootstrapToken: z.string().min(1).max(512),
    email: Email,
    name: z.string().trim().min(1).max(120),
    password: Password,
    deviceName: DeviceName,
    platform: SessionPlatform.default("other"),
  })
  .meta({ id: "BootstrapRequest" });
export type BootstrapRequest = z.input<typeof BootstrapRequest>;

// --- cloud mode: the web app's cookie session (Aşama 6) -----------------------------------------

/*
 * THE WEB APP (cloud mode only). The browser never holds the session token where a script could
 * read it: it lives in an `HttpOnly; Secure; SameSite=Strict` cookie with the `__Host-` prefix
 * (host-only, `Path=/`, no `Domain`), set by the API on the web app's own origin (the web app's
 * Worker forwards `/api/*` to the API through a service binding: same origin, no credentialed
 * CORS). The page gets a CSRF token instead (derived from the session token, worthless without the
 * cookie) and sends it as `X-Studio-CSRF` with every unsafe request.
 *
 *   public:  POST /api/auth/web/login           {identifier, password, deviceName}
 *                                                -> Set-Cookie + { csrfToken, expiresAt, user }
 *            POST /api/auth/web/invites/accept  {token, password, deviceName}   -> the same
 *   session: GET  /api/auth/web/session  -> { csrfToken, expiresAt, user } (refreshes the cookie)
 *            POST /api/auth/web/logout   -> 204: the session ends, the cookie is cleared
 *
 * A cookie request is accepted only from the page itself (`Sec-Fetch-Site: same-origin`, an
 * allowed `Origin` on unsafe methods and WebSockets) and, for unsafe methods, with the CSRF token;
 * otherwise `403 forbidden` (`X-Studio-CSRF: invalid` when only the token was missing or stale).
 * The native apps keep `Authorization: Bearer`; a request that carries one ignores the cookie.
 */
export const WEB_SESSION_COOKIE = "__Host-studio_session";
export const WEB_CSRF_HEADER = "X-Studio-CSRF";

export const WebSession = z
  .object({
    /** Sent as `X-Studio-CSRF` with every unsafe request of the page (never the session token). */
    csrfToken: z.string().regex(/^[A-Za-z0-9_-]{43}$/),
    expiresAt: Timestamp,
    user: User,
  })
  .meta({
    id: "WebSession",
    description: "The web app's session (the token stays in the cookie).",
  });
export type WebSession = z.infer<typeof WebSession>;

/** "deniz@example.com" -> "d***@example.com" (never more than the first character). */
export function maskEmail(email: string): string {
  const at = email.lastIndexOf("@");
  if (at <= 0) return "***";
  return `${email.slice(0, 1)}***${email.slice(at)}`;
}
