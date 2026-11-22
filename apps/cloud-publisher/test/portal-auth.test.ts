import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  hashPassword,
  PBKDF2_ITERATIONS,
  sha256Hex,
  verifyPassword,
} from "../src/portal/crypto.ts";
import { verifyTurnstile } from "../src/portal/turnstile.ts";
import {
  ADMIN,
  accept,
  BOOTSTRAP_TOKEN,
  bootstrapAdmin,
  call,
  customer,
  db,
  expectPortalError,
  fakeTurnstile,
  invite,
  login,
  resetPortal,
  TURNSTILE_OK,
} from "./portal-helpers.ts";

let turnstileCalls: string[];

beforeEach(async () => {
  await resetPortal();
  turnstileCalls = fakeTurnstile();
});

afterEach(() => {
  vi.restoreAllMocks();
});

const bootstrap = (body: unknown, auth: string | null = `Bearer ${BOOTSTRAP_TOKEN}`) =>
  call("POST", "/portal/api/bootstrap", {
    body,
    origin: null,
    csrfHeader: false,
    headers: auth ? { authorization: auth } : {},
  });

describe("passwords", () => {
  it("hashes with PBKDF2, a per-hash salt and the iteration count inside", async () => {
    const a = await hashPassword("correct horse battery");
    const b = await hashPassword("correct horse battery");
    expect(a).toMatch(new RegExp(`^pbkdf2_sha256\\$${PBKDF2_ITERATIONS}\\$[\\w-]+\\$[\\w-]+$`));
    expect(a).not.toBe(b);
    expect(await verifyPassword("correct horse battery", a)).toBe(true);
    expect(await verifyPassword("correct horse batterY", a)).toBe(false);
  });

  it("verifies older, lower iteration counts and rejects malformed or over-cap hashes", async () => {
    const old = await hashPassword("pw-1234567890", 20_000);
    expect(await verifyPassword("pw-1234567890", old)).toBe(true);
    expect(await verifyPassword("x", "plain-text")).toBe(false);
    expect(await verifyPassword("x", "pbkdf2_sha256$999999$AAAA$AAAA")).toBe(false);
    expect(await verifyPassword("x", "pbkdf2_sha256$100$AAAA$AAAA")).toBe(false);
  });
});

describe("first admin (bootstrap)", () => {
  it("answers 404 without the right token, works once, then closes", async () => {
    expectPortalError(await bootstrap(ADMIN, null), 404, "not_found");
    expectPortalError(await bootstrap(ADMIN, "Bearer wrong"), 404, "not_found");

    const created = await bootstrap(ADMIN);
    expect(created.status, created.text).toBe(201);
    expect(created.body.user).toMatchObject({
      role: "admin",
      email: ADMIN.email,
      status: "active",
    });
    expect(created.text).not.toContain("password");

    expectPortalError(await bootstrap({ ...ADMIN, email: "second@example.com" }), 404, "not_found");
    const admins = await db()
      .prepare("SELECT COUNT(*) AS n FROM portal_users WHERE role = 'admin'")
      .first<{ n: number }>();
    expect(admins?.n).toBe(1);
  });

  it("rejects a short password and stores only a hash", async () => {
    expectPortalError(await bootstrap({ ...ADMIN, password: "short" }), 400, "validation_error");
    expect((await bootstrap(ADMIN)).status).toBe(201);
    const row = await db()
      .prepare("SELECT password_hash FROM portal_users WHERE email = ?")
      .bind(ADMIN.email)
      .first<{ password_hash: string }>();
    expect(row?.password_hash).toMatch(/^pbkdf2_sha256\$/);
    expect(row?.password_hash).not.toContain(ADMIN.password);
  });
});

