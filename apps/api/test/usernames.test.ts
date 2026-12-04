import { env, exports } from "cloudflare:workers";
import {
  AUTH_MAX_FAILURES_PER_ACCOUNT,
  type AuditLogList,
  type BrandUser,
  type BrandUserCreated,
  PLACEHOLDER_EMAIL_DOMAIN,
  type SessionIssued,
  type User,
  type UserCreated,
} from "@studio/contract";
import { beforeEach, describe, expect, it } from "vitest";
import { PUSH_COLUMNS } from "../src/lib/mirror/columns.ts";
import { BASE, createBrand, LOCAL, uniq } from "./helpers.ts";

/*
 * Accounts with a username (2026-12-04): the owner creates `Burak1` / `1234567s`, active at once;
 * sign-in takes a username (any case) or an e-mail; one failure counter per account; the brand
 * tab's username accounts and an Admin's limits; the placeholder e-mail answered as null.
 */

const PASSWORD = "1234567s";

let ipCounter = 0;
const lan = () => ({
  "CF-Connecting-IP": `10.61.${Math.floor(ipCounter / 250)}.${(ipCounter++ % 250) + 1}`,
  "X-Studio-Gateway": "1",
});
const bearer = (token: string) => ({ Authorization: `Bearer ${token}` });

interface Res<T> {
  status: number;
  body: T;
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
  return { status: res.status, body: parsed as T };
}

function expectCode(res: Res<unknown>, status: number, code: string) {
  expect(res.status, JSON.stringify(res.body)).toBe(status);
  expect((res.body as { error: { code: string } }).error.code).toBe(code);
}

/** A unique username that passes the rules (ASCII letters, digits, `.`, `_`, `-`). */
const username = (prefix = "Kisi") => `${prefix}_${uniq("u").replace(/[^A-Za-z0-9]/g, "")}`;

function signIn(identifier: string, password = PASSWORD, client = lan()) {
  return call<SessionIssued>("POST", "/api/auth/login", client, {
    identifier,
    password,
    deviceName: "iPhone",
    platform: "ios",
  });
}

async function createWithPassword(
  input: { username?: string; email?: string; role?: string; brandIds?: string[] } = {},
) {
  const res = await call<UserCreated>("POST", "/api/users", LOCAL, {
    name: "Burak",
    username: input.username ?? username(),
    ...(input.email ? { email: input.email } : {}),
    password: PASSWORD,
    role: input.role ?? "member",
    brandIds: input.brandIds ?? [],
  });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  return res.body;
}

beforeEach(async () => {
  await env.DB.prepare("delete from rate_limits").run();
});

