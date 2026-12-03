import { SESSION_TOKEN_RE, WEB_CSRF_HEADER, WEB_SESSION_COOKIE } from "@studio/contract";
import { tokensMatch } from "../hub/auth.ts";

/*
 * THE WEB APP'S SESSION COOKIE (Aşama 6; cloud mode only, packages/contract auth.ts).
 *
 * The web app (apps/web) is served from its own origin (app.burakkoc.net) and its Worker forwards
 * `/api/*` to this API through a service binding, so the page and the API share one origin: no
 * credentialed CORS, and the session can live in a cookie that page scripts cannot read.
 *
 * - The cookie: `__Host-studio_session=<sus_…>; Path=/; Secure; HttpOnly; SameSite=Strict`.
 *   `__Host-` makes the browser refuse it unless it is host-only (no `Domain`), `Secure` and
 *   `Path=/`, so a sibling sub-domain cannot plant or overwrite it (cookie tossing). Two cookies of
 *   that name (one planted by an older browser bug) are treated as none.
 * - The CSRF token: base64url(SHA-256("studio-web-csrf:v1:" + session token)). Derived, so nothing
 *   is stored; the page learns it only from the same-origin JSON answers of the web routes. It is
 *   useless without the cookie and does not reveal the token.
 * - Fetch Metadata and Origin: the cookie counts only for the page's own requests
 *   (`Sec-Fetch-Site: same-origin`; `none`, a typed address or a bookmark, for GET and HEAD
 *   only). Unsafe methods also need an allowed `Origin` and the CSRF token; WebSocket upgrades
 *   (no custom header possible) an allowed `Origin` (cross-site WebSocket hijacking). A request
 *   without `Sec-Fetch-Site` (not a current browser) cannot use the cookie at all.
 *
 * `Authorization: Bearer` (the native apps, workers) always wins: a request that carries one never
 * looks at the cookie.
 */

export const SESSION_COOKIE = WEB_SESSION_COOKIE;
export const CSRF_HEADER = WEB_CSRF_HEADER;

const SAFE_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);

/** The session token in the request's cookie, or null (none, malformed or ambiguous). */
export function sessionCookieFrom(header: string | undefined | null): string | null {
  if (!header) return null;
  let found: string | null = null;
  let count = 0;
  for (const part of header.split(";")) {
    const eq = part.indexOf("=");
    if (eq < 0) continue;
    if (part.slice(0, eq).trim() !== SESSION_COOKIE) continue;
    count += 1;
    found = part.slice(eq + 1).trim();
  }
  if (count !== 1 || found === null) return null;
  return SESSION_TOKEN_RE.test(found) ? found : null;
}

const COOKIE_FLAGS = "Path=/; Secure; HttpOnly; SameSite=Strict";

/** `Set-Cookie` for a session that ends at `expiresAt`. */
export function sessionCookie(token: string, expiresAt: Date, now = Date.now()): string {
  const maxAge = Math.max(0, Math.floor((expiresAt.getTime() - now) / 1000));
  return `${SESSION_COOKIE}=${token}; Max-Age=${maxAge}; ${COOKIE_FLAGS}`;
}

/** `Set-Cookie` that removes the session cookie. */
export function clearedSessionCookie(): string {
  return `${SESSION_COOKIE}=; Max-Age=0; ${COOKIE_FLAGS}`;
}

function base64url(bytes: ArrayBuffer): string {
  let binary = "";
  for (const b of new Uint8Array(bytes)) binary += String.fromCharCode(b);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

/** The CSRF token of a session (43 base64url characters). */
export async function csrfTokenFor(sessionToken: string): Promise<string> {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(`studio-web-csrf:v1:${sessionToken}`),
  );
  return base64url(digest);
}

export interface CookieRequest {
  method: string;
  header(name: string): string | undefined;
}

export type CookieCheck =
  | { ok: true }
  /** `csrf`: only the CSRF token was missing or wrong (the page may read a fresh one). */
  | { ok: false; csrf: boolean; message: string };

const REFUSED = "Bu istek tarayıcı oturumuyla yapılamaz; sayfayı yenileyip tekrar dene.";

function originAllowed(origin: string | undefined, allowed: readonly string[]): boolean {
  return origin !== undefined && allowed.includes(origin);
}

/**
 * Whether a request may use the session cookie (see above). `allowedOrigins` is the deployment's
 * `STUDIO_WEB_ORIGINS` (middleware/cors.ts already refused any other `Origin`).
 */
export async function checkCookieRequest(
  req: CookieRequest,
  sessionToken: string,
  allowedOrigins: readonly string[],
): Promise<CookieCheck> {
  const method = req.method.toUpperCase();
  const site = req.header("Sec-Fetch-Site")?.trim().toLowerCase();
  const origin = req.header("Origin");
  const websocket = req.header("Upgrade")?.toLowerCase() === "websocket";
  if (websocket) {
    // Browsers always send Origin on a WebSocket handshake; some leave Fetch Metadata out.
    if (!originAllowed(origin, allowedOrigins)) return { ok: false, csrf: false, message: REFUSED };
    if (site !== undefined && site !== "same-origin") {
      return { ok: false, csrf: false, message: REFUSED };
    }
    return { ok: true };
  }
  if (SAFE_METHODS.has(method)) {
    const navigation = site === "none" && (method === "GET" || method === "HEAD");
    if (site !== "same-origin" && !navigation) return { ok: false, csrf: false, message: REFUSED };
    if (origin !== undefined && !originAllowed(origin, allowedOrigins)) {
      return { ok: false, csrf: false, message: REFUSED };
    }
    return { ok: true };
  }
  if (site !== "same-origin" || !originAllowed(origin, allowedOrigins)) {
    return { ok: false, csrf: false, message: REFUSED };
  }
  const provided = req.header(CSRF_HEADER);
  if (!provided || !(await tokensMatch(await csrfTokenFor(sessionToken), provided))) {
    return {
      ok: false,
      csrf: true,
      message: "Oturum doğrulaması (CSRF) geçersiz; sayfayı yenileyip tekrar dene.",
    };
  }
  return { ok: true };
}

/**
 * The public web sign-in routes (no session yet, so no CSRF token): only the page itself may call
 * them (login CSRF: another site must not sign the browser in to an account of its choosing).
 */
export function pageRequest(req: CookieRequest, allowedOrigins: readonly string[]): boolean {
  const site = req.header("Sec-Fetch-Site")?.trim().toLowerCase();
  return site === "same-origin" && originAllowed(req.header("Origin"), allowedOrigins);
}
