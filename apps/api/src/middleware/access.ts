import {
  AUTH_REAUTH_WINDOW_MS,
  allows,
  DEFAULT_TENANT_ID,
  OAUTH_CALLBACK_PATHS,
  permissionOfRequest,
  ROLE_FORBIDDEN_MESSAGE,
  type RolePermissions,
  SESSION_TOKEN_PREFIX,
  type UserRole,
} from "@studio/contract";
import { eq } from "drizzle-orm";
import type { Context, MiddlewareHandler } from "hono";
import { createDb } from "../db/client.ts";
import { devices } from "../db/schema.ts";
import { bearerToken, tokensMatch } from "../hub/auth.ts";
import { resolveSession } from "../lib/accounts.ts";
import { adminGate, isAdminSession } from "../lib/admin-scope.ts";
import { sha256Hex } from "../lib/crypto.ts";
import { errorBody } from "../lib/errors.ts";
import { hasMirrorPrefix, resolveMirrorToken } from "../lib/mirror/tokens.ts";
import { isCloud } from "../lib/mode.ts";
import { requestLimiter, requestRule } from "../lib/rate-limit.ts";
import type { AppEnv } from "../lib/router.ts";
import {
  CSRF_HEADER,
  checkCookieRequest,
  clearedSessionCookie,
  sessionCookieFrom,
} from "../lib/web-session.ts";
import { authenticateWorkerRequest, isWorkerTokenShape } from "../lib/worker-tokens.ts";
import { allowedWebOrigins } from "./cors.ts";

/**
 * AUTH SEAM — every /api request passes through `accessControl` (task L1, G1).
 *
 * The API runs on the owner's Mac (wrangler dev / workerd, started by the Mac
 * app). A request is let in when it is one of:
 *
 * - `local`: the Mac app itself. ALL of these must hold:
 *   1. not marked by the LAN gateway (`X-Studio-Gateway`). LAN and tunnel
 *      traffic always goes through the gateway (scripts/lan-gateway.mjs),
 *      which overwrites `CF-Connecting-IP` with the real peer and adds the
 *      marker, so gatewayed requests are never local, even from 127.0.0.1;
 *   2. `CF-Connecting-IP` (set by Miniflare from the socket) is loopback;
 *   3. the URL host (built from the `Host` header) is 127.0.0.1, localhost or
 *      [::1] — a DNS-rebound page names its own host and is refused;
 *   4. an `Origin`, when present, is the app's own (`studio://app`) or a
 *      loopback page (the dev renderer) — never a web site;
 *   5. `X-Studio-Owner` equals `STUDIO_OWNER_SECRET`, a per-install random
 *      secret the desktop app keeps in its state folder (0600) and hands to
 *      workerd through the environment. Only the desktop main process adds it
 *      (the `studio://` protocol proxy, its webRequest hook for the renderer's
 *      own requests and WebSockets, and its direct calls). A web page open in
 *      a browser on this Mac cannot know it, so it can neither POST here nor
 *      open a WebSocket. Without the secret configured nothing is local
 *      (fails closed).
 * - `worker`: `Authorization: Bearer <WORKER_TOKEN>` (the local worker) or a worker's own token
 *   (`swt_…`, `worker_tokens`, minted by the owner: src/lib/worker-tokens.ts).
 * - `device`: `Authorization: Bearer <device token>` of a paired, not revoked
 *   device (routes/devices.ts). Only the token's SHA-256 is stored.
 *
 * - `user` (paket 1.1): `Authorization: Bearer sus_…`, a live session of an enabled account
 *   (routes/auth.ts). ONLY a `sus_` token reads the account tables (`users`, `user_sessions`,
 *   `user_brands`); `local`, `worker` and `device` requests never touch them, so this code also
 *   runs against a database the account migration has not reached yet.
 *
 * Public: `GET /api/health`, `POST /api/pairing/claim`, `POST /api/pairing/ticket` (a Google
 * pairing ticket, checked offline) and the sign-in / invite routes
 * (`PUBLIC_PATHS`, all rate-limited). Everything else answers `401 unauthorized` with
 * `WWW-Authenticate: Bearer`.
 * Pairing codes, sign-ins, OAuth flows, account tokens and setting the cloud publisher
 * additionally require `local` (`requireLocal`, 403 otherwise). The owner's settings (paired
 * devices, AI keys and budget, the Mac host settings bridge, accounts) take
 * `local`, `device` or an `owner` session, but never the worker token (`requireOwner`).
 *
 * OWNER SESSIONS (paket 1.3): a `user` principal with the `owner` role is the owner signed in
 * with an account (the Mac and iPhone apps once the API runs in the cloud). It may do everything a
 * paired device may: every data route and `requireOwner`, but never `requireLocal` (pairing codes,
 * OAuth flows, account tokens, the cloud publisher, `owner` accounts stay the Mac's alone).
 *
 * TENANT RULE: only `brands` and `users` carry `tenant_id` so far; every other table is the
 * default tenant's by construction. Until tenant filtering reaches every table, a session of any
 * other tenant (owner included) must not read data at all: it gets /api/auth/* and /api/health
 * only, like the other roles (`isOwnerSession`).
 *
 * ADMIN (`member`, shown as "Admin"; 2026-11-27): reaches the owner's routes, but only through the
 * explicit table `ADMIN_ROUTES` (src/lib/admin-scope.ts) with its brands as the scope: every route
 * is `forbidden`, `scoped` (the resource's brand looked up in the database), `list` (scope in
 * the handler's SQL) or `handler`; a route missing from the table is 403 (default deny). Never
 * `requireOwner` / `requireLocal` (those check the `owner` role).
 *
 * DEFAULT DENY FOR THE OTHER ROLES: a
 * `client` session additionally the explicit allow-list `CLIENT_ROUTES` (/api/client/*, Aşama 5),
 * whose handlers scope every query to the session's brands (src/lib/client-scope.ts). Every other
 * route answers 403 for them, here, in one place (`userMayReach`). Routes are opened to those roles
 * only together with brand scoping. Customer conversations have their own reduced routes
 * (/api/client/conversations*, routes/client-chat.ts); the owner's /api/conversations/* stay closed.
 */