describe("login", () => {
  it("issues a secure HttpOnly cookie and stores only the token's hash", async () => {
    await bootstrap(ADMIN);
    const res = await call("POST", "/portal/api/auth/login", {
      body: {
        email: "  BURAK@example.com ",
        password: ADMIN.password,
        turnstileToken: TURNSTILE_OK,
      },
    });
    expect(res.status, res.text).toBe(200);
    const cookie = res.headers.get("set-cookie") ?? "";
    expect(cookie).toMatch(
      /^__Host-portal_session=[\w-]{43}; Path=\/; HttpOnly; Secure; SameSite=Lax; Max-Age=2592000$/,
    );
    expect(res.text).not.toContain("password");
    const token = res.token as string;
    const stored = await db()
      .prepare("SELECT token_hash FROM portal_sessions")
      .all<{ token_hash: string }>();
    expect(stored.results.map((r) => r.token_hash)).toEqual([await sha256Hex(token)]);

    const me = await call("GET", "/portal/api/me", { token });
    expect(me.status).toBe(200);
    expect(me.body.user).toEqual({
      id: expect.any(String),
      role: "admin",
      email: ADMIN.email,
      name: ADMIN.name,
    });
  });

  it("gives the same answer for a wrong password and an unknown e-mail", async () => {
    await bootstrap(ADMIN);
    const wrong = await call("POST", "/portal/api/auth/login", {
      body: { email: ADMIN.email, password: "not-the-password", turnstileToken: TURNSTILE_OK },
    });
    const unknown = await call("POST", "/portal/api/auth/login", {
      body: {
        email: "nobody@example.com",
        password: "not-the-password",
        turnstileToken: TURNSTILE_OK,
      },
    });
    expectPortalError(wrong, 401, "invalid_credentials");
    expect(unknown.status).toBe(wrong.status);
    expect(unknown.body).toEqual(wrong.body);
    expect(wrong.token).toBeNull();
  });

  it("refuses an invited user who has not set a password yet", async () => {
    const admin = await bootstrapAdmin();
    await invite(admin, "pending@example.com", "Bekleyen");
    expectPortalError(
      await call("POST", "/portal/api/auth/login", {
        body: {
          email: "pending@example.com",
          password: "anything-12345",
          turnstileToken: TURNSTILE_OK,
        },
      }),
      401,
      "invalid_credentials",
    );
  });

  it("requires a valid Turnstile token", async () => {
    await bootstrap(ADMIN);
    const missing = await call("POST", "/portal/api/auth/login", {
      body: { email: ADMIN.email, password: ADMIN.password },
    });
    expectPortalError(missing, 400, "turnstile_failed");
    const bad = await call("POST", "/portal/api/auth/login", {
      body: { email: ADMIN.email, password: ADMIN.password, turnstileToken: "forged" },
    });
    expectPortalError(bad, 400, "turnstile_failed");
    expect(turnstileCalls).toEqual(["forged"]);
  });

  it("fails closed without a Turnstile secret, except on a loopback host", async () => {
    expect(await verifyTurnstile({}, "https://social.example.com/x", "t", "1.2.3.4")).toBe(
      "misconfigured",
    );
    expect(await verifyTurnstile({}, "http://127.0.0.1:8788/x", undefined, "1.2.3.4")).toBe("ok");
  });

  it("rate-limits attempts per e-mail, even with the right password afterwards", async () => {
    await bootstrap(ADMIN);
    for (let i = 0; i < 5; i++) {
      const res = await call("POST", "/portal/api/auth/login", {
        body: { email: ADMIN.email, password: `wrong-${i}-password`, turnstileToken: TURNSTILE_OK },
        ip: `198.51.100.${i}`,
      });
      expectPortalError(res, 401, "invalid_credentials");
    }
    const blocked = await call("POST", "/portal/api/auth/login", {
      body: { email: ADMIN.email, password: ADMIN.password, turnstileToken: TURNSTILE_OK },
      ip: "198.51.100.99",
    });
    expectPortalError(blocked, 429, "rate_limited");
    expect(blocked.headers.get("retry-after")).toBe("900");

    // The window passes: the counter starts over.
    await db().prepare("UPDATE portal_rate_limits SET window_start = window_start - 900000").run();
    expect(await login(ADMIN.email, ADMIN.password)).toBeTruthy();
  });

  it("rate-limits attempts per IP across e-mails", async () => {
    for (let i = 0; i < 30; i++) {
      await call("POST", "/portal/api/auth/login", {
        body: {
          email: `user${i}@example.com`,
          password: "wrong-password-1",
          turnstileToken: TURNSTILE_OK,
        },
      });
    }
    expectPortalError(
      await call("POST", "/portal/api/auth/login", {
        body: {
          email: "another@example.com",
          password: "wrong-password-1",
          turnstileToken: TURNSTILE_OK,
        },
      }),
      429,
      "rate_limited",
    );
  });

  it("never logs a password", async () => {
    const logs: string[] = [];
    for (const level of ["log", "error", "warn", "info"] as const) {
      vi.spyOn(console, level).mockImplementation((...args: unknown[]) => {
        logs.push(args.map(String).join(" "));
      });
    }
    await bootstrap(ADMIN);
    await call("POST", "/portal/api/auth/login", {
      body: { email: ADMIN.email, password: "a-wrong-secret-pw", turnstileToken: TURNSTILE_OK },
    });
    await login(ADMIN.email, ADMIN.password);
    const all = logs.join("\n");
    expect(all).not.toContain(ADMIN.password);
    expect(all).not.toContain("a-wrong-secret-pw");
  });
});

