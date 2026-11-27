import { env, exports } from "cloudflare:workers";
import {
  type AiKeyList,
  type Brand,
  DEFAULT_TENANT_ID,
  HealthResponse,
  HOST_LOCKOUT_MESSAGES,
  type PairingCode,
  type PairingResult,
  type SessionIssued,
  type SocialAccount,
  type UserRole,
  type UserWithInvite,
} from "@studio/contract";
import { beforeEach, describe, expect, it } from "vitest";
import { BASE, LOCAL, uniq } from "./helpers.ts";

/*
 * Owner sessions (paket 1.3): an `owner` account session of the default tenant does what a
 * paired device does (data routes, owner settings), never the Mac-only routes; `member` and
 * `client` stay on /api/auth; another tenant's session reads nothing; ending a session closes
 * its open streams.
 */

const PASSWORD = "dogru-parola-123";

let ipCounter = 0;
const lan = () => ({
  "CF-Connecting-IP": `10.33.${Math.floor(ipCounter / 250)}.${(ipCounter++ % 250) + 1}`,
  "X-Studio-Gateway": "1",
});
const bearer = (token: string) => ({ Authorization: `Bearer ${token}` });

interface Res<T = unknown> {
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

async function signedIn(role: UserRole = "owner", brandIds: string[] = []) {
  const created = await call<UserWithInvite>("POST", "/api/users", LOCAL, {
    name: role === "owner" ? "Sahip Hesabı" : "Ekip Üyesi",
    email: `${uniq("o")}@example.com`,
    role,
    brandIds,
  });
  expect(created.status, JSON.stringify(created.body)).toBe(201);
  const accepted = await call<SessionIssued>("POST", "/api/auth/invites/accept", lan(), {
    token: created.body.invite.token,
    password: PASSWORD,
    deviceName: "Sahibin Mac'i",
    platform: "macos",
  });
  expect(accepted.status, JSON.stringify(accepted.body)).toBe(200);
  return { user: created.body.user, token: accepted.body.token };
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

async function openStream(path: string, headers: Record<string, string>) {
  const res = await exports.default.fetch(`${BASE}${path}`, {
    headers: { ...headers, Upgrade: "websocket" },
  });
  expect(res.status).toBe(101);
  const ws = res.webSocket;
  if (!ws) throw new Error("no webSocket");
  const closed = new Promise<number>((resolve) =>
    ws.addEventListener("close", (event) => resolve(event.code)),
  );
  ws.accept();
  return { ws, closed };
}

const timeout = (ms: number) =>
  new Promise<never>((_, reject) => setTimeout(() => reject(new Error("not closed")), ms));

beforeEach(async () => {
  await env.DB.prepare("delete from rate_limits").run();
  await env.DB.prepare("delete from pairing_failures").run();
});

describe("owner sessions", () => {
  it("get what a paired device gets on representative data and owner routes", async () => {
    const owner = { ...lan(), ...bearer((await signedIn()).token) };
    const phone = { ...lan(), ...bearer(await pairDevice()) };
    const brand = await call<Brand>("POST", "/api/brands", LOCAL, {
      name: "Sahip markası",
      slug: uniq("sahip"),
    });
    expect(brand.status).toBe(201);
    const b = brand.body.id;

    const reads = [
      "/api/brands",
      `/api/brands/${b}`,
      `/api/contents?brandId=${b}`,
      "/api/jobs",
      `/api/assets?brandId=${b}`,
      "/api/conversations",
      "/api/schedules",
      "/api/approvals",
      "/api/ai/keys",
      "/api/ai/spend",
      "/api/devices",
      "/api/users",
      "/api/host/settings",
      "/api/publishing/status",
      "/api/audit-log",
    ];
    for (const path of reads) {
      const [asPhone, asOwner] = [await call("GET", path, phone), await call("GET", path, owner)];
      expect(asPhone.status, `${path} (phone)`).toBe(200);
      expect(asOwner.status, `${path} (owner session) ${JSON.stringify(asOwner.body)}`).toBe(200);
    }

    // Writes: the same outcome for both.
    for (const headers of [phone, owner]) {
      const created = await call<Brand>("POST", "/api/brands", headers, {
        name: "Yeni",
        slug: uniq("yeni"),
      });
      expect(created.status).toBe(201);
      const content = await call("POST", "/api/contents", headers, {
        brandId: created.body.id,
        type: "post",
        title: "Sahipten",
        targetPlatforms: ["instagram"],
      });
      expect(content.status, JSON.stringify(content.body)).toBe(201);
      expect((await call("POST", "/api/conversations", headers, {})).status).toBe(201);
      expect(
        (await call("PATCH", "/api/publishing/settings", headers, { maxLatenessMinutes: 90 }))
          .status,
      ).toBe(200);
    }

    // A remote client never sees the key's last characters (only the Mac does).
    const keys = await call<AiKeyList>("GET", "/api/ai/keys", owner);
    expect(keys.body.items.every((k) => k.hint === null)).toBe(true);
    // The host's parts in /api/health, like a phone.
    const health = HealthResponse.parse((await call("GET", "/api/health", owner)).body);
    expect(health.components).toBeDefined();
  });

  it("are refused the Mac-only routes, like a paired device", async () => {
    const owner = { ...lan(), ...bearer((await signedIn()).token) };
    const phone = { ...lan(), ...bearer(await pairDevice()) };
    const brand = await call<Brand>("POST", "/api/brands", LOCAL, {
      name: "Hesaplı",
      slug: uniq("hesap"),
    });
    const account = await call<SocialAccount>("POST", "/api/social-accounts", LOCAL, {
      brandId: brand.body.id,
      platform: "instagram",
      handle: "@sahip",
    });
    const macOnly: [string, string, unknown?][] = [
      ["POST", "/api/pairing/codes"],
      ["PUT", "/api/publishing/cloud", { url: "https://cloud.example.com", token: "x".repeat(40) }],
      ["DELETE", "/api/publishing/cloud"],
      [
        "PUT",
        `/api/social-accounts/${account.body.id}/token`,
        { accessToken: "y".repeat(40), scopes: [] },
      ],
      [
        "POST",
        "/api/social-accounts/linkedin/connect",
        { brandId: brand.body.id, personUrn: "urn:li:person:1", handle: "x", accessToken: "z" },
      ],
      ["POST", "/api/host/settings/sync", { state: {} }],
      ["POST", "/api/workers/claude/login"],
    ];
    for (const [method, path, body] of macOnly) {
      for (const [who, headers] of [
        ["phone", phone],
        ["owner session", owner],
      ] as const) {
        const res = await call<{ error: { code: string } }>(method, path, headers, body);
        expect(res.status, `${method} ${path} (${who}) ${JSON.stringify(res.body)}`).toBe(403);
        expect(res.body.error.code).toBe("forbidden");
      }
    }
  });

  it("keep the route lockout guard of the host settings bridge", async () => {
    const { token } = await signedIn();
    const viaLan = { ...lan(), ...bearer(token) };
    const res = await call<{ error: { message: string } }>(
      "POST",
      "/api/host/settings/changes",
      viaLan,
      { values: { lanEnabled: false } },
    );
    expect(res.status).toBe(409);
    expect(res.body.error.message).toBe(HOST_LOCKOUT_MESSAGES.lan);
  });

  it("still leave member and client sessions on /api/auth", async () => {
    const brand = await call<Brand>("POST", "/api/brands", LOCAL, {
      name: "Ekip",
      slug: uniq("ekip"),
    });
    for (const role of ["member", "client"] as const) {
      const { token } = await signedIn(role, [brand.body.id]);
      const headers = { ...lan(), ...bearer(token) };
      // Admins (`member`) reach their brands' data since 2026-11-27 (test/admin-scope.test.ts).
      const paths =
        role === "member"
          ? ["/api/audit-log", "/api/devices"]
          : ["/api/brands", "/api/audit-log", "/api/devices", "/api/jobs"];
      for (const path of paths) {
        expect((await call("GET", path, headers)).status, `${role} ${path}`).toBe(403);
      }
      expect((await call("GET", "/api/auth/me", headers)).status).toBe(200);
    }
  });

  it("read nothing when the session belongs to another tenant", async () => {
    const { user, token } = await signedIn();
    const foreign = `00000000-0000-7000-8000-${Date.now().toString().padStart(12, "0").slice(-12)}`;
    await env.DB.prepare(
      "insert into tenants (id, name, created_at, updated_at) values (?, 'Başka', ?, ?)",
    )
      .bind(foreign, Date.now(), Date.now())
      .run();
    await env.DB.prepare("update users set tenant_id = ? where id = ?")
      .bind(foreign, user.id)
      .run();
    expect(DEFAULT_TENANT_ID).not.toBe(foreign);
    const headers = { ...lan(), ...bearer(token) };
    for (const path of ["/api/brands", "/api/devices", "/api/users", "/api/audit-log"]) {
      const res = await call<{ error: { code: string } }>("GET", path, headers);
      expect(res.status, path).toBe(403);
      expect(res.body.error.code).toBe("forbidden");
    }
    expect((await call("GET", "/api/auth/me", headers)).status).toBe(200);
    const health = HealthResponse.parse((await call("GET", "/api/health", headers)).body);
    expect(health.components).toBeUndefined();
  });
});

describe("owner session streams", () => {
  it("close when the session logs out, is revoked or the account is disabled", async () => {
    const conversation = await call<{ id: string }>("POST", "/api/conversations", LOCAL, {});

    // Logout closes this session's job and conversation streams.
    const a = await signedIn();
    const aHeaders = { ...lan(), ...bearer(a.token) };
    const jobs = await openStream("/api/jobs/stream", aHeaders);
    const chat = await openStream(`/api/conversations/${conversation.body.id}/stream`, aHeaders);
    const bystander = await openStream("/api/jobs/stream", {
      ...lan(),
      ...bearer(await pairDevice()),
    });
    let bystanderClosed = false;
    void bystander.closed.then(() => {
      bystanderClosed = true;
    });
    expect((await call("POST", "/api/auth/logout", aHeaders)).status).toBe(204);
    expect(await Promise.race([jobs.closed, timeout(2000)])).toBe(4004);
    expect(await Promise.race([chat.closed, timeout(2000)])).toBe(4004);

    // Ending another session of the account from this one closes that session's streams.
    const b = await signedIn();
    const second = await call<SessionIssued>("POST", "/api/auth/login", lan(), {
      email: (
        await call<{ user: { email: string } }>("GET", "/api/auth/me", {
          ...lan(),
          ...bearer(b.token),
        })
      ).body.user.email,
      password: PASSWORD,
      deviceName: "iPhone",
      platform: "ios",
    });
    expect(second.status).toBe(200);
    const secondStream = await openStream("/api/jobs/stream", {
      ...lan(),
      ...bearer(second.body.token),
    });
    const sessions = await call<{ items: { id: string; current: boolean }[] }>(
      "GET",
      "/api/auth/sessions",
      { ...lan(), ...bearer(b.token) },
    );
    const other = sessions.body.items.find((s) => !s.current);
    if (!other) throw new Error("no second session");
    expect(
      (await call("DELETE", `/api/auth/sessions/${other.id}`, { ...lan(), ...bearer(b.token) }))
        .status,
    ).toBe(204);
    expect(await Promise.race([secondStream.closed, timeout(2000)])).toBe(4004);

    // Disabling the account closes every stream it has open.
    const owner = await signedIn();
    const ownerStream = await openStream("/api/jobs/stream", { ...lan(), ...bearer(owner.token) });
    // An `owner` account is changed only from the Mac itself.
    expect(
      (await call("PATCH", `/api/users/${owner.user.id}`, LOCAL, { disabled: true })).status,
    ).toBe(200);
    expect(await Promise.race([ownerStream.closed, timeout(2000)])).toBe(4004);
    expect((await call("GET", "/api/brands", { ...lan(), ...bearer(owner.token) })).status).toBe(
      401,
    );

    expect(bystanderClosed).toBe(false);
    bystander.ws.close(1000, "done");
  });

  it("close when the account loses the owner role", async () => {
    const owner = await signedIn();
    const stream = await openStream("/api/jobs/stream", { ...lan(), ...bearer(owner.token) });
    expect(
      (await call("PATCH", `/api/users/${owner.user.id}`, LOCAL, { role: "member" })).status,
    ).toBe(200);
    expect(await Promise.race([stream.closed, timeout(2000)])).toBe(4004);
    // Now an Admin without brands: the owner's settings are closed, the brand list is empty.
    expect((await call("GET", "/api/audit-log", { ...lan(), ...bearer(owner.token) })).status).toBe(
      403,
    );
    const list = await call<{ items: unknown[] }>("GET", "/api/brands", {
      ...lan(),
      ...bearer(owner.token),
    });
    expect(list.status).toBe(200);
    expect(list.body.items).toEqual([]);
  });
});