/*
 * CLOUD MODE (`STUDIO_MODE=cloud`, src/lib/mode.ts) — the same code as the deployed single source
 * of truth. There is no Mac behind the API, so:
 *
 * - no `local` principal, ever: `isLocalRequest` is false whatever the peer address, `Host` or
 *   `X-Studio-Owner` say (`STUDIO_OWNER_SECRET` is ignored);
 * - no `device` principal and no Mac-host routes: pairing (`/api/pairing/*`), paired devices
 *   (`/api/devices*`), the Mac settings bridge (`/api/host/*`) and starting a CLI sign-in on the
 *   Mac (`/api/workers/{claude,codex,antigravity}/login`) answer 404 (`MAC_HOST_PATHS`, before
 *   authentication: they do not exist there);
 * - `requireLocal` (the Mac itself in local mode) becomes STEP-UP: an `owner` session of the
 *   default tenant whose password was checked in the last AUTH_REAUTH_WINDOW_MS (sign-in,
 *   `POST /api/auth/reauth`); without that `403 reauth_required`, so the client asks for the
 *   password again; any other caller `403 forbidden`;
 * - workers authenticate with their own `swt_` tokens (`worker_tokens`); the shared
 *   `WORKER_TOKEN` environment secret is refused (src/lib/worker-tokens.ts);
 * - every authenticated request counts against a per-session / per-worker limit
 *   (`STUDIO_RATE_LIMIT_PER_MINUTE`; WebSocket upgrades do not count);
 * - the web app (apps/web, same origin through its Worker) may carry its session in the
 *   `__Host-studio_session` cookie instead of `Authorization` (lib/web-session.ts): only from the
 *   page itself (Fetch Metadata, allowed `Origin`) and, for unsafe methods, with the CSRF token;
 *   a refused cookie request is `403 forbidden`, an unknown or ended session `401` (the cookie is
 *   cleared). It is the same `user` principal as a bearer session, so every rule above holds for
 *   it unchanged (a `client` cookie reaches CLIENT_ROUTES only).
 *
 * Local mode is unchanged by all of this (the cookie is never read there).
 */

export type Principal =
  | { kind: "local" }
  | {
      kind: "worker";
      /** The `worker_tokens` row; null for the shared local `WORKER_TOKEN`. */
      workerTokenId: string | null;
      tenantId: string;
      /** The token's name (the audit log's actor label); null for the shared local token. */
      name: string | null;
    }
  | { kind: "device"; deviceId: string }
  /**
   * The Mac's mirror loop (cloud mode only, `smt_…`, 0130): reaches /api/mirror/* and nothing
   * else; /api/mirror/* takes nothing else (see MIRROR below).
   */
  | { kind: "mirror"; mirrorTokenId: string; tenantId: string; name: string }
  | {
      kind: "user";
      userId: string;
      tenantId: string;
      role: UserRole;
      /** "all" for `owner`; otherwise the brands in `user_brands`. Not enforced yet (1.2). */
      brandIds: "all" | string[];
      sessionId: string;
      /** When the password was last checked on this session (ms), for cloud step-up. */
      reauthAt: number | null;
      /** What the account's role allows (contract roles.ts); null for the owner. */
      permissions: RolePermissions | null;
    };