describe("invites", () => {
  it("lets the invited customer set a password and signs them in", async () => {
    const admin = await bootstrapAdmin();
    const { token } = await invite(admin, "ayse@example.com", "Ayşe");

    const inspect = await call("POST", "/portal/api/invites/inspect", { body: { token } });
    expect(inspect.body).toEqual({ name: "Ayşe", email: "ayse@example.com" });

    const res = await accept(token, "ayse-password-1");
    expect(res.status, res.text).toBe(200);
    expect(res.body.user).toMatchObject({ role: "customer", status: "active" });
    const me = await call("GET", "/portal/api/me", { token: res.token });
    expect(me.body.user.email).toBe("ayse@example.com");
    expect(await login("ayse@example.com", "ayse-password-1")).toBeTruthy();
  });

  it("is single-use", async () => {
    const admin = await bootstrapAdmin();
    const { token } = await invite(admin, "ayse@example.com", "Ayşe");
    expect((await accept(token, "ayse-password-1")).status).toBe(200);
    expectPortalError(await accept(token, "hijack-password-1"), 410, "invite_invalid");
    expectPortalError(
      await call("POST", "/portal/api/invites/inspect", { body: { token } }),
      410,
      "invite_invalid",
    );
  });

  it("expires after 72 hours", async () => {
    const admin = await bootstrapAdmin();
    const { token } = await invite(admin, "ayse@example.com", "Ayşe");
    const row = await db()
      .prepare("SELECT expires_at - created_at AS ttl FROM portal_invites")
      .first<{ ttl: number }>();
    expect(row?.ttl).toBe(72 * 3600_000);

    await db()
      .prepare("UPDATE portal_invites SET expires_at = ?")
      .bind(Date.now() - 1)
      .run();
    expectPortalError(
      await call("POST", "/portal/api/invites/inspect", { body: { token } }),
      410,
      "invite_invalid",
    );
    expectPortalError(await accept(token, "ayse-password-1"), 410, "invite_invalid");
  });

  it("rejects unknown and malformed tokens the same way", async () => {
    await bootstrapAdmin();
    for (const token of ["A".repeat(43), "short", "../../etc"]) {
      const res = await call("POST", "/portal/api/invites/inspect", { body: { token } });
      expectPortalError(res, 410, "invite_invalid");
    }
  });

  it("a new link replaces the old one and doubles as a password reset", async () => {
    const admin = await bootstrapAdmin();
    const c = await customer(admin, "ayse@example.com");

    const reset = await call("POST", `/portal/api/admin/users/${c.userId}/invite`, {
      token: admin,
    });
    expect(reset.status, reset.text).toBe(200);
    const second = await call("POST", `/portal/api/admin/users/${c.userId}/invite`, {
      token: admin,
    });
    const oldToken = reset.body.invite.url.split("#")[1];
    const newToken = second.body.invite.url.split("#")[1];
    expectPortalError(await accept(oldToken, "new-password-123"), 410, "invite_invalid");

    expect((await accept(newToken, "new-password-123")).status).toBe(200);
    // The old session ends, the old password no longer works.
    expectPortalError(
      await call("GET", "/portal/api/me", { token: c.session }),
      401,
      "unauthorized",
    );
    expectPortalError(
      await call("POST", "/portal/api/auth/login", {
        body: { email: "ayse@example.com", password: c.password, turnstileToken: TURNSTILE_OK },
      }),
      401,
      "invalid_credentials",
    );
  });

  it("requires Turnstile and a strong enough password to accept", async () => {
    const admin = await bootstrapAdmin();
    const { token } = await invite(admin, "ayse@example.com", "Ayşe");
    expectPortalError(
      await call("POST", "/portal/api/invites/accept", {
        body: { token, password: "ayse-password-1", turnstileToken: "forged" },
      }),
      400,
      "turnstile_failed",
    );
    expectPortalError(await accept(token, "short"), 400, "validation_error");
    expect((await accept(token, "ayse-password-1")).status).toBe(200);
  });

  it("rejects a duplicate e-mail", async () => {
    const admin = await bootstrapAdmin();
    await invite(admin, "ayse@example.com", "Ayşe");
    expectPortalError(
      await call("POST", "/portal/api/admin/users", {
        token: admin,
        body: { email: "AYSE@example.com", name: "Başka" },
      }),
      409,
      "conflict",
    );
  });
});