describe("accounts with a username", () => {
  it("creates an active account (no invite, e-mail null) and signs it in, any case", async () => {
    const name = username("Burak1");
    const created = await createWithPassword({ username: name });
    expect(created.invite).toBeNull();
    expect(created.user).toMatchObject({ username: name, email: null, status: "active" });
    expect(JSON.stringify(created)).not.toContain(PASSWORD);

    // The placeholder is what the database holds; the API never shows it.
    const row = await env.DB.prepare("select email, password_hash from users where id = ?")
      .bind(created.user.id)
      .first<{ email: string; password_hash: string }>();
    expect(row?.email).toBe(`${created.user.id}@${PLACEHOLDER_EMAIL_DOMAIN}`);
    expect(row?.password_hash).toMatch(/^pbkdf2_sha256\$/);

    for (const typed of [name, name.toLowerCase(), name.toUpperCase(), `  ${name} `]) {
      const res = await signIn(typed);
      expect(res.status, `${typed} ${JSON.stringify(res.body)}`).toBe(200);
      expect(res.body.user).toMatchObject({ id: created.user.id, username: name, email: null });
    }
    // Older clients send `email`: a username works there too.
    const legacy = await call<SessionIssued>("POST", "/api/auth/login", lan(), {
      email: name,
      password: PASSWORD,
      deviceName: "Mac",
    });
    expect(legacy.status, JSON.stringify(legacy.body)).toBe(200);
    // The placeholder e-mail never signs anyone in.
    expectCode(await signIn(row?.email ?? "x@y.z"), 401, "unauthorized");
  });

  it("still signs e-mail accounts in, with the e-mail and with a username given later", async () => {
    const email = `${uniq("eski")}@example.com`;
    const invited = await call<UserCreated>("POST", "/api/users", LOCAL, {
      name: "Eski Hesap",
      email,
      role: "member",
    });
    expect(invited.status).toBe(201);
    expect(invited.body.invite?.token).toMatch(/^sui_/);
    expect(invited.body.user).toMatchObject({ email, username: null, status: "invited" });
    const accepted = await call<SessionIssued>("POST", "/api/auth/invites/accept", lan(), {
      token: invited.body.invite?.token,
      password: PASSWORD,
      deviceName: "Mac",
    });
    expect(accepted.status, JSON.stringify(accepted.body)).toBe(200);
    expect((await signIn(email.toUpperCase())).status).toBe(200);

    const name = username("Eski");
    const patched = await call<User>("PATCH", `/api/users/${invited.body.user.id}`, LOCAL, {
      username: name,
    });
    expect(patched.status, JSON.stringify(patched.body)).toBe(200);
    expect(patched.body).toMatchObject({ username: name, email });
    expect((await signIn(name.toLowerCase())).status).toBe(200);
    expect((await signIn(email)).status).toBe(200);
    // Removing the username: back to the e-mail only.
    const cleared = await call<User>("PATCH", `/api/users/${invited.body.user.id}`, LOCAL, {
      username: null,
    });
    expect(cleared.body.username).toBeNull();
    expectCode(await signIn(name), 401, "unauthorized");
  });

  it("keeps usernames unique in any case (409) and refuses bad ones (400)", async () => {
    const name = username("Tekil");
    const first = await createWithPassword({ username: name });
    const dup = await call("POST", "/api/users", LOCAL, {
      name: "İkinci",
      username: name.toUpperCase(),
      password: PASSWORD,
      role: "member",
    });
    expectCode(dup, 409, "conflict");
    // Changing another account to it: 409 too; the same account may change its own casing.
    const other = await createWithPassword();
    expectCode(
      await call("PATCH", `/api/users/${other.user.id}`, LOCAL, { username: name.toLowerCase() }),
      409,
      "conflict",
    );
    const recased = await call<User>("PATCH", `/api/users/${first.user.id}`, LOCAL, {
      username: name.toLowerCase(),
    });
    expect(recased.status, JSON.stringify(recased.body)).toBe(200);
    expect(recased.body.username).toBe(name.toLowerCase());
    // A username-only account keeps its username (it has nothing else to sign in with).
    expectCode(
      await call("PATCH", `/api/users/${first.user.id}`, LOCAL, { username: null }),
      400,
      "validation_error",
    );

    for (const bad of ["ab", "a@b", "şeker", "İnci", "boş luk", "x".repeat(41)]) {
      const res = await call("POST", "/api/users", LOCAL, {
        name: "X",
        username: bad,
        password: PASSWORD,
        role: "member",
      });
      expectCode(res, 400, "validation_error");
    }
    const turkish = await call<{ error: { issues: { message: string }[] } }>(
      "POST",
      "/api/users",
      LOCAL,
      { name: "X", username: "Işık", password: PASSWORD, role: "member" },
    );
    expect(JSON.stringify(turkish.body)).toContain("Türkçe karakter");
    // A password of 8 characters is enough; 7 is not.
    expectCode(
      await call("POST", "/api/users", LOCAL, {
        name: "X",
        username: username(),
        password: "1234567",
        role: "member",
      }),
      400,
      "validation_error",
    );
    // A username without a password (and no e-mail for an invite): 400.
    expectCode(
      await call("POST", "/api/users", LOCAL, { name: "X", username: username(), role: "member" }),
      400,
      "validation_error",
    );
  });

  it("answers the same for a wrong password and an unknown username", async () => {
    const created = await createWithPassword();
    const wrong = await signIn(created.user.username ?? "", "yanlis-parola");
    const unknown = await signIn(username("Yok"));
    expectCode(wrong, 401, "unauthorized");
    expect(unknown.body).toEqual(wrong.body);
    expect((wrong.body as unknown as { error: { message: string } }).error.message).toBe(
      "Kullanıcı adı ya da parola hatalı.",
    );
  });

  it("counts failures per account: the username and the e-mail share one counter", async () => {
    const email = `${uniq("ortak")}@example.com`;
    const name = username("Ortak");
    await createWithPassword({ username: name, email });
    for (let i = 0; i < AUTH_MAX_FAILURES_PER_ACCOUNT; i++) {
      const typed = i % 2 === 0 ? name.toLowerCase() : email;
      expectCode(await signIn(typed, "yanlis-parola"), 401, "unauthorized");
    }
    // Locked whichever name is typed, even with the right password.
    expectCode(await signIn(name), 429, "rate_limited");
    expectCode(await signIn(email), 429, "rate_limited");
    // Another account is not affected.
    const other = await createWithPassword();
    expect((await signIn(other.user.username ?? "")).status).toBe(200);
    // An unknown name has its own counter (by its normalized form) and locks too.
    const ghost = username("Hayalet");
    for (let i = 0; i < AUTH_MAX_FAILURES_PER_ACCOUNT; i++) {
      const typed = i % 2 === 0 ? ghost : ghost.toUpperCase();
      expectCode(await signIn(typed, "yanlis-parola"), 401, "unauthorized");
    }
    expectCode(await signIn(ghost.toLowerCase(), "yanlis-parola"), 429, "rate_limited");
  });

  it("lets the owner set a new password: sessions end, the old password stops working", async () => {
    const created = await createWithPassword();
    const name = created.user.username ?? "";
    const session = await signIn(name);
    expect(session.status).toBe(200);
    const reset = await call<User>("POST", `/api/users/${created.user.id}/password`, LOCAL, {
      password: "yeni-parola",
    });
    expect(reset.status, JSON.stringify(reset.body)).toBe(200);
    expect(reset.body.status).toBe("active");
    expect(JSON.stringify(reset.body)).not.toContain("yeni-parola");
    expectCode(await call("GET", "/api/auth/me", bearer(session.body.token)), 401, "unauthorized");
    expectCode(await signIn(name), 401, "unauthorized");
    expect((await signIn(name, "yeni-parola")).status).toBe(200);
    // An invited e-mail account becomes active with a password set by the owner.
    const invited = await call<UserCreated>("POST", "/api/users", LOCAL, {
      name: "Davetli",
      email: `${uniq("d")}@example.com`,
      role: "member",
    });
    const set = await call<User>("POST", `/api/users/${invited.body.user.id}/password`, LOCAL, {
      password: PASSWORD,
    });
    expect(set.body.status).toBe("active");
    // The invite stopped working.
    expectCode(
      await call("POST", "/api/auth/invites/accept", lan(), {
        token: invited.body.invite?.token,
        password: PASSWORD,
        deviceName: "Mac",
      }),
      401,
      "unauthorized",
    );
    expectCode(
      await call("POST", `/api/users/${created.user.id}/password`, LOCAL, { password: "kisa" }),
      400,
      "validation_error",
    );
  });

  it("records the creation and the new password in the audit log, never the password", async () => {
    const created = await createWithPassword();
    await call("POST", `/api/users/${created.user.id}/password`, LOCAL, {
      password: "baska-parola",
    });
    const log = await call<AuditLogList>(
      "GET",
      `/api/audit-log?entityType=user&entityId=${created.user.id}`,
      LOCAL,
    );
    expect(log.status, JSON.stringify(log.body)).toBe(200);
    const actions = log.body.items.map((e) => e.action);
    expect(actions).toContain("user.create");
    expect(actions).toContain("user.password_set");
    const text = JSON.stringify(log.body);
    expect(text).not.toContain(PASSWORD);
    expect(text).not.toContain("baska-parola");
    const create = log.body.items.find((e) => e.action === "user.create");
    expect(create?.detail).toMatchObject({
      username: created.user.username,
      via: "password",
    });
  });

  it("sends the username with the mirrored account columns", () => {
    expect(PUSH_COLUMNS.users).toContain("username");
    expect(PUSH_COLUMNS.users).toContain("password_set_at");
  });
});