/** Set by the LAN gateway on every request it forwards. */
export const GATEWAY_HEADER = "X-Studio-Gateway";

/** The owner secret header the desktop app's proxies add (see `local` above). */
export const OWNER_HEADER = "X-Studio-Owner";

/** The packaged renderer's origin (apps/desktop/src/main/protocol.ts). */
export const APP_ORIGIN = "studio://app";

const PUBLIC_PATHS = new Set([
  "/api/health",
  "/api/pairing/claim",
  // A phone with a pairing ticket of the account directory (routes/devices.ts; signed, single-use).
  "/api/pairing/ticket",
  "/api/auth/login",
  "/api/auth/invites/inspect",
  "/api/auth/invites/accept",
  // Cloud mode only (the route answers 404 in local mode); bootstrap token + rate limit.
  "/api/auth/bootstrap",
  // Cloud mode only: the web app's sign-in (routes/auth.ts; same rate limits, page origin only).
  "/api/auth/web/login",
  "/api/auth/web/invites/accept",
  // Cloud mode only: the browser back from Facebook Login / LinkedIn OAuth carries no bearer
  // token; the single-use `state` of a flow an owner started is the credential
  // (routes/oauth-flows.ts; rate-limited per address).
  OAUTH_CALLBACK_PATHS.meta,
  OAUTH_CALLBACK_PATHS.linkedin,
]);

/**
 * Routes that exist only on the Mac (cloud mode answers 404 before authentication): pairing and
 * paired devices, the Mac app's settings bridge, and starting a CLI sign-in in the Mac's browser.
 */
const MAC_HOST_PATHS = [
  /^\/api\/pairing(\/|$)/,
  /^\/api\/devices(\/|$)/,
  /^\/api\/host(\/|$)/,
  /^\/api\/workers\/(claude|codex|antigravity)\/login$/,
];

export function isMacHostPath(path: string): boolean {
  return MAC_HOST_PATHS.some((re) => re.test(path));
}

/*
 * MIRROR (Aşama 4, 0130): /api/mirror/* exists in cloud mode only (local mode: the usual checks,
 * then 404) and takes only a live mirror token (`smt_…`, lib/mirror/tokens.ts): no session,
 * worker token or device gets in (401 without one, 403 with another credential). A mirror token in
 * turn is refused (403) on every other path, public ones included, so a leaked one exposes what
 * the mirror writes and reads and nothing more. Not rate-limited per minute (an initial sync sends
 * many files); the token is the owner's, minted after a password check.
 */
export function isMirrorPath(path: string): boolean {
  return path === "/api/mirror" || path.startsWith("/api/mirror/");
}

const MIRROR_ONLY =
  "Bu anahtar yalnızca aynalama uçlarına (/api/mirror) erişebilir. (mirror tokens reach /api/mirror only)";

const NOT_IN_CLOUD = "Bu uç bulut kipinde yok; yalnızca Mac'te çalışan Studio'da var.";

export type UserPrincipal = Extract<Principal, { kind: "user" }>;

/** The paths every account session may reach: its own account (/api/auth/*) and /api/health. */
export function accountPathOnly(path: string): boolean {
  return path === "/api/health" || path.startsWith("/api/auth/");
}

/*
 * CLIENT POLICY (Aşama 5): the routes a `client` session (the agency's customer) may reach besides
 * /api/auth/*, as an explicit (method, path) allow-list. Everything else — every owner data route,
 * the generic media routes (/api/assets/*), delta sync, the job / conversation streams and their
 * change nudges, the hub — answers 403 here, before any handler runs. Each listed handler then
 * limits its queries to the session's brands with src/lib/client-scope.ts (in SQL, never after the
 * fetch) and answers 404 for anything outside them. Only sessions of the default tenant (the only
 * tenant the data tables know; see TENANT RULE).
 */
export interface RoutePermit {
  method: "GET" | "POST";
  /** A route path with `{param}` segments, as in the route definitions. */
  path: string;
}

