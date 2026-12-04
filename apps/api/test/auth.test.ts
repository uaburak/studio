import { env, exports } from "cloudflare:workers";
import {
  AUTH_MAX_FAILURES_PER_ACCOUNT,
  AUTH_MAX_FAILURES_PER_CLIENT,
  AUTH_MAX_INVITE_FAILURES_PER_CLIENT,
  AUTH_RATE_WINDOW_MS,
  AUTH_SESSION_TTL_MS,
  type AuthMe,
  type AuthSessionList,
  type Brand,
  DEFAULT_TENANT_ID,
  HealthResponse,
  type InviteInspection,
  type PairingCode,
  type PairingResult,
  type SessionIssued,
  SessionPlatform,
  type User,
  type UserList,
  UserRole,
  type UserWithInvite,
} from "@studio/contract";
import { beforeEach, describe, expect, it } from "vitest";
import { ENUMS, DEFAULT_TENANT_ID as SCHEMA_TENANT_ID } from "../src/db/schema.ts";
import { sha256Hex } from "../src/lib/crypto.ts";
import { hashPassword, verifyPassword } from "../src/lib/passwords.ts";
import { BASE, LOCAL, uniq } from "./helpers.ts";

/*
 * Accounts (paket 1.1): sign-in, invites, sessions, account management, and the default-deny
 * rule (an account session reaches only /api/auth/* and /api/health).
 */

const PASSWORD = "dogru-parola-123";

let ipCounter = 0;
/** A distinct LAN client per call site, so rate limits do not leak between tests. */
const lan = () => ({
  "CF-Connecting-IP": `10.9.${Math.floor(ipCounter / 250)}.${(ipCounter++ % 250) + 1}`,
  "X-Studio-Gateway": "1",
});
const bearer = (token: string) => ({ Authorization: `Bearer ${token}` });

interface Res<T> {
  status: number;
  body: T;
  headers: Headers;
}