describe("sessions", () => {
  it("logout ends only this session; logout-all ends every session", async () => {
    await bootstrap(ADMIN);
    const a = await login(ADMIN.email, ADMIN.password);
    const b = await login(ADMIN.email, ADMIN.password);
    const c = await login(ADMIN.email, ADMIN.password);

    const out = await call("POST", "/portal/api/auth/logout", { token: a });
    expect(out.status).toBe(200);
    expect(out.headers.get("set-cookie")).toContain("Max-Age=0");
    expectPortalError(await call("GET", "/portal/api/me", { token: a }), 401, "unauthorized");
    expect((await call("GET", "/portal/api/me", { token: b })).status).toBe(200);

    expect((await call("POST", "/portal/api/auth/logout-all", { token: b })).status).toBe(200);
    expectPortalError(await call("GET", "/portal/api/me", { token: b }), 401, "unauthorized");
    expectPortalError(await call("GET", "/portal/api/me", { token: c }), 401, "unauthorized");
  });

  it("expires after 30 days without use", async () => {
    await bootstrap(ADMIN);
    const token = await login(ADMIN.email, ADMIN.password);
    await db()
      .prepare("UPDATE portal_sessions SET expires_at = ?")
      .bind(Date.now() - 1)
      .run();
    expectPortalError(await call("GET", "/portal/api/me", { token }), 401, "unauthorized");
  });

  it("slides: a used session is extended and its cookie re-issued", async () => {
    await bootstrap(ADMIN);
    const token = await login(ADMIN.email, ADMIN.password);
    const fresh = await call("GET", "/portal/api/me", { token });
    expect(fresh.headers.get("set-cookie")).toBeNull();

    const soon = Date.now() + 3600_000;
    await db()
      .prepare("UPDATE portal_sessions SET last_seen_at = last_seen_at - 7200000, expires_at = ?")
      .bind(soon)
      .run();
    const used = await call("GET", "/portal/api/me", { token });
    expect(used.status).toBe(200);
    // Max-Age is derived from expiresAt - Date.now(): 2592000 in the same millisecond,
    // 2591999 a millisecond later. Any 30-day value is right.
    expect(used.headers.get("set-cookie")).toMatch(
      /^__Host-portal_session=[\w-]{43};.*Max-Age=259\d{4}$/,
    );
    const row = await db()
      .prepare("SELECT expires_at FROM portal_sessions")
      .first<{ expires_at: number }>();
    expect(row?.expires_at).toBeGreaterThan(soon + 29 * 86_400_000);
  });

  it("rejects missing, malformed and unknown cookies", async () => {
    expectPortalError(await call("GET", "/portal/api/me"), 401, "unauthorized");
    expectPortalError(await call("GET", "/portal/api/me", { token: "x" }), 401, "unauthorized");
    expectPortalError(
      await call("GET", "/portal/api/me", { token: "B".repeat(43) }),
      401,
      "unauthorized",
    );
  });
});

describe("disabled users", () => {
  it("lose their sessions at once, cannot log in, and can be re-enabled", async () => {
    const admin = await bootstrapAdmin();
    const c = await customer(admin, "ayse@example.com");
    expect((await call("GET", "/portal/api/me", { token: c.session })).status).toBe(200);

    const off = await call("POST", `/portal/api/admin/users/${c.userId}/disable`, { token: admin });
    expect(off.status, off.text).toBe(200);
    expect(off.body.user.status).toBe("disabled");
    expectPortalError(
      await call("GET", "/portal/api/me", { token: c.session }),
      401,
      "unauthorized",
    );
    const sessions = await db()
      .prepare("SELECT COUNT(*) AS n FROM portal_sessions WHERE user_id = ?")
      .bind(c.userId)
      .first<{ n: number }>();
    expect(sessions?.n).toBe(0);
    expectPortalError(
      await call("POST", "/portal/api/auth/login", {
        body: { email: "ayse@example.com", password: c.password, turnstileToken: TURNSTILE_OK },
      }),
      401,
      "invalid_credentials",
    );
    expectPortalError(
      await call("POST", `/portal/api/admin/users/${c.userId}/invite`, { token: admin }),
      409,
      "conflict",
    );

    expect(
      (await call("POST", `/portal/api/admin/users/${c.userId}/enable`, { token: admin })).status,
    ).toBe(200);
    expect(await login("ayse@example.com", c.password)).toBeTruthy();
  });

  it("an open invite of a disabled user stops working", async () => {
    const admin = await bootstrapAdmin();
    const { userId, token } = await invite(admin, "ayse@example.com", "Ayşe");
    await call("POST", `/portal/api/admin/users/${userId}/disable`, { token: admin });
    expectPortalError(await accept(token, "ayse-password-1"), 410, "invite_invalid");
  });

  it("an admin cannot disable themselves", async () => {
    const admin = await bootstrapAdmin();
    const me = await call("GET", "/portal/api/me", { token: admin });
    expectPortalError(
      await call("POST", `/portal/api/admin/users/${me.body.user.id}/disable`, { token: admin }),
      409,
      "conflict",
    );
  });

  it("a second admin can be invited and manage users", async () => {
    const admin = await bootstrapAdmin();
    const { token } = await invite(admin, "kamil@example.com", "Kamil", "admin");
    const kamil = (await accept(token, "kamil-password-1")).token as string;
    const users = await call("GET", "/portal/api/admin/users", { token: kamil });
    expect(users.status).toBe(200);
    expect(users.body.users.map((u: { email: string }) => u.email).sort()).toEqual([
      ADMIN.email,
      "kamil@example.com",
    ]);
    expect(users.text).not.toContain("pbkdf2");
  });
});