export const CLIENT_ROUTES: readonly RoutePermit[] = [
  { method: "GET", path: "/api/client/brands" },
  { method: "GET", path: "/api/client/contents" },
  { method: "GET", path: "/api/client/contents/{id}" },
  { method: "GET", path: "/api/client/contents/{id}/feedback" },
  { method: "POST", path: "/api/client/contents/{id}/approve" },
  { method: "POST", path: "/api/client/contents/{id}/request-changes" },
  { method: "POST", path: "/api/client/contents/{id}/comments" },
  { method: "GET", path: "/api/client/calendar" },
  { method: "GET", path: "/api/client/performance" },
  { method: "GET", path: "/api/client/uploads" },
  { method: "POST", path: "/api/client/uploads" },
  { method: "GET", path: "/api/client/media/{id}" },
  { method: "GET", path: "/api/client/media/{id}/thumbnail" },
  // Customer conversations (routes/client-chat.ts): audience = 'client' + brand scope in SQL.
  { method: "GET", path: "/api/client/conversations" },
  { method: "POST", path: "/api/client/conversations" },
  { method: "GET", path: "/api/client/conversations/{id}" },
  { method: "GET", path: "/api/client/conversations/{id}/messages" },
  { method: "POST", path: "/api/client/conversations/{id}/messages" },
  { method: "GET", path: "/api/client/conversations/{id}/stream" },
];

const compiledClientRoutes = CLIENT_ROUTES.map((r) => ({
  method: r.method,
  re: new RegExp(`^${r.path.replace(/\{[^}]+\}/g, "[^/]+")}$`),
}));

/** Whether `method path` is on the client allow-list (HEAD counts as GET). */
export function clientMayReach(method: string, path: string): boolean {
  const m = method.toUpperCase() === "HEAD" ? "GET" : method.toUpperCase();
  return compiledClientRoutes.some((r) => r.method === m && r.re.test(path));
}

/** A `client` session of the default tenant. */
export function isClientSession(principal: Principal | undefined): principal is UserPrincipal {
  return (
    principal?.kind === "user" &&
    principal.role === "client" &&
    principal.tenantId === DEFAULT_TENANT_ID
  );
}

/**
 * An `owner` session of the default tenant: the owner, like the Mac's paired phone (see OWNER
 * SESSIONS and TENANT RULE above).
 */
export function isOwnerSession(principal: Principal | undefined): principal is UserPrincipal {
  return (
    principal?.kind === "user" &&
    principal.role === "owner" &&
    principal.tenantId === DEFAULT_TENANT_ID
  );
}

/**
 * Whether an account session may reach `method path` (see above): its account, everything for an
 * owner, the allow-list for a client, nothing else for a member.
 */
export function userMayReach(principal: UserPrincipal, path: string, method = "GET"): boolean {
  if (accountPathOnly(path) || isOwnerSession(principal)) return true;
  // Admins: further checked against ADMIN_ROUTES with their brands (`adminGate`).
  if (isAdminSession(principal)) return true;
  return isClientSession(principal) && clientMayReach(method, path);
}

/**
 * ROLES (0190): an Admin or customer session may do only what its role allows, area by area
 * (contract `permissionOfRequest`); the brand scope still applies on top. The owner: everything.
 */
export function roleAllows(principal: UserPrincipal, method: string, path: string): boolean {
  if (principal.permissions === null || principal.tenantId !== DEFAULT_TENANT_ID) return true;
  if (principal.role === "owner") return true;
  const need = permissionOfRequest(principal.role, method, path);
  return need === null || allows(principal.permissions, need.area, need.action);
}

/** Hostnames (as `URL.hostname` spells them) that can only mean this Mac. */
const LOOPBACK_HOSTNAMES = new Set(["127.0.0.1", "localhost", "[::1]"]);

/** Do not write `last_seen_at` more often than this per device. */
const LAST_SEEN_RESOLUTION_MS = 60_000;

export function isLoopback(address: string | null | undefined): boolean {
  if (!address) return false;
  const a = address.trim().toLowerCase();
  return a === "::1" || a.startsWith("127.") || a.startsWith("::ffff:127.");
}

/**
 * The `props` the web app's Worker (apps/web wrangler.jsonc) gives its service binding to this
 * API. They arrive as `ctx.props` only on calls through that binding; Cloudflare documents that
 * only someone who may edit and deploy the calling Worker can set them, so they need no secret.
 */