async function call<T = unknown>(
  method: string,
  path: string,
  headers: Record<string, string>,
  body?: unknown,
): Promise<Res<T>> {
  const res = await exports.default.fetch(`${BASE}${path}`, {
    method,
    headers: { ...headers, ...(body !== undefined ? { "content-type": "application/json" } : {}) },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const text = await res.text();
  const parsed = res.headers.get("content-type")?.includes("json") ? JSON.parse(text) : text;
  return { status: res.status, body: parsed as T, headers: res.headers };
}

function expectCode(res: Res<unknown>, status: number, code: string) {
  expect(res.status, JSON.stringify(res.body)).toBe(status);
  expect((res.body as { error: { code: string } }).error.code).toBe(code);
}

const email = () => `${uniq("kisi")}@example.com`;

async function createBrand(): Promise<Brand> {
  const res = await call<Brand>("POST", "/api/brands", LOCAL, { name: "Marka", slug: uniq("b") });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  return res.body;
}

async function createUser(
  input: { role?: UserRole; brandIds?: string[]; email?: string; name?: string } = {},
  as: Record<string, string> = LOCAL,
): Promise<UserWithInvite> {
  const res = await call<UserWithInvite>("POST", "/api/users", as, {
    name: input.name ?? "Deniz Yılmaz",
    email: input.email ?? email(),
    role: input.role ?? "member",
    brandIds: input.brandIds ?? [],
  });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  return res.body;
}

function accept(token: string, password = PASSWORD, client = lan()) {
  return call<SessionIssued>("POST", "/api/auth/invites/accept", client, {
    token,
    password,
    deviceName: "Deniz'in iPhone'u",
    platform: "ios",
  });
}

/** The older clients' sign-in body (`email`): still accepted. */
function login(address: string | null, password = PASSWORD, client = lan()) {
  return call<SessionIssued>("POST", "/api/auth/login", client, {
    email: address ?? "",
    password,
    deviceName: "Mac",
    platform: "macos",
  });
}

/** A signed-in account: created by the Mac, invite accepted. */
async function signedIn(input: Parameters<typeof createUser>[0] = {}) {
  const created = await createUser(input);
  const res = await accept(created.invite.token);
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  return { user: created.user, token: res.body.token };
}

async function pairDevice(): Promise<string> {
  const code = await call<PairingCode>("POST", "/api/pairing/codes", LOCAL);
  const res = await call<PairingResult>("POST", "/api/pairing/claim", lan(), {
    code: code.body.code,
    deviceName: "Sahibin iPhone'u",
    platform: "ios",
  });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  return res.body.token;
}

async function sessionRow(token: string) {
  return env.DB.prepare("select * from user_sessions where token_hash = ?")
    .bind(await sha256Hex(token))
    .first<{ id: string; expires_at: number; last_seen_at: number; revoked_at: number | null }>();
}

beforeEach(async () => {
  await env.DB.prepare("delete from rate_limits").run();
  await env.DB.prepare("delete from pairing_failures").run();
});

describe("migration 0031", () => {
  it("adds the default tenant, with the id the contract and the schema agree on", async () => {
    expect(SCHEMA_TENANT_ID).toBe(DEFAULT_TENANT_ID);
    expect([...ENUMS.userRole]).toEqual(UserRole.options);
    expect([...ENUMS.sessionPlatform]).toEqual(SessionPlatform.options);
    const row = await env.DB.prepare("select id, name from tenants").all<{ id: string }>();
    expect(row.results.map((r) => r.id)).toEqual([DEFAULT_TENANT_ID]);
  });

  it("puts existing brands in the default tenant", async () => {
    // The migration's own ALTER statement, run against a table shaped like brands before it.
    const migration = env.TEST_MIGRATIONS.find((m) => m.name === "0031_auth_foundation.sql");
    const alter = migration?.queries.find((q) => q.includes("ALTER TABLE `brands`"));
    expect(alter).toBeDefined();
    await env.DB.batch([
      env.DB.prepare("drop table if exists legacy_brands"),
      env.DB.prepare("create table legacy_brands (id text primary key, name text not null)"),
      env.DB.prepare("insert into legacy_brands values ('b1', 'Eski'), ('b2', 'Daha eski')"),
    ]);
    await env.DB.prepare(String(alter).replace("`brands`", "`legacy_brands`")).run();
    const rows = await env.DB.prepare("select tenant_id from legacy_brands").all<{
      tenant_id: string;
    }>();
    expect(rows.results.map((r) => r.tenant_id)).toEqual([DEFAULT_TENANT_ID, DEFAULT_TENANT_ID]);
    await env.DB.prepare("drop table legacy_brands").run();

    // Brands made through the API (which knows nothing about tenants yet) land there too.
    const brand = await createBrand();
    const stored = await env.DB.prepare("select tenant_id from brands where id = ?")
      .bind(brand.id)
      .first<{ tenant_id: string }>();
    expect(stored?.tenant_id).toBe(DEFAULT_TENANT_ID);
    const others = await env.DB.prepare("select count(*) as n from brands where tenant_id != ?")
      .bind(DEFAULT_TENANT_ID)
      .first<{ n: number }>();
    expect(others?.n).toBe(0);
  });
});

describe("passwords", () => {
  it("hashes with PBKDF2 and a per-hash salt, and verifies in constant time", async () => {
    const a = await hashPassword(PASSWORD);
    const b = await hashPassword(PASSWORD);
    expect(a).toMatch(/^pbkdf2_sha256\$100000\$[\w-]+\$[\w-]+$/);
    expect(a).not.toBe(b);
    expect(await verifyPassword(PASSWORD, a)).toBe(true);
    expect(await verifyPassword(`${PASSWORD}x`, a)).toBe(false);
    expect(await verifyPassword("x", "plain-text")).toBe(false);
    expect(await verifyPassword("x", "pbkdf2_sha256$999999$AAAA$AAAA")).toBe(false);
  });
});

describe("invites", () => {
  it("creates an account without a password and returns the invite once", async () => {
    const brand = await createBrand();
    const address = email();
    const created = await createUser({ role: "client", brandIds: [brand.id], email: address });
    expect(created.user).toMatchObject({
      email: address,
      role: "client",
      status: "invited",
      tenantId: DEFAULT_TENANT_ID,
      brandIds: [brand.id],
    });
    expect(created.invite.token).toMatch(/^sui_[\w-]{43}$/);
    const stored = await env.DB.prepare(
      "select code_hash, created_by from user_invites where user_id = ?",
    )
      .bind(created.user.id)
      .first<{ code_hash: string; created_by: string | null }>();
    expect(stored?.code_hash).toBe(await sha256Hex(created.invite.token));
    expect(stored?.created_by).toBeNull();
    // Listing never shows the token again.
    const list = await call<UserList>("GET", "/api/users", LOCAL);
    expect(JSON.stringify(list.body)).not.toContain(created.invite.token);
    expect(list.body.items.find((u) => u.id === created.user.id)?.status).toBe("invited");
  });

  it("inspects an invite with a masked e-mail, then accepts it exactly once", async () => {
    const created = await createUser({ email: "deniz.yilmaz@example.com", name: "Deniz" });
    const inspect = await call<InviteInspection>("POST", "/api/auth/invites/inspect", lan(), {
      token: created.invite.token,
    });
    expect(inspect.body).toMatchObject({ valid: true, name: "Deniz", email: "d***@example.com" });

    const first = await accept(created.invite.token);
    expect(first.status, JSON.stringify(first.body)).toBe(200);
    expect(first.body.token).toMatch(/^sus_[\w-]{43}$/);
    expect(first.body.user.status).toBe("active");
    const hash = await env.DB.prepare("select password_hash from users where id = ?")
      .bind(created.user.id)
      .first<{ password_hash: string }>();
    expect(hash?.password_hash).toMatch(/^pbkdf2_sha256\$/);
    expect(hash?.password_hash).not.toContain(PASSWORD);

    expectCode(await accept(created.invite.token, "baska-parola-99"), 401, "unauthorized");
    const after = await call<InviteInspection>("POST", "/api/auth/invites/inspect", lan(), {
      token: created.invite.token,
    });
    expect(after.body).toEqual({ valid: false, name: null, email: null, expiresAt: null });
    // The second accept did not change the password.
    expect((await login(created.user.email)).status).toBe(200);
  });

  it("lets only one of two concurrent accepts win", async () => {
    const created = await createUser();
    const [a, b] = await Promise.all([
      accept(created.invite.token, "parola-bir-111"),
      accept(created.invite.token, "parola-iki-222"),
    ]);
    expect([a.status, b.status].sort()).toEqual([200, 401]);
    const winner = a.status === 200 ? "parola-bir-111" : "parola-iki-222";
    const loser = a.status === 200 ? "parola-iki-222" : "parola-bir-111";
    expect((await login(created.user.email, winner)).status).toBe(200);
    expect((await login(created.user.email, loser)).status).toBe(401);
    const live = await env.DB.prepare(
      "select count(*) as n from user_sessions where user_id = ? and revoked_at is null",
    )
      .bind(created.user.id)
      .first<{ n: number }>();
    // The winner's session and the sign-in just above.
    expect(live?.n).toBe(2);
  });

  it("refuses an expired invite", async () => {
    const created = await createUser();
    await env.DB.prepare("update user_invites set expires_at = ? where user_id = ?")
      .bind(Date.now() - 1, created.user.id)
      .run();
    expectCode(await accept(created.invite.token), 401, "unauthorized");
    const inspect = await call<InviteInspection>("POST", "/api/auth/invites/inspect", lan(), {
      token: created.invite.token,
    });
    expect(inspect.body.valid).toBe(false);
  });

  it("validates the password length", async () => {
    const created = await createUser();
    expectCode(await accept(created.invite.token, "kisa"), 400, "validation_error");
    expectCode(await accept(created.invite.token, "x".repeat(129)), 400, "validation_error");
    expect((await accept(created.invite.token, "x".repeat(128))).status).toBe(200);
  });

  it("re-invites (password reset): old invites die, accepting ends the old sessions", async () => {
    const { user, token } = await signedIn();
    const first = await call<UserWithInvite>("POST", `/api/users/${user.id}/invite`, LOCAL);
    const second = await call<UserWithInvite>("POST", `/api/users/${user.id}/invite`, LOCAL);
    expect(second.status).toBe(201);
    expectCode(await accept(first.body.invite.token, "yeni-parola-123"), 401, "unauthorized");
    // Until the reset is accepted, the old session works.
    expect((await call("GET", "/api/auth/me", bearer(token))).status).toBe(200);
    const reset = await accept(second.body.invite.token, "yeni-parola-123");
    expect(reset.status).toBe(200);
    expectCode(await call("GET", "/api/auth/me", bearer(token)), 401, "unauthorized");
    expect((await call("GET", "/api/auth/me", bearer(reset.body.token))).status).toBe(200);
    expect((await login(user.email, PASSWORD)).status).toBe(401);
    expect((await login(user.email, "yeni-parola-123")).status).toBe(200);
  });

  it("rate-limits unknown invite tokens per address, without counting good ones", async () => {
    const client = lan();
    const created = await createUser();
    for (let i = 0; i < 3; i++) {
      const ok = await call<InviteInspection>("POST", "/api/auth/invites/inspect", client, {
        token: created.invite.token,
      });
      expect(ok.body.valid).toBe(true);
    }
    for (let i = 0; i < AUTH_MAX_INVITE_FAILURES_PER_CLIENT; i++) {
      const res = await call<InviteInspection>("POST", "/api/auth/invites/inspect", client, {
        token: `sui_${"A".repeat(42)}${i % 10}`,
      });
      expect(res.status).toBe(200);
      expect(res.body.valid).toBe(false);
    }
    const limited = await call("POST", "/api/auth/invites/inspect", client, {
      token: created.invite.token,
    });
    expectCode(limited, 429, "rate_limited");
    expect(Number(limited.headers.get("Retry-After"))).toBeGreaterThan(0);
    expectCode(await accept(created.invite.token, PASSWORD, client), 429, "rate_limited");
    // Another address is not affected.
    expect((await accept(created.invite.token)).status).toBe(200);
  });
});

describe("sign-in", () => {
  it("signs in case-insensitively and stores only the token's hash", async () => {
    const { user } = await signedIn({ email: "Ayse.Kaya@Example.com" });
    expect(user.email).toBe("ayse.kaya@example.com");
    const res = await login("  AYSE.kaya@example.COM ");
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.token).toMatch(/^sus_[\w-]{43}$/);
    expect(JSON.stringify(res.body)).not.toContain("password");
    const row = await sessionRow(res.body.token);
    expect(row).not.toBeNull();
    const expires = new Date(res.body.expiresAt).getTime();
    expect(Math.abs(expires - (Date.now() + AUTH_SESSION_TTL_MS))).toBeLessThan(60_000);

    const me = await call<AuthMe>("GET", "/api/auth/me", bearer(res.body.token));
    expect(me.status).toBe(200);
    expect(me.body.user.id).toBe(user.id);
    expect(me.body.session).toMatchObject({ deviceName: "Mac", platform: "macos", current: true });
  });

  it("answers the same for a wrong password, an unknown e-mail, an invited and a disabled account", async () => {
    const { user } = await signedIn();
    const invited = await createUser();
    const disabled = await signedIn();
    await call("PATCH", `/api/users/${disabled.user.id}`, LOCAL, { disabled: true });

    const answers = await Promise.all([
      login(user.email, "yanlis-parola-1"),
      login(email(), PASSWORD),
      login(invited.user.email, PASSWORD),
      login(disabled.user.email, PASSWORD),
    ]);
    for (const res of answers) {
      expectCode(res, 401, "unauthorized");
      expect(res.body).toEqual(answers[0]?.body);
    }
    const first = answers[0]?.body as unknown as { error: { message: string } } | undefined;
    expect(first?.error.message).toBe("Kullanıcı adı ya da parola hatalı.");
  });

  it("does not count successful sign-ins (no lockout from normal use)", async () => {
    const { user } = await signedIn();
    const client = lan();
    for (let i = 0; i < AUTH_MAX_FAILURES_PER_ACCOUNT + 3; i++) {
      const res = await login(user.email, PASSWORD, client);
      expect(res.status, `sign-in ${i + 1}`).toBe(200);
    }
  });

  it("clears the e-mail's failures on success", async () => {
    const { user } = await signedIn();
    for (let i = 0; i < AUTH_MAX_FAILURES_PER_ACCOUNT - 1; i++) {
      expectCode(await login(user.email, "yanlis-parola-1"), 401, "unauthorized");
    }
    expect((await login(user.email)).status).toBe(200);
    for (let i = 0; i < AUTH_MAX_FAILURES_PER_ACCOUNT - 1; i++) {
      expectCode(await login(user.email, "yanlis-parola-1"), 401, "unauthorized");
    }
    expect((await login(user.email)).status).toBe(200);
  });

  it("locks an e-mail after too many failures from anywhere, until the window passes", async () => {
    const { user } = await signedIn();
    for (let i = 0; i < AUTH_MAX_FAILURES_PER_ACCOUNT; i++) {
      expectCode(await login(user.email, "yanlis-parola-1"), 401, "unauthorized");
    }
    // Even the right password is not checked now: guessing must stop.
    const locked = await login(user.email);
    expectCode(locked, 429, "rate_limited");
    const retry = Number(locked.headers.get("Retry-After"));
    expect(retry).toBeGreaterThan(0);
    expect(retry).toBeLessThanOrEqual(AUTH_RATE_WINDOW_MS / 1000);
    // Another account is not affected.
    const other = await signedIn();
    expect((await login(other.user.email)).status).toBe(200);
    // Once the window has passed, the right password works again.
    await env.DB.prepare("update rate_limits set window_start = window_start - ?")
      .bind(AUTH_RATE_WINDOW_MS)
      .run();
    expect((await login(user.email)).status).toBe(200);
  });

  it("limits one address spraying many e-mails, separately from the e-mail counters", async () => {
    const client = lan();
    for (let i = 0; i < AUTH_MAX_FAILURES_PER_CLIENT; i++) {
      expectCode(await login(email(), "yanlis-parola-1", client), 401, "unauthorized");
    }
    const { user } = await signedIn();
    expectCode(await login(user.email, PASSWORD, client), 429, "rate_limited");
    // The account itself is fine from anywhere else.
    expect((await login(user.email)).status).toBe(200);
  }, 30_000);

  it("never lets a concurrent burst of guesses past the limit", async () => {
    const { user } = await signedIn();
    const burst = await Promise.all(
      Array.from({ length: AUTH_MAX_FAILURES_PER_ACCOUNT + 5 }, () =>
        login(user.email, "yanlis-parola-1"),
      ),
    );
    const checked = burst.filter((r) => r.status === 401).length;
    const refused = burst.filter((r) => r.status === 429).length;
    expect(checked).toBe(AUTH_MAX_FAILURES_PER_ACCOUNT);
    expect(refused).toBe(5);
  });
});

describe("sessions", () => {
  it("logs out: the token stops working", async () => {
    const { token } = await signedIn();
    expect((await call("POST", "/api/auth/logout", bearer(token))).status).toBe(204);
    expectCode(await call("GET", "/api/auth/me", bearer(token)), 401, "unauthorized");
    expect((await sessionRow(token))?.revoked_at).not.toBeNull();
  });

  it("lists and ends only the account's own sessions", async () => {
    const { user, token } = await signedIn();
    const second = await login(user.email);
    const stranger = await signedIn();
    const list = await call<AuthSessionList>("GET", "/api/auth/sessions", bearer(token));
    expect(list.body.items).toHaveLength(2);
    expect(list.body.items.filter((s) => s.current)).toHaveLength(1);
    const otherId = (await sessionRow(second.body.token))?.id ?? "";
    const strangerId = (await sessionRow(stranger.token))?.id ?? "";

    expectCode(
      await call("DELETE", `/api/auth/sessions/${strangerId}`, bearer(token)),
      404,
      "not_found",
    );
    expect((await call("GET", "/api/auth/me", bearer(stranger.token))).status).toBe(200);

    expect((await call("DELETE", `/api/auth/sessions/${otherId}`, bearer(token))).status).toBe(204);
    expectCode(await call("GET", "/api/auth/me", bearer(second.body.token)), 401, "unauthorized");
    const after = await call<AuthSessionList>("GET", "/api/auth/sessions", bearer(token));
    expect(after.body.items).toHaveLength(1);
  });

  it("refuses an expired session", async () => {
    const { token } = await signedIn();
    await env.DB.prepare("update user_sessions set expires_at = ? where token_hash = ?")
      .bind(Date.now() - 1, await sha256Hex(token))
      .run();
    expectCode(await call("GET", "/api/auth/me", bearer(token)), 401, "unauthorized");
  });

  it("slides the expiry forward, writing at most once an hour", async () => {
    const { token } = await signedIn();
    const hash = await sha256Hex(token);
    const now = Date.now();
    // Used 10 minutes ago: no write.
    await env.DB.prepare(
      "update user_sessions set last_seen_at = ?, expires_at = ? where token_hash = ?",
    )
      .bind(now - 10 * 60_000, now + 86_400_000, hash)
      .run();
    await call("GET", "/api/auth/me", bearer(token));
    expect((await sessionRow(token))?.expires_at).toBe(now + 86_400_000);
    // Used 2 hours ago: pushed to 30 days from now.
    await env.DB.prepare("update user_sessions set last_seen_at = ? where token_hash = ?")
      .bind(now - 2 * 3600_000, hash)
      .run();
    await call("GET", "/api/auth/me", bearer(token));
    const row = await sessionRow(token);
    expect(Math.abs((row?.expires_at ?? 0) - (Date.now() + AUTH_SESSION_TTL_MS))).toBeLessThan(
      60_000,
    );
    expect(row?.last_seen_at).toBeGreaterThanOrEqual(now);
  });

  it("ends every session of an account the moment it is disabled", async () => {
    const { user, token } = await signedIn();
    const res = await call<User>("PATCH", `/api/users/${user.id}`, LOCAL, { disabled: true });
    expect(res.body.status).toBe("disabled");
    expectCode(await call("GET", "/api/auth/me", bearer(token)), 401, "unauthorized");
    // Enabling again does not bring the old sessions back, but the password works again.
    await call("PATCH", `/api/users/${user.id}`, LOCAL, { disabled: false });
    expectCode(await call("GET", "/api/auth/me", bearer(token)), 401, "unauthorized");
    expect((await login(user.email)).status).toBe(200);
  });

  it("changes the password: the other sessions end, this one stays", async () => {
    const { user, token } = await signedIn();
    const other = await login(user.email);
    expectCode(
      await call("POST", "/api/auth/password", bearer(token), {
        currentPassword: "yanlis-parola-1",
        newPassword: "yeni-parola-456",
      }),
      401,
      "unauthorized",
    );
    expectCode(
      await call("POST", "/api/auth/password", bearer(token), {
        currentPassword: PASSWORD,
        newPassword: "kisa",
      }),
      400,
      "validation_error",
    );
    const changed = await call("POST", "/api/auth/password", bearer(token), {
      currentPassword: PASSWORD,
      newPassword: "yeni-parola-456",
    });
    expect(changed.status).toBe(204);
    expect((await call("GET", "/api/auth/me", bearer(token))).status).toBe(200);
    expectCode(await call("GET", "/api/auth/me", bearer(other.body.token)), 401, "unauthorized");
    expect((await login(user.email, PASSWORD)).status).toBe(401);
    expect((await login(user.email, "yeni-parola-456")).status).toBe(200);
  });

  it("refuses malformed and unknown session tokens like any other bad token", async () => {
    for (const token of ["sus_short", `sus_${"A".repeat(43)}`]) {
      const res = await call("GET", "/api/auth/me", bearer(token));
      expectCode(res, 401, "unauthorized");
      expect(res.headers.get("WWW-Authenticate")).toBe("Bearer");
    }
  });

  it("keeps /api/auth session routes for account sessions (403 for the Mac and phones)", async () => {
    expectCode(await call("GET", "/api/auth/me", LOCAL), 403, "forbidden");
    const device = await pairDevice();
    expectCode(
      await call("GET", "/api/auth/sessions", { ...lan(), ...bearer(device) }),
      403,
      "forbidden",
    );
  });
});

describe("account management", () => {
  it("lets a paired phone manage member and client accounts but never owner accounts", async () => {
    const device = { ...lan(), ...bearer(await pairDevice()) };
    const brand = await createBrand();
    const member = await createUser({ role: "member", brandIds: [brand.id] }, device);
    expect(member.user.role).toBe("member");

    expectCode(
      await call("POST", "/api/users", device, { name: "X", email: email(), role: "owner" }),
      403,
      "forbidden",
    );
    // Promoting to owner from a phone is refused too.
    expectCode(
      await call("PATCH", `/api/users/${member.user.id}`, device, { role: "owner" }),
      403,
      "forbidden",
    );
    const role = await call<User>("PATCH", `/api/users/${member.user.id}`, device, {
      role: "client",
    });
    expect(role.body.role).toBe("client");

    const owner = await createUser({ role: "owner", brandIds: [brand.id] });
    expect(owner.user).toMatchObject({ role: "owner", brandIds: [] });
    for (const [method, path, body] of [
      ["PATCH", `/api/users/${owner.user.id}`, { name: "Başka" }],
      ["PATCH", `/api/users/${owner.user.id}`, { role: "member" }],
      ["PATCH", `/api/users/${owner.user.id}`, { disabled: true }],
      ["POST", `/api/users/${owner.user.id}/invite`, undefined],
      ["DELETE", `/api/users/${owner.user.id}`, undefined],
    ] as const) {
      expectCode(await call(method, path, device, body), 403, "forbidden");
    }
    // The Mac itself may.
    expect((await call("POST", `/api/users/${owner.user.id}/invite`, LOCAL)).status).toBe(201);
    expect(
      (await call("PATCH", `/api/users/${owner.user.id}`, LOCAL, { name: "Sahip" })).status,
    ).toBe(200);
  });

  it("refuses the worker token and member / client sessions", async () => {
    expectCode(
      await call("GET", "/api/users", { ...lan(), ...bearer("test-worker-token") }),
      403,
      "forbidden",
    );
    for (const role of ["member", "client"] as const) {
      const account = await signedIn({ role, brandIds: [(await createBrand()).id] });
      expectCode(
        await call("GET", "/api/users", { ...lan(), ...bearer(account.token) }),
        403,
        "forbidden",
      );
    }
  });

  it("lets an owner session manage member accounts, never owner accounts (paket 1.3)", async () => {
    const owner = await signedIn({ role: "owner" });
    const headers = { ...lan(), ...bearer(owner.token) };
    expect((await call("GET", "/api/users", headers)).status).toBe(200);
    const member = await createUser({ role: "member" }, headers);
    expect(member.user.role).toBe("member");
    expectCode(
      await call("PATCH", `/api/users/${owner.user.id}`, headers, { name: "Başka" }),
      403,
      "forbidden",
    );
    expectCode(
      await call("POST", "/api/users", headers, {
        name: "Yeni sahip",
        email: email(),
        role: "owner",
        brandIds: [],
      }),
      403,
      "forbidden",
    );
  });

  it("validates brands and e-mails", async () => {
    expectCode(
      await call("POST", "/api/users", LOCAL, {
        name: "X",
        email: email(),
        role: "client",
        brandIds: ["no-such-brand"],
      }),
      400,
      "validation_error",
    );
    expectCode(
      await call("POST", "/api/users", LOCAL, { name: "X", email: "not-an-email", role: "client" }),
      400,
      "validation_error",
    );
    const address = email();
    await createUser({ email: address });
    expectCode(
      await call("POST", "/api/users", LOCAL, {
        name: "X",
        email: address.toUpperCase(),
        role: "client",
      }),
      409,
      "conflict",
    );
  });

  it("replaces an account's brands", async () => {
    const [a, b, c] = [await createBrand(), await createBrand(), await createBrand()];
    const created = await createUser({ role: "client", brandIds: [a.id, b.id] });
    const res = await call<User>("PATCH", `/api/users/${created.user.id}`, LOCAL, {
      brandIds: [c.id, b.id, c.id],
    });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.brandIds).toEqual([b.id, c.id].sort());
    const { token } = { token: (await accept(created.invite.token)).body.token };
    const me = await call<AuthMe>("GET", "/api/auth/me", bearer(token));
    expect(me.body.user.brandIds).toEqual([b.id, c.id].sort());
  });

  it("refuses a new invite for a disabled account and kills its open invite", async () => {
    const created = await createUser();
    await call("PATCH", `/api/users/${created.user.id}`, LOCAL, { disabled: true });
    expectCode(await call("POST", `/api/users/${created.user.id}/invite`, LOCAL), 409, "conflict");
    expectCode(await accept(created.invite.token), 401, "unauthorized");
  });

  it("deletes an account with its sessions and invites", async () => {
    const brand = await createBrand();
    const { user, token } = await signedIn({ role: "client", brandIds: [brand.id] });
    expect((await call("DELETE", `/api/users/${user.id}`, LOCAL)).status).toBe(204);
    expectCode(await call("GET", "/api/auth/me", bearer(token)), 401, "unauthorized");
    for (const table of [
      "users where id",
      "user_sessions where user_id",
      "user_invites where user_id",
      "user_brands where user_id",
    ]) {
      const row = await env.DB.prepare(`select count(*) as n from ${table} = ?`)
        .bind(user.id)
        .first<{ n: number }>();
      expect(row?.n, table).toBe(0);
    }
    expectCode(await call("DELETE", `/api/users/${user.id}`, LOCAL), 404, "not_found");
  });

  it("keeps the last enabled owner account, also for the Mac itself", async () => {
    const owner = await createUser({ role: "owner" });
    await env.DB.prepare(
      "update users set disabled_at = ? where role = 'owner' and id <> ? and disabled_at is null",
    )
      .bind(Date.now(), owner.user.id)
      .run();
    const path = `/api/users/${owner.user.id}`;
    expectCode(await call("DELETE", path, LOCAL), 409, "conflict");
    expectCode(await call("PATCH", path, LOCAL, { role: "member" }), 409, "conflict");
    expectCode(await call("PATCH", path, LOCAL, { disabled: true }), 409, "conflict");
    // With a second enabled owner the first may go.
    await createUser({ role: "owner" });
    expect((await call("PATCH", path, LOCAL, { role: "member" })).status).toBe(200);
  });
});

