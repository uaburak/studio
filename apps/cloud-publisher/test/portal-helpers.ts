import { env, exports } from "cloudflare:workers";
import { expect, vi } from "vitest";

export const BASE = "https://publisher.test";
export const BOOTSTRAP_TOKEN = "test-portal-bootstrap-token";
/** The fake Turnstile accepts only this token. */
export const TURNSTILE_OK = "turnstile-ok";
export const ADMIN = { email: "burak@example.com", name: "Burak", password: "admin-password-123" };

export const db = () => env.PORTAL_DB;

export async function resetPortal() {
  await db().batch(
    [
      "DELETE FROM portal_customers",
      "DELETE FROM portal_sessions",
      "DELETE FROM portal_invites",
      "DELETE FROM portal_rate_limits",
      "DELETE FROM portal_brands",
      "DELETE FROM portal_users",
    ].map((sql) => db().prepare(sql)),
  );
}

/** Replaces Cloudflare's siteverify with a fake; every other fetch is refused. */
export function fakeTurnstile() {
  const calls: string[] = [];
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const url = input instanceof Request ? input.url : String(input);
    if (url !== "https://challenges.cloudflare.com/turnstile/v0/siteverify") {
      throw new Error(`unexpected outbound fetch: ${url}`);
    }
    const form = init?.body as FormData;
    const response = String(form.get("response"));
    calls.push(response);
    const ok = form.get("secret") === "test-turnstile-secret" && response === TURNSTILE_OK;
    return Response.json({ success: ok });
  });
  return calls;
}

// Test responses are asserted field by field; `any` keeps those assertions readable.
// biome-ignore lint/suspicious/noExplicitAny: test-only response bodies
export interface PortalResult<T = any> {
  status: number;
  body: T;
  text: string;
  headers: Headers;
  /** The session token from Set-Cookie, if one was issued. */
  token: string | null;
}

export interface CallOptions {
  body?: unknown;
  /** Session token to send as the cookie. */
  token?: string | null;
  /** `Origin` header; `null` omits it. Defaults to the deployment origin. */
  origin?: string | null;
  /** Send `X-Portal-Request: 1` (default true). */
  csrfHeader?: boolean;
  ip?: string;
  headers?: Record<string, string>;
}

// biome-ignore lint/suspicious/noExplicitAny: test-only response bodies
export async function call<T = any>(
  method: string,
  path: string,
  options: CallOptions = {},
): Promise<PortalResult<T>> {
  const headers: Record<string, string> = { ...options.headers };
  const origin = options.origin === undefined ? BASE : options.origin;
  if (origin !== null) headers.origin = origin;
  if (options.csrfHeader !== false) headers["x-portal-request"] = "1";
  if (options.token) headers.cookie = `__Host-portal_session=${options.token}`;
  headers["cf-connecting-ip"] = options.ip ?? "203.0.113.10";
  if (options.body !== undefined) headers["content-type"] = "application/json";
  const res = await exports.default.fetch(`${BASE}${path}`, {
    method,
    headers,
    ...(options.body !== undefined ? { body: JSON.stringify(options.body) } : {}),
  });
  const text = await res.text();
  const body = res.headers.get("content-type")?.includes("application/json")
    ? JSON.parse(text)
    : text;
  const cookie = res.headers.get("set-cookie") ?? "";
  const token = /__Host-portal_session=([A-Za-z0-9_-]{43})/.exec(cookie)?.[1] ?? null;
  return { status: res.status, body: body as T, text, headers: res.headers, token };
}

export function expectPortalError(res: PortalResult, status: number, code: string) {
  expect(res.status, res.text).toBe(status);
  expect(res.body?.error?.code, res.text).toBe(code);
}

export async function bootstrapAdmin(): Promise<string> {
  const created = await call("POST", "/portal/api/bootstrap", {
    body: ADMIN,
    origin: null,
    csrfHeader: false,
    headers: { authorization: `Bearer ${BOOTSTRAP_TOKEN}` },
  });
  expect(created.status, created.text).toBe(201);
  return login(ADMIN.email, ADMIN.password);
}

export async function login(email: string, password: string, ip?: string): Promise<string> {
  const res = await call("POST", "/portal/api/auth/login", {
    body: { email, password, turnstileToken: TURNSTILE_OK },
    ...(ip ? { ip } : {}),
  });
  expect(res.status, res.text).toBe(200);
  expect(res.token).not.toBeNull();
  return res.token as string;
}

export const inviteToken = (url: string) => {
  expect(url).toMatch(/^https:\/\/publisher\.test\/app\/davet#[A-Za-z0-9_-]{43}$/);
  return url.split("#")[1] as string;
};

/** Admin creates a user; returns the user id and the invite token. */
export async function invite(
  adminToken: string,
  email: string,
  name: string,
  role: "admin" | "customer" = "customer",
) {
  const res = await call("POST", "/portal/api/admin/users", {
    token: adminToken,
    body: { email, name, role },
  });
  expect(res.status, res.text).toBe(201);
  return { userId: res.body.user.id as string, token: inviteToken(res.body.invite.url) };
}

export async function accept(token: string, password: string) {
  return call("POST", "/portal/api/invites/accept", {
    body: { token, password, turnstileToken: TURNSTILE_OK },
  });
}

/** Creates a customer who accepted the invite; returns the id and a session token. */
export async function customer(adminToken: string, email: string, password = "customer-pass-1") {
  const { userId, token } = await invite(adminToken, email, email.split("@")[0] as string);
  const res = await accept(token, password);
  expect(res.status, res.text).toBe(200);
  return { userId, session: res.token as string, password };
}

export async function seedBrand(id: string, name: string) {
  const now = Date.now();
  await db()
    .prepare("INSERT INTO portal_brands (id, name, created_at, updated_at) VALUES (?, ?, ?, ?)")
    .bind(id, name, now, now)
    .run();
}

export async function linkBrand(userId: string, brandId: string) {
  await db()
    .prepare("INSERT INTO portal_customers (user_id, brand_id, created_at) VALUES (?, ?, ?)")
    .bind(userId, brandId, Date.now())
    .run();
}