export const WEB_BINDING_PROPS = { via: "studio-web" } as const;

/** The client's address as the web app's Worker writes it (believed only through its binding). */
export const WEB_CLIENT_IP_HEADER = "X-Studio-Client-IP";

/**
 * The `props` of the API's own runner (src/cloud-run): it calls this app in the same isolate
 * (`app.fetch` with an execution context it builds), never over the network. No request from
 * outside can carry them: a network request's `ctx.props` are empty, and a service binding's are
 * fixed in the calling Worker's deployed configuration.
 */
export const CLOUD_RUNNER_PROPS = { via: "studio-cloud-runner" } as const;

/** The audit log's name for what the API's own runner does. */
export const CLOUD_RUNNER_NAME = "Bulut asistanı";

function propsVia(c: Context<AppEnv>): unknown {
  let props: unknown;
  try {
    props = (c.executionCtx as { props?: unknown }).props;
  } catch {
    return undefined; // no execution context (a direct `app.request` in tests)
  }
  return typeof props === "object" && props !== null
    ? (props as Record<string, unknown>).via
    : undefined;
}

/** The request came through the web app's service binding (`ctx.props`, never a header). */
export function viaWebBinding(c: Context<AppEnv>): boolean {
  return propsVia(c) === WEB_BINDING_PROPS.via;
}

/** The request is the API's own runner calling in-process (`ctx.props`, never a header). */
export function viaCloudRunner(c: Context<AppEnv>): boolean {
  return propsVia(c) === CLOUD_RUNNER_PROPS.via;
}

/**
 * Peer address as seen by Miniflare, the LAN gateway or Cloudflare's edge ("unknown" if absent).
 * Through the web app's Worker (app.burakkoc.net → service binding) Cloudflare does not document
 * `CF-Connecting-IP`, so that Worker writes the edge's address into `X-Studio-Client-IP`; the
 * header counts only when `ctx.props` prove the binding. Sent straight to the API's host name, it
 * is ignored: a forged one cannot move the per-address limits.
 */
export function clientAddress(c: Context<AppEnv>): string {
  if (viaWebBinding(c)) {
    const forwarded = c.req.header(WEB_CLIENT_IP_HEADER)?.trim();
    if (forwarded) return forwarded;
  }
  return c.req.header("CF-Connecting-IP")?.trim() || "unknown";
}

/** The request was addressed to this Mac by a loopback name (not a rebound DNS name). */
export function isLoopbackHost(requestUrl: string): boolean {
  try {
    return LOOPBACK_HOSTNAMES.has(new URL(requestUrl).hostname.toLowerCase());
  } catch {
    return false;
  }
}

/**
 * No `Origin` (Node, URLSession, same-origin GETs), the packaged app's own origin, or a page
 * served from this Mac's loopback (the dev renderer). `null` and every web site are refused.
 */
export function isAllowedOrigin(origin: string | undefined): boolean {
  if (origin === undefined) return true;
  if (origin === APP_ORIGIN) return true;
  try {
    const url = new URL(origin);
    return (
      (url.protocol === "http:" || url.protocol === "https:") &&
      LOOPBACK_HOSTNAMES.has(url.hostname.toLowerCase()) &&
      url.origin === origin
    );
  } catch {
    return false;
  }
}

/**
 * True only for the desktop app's own requests made on this Mac (see `local` above). Never in
 * cloud mode, whatever the request carries (the owner secret is ignored there).
 */
export async function isLocalRequest(c: Context<AppEnv>): Promise<boolean> {
  if (isCloud(c.env)) return false;
  if (c.req.header(GATEWAY_HEADER) !== undefined) return false;
  if (!isLoopback(c.req.header("CF-Connecting-IP"))) return false;
  if (!isLoopbackHost(c.req.url)) return false;
  if (!isAllowedOrigin(c.req.header("Origin"))) return false;
  const expected = c.env.STUDIO_OWNER_SECRET;
  const provided = c.req.header(OWNER_HEADER);
  if (!expected || !provided) return false;
  return tokensMatch(expected, provided);
}

