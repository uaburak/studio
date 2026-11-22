/**
 * Shared HTTP pieces of the portal API. Error bodies use the publisher's shape,
 * `{ "error": { "code", "message", "issues?" } }`; messages shown to customers are Turkish.
 */

import type { Context } from "hono";
import type { z } from "zod";

export type Role = "admin" | "customer";

export interface PortalUser {
  id: string;
  role: Role;
  email: string;
  name: string;
}

export interface PortalSession {
  id: string;
  userId: string;
  expiresAt: number;
}

export type PortalEnv = {
  Bindings: Env;
  Variables: {
    user: PortalUser;
    session: PortalSession;
    /** Brands the signed-in user may see (admins: every brand). Set by requireUser. */
    brandIds: ReadonlySet<string> | "all";
  };
};

export type PortalContext = Context<PortalEnv>;

export const PORTAL_ERRORS = {
  validation_error: 400,
  turnstile_failed: 400,
  unauthorized: 401,
  invalid_credentials: 401,
  csrf_failed: 403,
  forbidden: 403,
  not_found: 404,
  conflict: 409,
  invite_invalid: 410,
  rate_limited: 429,
  misconfigured: 503,
} as const;

export type PortalErrorCode = keyof typeof PORTAL_ERRORS;

export function portalError(
  code: PortalErrorCode,
  message: string,
  init: { issues?: { path: string; message: string }[]; headers?: HeadersInit } = {},
): Response {
  const body = { error: { code, message, ...(init.issues ? { issues: init.issues } : {}) } };
  const headers = new Headers(init.headers);
  headers.set("cache-control", "no-store");
  return Response.json(body, { status: PORTAL_ERRORS[code], headers });
}

/** Parses and validates a JSON body; returns the data or an error Response. */
export async function readBody<S extends z.ZodType>(
  c: PortalContext,
  schema: S,
): Promise<{ ok: true; data: z.infer<S> } | { ok: false; response: Response }> {
  let json: unknown;
  try {
    json = await c.req.json();
  } catch {
    return { ok: false, response: portalError("validation_error", "Geçersiz istek.") };
  }
  const parsed = schema.safeParse(json);
  if (!parsed.success) {
    // Never echo submitted values (passwords) back; only paths and messages.
    const issues = parsed.error.issues.map((i) => ({ path: i.path.join("."), message: i.message }));
    return { ok: false, response: portalError("validation_error", "Geçersiz istek.", { issues }) };
  }
  return { ok: true, data: parsed.data };
}

/** The client address Cloudflare saw (not spoofable behind Cloudflare). */
export function clientIp(c: PortalContext): string {
  return c.req.header("cf-connecting-ip") ?? "unknown";
}

export function isLoopbackHost(url: string): boolean {
  const host = new URL(url).hostname.toLowerCase();
  return ["localhost", "127.0.0.1", "[::1]"].includes(host) || host.endsWith(".localhost");
}

export function json(data: unknown, status = 200, headers?: HeadersInit): Response {
  const h = new Headers(headers);
  h.set("cache-control", "no-store");
  return Response.json(data, { status, headers: h });
}
