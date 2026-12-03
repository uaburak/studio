import { OAUTH_CALLBACK_PATHS } from "@studio/contract";
import type { MiddlewareHandler } from "hono";
import { errorBody } from "../lib/errors.ts";
import { isCloud } from "../lib/mode.ts";
import type { AppEnv } from "../lib/router.ts";

/*
 * Browser origins (CORS), cloud mode only. Local mode is untouched: there the `local` principal's
 * origin rule (the packaged app's `studio://app` and loopback pages, access.ts `isAllowedOrigin`)
 * is the whole story, and no CORS headers are sent, as before.
 *
 * Cloud mode: a request that carries an `Origin` is let through only when that origin is listed
 * in `STUDIO_WEB_ORIGINS` (comma-separated, exact `scheme://host[:port]`); every other one gets
 * 403 without CORS headers. Empty list: no browser-originated request at all (the Mac, iPhone and
 * worker clients send no `Origin`).
 *
 * Credentials are never allowed across origins: no `Access-Control-Allow-Credentials`, and never a
 * wildcard. The web app's cookie session (lib/web-session.ts) works only on the web app's own
 * origin (its Worker forwards /api/* here), where no CORS is involved; the cookie is host-only
 * (`__Host-`), and its CSRF header is deliberately not in `Access-Control-Allow-Headers`, so no
 * other origin, listed or not, can make a cookie request with it.
 */

const ALLOW_HEADERS = "Authorization, Content-Type, Idempotency-Key";
const ALLOW_METHODS = "GET, HEAD, POST, PUT, PATCH, DELETE, OPTIONS";
const EXPOSE_HEADERS = "Retry-After, X-Request-Id";

export function allowedWebOrigins(env: { STUDIO_WEB_ORIGINS?: string | undefined }): string[] {
  return (env.STUDIO_WEB_ORIGINS ?? "")
    .split(",")
    .map((o) => o.trim().replace(/\/+$/, ""))
    .filter(Boolean);
}

export const cloudCors: MiddlewareHandler<AppEnv> = async (c, next) => {
  if (!isCloud(c.env)) {
    await next();
    return;
  }
  const origin = c.req.header("Origin");
  // A top-level GET navigation back from Facebook / LinkedIn (routes/oauth-flows.ts): some browsers
  // send `Origin: null` after a cross-site redirect. It carries no credential but its single-use
  // `state`, answers an HTML page and is never read by a script, so no CORS rule applies to it.
  const callback =
    c.req.method === "GET" &&
    (c.req.path === OAUTH_CALLBACK_PATHS.meta || c.req.path === OAUTH_CALLBACK_PATHS.linkedin);
  if (origin === undefined || callback) {
    await next();
    return;
  }
  if (!allowedWebOrigins(c.env).includes(origin)) {
    return c.json(errorBody("forbidden", "Bu kökenden gelen tarayıcı isteklerine izin yok."), 403);
  }
  if (c.req.method === "OPTIONS") {
    return c.body(null, 204, {
      "Access-Control-Allow-Origin": origin,
      "Access-Control-Allow-Methods": ALLOW_METHODS,
      "Access-Control-Allow-Headers": ALLOW_HEADERS,
      "Access-Control-Max-Age": "600",
      Vary: "Origin",
    });
  }
  await next();
  // WebSocket upgrades (101) carry immutable headers; browsers do not need CORS for them.
  if (c.res.status === 101) return;
  // A copy: responses passed through from R2 or a Durable Object may have immutable headers.
  const res = new Response(c.res.body, c.res);
  res.headers.set("Access-Control-Allow-Origin", origin);
  res.headers.set("Access-Control-Expose-Headers", EXPOSE_HEADERS);
  res.headers.append("Vary", "Origin");
  c.res = res;
};