export async function authenticate(c: Context<AppEnv>): Promise<Principal | null> {
  // The API's own runner (src/cloud-run): a worker, like the Mac's, without a token.
  if (viaCloudRunner(c)) {
    return {
      kind: "worker",
      workerTokenId: null,
      tenantId: DEFAULT_TENANT_ID,
      name: CLOUD_RUNNER_NAME,
    };
  }
  if (await isLocalRequest(c)) return { kind: "local" };
  const authorization = c.req.header("Authorization");
  const token = bearerToken(authorization);
  if (token === null) return null;
  // Account sessions: the only path that reads the account tables (see `user` above). A `sus_`
  // token is never a device or worker token, so it does not fall through to them.
  if (token.startsWith(SESSION_TOKEN_PREFIX)) {
    const session = await resolveSession(createDb(c.env.DB), token);
    return session ? { kind: "user", ...session } : null;
  }
  // A mirror token is never anything but the mirror (accessControl lets it in on /api/mirror/*).
  if (hasMirrorPrefix(token)) return null;
  // Worker tokens: `swt_…` (the `worker_tokens` table, read only for that prefix) or, in local
  // mode only, the shared WORKER_TOKEN. An `swt_` token is never a device token.
  const worker = await authenticateWorkerRequest(c.env, authorization);
  if (worker.result === "ok") return { kind: "worker", ...worker.worker };
  if (isWorkerTokenShape(token)) return null;
  // Cloud mode: no paired devices.
  if (isCloud(c.env)) return null;
  const db = createDb(c.env.DB);
  const row = await db.query.devices.findFirst({
    where: eq(devices.tokenHash, await sha256Hex(token)),
  });
  if (!row || row.revokedAt) return null;
  const now = Date.now();
  if (!row.lastSeenAt || now - row.lastSeenAt.getTime() > LAST_SEEN_RESOLUTION_MS) {
    await db
      .update(devices)
      .set({ lastSeenAt: new Date(now) })
      .where(eq(devices.id, row.id));
  }
  return { kind: "device", deviceId: row.id };
}

export type CookieSession =
  | { kind: "none" }
  /** The cookie may not be used for this request (not the page itself, no CSRF token). */
  | { kind: "refused"; csrf: boolean; message: string }
  /** A cookie of no live session (ended, expired, disabled account). */
  | { kind: "invalid" }
  | { kind: "ok"; principal: UserPrincipal; token: string };

/**
 * Cloud mode: the web app's session cookie (lib/web-session.ts), for a request without
 * `Authorization`. Never in local mode.
 */
export async function cookieSession(c: Context<AppEnv>): Promise<CookieSession> {
  if (!isCloud(c.env) || c.req.header("Authorization") !== undefined) return { kind: "none" };
  const token = sessionCookieFrom(c.req.header("Cookie"));
  if (token === null) return { kind: "none" };
  const check = await checkCookieRequest(c.req, token, allowedWebOrigins(c.env));
  if (!check.ok) return { kind: "refused", csrf: check.csrf, message: check.message };
  const session = await resolveSession(createDb(c.env.DB), token);
  return session
    ? { kind: "ok", principal: { kind: "user", ...session }, token }
    : { kind: "invalid" };
}

