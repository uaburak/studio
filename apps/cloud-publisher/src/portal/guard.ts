/**
 * The portal's single authorization layer. Every portal route goes through these:
 *
 * - `csrf`: state-changing requests need a same-origin `Origin` and `X-Portal-Request: 1`.
 * - `requireUser`: a valid session cookie; loads the user and the brands they may see.
 * - `requireRole(role)`: e.g. admin-only routes (`403` otherwise).
 * - `requireBrandAccess(param)` / `canAccessBrand`: the allowed brand set comes from the
 *   session (portal_customers), never from the request. Someone else's brand is `404`, so
 *   its existence does not leak.
 */

import type { MiddlewareHandler } from "hono";
import { type PortalContext, type PortalEnv, portalError, type Role } from "./http.ts";
import { readSessionToken, resolveSession, sessionCookie } from "./session.ts";

export const CSRF_HEADER = "x-portal-request";
const SAFE_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);

export const csrf: MiddlewareHandler<PortalEnv> = async (c, next) => {
  if (SAFE_METHODS.has(c.req.method)) return next();
  const origin = c.req.header("origin");
  if (!origin || origin !== new URL(c.req.url).origin || c.req.header(CSRF_HEADER) !== "1") {
    return portalError("csrf_failed", "İstek reddedildi.");
  }
  return next();
};

export const requireUser: MiddlewareHandler<PortalEnv> = async (c, next) => {
  const token = readSessionToken(c.req.header("cookie"));
  const resolved = token ? await resolveSession(c.env.PORTAL_DB, token) : null;
  if (!token || !resolved) return portalError("unauthorized", "Oturum açmanız gerekiyor.");
  c.set("user", resolved.user);
  c.set("session", resolved.session);
  if (resolved.user.role === "admin") {
    c.set("brandIds", "all");
  } else {
    const rows = await c.env.PORTAL_DB.prepare(
      "SELECT brand_id FROM portal_customers WHERE user_id = ?",
    )
      .bind(resolved.user.id)
      .all<{ brand_id: string }>();
    c.set("brandIds", new Set(rows.results.map((r) => r.brand_id)));
  }
  await next();
  if (resolved.renewed) {
    c.res.headers.append(
      "set-cookie",
      sessionCookie(token, resolved.session.expiresAt - Date.now()),
    );
  }
};

export function requireRole(role: Role): MiddlewareHandler<PortalEnv> {
  return async (c, next) => {
    if (c.get("user").role !== role) return portalError("forbidden", "Bu işlem için yetkiniz yok.");
    await next();
  };
}

/** True when the signed-in user may see this brand. Use after requireUser. */
export function canAccessBrand(c: PortalContext, brandId: string): boolean {
  const allowed = c.get("brandIds");
  return allowed === "all" || allowed.has(brandId);
}

export function requireBrandAccess(param = "brandId"): MiddlewareHandler<PortalEnv> {
  return async (c, next) => {
    const brandId = c.req.param(param);
    if (!brandId || !canAccessBrand(c, brandId)) return portalError("not_found", "Bulunamadı.");
    await next();
  };
}

/**
 * SQL fragment + bindings that restrict a `brand_id` column to the user's brands.
 * Customer-facing list queries must use this instead of trusting a request parameter.
 */
export function brandFilter(
  c: PortalContext,
  column = "brand_id",
): { sql: string; params: string[] } {
  const allowed = c.get("brandIds");
  if (allowed === "all") return { sql: "1 = 1", params: [] };
  if (allowed.size === 0) return { sql: "0 = 1", params: [] };
  const ids = [...allowed];
  return { sql: `${column} IN (${ids.map(() => "?").join(", ")})`, params: ids };
}