describe("default deny for account sessions", () => {
  const blocked: [string, string][] = [
    ["GET", "/api/brands"],
    ["POST", "/api/brands"],
    ["GET", "/api/contents"],
    ["GET", "/api/jobs"],
    ["GET", "/api/assets"],
    ["GET", "/api/conversations"],
    ["GET", "/api/schedules"],
    ["GET", "/api/devices"],
    ["GET", "/api/users"],
    ["GET", "/api/ai/keys"],
    ["GET", "/api/openapi.json"],
    ["GET", "/api/brands/x/kit"],
  ];

  // `owner` sessions of the default tenant reach data since paket 1.3 (test/owner-session.test.ts);
  // `member` (Admin) sessions their own brands since 2026-11-27 (test/admin-scope.test.ts).
  it("gives a member (Admin) session the owner's settings never, other brands as 404", async () => {
    const own = await createBrand();
    const other = await createBrand();
    const { token } = await signedIn({ role: "member", brandIds: [own.id] });
    const headers = { ...lan(), ...bearer(token) };
    for (const [method, path] of [
      ["POST", "/api/brands"],
      ["GET", "/api/devices"],
      ["GET", "/api/users"],
      ["GET", "/api/ai/keys"],
      ["GET", "/api/openapi.json"],
    ] as [string, string][]) {
      const res = await call(method, path, headers, method === "POST" ? { name: "x" } : undefined);
      expectCode(res, 403, "forbidden");
    }
    expectCode(await call("GET", `/api/brands/${other.id}`, headers), 404, "not_found");
    expect((await call("GET", `/api/brands/${own.id}`, headers)).status).toBe(200);
    expect((await call("GET", "/api/auth/me", headers)).status).toBe(200);
  });

  for (const role of ["client"] as const) {
    it(`gives a ${role} session only /api/auth/* and /api/health`, async () => {
      const brand = await createBrand();
      const { token } = await signedIn({ role, brandIds: [brand.id] });
      const headers = { ...lan(), ...bearer(token) };
      for (const [method, path] of [
        ...blocked,
        ["GET", `/api/brands/${brand.id}`] as [string, string],
      ]) {
        const res = await call(
          method,
          path,
          headers,
          method === "POST" ? { name: "x" } : undefined,
        );
        expectCode(res, 403, "forbidden");
      }
      expect((await call("GET", "/api/auth/me", headers)).status).toBe(200);
      const health = await call("GET", "/api/health", headers);
      expect(health.status).toBe(200);
      const parsed = HealthResponse.parse(health.body);
      expect(parsed.components).toBeUndefined();
    });
  }
});
