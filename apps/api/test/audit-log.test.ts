import { env, exports } from "cloudflare:workers";
import {
  type AuditEntry,
  AuditLogList,
  type Content,
  type PairingCode,
  type PairingResult,
  Schedule,
  type SessionIssued,
  type UserWithInvite,
} from "@studio/contract";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  addVersion,
  approvedContent,
  BASE,
  createAccount,
  createBrand,
  createContent,
  inOneHour,
  LOCAL,
  uniq,
} from "./helpers.ts";

/*
 * Audit log (paket 1.3): every recorded action leaves one entry with the right actor, in the
 * same batch as the change; no entry for a no-op; never a secret in `detail`; the read route is
 * the owner's alone.
 */

const PASSWORD = "dogru-parola-123";
let ipCounter = 0;
const lan = () => ({
  "CF-Connecting-IP": `10.44.${Math.floor(ipCounter / 250)}.${(ipCounter++ % 250) + 1}`,
  "X-Studio-Gateway": "1",
});
const bearer = (token: string) => ({ Authorization: `Bearer ${token}` });
const WORKER = () => ({ ...LOCAL, Authorization: `Bearer ${env.WORKER_TOKEN}` });

async function call<T = unknown>(
  method: string,
  path: string,
  headers: Record<string, string>,
  body?: unknown,
): Promise<{ status: number; body: T }> {
  const res = await exports.default.fetch(`${BASE}${path}`, {
    method,
    headers: { ...headers, ...(body !== undefined ? { "content-type": "application/json" } : {}) },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const text = await res.text();
  const parsed = res.headers.get("content-type")?.includes("json") ? JSON.parse(text) : text;
  return { status: res.status, body: parsed as T };
}

async function entries(query: Record<string, string>): Promise<AuditEntry[]> {
  const res = await call(
    "GET",
    `/api/audit-log?${new URLSearchParams({ limit: "100", ...query })}`,
    LOCAL,
  );
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  return AuditLogList.parse(res.body).items;
}

const forEntity = (entityType: string, entityId: string) => entries({ entityType, entityId });
const actions = (list: AuditEntry[]) => list.map((e) => e.action).reverse();

async function ownerSession() {
  const created = await call<UserWithInvite>("POST", "/api/users", LOCAL, {
    name: "Sahip Hesabı",
    email: `${uniq("s")}@example.com`,
    role: "owner",
    brandIds: [],
  });
  const accepted = await call<SessionIssued>("POST", "/api/auth/invites/accept", lan(), {
    token: created.body.invite.token,
    password: PASSWORD,
    deviceName: "Mac",
    platform: "macos",
  });
  expect(accepted.status).toBe(200);
  return { user: created.body.user, headers: { ...lan(), ...bearer(accepted.body.token) } };
}

async function pair(name: string) {
  const code = await call<PairingCode>("POST", "/api/pairing/codes", LOCAL);
  const res = await call<PairingResult>("POST", "/api/pairing/claim", lan(), {
    code: code.body.code,
    deviceName: name,
    platform: "ios",
  });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  return { device: res.body.device, headers: { ...lan(), ...bearer(res.body.token) } };
}

const SECRETS = [
  "cloud-token-0123456789abcdef",
  "EAAsecret-token-for-audit",
  "AIzaAuditKey-0123456789abcdef",
];

const realFetch = globalThis.fetch;
beforeEach(async () => {
  await env.DB.prepare("delete from rate_limits").run();
  await env.DB.prepare("delete from pairing_failures").run();
});
afterEach(() => {
  globalThis.fetch = realFetch;
});

describe("audit log: posts", () => {
  it("records approve, unapprove, delete, restore and purge with the Mac as actor", async () => {
    const brand = await createBrand();
    const content = await createContent(brand.id);
    const version = await addVersion(content.id);
    const approve = () =>
      call<Content>("POST", `/api/contents/${content.id}/approve`, LOCAL, {
        hash: version.contentHash,
        acknowledgeChecks: true,
      });
    expect((await approve()).status).toBe(200);
    expect((await approve()).status).toBe(200); // a no-op: no second entry
    expect(
      (await call("POST", `/api/contents/${content.id}/transition`, LOCAL, { to: "draft" })).status,
    ).toBe(200);
    expect((await call("DELETE", `/api/contents/${content.id}`, LOCAL)).status).toBe(204);
    expect((await call("DELETE", `/api/contents/${content.id}`, LOCAL)).status).toBe(204); // no-op
    expect((await call("POST", `/api/contents/${content.id}/restore`, LOCAL)).status).toBe(200);
    expect((await call("DELETE", `/api/contents/${content.id}`, LOCAL)).status).toBe(204);
    expect((await call("DELETE", `/api/contents/${content.id}?permanent=true`, LOCAL)).status).toBe(
      204,
    );

    const list = await forEntity("content", content.id);
    expect(actions(list)).toEqual([
      "content.approve",
      "content.unapprove",
      "content.delete",
      "content.restore",
      "content.delete",
      "content.purge",
    ]);
    for (const entry of list) {
      expect(entry.actor).toEqual({ kind: "local", id: null, label: "Mac" });
      expect(entry.brandId).toBe(brand.id);
    }
    expect(list.at(-1)?.detail).toMatchObject({ version: 1, checksAcknowledged: true });
    // Filters: by brand and by action.
    expect((await entries({ brandId: brand.id, action: "content.purge" })).length).toBe(1);
  });
});

describe("audit log: schedules and publishing results", () => {
  it("records create, move, cancel, publish now (an owner session) and the worker's results", async () => {
    const { user, headers } = await ownerSession();
    const brand = await createBrand();
    const account = await createAccount(brand.id);
    const { content } = await approvedContent(brand.id);

    const created = await call("POST", "/api/schedules", headers, {
      contentId: content.id,
      socialAccountId: account.id,
      scheduledAt: inOneHour(),
    });
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    const s = Schedule.parse(created.body);
    const later = new Date(Date.now() + 2 * 3600_000).toISOString();
    expect(
      (await call("PATCH", `/api/schedules/${s.id}`, headers, { scheduledAt: later })).status,
    ).toBe(200);
    expect((await call("POST", `/api/schedules/${s.id}/cancel`, headers)).status).toBe(200);
    expect((await call("POST", `/api/schedules/${s.id}/cancel`, headers)).status).toBe(409);

    const now = await call<{ schedules: Schedule[] }>(
      "POST",
      "/api/schedules/publish-now",
      headers,
      {
        contentId: content.id,
        socialAccountIds: [account.id],
      },
    );
    expect(now.status, JSON.stringify(now.body)).toBe(201);
    const nowId = now.body.schedules[0]?.id ?? "";

    const scheduleEntries = await forEntity("schedule", s.id);
    expect(actions(scheduleEntries)).toEqual([
      "schedule.create",
      "schedule.move",
      "schedule.cancel",
    ]);
    for (const entry of scheduleEntries) {
      expect(entry.actor).toEqual({ kind: "user", id: user.id, label: "Sahip Hesabı" });
      expect(entry.brandId).toBe(brand.id);
      expect(entry.detail).toMatchObject({ contentId: content.id, socialAccountId: account.id });
    }
    expect(scheduleEntries[1]?.detail).toMatchObject({ to: later });

    // The worker reports: failed, then (a retry) published.
    const fail = await call("POST", `/api/worker/schedules/${nowId}/outcome`, WORKER(), {
      status: "failed",
      attempt: 1,
      error: "Instagram yanıt vermedi.",
    });
    expect(fail.status, JSON.stringify(fail.body)).toBe(200);
    const ok = await call("POST", `/api/worker/schedules/${nowId}/outcome`, WORKER(), {
      status: "published",
      attempt: 2,
      externalPostId: "17890001",
      permalink: "https://www.instagram.com/p/17890001/",
    });
    expect(ok.status, JSON.stringify(ok.body)).toBe(200);
    const nowEntries = await forEntity("schedule", nowId);
    expect(actions(nowEntries)).toEqual([
      "schedule.publish_now",
      "publish.failed",
      "publish.succeeded",
    ]);
    expect(nowEntries[0]?.actor).toEqual({ kind: "worker", id: null, label: "Worker" });
    expect(nowEntries[0]?.detail).toMatchObject({ externalPostId: "17890001", attempt: 2 });
    expect(nowEntries[1]?.detail).toMatchObject({ error: "Instagram yanıt vermedi." });
  });
});

describe("audit log: accounts, devices, settings", () => {
  it("records connecting and disconnecting a social account, never the token", async () => {
    const brand = await createBrand();
    const account = await createAccount(brand.id, { externalId: "4242" });
    const put = await call("PUT", `/api/social-accounts/${account.id}/token`, LOCAL, {
      accessToken: SECRETS[1],
      scopes: ["instagram_content_publish"],
    });
    expect(put.status, JSON.stringify(put.body)).toBe(200);
    const phone = await pair("Kayıt iPhone'u");
    expect(
      (await call("POST", `/api/social-accounts/${account.id}/disconnect`, phone.headers)).status,
    ).toBe(200);
    const list = await forEntity("social_account", account.id);
    expect(actions(list)).toEqual(["social_account.connect", "social_account.disconnect"]);
    expect(list[1]?.actor).toEqual({ kind: "local", id: null, label: "Mac" });
    expect(list[1]?.detail).toMatchObject({
      platform: "instagram",
      scopes: ["instagram_content_publish"],
    });
    expect(list[0]?.actor).toEqual({
      kind: "device",
      id: phone.device.id,
      label: "Kayıt iPhone'u",
    });
  });

  it("records account management, without e-mails or invite tokens", async () => {
    const brand = await createBrand();
    const phone = await pair("Yönetici iPhone'u");
    const created = await call<UserWithInvite>("POST", "/api/users", phone.headers, {
      name: "Deniz",
      email: `${uniq("d")}@example.com`,
      role: "member",
      brandIds: [],
    });
    expect(created.status).toBe(201);
    const id = created.body.user.id;
    expect(
      (await call("PATCH", `/api/users/${id}`, LOCAL, { role: "client", brandIds: [brand.id] }))
        .status,
    ).toBe(200);
    const invite = await call<UserWithInvite>("POST", `/api/users/${id}/invite`, LOCAL);
    expect(invite.status).toBe(201);
    expect((await call("PATCH", `/api/users/${id}`, LOCAL, { disabled: true })).status).toBe(200);
    expect((await call("PATCH", `/api/users/${id}`, LOCAL, { disabled: false })).status).toBe(200);
    expect((await call("DELETE", `/api/users/${id}`, LOCAL)).status).toBe(204);

    const list = await forEntity("user", id);
    expect(actions(list)).toEqual([
      "user.create",
      "user.update",
      "user.invite",
      "user.disable",
      "user.enable",
      "user.delete",
    ]);
    expect(list.at(-1)?.actor).toMatchObject({ kind: "device", label: "Yönetici iPhone'u" });
    expect(list.at(-2)?.detail).toMatchObject({
      role: { from: "member", to: "client" },
      brandIds: { from: [], to: [brand.id] },
    });
    const text = JSON.stringify(list);
    expect(text).not.toContain(created.body.user.email);
    expect(text).not.toContain(created.body.invite.token);
    expect(text).not.toContain(invite.body.invite.token);
  });

  it("records pairing and revoking devices, self-revoke included", async () => {
    const { user, headers } = await ownerSession();
    const a = await pair("Eski iPhone");
    const b = await pair("Yeni iPhone");
    expect((await call("POST", `/api/devices/${a.device.id}/revoke`, headers)).status).toBe(200);
    expect((await call("POST", `/api/devices/${a.device.id}/revoke`, headers)).status).toBe(200);

    // Self-revoke: a device only; its token dies at once.
    expect((await call("POST", "/api/devices/self/revoke", LOCAL)).status).toBe(403);
    expect((await call("POST", "/api/devices/self/revoke", headers)).status).toBe(403);
    const self = await call<{ ok: boolean }>("POST", "/api/devices/self/revoke", b.headers);
    expect(self.status).toBe(200);
    expect(self.body).toEqual({ ok: true });
    expect((await call("GET", "/api/brands", b.headers)).status).toBe(401);
    // The by-id route still refuses a phone revoking itself.
    const c = await pair("Üçüncü iPhone");
    expect((await call("POST", `/api/devices/${c.device.id}/revoke`, c.headers)).status).toBe(409);

    const aList = await forEntity("device", a.device.id);
    expect(actions(aList)).toEqual(["device.pair", "device.revoke"]);
    expect(aList[1]?.actor).toEqual({ kind: "device", id: a.device.id, label: "Eski iPhone" });
    expect(aList[0]?.actor).toEqual({ kind: "user", id: user.id, label: "Sahip Hesabı" });
    const bList = await forEntity("device", b.device.id);
    expect(actions(bList)).toEqual(["device.pair", "device.revoke"]);
    expect(bList[0]?.actor).toEqual({ kind: "device", id: b.device.id, label: "Yeni iPhone" });
    expect(bList[0]?.detail).toMatchObject({ reason: "self" });
  });

  it("records the cloud publisher, AI keys and the budget without their secrets", async () => {
    globalThis.fetch = (async (req: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(req instanceof Request ? req.url : String(req));
      if (url.hostname === "127.0.0.1" && url.port === "8789") {
        if (url.pathname === "/health") return Response.json({ ok: true });
        return Response.json({ items: [], nextCursor: null });
      }
      if (url.hostname === "generativelanguage.googleapis.com") {
        return Response.json({
          models: [
            { name: "models/gemini-2.5-flash", supportedGenerationMethods: ["generateContent"] },
          ],
        });
      }
      return realFetch(req, init);
    }) as typeof fetch;
    const phone = await pair("Ayar iPhone'u");

    const cloud = { url: "http://127.0.0.1:8789", token: SECRETS[0] };
    expect((await call("PUT", "/api/publishing/cloud", LOCAL, cloud)).status).toBe(200);
    expect((await call("DELETE", "/api/publishing/cloud?force=true", LOCAL)).status).toBe(200);
    expect(
      (await call("PUT", "/api/ai/keys/gemini", phone.headers, { key: SECRETS[2] })).status,
    ).toBe(200);
    expect((await call("DELETE", "/api/ai/keys/gemini", phone.headers)).status).toBe(200);
    expect((await call("DELETE", "/api/ai/keys/gemini", phone.headers)).status).toBe(200); // no-op
    expect(
      (await call("PUT", "/api/ai/budget", phone.headers, { geminiMonthlyUsd: 25 })).status,
    ).toBe(200);
    expect((await call("PUT", "/api/ai/preferences", LOCAL, { stopAtBudget: true })).status).toBe(
      200,
    );

    expect(actions(await entries({ entityType: "publishing" })).slice(-2)).toEqual([
      "publishing.cloud_set",
      "publishing.cloud_clear",
    ]);
    const keyEntries = await forEntity("ai_key", "gemini");
    expect(actions(keyEntries)).toEqual(["ai_key.save", "ai_key.delete"]);
    expect(keyEntries[1]?.actor).toMatchObject({ kind: "device", label: "Ayar iPhone'u" });
    const budget = await entries({ action: "ai.budget" });
    expect(budget.length).toBe(2);
    expect(budget[1]?.detail).toMatchObject({ monthlyUsd: { to: 25 } });
    expect(budget[0]?.detail).toMatchObject({ stopAtBudget: { to: true } });

    // No secret anywhere in the table.
    const all = await env.DB.prepare("select detail, actor_label from audit_log").all();
    const dump = JSON.stringify(all.results);
    for (const secret of SECRETS) expect(dump).not.toContain(secret);
    expect(dump).not.toContain("WXYZ"); // nor a key hint
  });
});

describe("audit log: reading", () => {
  it("is the owner's: the Mac, a phone and an owner session; never the worker or a member", async () => {
    const phone = await pair("Okuyan iPhone");
    const { headers } = await ownerSession();
    expect((await call("GET", "/api/audit-log", phone.headers)).status).toBe(200);
    expect((await call("GET", "/api/audit-log", headers)).status).toBe(200);
    expect(
      (await call("GET", "/api/audit-log", { ...lan(), ...bearer(env.WORKER_TOKEN) })).status,
    ).toBe(403);
    const created = await call<UserWithInvite>("POST", "/api/users", LOCAL, {
      name: "Üye",
      email: `${uniq("u")}@example.com`,
      role: "member",
      brandIds: [],
    });
    const accepted = await call<SessionIssued>("POST", "/api/auth/invites/accept", lan(), {
      token: created.body.invite.token,
      password: PASSWORD,
      deviceName: "x",
      platform: "web",
    });
    expect(
      (await call("GET", "/api/audit-log", { ...lan(), ...bearer(accepted.body.token) })).status,
    ).toBe(403);
    expect((await call("GET", "/api/audit-log?entityId=x", LOCAL)).status).toBe(400);
  });

  it("pages newest first with a cursor", async () => {
    for (let i = 0; i < 3; i++) await pair(`Sayfa ${i}`);
    const first = AuditLogList.parse(
      (await call("GET", "/api/audit-log?action=device.pair&limit=2", LOCAL)).body,
    );
    expect(first.items.length).toBe(2);
    expect(first.nextCursor).not.toBeNull();
    const second = AuditLogList.parse(
      (
        await call(
          "GET",
          `/api/audit-log?action=device.pair&limit=2&cursor=${encodeURIComponent(first.nextCursor ?? "")}`,
          LOCAL,
        )
      ).body,
    );
    const ids = new Set(first.items.map((e) => e.id));
    expect(second.items.every((e) => !ids.has(e.id))).toBe(true);
    const times = [...first.items, ...second.items].map((e) => Date.parse(e.at));
    expect([...times].sort((x, y) => y - x)).toEqual(times);
  });
});