describe("the brand tab with usernames", () => {
  async function adminOf(brandId: string) {
    const name = username("Admin");
    await createWithPassword({ username: name, role: "member", brandIds: [brandId] });
    const session = await signIn(name);
    expect(session.status).toBe(200);
    return { headers: () => ({ ...lan(), ...bearer(session.body.token) }) };
  }

  it("adds an active customer with a username; an Admin adds customers of its brand only", async () => {
    const brand = await createBrand({ name: "Marka" });
    const other = await createBrand({ name: "Başka" });
    const admin = await adminOf(brand.id);

    const name = username("Musteri");
    const added = await call<BrandUserCreated>(
      "POST",
      `/api/brands/${brand.id}/users`,
      admin.headers(),
      { name: "Müşteri", username: name, password: PASSWORD, role: "client" },
    );
    expect(added.status, JSON.stringify(added.body)).toBe(201);
    expect(added.body.invite).toBeNull();
    expect(added.body.user).toMatchObject({
      username: name,
      email: null,
      status: "active",
      role: "client",
      brandIds: [brand.id],
    });
    expect((await signIn(name.toLowerCase())).status).toBe(200);

    // Admins add no admins, and nothing to a brand that is not theirs.
    expectCode(
      await call("POST", `/api/brands/${brand.id}/users`, admin.headers(), {
        name: "Admin 2",
        username: username(),
        password: PASSWORD,
        role: "member",
      }),
      403,
      "forbidden",
    );
    expectCode(
      await call("POST", `/api/brands/${other.id}/users`, admin.headers(), {
        name: "X",
        username: username(),
        password: PASSWORD,
        role: "client",
      }),
      404,
      "not_found",
    );
    // A taken username: 409 here too.
    expectCode(
      await call("POST", `/api/brands/${brand.id}/users`, LOCAL, {
        name: "Y",
        username: name.toUpperCase(),
        password: PASSWORD,
        role: "client",
      }),
      409,
      "conflict",
    );
    // The invite path stays.
    const invited = await call<BrandUserCreated>("POST", `/api/brands/${brand.id}/users`, LOCAL, {
      name: "Davetli",
      email: `${uniq("m")}@example.com`,
      role: "client",
    });
    expect(invited.status).toBe(201);
    expect(invited.body.invite?.token).toMatch(/^sui_/);

    // The Admin sets its customer's password; not one that also belongs to another brand.
    const reset = await call<BrandUser>(
      "POST",
      `/api/brands/${brand.id}/users/${added.body.user.id}/password`,
      admin.headers(),
      { password: "yeni-parola" },
    );
    expect(reset.status, JSON.stringify(reset.body)).toBe(200);
    expect((await signIn(name, "yeni-parola")).status).toBe(200);
    const shared = await createWithPassword({ role: "client", brandIds: [brand.id, other.id] });
    expectCode(
      await call(
        "POST",
        `/api/brands/${brand.id}/users/${shared.user.id}/password`,
        admin.headers(),
        { password: "yeni-parola" },
      ),
      403,
      "forbidden",
    );
  });
});