export const accessControl: MiddlewareHandler<AppEnv> = async (c, next) => {
  const cloud = isCloud(c.env);
  if (cloud && isMacHostPath(c.req.path)) {
    return c.json(errorBody("not_found", NOT_IN_CLOUD), 404);
  }
  const presented = bearerToken(c.req.header("Authorization"));
  // Local mode: the usual checks below, then routes/mirror.ts answers 404 (no mirror there).
  if (cloud && isMirrorPath(c.req.path)) {
    const mirror =
      presented !== null && hasMirrorPrefix(presented)
        ? await resolveMirrorToken(c.env.DB, presented)
        : null;
    if (!mirror) {
      if (presented !== null && !hasMirrorPrefix(presented)) {
        return c.json(
          errorBody("forbidden", "Aynalama uçları yalnızca aynalama anahtarı alır."),
          403,
        );
      }
      return c.json(errorBody("unauthorized", "a mirror token is required (Bearer smt_…)"), 401, {
        "WWW-Authenticate": "Bearer",
      });
    }
    c.set("principal", { kind: "mirror", ...mirror });
    await next();
    return;
  }
  if (presented !== null && hasMirrorPrefix(presented)) {
    return c.json(errorBody("forbidden", MIRROR_ONLY), 403);
  }
  if (PUBLIC_PATHS.has(c.req.path)) {
    await next();
    return;
  }
  let principal = await authenticate(c);
  let clearCookie = false;
  if (!principal) {
    const web = await cookieSession(c);
    if (web.kind === "refused") {
      return c.json(
        errorBody("forbidden", web.message),
        403,
        web.csrf ? { [CSRF_HEADER]: "invalid" } : undefined,
      );
    }
    if (web.kind === "ok") {
      principal = web.principal;
      c.set("webSessionToken", web.token);
    }
    clearCookie = web.kind === "invalid";
  }
  if (!principal) {
    return c.json(
      errorBody("unauthorized", "pair this device with the Mac first (Authorization: Bearer)"),
      401,
      clearCookie
        ? { "WWW-Authenticate": "Bearer", "Set-Cookie": clearedSessionCookie() }
        : { "WWW-Authenticate": "Bearer" },
    );
  }
  if (principal.kind === "user" && !userMayReach(principal, c.req.path, c.req.method)) {
    return c.json(
      errorBody(
        "forbidden",
        "Bu hesap henüz bu bölüme erişemez. (account sessions: /api/auth only)",
      ),
      403,
    );
  }
  if (principal.kind === "user" && !roleAllows(principal, c.req.method, c.req.path)) {
    return c.json(errorBody("forbidden", ROLE_FORBIDDEN_MESSAGE), 403);
  }
  c.set("principal", principal);
  if (cloud) {
    const limited = overRequestLimit(c, principal);
    if (limited !== null) {
      return c.json(
        errorBody("rate_limited", "Çok fazla istek. Biraz bekleyip yeniden deneyin."),
        429,
        { "Retry-After": String(limited) },
      );
    }
  }
  // Admins: the ADMIN_ROUTES table with the session's brands (lib/admin-scope.ts).
  if (isAdminSession(principal) && !accountPathOnly(c.req.path)) {
    const refused = await adminGate(c, principal);
    if (refused) return refused;
  }
  await next();
};

/**
 * Cloud mode's request limit: `null` when the request may go on, else the seconds to wait. Counts
 * per session (`user`) or per worker token, in the isolate's memory (approximate across isolates;
 * see `MemoryRateLimiter`); WebSocket upgrades (job and conversation streams, the worker's hub
 * socket and so its heartbeats) do not count.
 */
function overRequestLimit(c: Context<AppEnv>, principal: Principal): number | null {
  if (c.req.header("Upgrade")?.toLowerCase() === "websocket") return null;
  // The API's own runner: one job at a time, in-process (no network request to limit).
  if (viaCloudRunner(c)) return null;
  let subject: string;
  if (principal.kind === "user") subject = `session:${principal.sessionId}`;
  else if (principal.kind === "worker") subject = `worker:${principal.workerTokenId ?? "shared"}`;
  else return null;
  // In memory, never a D1 write per request (lib/rate-limit.ts `MemoryRateLimiter`).
  const slot = requestLimiter.hit(requestRule(c.env, principal.kind === "worker"), subject);
  return slot.ok ? null : slot.retryAfterSeconds;
}

/** An account session (the /api/auth/* routes after sign-in). */
export const requireUser: MiddlewareHandler<AppEnv> = async (c, next) => {
  if (c.get("principal")?.kind !== "user") {
    return c.json(errorBody("forbidden", "Bu işlem için hesapla oturum açmak gerekir."), 403);
  }
  await next();
};

export type SensitiveGate =
  | { ok: true }
  | { ok: false; code: "forbidden" | "reauth_required"; message: string };

/**
 * Who may do the sensitive actions (finishing an account OAuth, putting a token, the cloud
 * publisher, `owner` accounts, minting worker tokens):
 * - local mode: only the Mac itself (`local`); neither a paired device nor an `owner` session;
 * - cloud mode: an `owner` session of the default tenant whose password was checked within
 *   AUTH_REAUTH_WINDOW_MS (step-up); an older one gets `reauth_required`.
 */
export function sensitiveGate(
  env: Env,
  principal: Principal | undefined,
  now = Date.now(),
): SensitiveGate {
  if (!isCloud(env)) {
    return principal?.kind === "local"
      ? { ok: true }
      : { ok: false, code: "forbidden", message: "only the Mac itself can do this" };
  }
  if (!isOwnerSession(principal)) {
    return {
      ok: false,
      code: "forbidden",
      message: "Bu işlem yalnızca sahip hesabıyla yapılabilir.",
    };
  }
  if (principal.reauthAt === null || now - principal.reauthAt > AUTH_REAUTH_WINDOW_MS) {
    return {
      ok: false,
      code: "reauth_required",
      message: "Bu işlem için parolanızı yeniden girin (POST /api/auth/reauth).",
    };
  }
  return { ok: true };
}

