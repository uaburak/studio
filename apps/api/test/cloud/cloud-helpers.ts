import { env, exports } from "cloudflare:workers";
import { DEFAULT_TENANT_ID, type SessionIssued, type UserRole } from "@studio/contract";
import { expect } from "vitest";
import { newId } from "../../src/lib/ids.ts";
import { hashPassword } from "../../src/lib/passwords.ts";

/*
 * Cloud-mode test helpers (the `cloud` Vitest project binds STUDIO_MODE=cloud). Requests come from
 * a public address to the deployment's own host name, like the Mac and iPhone apps in the cloud.
 */

export const CLOUD_BASE = "https://api.studio.test";
export const BOOTSTRAP_TOKEN = "test-bootstrap-token-0123456789abcdef";
export const PASSWORD = "dogru-parola-123";

let ipCounter = 0;
/** A different public client address per call (keeps the per-address failure counters apart). */
export const publicPeer = () => ({
  "CF-Connecting-IP": `203.0.${Math.floor(ipCounter / 250) % 250}.${(ipCounter++ % 250) + 1}`,
});

export const bearer = (token: string) => ({ Authorization: `Bearer ${token}` });

export interface Res<T = unknown> {
  status: number;
  body: T;
  headers: Headers;
}

export async function call<T = unknown>(
  method: string,
  path: string,
  headers: Record<string, string> = {},
  body?: unknown,
  base = CLOUD_BASE,
): Promise<Res<T>> {
  const res = await exports.default.fetch(`${base}${path}`, {
    method,
    redirect: "manual",
    headers: {
      ...publicPeer(),
      ...headers,
      ...(body !== undefined ? { "content-type": "application/json" } : {}),
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const text = await res.text();
  const parsed = res.headers.get("content-type")?.includes("json") ? JSON.parse(text) : text;
  return { status: res.status, body: parsed as T, headers: res.headers };
}

export function expectCode(res: Res, status: number, code: string) {
  expect(res.status, JSON.stringify(res.body)).toBe(status);
  expect((res.body as { error: { code: string } }).error.code).toBe(code);
}

let userCounter = 0;

/**
 * An account of `role` written straight into D1 (as bootstrap or an invite would leave it) and
 * signed in through the public sign-in route. A fresh sign-in counts as a password check.
 */
export async function signedIn(role: UserRole = "owner") {
  const id = newId();
  const email = `cloud-${Date.now().toString(36)}-${userCounter++}@example.com`;
  const now = Date.now();
  await env.DB.prepare(
    `insert into users (id, tenant_id, email, name, role, password_hash, disabled_at, created_at, updated_at)
     values (?, ?, ?, ?, ?, ?, null, ?, ?)`,
  )
    .bind(
      id,
      DEFAULT_TENANT_ID,
      email,
      role === "owner" ? "Bulut Sahibi" : "Ekip",
      role,
      await hashPassword(PASSWORD),
      now,
      now,
    )
    .run();
  const login = await call<SessionIssued>(
    "POST",
    "/api/auth/login",
    {},
    {
      email,
      password: PASSWORD,
      deviceName: "Sahibin Mac'i",
      platform: "macos",
    },
  );
  expect(login.status, JSON.stringify(login.body)).toBe(200);
  const sessionId = (
    await env.DB.prepare("select id from user_sessions where user_id = ? order by created_at desc")
      .bind(id)
      .first<{ id: string }>()
  )?.id;
  if (!sessionId) throw new Error("no session");
  return { userId: id, email, token: login.body.token, sessionId };
}

/** Pretends the session's last password check happened `minutesAgo` minutes ago. */
export async function ageReauth(sessionId: string, minutesAgo: number) {
  await env.DB.prepare("update user_sessions set reauthed_at = ? where id = ?")
    .bind(Date.now() - minutesAgo * 60_000, sessionId)
    .run();
}