/**
 * The sensitive actions (`sensitiveGate`): only the Mac itself in local mode; in cloud mode an
 * `owner` session with a recent password check (403 `reauth_required` otherwise).
 */
export const requireLocal: MiddlewareHandler<AppEnv> = async (c, next) => {
  const gate = sensitiveGate(c.env, c.get("principal"));
  if (!gate.ok) return c.json(errorBody(gate.code, gate.message), 403);
  await next();
};

/**
 * Work that needs the Mac machine itself (pairing codes, the Mac app's settings sync, starting a
 * CLI sign-in in the Mac's browser): `local` only, and missing in cloud mode (404; accessControl
 * already answers for MAC_HOST_PATHS, this is the second lock).
 */
export const requireMacHost: MiddlewareHandler<AppEnv> = async (c, next) => {
  if (isCloud(c.env)) return c.json(errorBody("not_found", NOT_IN_CLOUD), 404);
  if (c.get("principal")?.kind !== "local") {
    return c.json(errorBody("forbidden", "only the Mac itself can do this"), 403);
  }
  await next();
};

/** The owner: the Mac itself, a paired device or an `owner` session of the default tenant. */
export function isOwner(principal: Principal | undefined): boolean {
  return principal?.kind === "local" || principal?.kind === "device" || isOwnerSession(principal);
}

/**
 * The owner (never the worker token): the Mac itself, a paired device or an `owner` account
 * session. Settings a phone may change from iOS Ayarlar (AI keys, budget, publishing lateness,
 * paired devices, the Mac host bridge, accounts).
 */
export const requireOwner: MiddlewareHandler<AppEnv> = async (c, next) => {
  if (!isOwner(c.get("principal"))) {
    return c.json(
      errorBody("forbidden", "only the owner (the Mac or a paired phone) can do this"),
      403,
    );
  }
  await next();
};

/**
 * The owner, or an Admin whose request lib/admin-scope.ts already scoped to its brands (the
 * route is `scoped` in ADMIN_ROUTES): brand work the owner did alone before Admins existed (customer
 * shares, an account's check / disconnect, the Instagram import). Never the worker or a customer.
 */
export const requireOwnerOrAdmin: MiddlewareHandler<AppEnv> = async (c, next) => {
  const principal = c.get("principal");
  if (isOwner(principal) || (isAdminSession(principal) && c.get("brandScope") !== undefined)) {
    await next();
    return;
  }
  return c.json(
    errorBody("forbidden", "only the owner (the Mac or a paired phone) can do this"),
    403,
  );
};

/** Private and link-local IPv4 / IPv6 ranges (a phone on the LAN), CGNAT (VPN overlays) too. */
export function isPrivateAddress(address: string): boolean {
  const a = address
    .trim()
    .toLowerCase()
    .replace(/^::ffff:/, "");
  if (isLoopback(a)) return true;
  const v4 = a.match(/^(\d{1,3})\.(\d{1,3})\.\d{1,3}\.\d{1,3}$/);
  if (v4) {
    const x = Number(v4[1]);
    const y = Number(v4[2]);
    return (
      x === 10 ||
      (x === 172 && y >= 16 && y <= 31) ||
      (x === 192 && y === 168) ||
      (x === 169 && y === 254) ||
      (x === 100 && y >= 64 && y <= 127)
    );
  }
  return a.startsWith("fe80:") || a.startsWith("fc") || a.startsWith("fd");
}

/**
 * Which way a request reached the API: `local` (the Mac app), `tunnel` (Cloudflare Tunnel:
 * addressed to the tunnel's hostname, carrying Cloudflare's `CF-Ray`, or from a public address)
 * or `lan` (through the LAN gateway from the local network).
 */
export function requestRoute(
  c: Context<AppEnv>,
  tunnelHostnames: readonly string[],
): "local" | "lan" | "tunnel" {
  if (c.get("principal")?.kind === "local") return "local";
  let hostname = "";
  try {
    hostname = new URL(c.req.url).hostname.toLowerCase();
  } catch {
    hostname = "";
  }
  const known = tunnelHostnames
    .map((h) => h.trim().toLowerCase().replace(/:\d+$/, ""))
    .filter(Boolean);
  if (hostname && known.includes(hostname)) return "tunnel";
  if (c.req.header("CF-Ray") !== undefined) return "tunnel";
  if (!isPrivateAddress(clientAddress(c))) return "tunnel";
  return "lan";
}
