import { env, exports } from "cloudflare:workers";
import {
  AgentRunList,
  AuthMe,
  BrandAiSpend,
  BrandUserList,
  type BrandUserWithInvite,
  type SessionIssued,
  type UserWithInvite,
  WorkerAiSettings,
} from "@studio/contract";
import { beforeEach, describe, expect, it } from "vitest";
import { app } from "../src/app.ts";
import {
  ADMIN_ROUTES,
  adminTableExempt,
  collectIds,
  matchAdminRoute,
  type ScopedEntity,
} from "../src/lib/admin-scope.ts";
import { newId } from "../src/lib/ids.ts";
import { api, BASE, createAccount, createBrand, createContent, LOCAL, uniq } from "./helpers.ts";
import { solidPng, uploadFile } from "./lifecycle-helpers.ts";

/*
 * The Admin role (`member`, 2026-11-27): the owner's surface limited to the account's brands
 * (src/lib/admin-scope.ts). Every route is classified; other brands' ids are 404; lists, search,
 * delta sync and streams show only the admin's brands; the owner's settings are 403; an admin adds
 * customers (never admins) to its own brands; the brand AI cap refuses new paid work; a run an
 * admin started is limited to that brand. The owner, customers and the worker are unchanged.
 */

const PASSWORD = "dogru-parola-123";
let ipCounter = 0;
const lan = () => ({
  "CF-Connecting-IP": `10.47.${Math.floor(ipCounter / 250)}.${(ipCounter++ % 250) + 1}`,
  "X-Studio-Gateway": "1",
});
const bearer = (token: string) => ({ Authorization: `Bearer ${token}` });
const WORKER = () => ({ ...lan(), Authorization: `Bearer ${env.WORKER_TOKEN}` });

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

function expectCode(res: Res<unknown>, status: number, code: string, what = "") {
  expect(res.status, `${what} ${JSON.stringify(res.body)}`).toBe(status);
  expect((res.body as { error: { code: string } }).error.code).toBe(code);
}

async function account(role: "member" | "client", brandIds: string[]) {
  const created = await call<UserWithInvite>("POST", "/api/users", LOCAL, {
    name: role === "member" ? "Kuzen" : "Müşteri",
    email: `${uniq(role)}@example.com`,
    role,
    brandIds,
  });
  expect(created.status, JSON.stringify(created.body)).toBe(201);
  const accepted = await call<SessionIssued>("POST", "/api/auth/invites/accept", lan(), {
    token: created.body.invite.token,
    password: PASSWORD,
    deviceName: "Kuzenin Mac'i",
    platform: "macos",
  });
  expect(accepted.status, JSON.stringify(accepted.body)).toBe(200);
  const token = accepted.body.token;
  return { user: created.body.user, token, headers: () => ({ ...lan(), ...bearer(token) }) };
}

/** Brand A (the admin's) and brand B (another), each with a little of everything. */
async function world() {
  const a = await createBrand({ name: "Kuzenin markası" });
  const b = await createBrand({ name: "Başka marka" });
  const admin = await account("member", [a.id]);
  const side = async (brandId: string) => {
    const content = await createContent(brandId, { title: `Post ${uniq("p")}` });
    const asset = await uploadFile(brandId, await solidPng(3, 3), "image/png", "foto.png");
    const social = await createAccount(brandId, { handle: `@${uniq("h")}` });
    const conversation = await api<{ id: string }>("POST", "/api/conversations", {
      brandId,
      title: "Sahip sohbeti",
    });
    expect(conversation.status).toBe(201);
    const job = await api<{ id: string }>("POST", "/api/jobs", {
      type: "brand.analyze",
      brandId,
      payload: {},
    });
    expect(job.status, JSON.stringify(job.body)).toBe(201);
    const product = await api<{ id: string }>("POST", `/api/brands/${brandId}/products`, {
      name: `Ürün ${uniq("u")}`,
    });
    expect(product.status, JSON.stringify(product.body)).toBe(201);
    return {
      content,
      asset,
      social,
      conversation: conversation.body,
      job: job.body,
      product: product.body,
    };
  };
  return { a, b, admin, inA: await side(a.id), inB: await side(b.id) };
}

beforeEach(async () => {
  await env.DB.prepare("delete from rate_limits").run();
});

const ID = "00000000-0000-7000-8000-00000000abcd";

/** Every registered owner route as `METHOD /path/{param}` (table spelling). */
function ownerRoutes(): { method: string; path: string }[] {
  const seen = new Set<string>();
  const out: { method: string; path: string }[] = [];
  for (const route of app.routes) {
    if (route.method === "ALL" || !route.path.startsWith("/api/")) continue;
    if (route.path.includes("*")) continue;
    const path = route.path.replace(/:([^/]+)/g, "{$1}");
    if (adminTableExempt(path)) continue;
    const key = `${route.method} ${path}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ method: route.method, path });
  }
  return out;
}

describe("the admin route table", () => {
  it("classifies every owner route, and names no route that does not exist", () => {
    const routes = ownerRoutes();
    expect(routes.length).toBeGreaterThan(190);
    const missing = routes.filter(
      (r) => !ADMIN_ROUTES.some((t) => t.method === r.method && t.path === r.path),
    );
    expect(missing, "routes without an Admin rule").toEqual([]);
    const keys = new Set(routes.map((r) => `${r.method} ${r.path}`));
    const stale = ADMIN_ROUTES.filter((t) => !keys.has(`${t.method} ${t.path}`));
    expect(stale, "table rows without a route").toEqual([]);
    // The literal segment wins over a parameter.
    expect(matchAdminRoute("POST", "/api/devices/self/revoke")?.route.path).toBe(
      "/api/devices/self/revoke",
    );
    expect(matchAdminRoute("GET", "/api/jobs/stream")?.route.path).toBe("/api/jobs/stream");
  });

  it("reads ids from query and body values, and only id-named keys of a big body", () => {
    const all = new Set<string>();
    collectIds({ brandId: "brand-1", nested: [{ assetIds: ["a-1", "a-2"] }], note: "x,y" }, all);
    expect([...all]).toEqual(expect.arrayContaining(["brand-1", "a-1", "a-2"]));
    const doc = { nodes: Array.from({ length: 1000 }, (_, i) => ({ name: `node-${i}` })) };
    const keyed = new Set<string>();
    collectIds({ document: doc, slides: [{ renderedAssetId: "asset-9" }] }, keyed, { keyed: true });
    expect([...keyed]).toEqual(["asset-9"]);
  });

  it("answers an admin on every route as classified (403 forbidden, 404 for unknown ids)", {
    timeout: 120_000,
  }, async () => {
    const own = await createBrand();
    const admin = await account("member", [own.id]);
    let checked = 0;
    for (const route of ownerRoutes()) {
      const match = matchAdminRoute(route.method, route.path.replace(/\{[^}]+\}/g, ID));
      expect(match, `${route.method} ${route.path}`).not.toBeNull();
      const rule = match?.route.rule;
      if (!rule) continue;
      const path = route.path.replace(/\{[^}]+\}/g, ID);
      const res = await call(
        route.method,
        path,
        admin.headers(),
        ["POST", "PUT", "PATCH"].includes(route.method) ? {} : undefined,
      );
      const key = `${route.method} ${route.path}`;
      expect(res.status, `${key}: ${JSON.stringify(res.body)}`).toBeLessThan(500);
      if (rule.kind === "forbidden") {
        expect(res.status, `${key} must be forbidden`).toBe(403);
      } else if (rule.kind === "scoped" && Object.keys(rule.params ?? {}).length > 0) {
        expect(res.status, `${key} with an unknown id`).toBe(404);
      } else if (rule.kind === "scoped" && rule.requireBrand) {
        // A create without the admin's brand.
        expect([400, 404], `${key} without a brand`).toContain(res.status);
      }
      if (res.status >= 200 && res.status < 300) {
        // Only classified, brand-scoped routes may succeed for an admin.
        expect(["list", "scoped", "handler"], key).toContain(rule.kind);
      }
      checked++;
    }
    expect(checked).toBeGreaterThan(190);
  });

  it("answers 404 with another brand's ids on every brand-scoped route it can build", {
    timeout: 120_000,
  }, async () => {
    const w = await world();
    const foreign: Partial<Record<ScopedEntity, string>> = {
      brand: w.b.id,
      content: w.inB.content.id,
      asset: w.inB.asset.id,
      socialAccount: w.inB.social.id,
      conversation: w.inB.conversation.id,
      job: w.inB.job.id,
      product: w.inB.product.id,
    };
    let tested = 0;
    for (const route of ADMIN_ROUTES) {
      if (route.rule.kind !== "scoped") continue;
      const params = route.rule.params ?? {};
      const entries = Object.entries(params);
      if (entries.length === 0) continue;
      if (!entries.every(([, entity]) => foreign[entity])) continue;
      let path = route.path;
      for (const [name, entity] of entries) path = path.replace(`{${name}}`, foreign[entity] ?? ID);
      path = path.replace(/\{[^}]+\}/g, "1");
      const res = await call(
        route.method,
        path,
        w.admin.headers(),
        ["POST", "PUT", "PATCH"].includes(route.method) ? {} : undefined,
      );
      expectCode(res, 404, "not_found", `${route.method} ${path}`);
      tested++;
    }
    expect(tested).toBeGreaterThan(60);
    // Mixed: the admin's own brand in the path, another brand's product in it too.
    expectCode(
      await call("GET", `/api/brands/${w.a.id}/products/${w.inB.product.id}`, w.admin.headers()),
      404,
      "not_found",
    );
  });
});

describe("an admin's own brand", () => {
  it("works like the owner on its brand, and another brand's ids in a body are 404", async () => {
    const w = await world();
    const h = w.admin.headers();
    expect((await call("GET", `/api/brands/${w.a.id}`, h)).status).toBe(200);
    expect((await call("GET", `/api/contents/${w.inA.content.id}`, h)).status).toBe(200);
    const created = await call<{ id: string }>("POST", "/api/contents", h, {
      brandId: w.a.id,
      type: "post",
      title: "Kuzenin postu",
      targetPlatforms: ["instagram"],
    });
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    expect(
      (await call("PATCH", `/api/contents/${created.body.id}`, h, { title: "Yeni başlık" })).status,
    ).toBe(200);
    // A create in another brand, and one naming another brand's resource: 404.
    expectCode(
      await call("POST", "/api/contents", h, {
        brandId: w.b.id,
        type: "post",
        title: "x",
        targetPlatforms: ["instagram"],
      }),
      404,
      "not_found",
    );
    expectCode(
      await call("PATCH", `/api/brands/${w.a.id}/products/${w.inA.product.id}`, h, {
        imageAssetIds: [w.inB.asset.id],
      }),
      404,
      "not_found",
    );
    // A conversation of its own brand (brand required).
    expectCode(
      await call("POST", "/api/conversations", h, { title: "Markasız" }),
      404,
      "not_found",
    );
    const conv = await call<{ id: string }>("POST", "/api/conversations", h, {
      brandId: w.a.id,
      title: "Kuzenin sohbeti",
    });
    expect(conv.status).toBe(201);
    // Media of its brand downloads; another brand's is 404.
    expect((await call("GET", `/api/assets/${w.inA.asset.id}/content`, h)).status).toBe(200);
    expectCode(await call("GET", `/api/assets/${w.inB.asset.id}/thumbnail`, h), 404, "not_found");
    // Upload to another brand (multipart, checked by the handler).
    const form = new FormData();
    form.set("brandId", w.b.id);
    form.set("file", new File([await solidPng(2, 2)], "x.png", { type: "image/png" }));
    const up = await exports.default.fetch(`${BASE}/api/assets`, {
      method: "POST",
      headers: h,
      body: form,
    });
    expect(up.status).toBe(404);
    // Brandless job types are the owner's.
    expectCode(
      await call("POST", "/api/jobs", h, { type: "insights.sync", brandId: w.a.id, payload: {} }),
      403,
      "forbidden",
    );
  });

  it("lists, searches and syncs only its brands (no foreign ids, no foreign tombstones)", async () => {
    const w = await world();
    const h = w.admin.headers();
    const ids = <T extends { id: string }>(res: Res<{ items: T[] }>) =>
      res.body.items.map((i) => i.id);
    const brands = await call<{ items: { id: string }[] }>("GET", "/api/brands?limit=100", h);
    expect(ids(brands)).toEqual([w.a.id]);
    for (const [path, own, other] of [
      ["/api/contents?limit=100", w.inA.content.id, w.inB.content.id],
      ["/api/assets?limit=100", w.inA.asset.id, w.inB.asset.id],
      ["/api/social-accounts?limit=100", w.inA.social.id, w.inB.social.id],
      ["/api/conversations?limit=100", w.inA.conversation.id, w.inB.conversation.id],
      ["/api/jobs?limit=100", w.inA.job.id, w.inB.job.id],
    ] as const) {
      const res = await call<{ items: { id: string }[] }>("GET", path, h);
      expect(res.status, path).toBe(200);
      expect(ids(res), path).toContain(own);
      expect(ids(res), path).not.toContain(other);
      // The owner still sees both.
      const owner = await api<{ items: { id: string }[] }>("GET", path);
      expect(
        owner.body.items.map((i) => i.id),
        path,
      ).toContain(other);
    }
    // A brand filter outside the scope is 404, not an empty list.
    expectCode(await call("GET", `/api/contents?brandId=${w.b.id}`, h), 404, "not_found");
    // ⌘K search.
    const search = await call<{ items: { id: string }[] }>(
      "GET",
      `/api/contents?q=${encodeURIComponent("Post")}&limit=100`,
      h,
    );
    expect(search.status).toBe(200);
    expect(ids(search)).not.toContain(w.inB.content.id);
    // Delta sync: removals of another brand never show up (tombstones filtered in the SQL).
    const first = await call<{ syncToken: string }>("GET", "/api/contents?updatedSince=0", h);
    const token = first.body.syncToken;
    const gone = { a: newId(), b: newId(), brandB: newId() };
    const at = Date.now() + 1;
    await env.DB.batch([
      env.DB.prepare(
        "insert into sync_tombstones (collection, row_id, scope_id, deleted_at) values ('contents', ?, ?, ?)",
      ).bind(gone.a, w.a.id, at),
      env.DB.prepare(
        "insert into sync_tombstones (collection, row_id, scope_id, deleted_at) values ('contents', ?, ?, ?)",
      ).bind(gone.b, w.b.id, at),
      env.DB.prepare(
        "insert into sync_tombstones (collection, row_id, scope_id, deleted_at) values ('brands', ?, null, ?)",
      ).bind(gone.brandB, at),
    ]);
    const delta = await call<{ deleted: string[] }>(
      "GET",
      `/api/contents?updatedSince=${token}`,
      h,
    );
    expect(delta.status).toBe(200);
    expect(delta.body.deleted).toContain(gone.a);
    expect(delta.body.deleted).not.toContain(gone.b);
    const brandDelta = await call<{ deleted: string[] }>(
      "GET",
      `/api/brands?updatedSince=${token}`,
      h,
    );
    expect(brandDelta.body.deleted).not.toContain(gone.brandB);
    // The owner gets every removal.
    const ownerDelta = await api<{ deleted: string[] }>(
      "GET",
      `/api/contents?updatedSince=${token}`,
    );
    expect(ownerDelta.body.deleted).toContain(gone.b);
  });

  it("follows jobs live only for its own brand", async () => {
    const w = await world();
    const ws = (path: string) =>
      exports.default.fetch(`${BASE}${path}`, {
        headers: { ...w.admin.headers(), Upgrade: "websocket" },
      });
    expect((await ws("/api/jobs/stream")).status).toBe(403);
    expect((await ws(`/api/jobs/stream?brandId=${w.b.id}`)).status).toBe(404);
    expect((await ws(`/api/jobs/stream?jobId=${w.inB.job.id}`)).status).toBe(404);
    expect((await ws(`/api/conversations/${w.inB.conversation.id}/stream`)).status).toBe(404);
    const own = await ws(`/api/jobs/stream?brandId=${w.a.id}`);
    expect(own.status).toBe(101);
    const socket = own.webSocket;
    if (!socket) throw new Error("no socket");
    const first = new Promise<string>((resolve) =>
      socket.addEventListener("message", (e) => resolve(String(e.data))),
    );
    socket.accept();
    const snapshot = JSON.parse(await first) as {
      type: string;
      jobs: { id: string; brandId?: string }[];
      presence: { workers: unknown[]; currentJobs: unknown[] };
    };
    expect(snapshot.type).toBe("jobs.snapshot");
    expect(snapshot.jobs.every((j) => j.brandId === w.a.id)).toBe(true);
    // Presence without the owner's infrastructure.
    expect(snapshot.presence.workers).toEqual([]);
    expect(snapshot.presence.currentJobs).toEqual([]);
    socket.close(1000, "done");
  });

  it("gets 403 on the owner's settings", async () => {
    const w = await world();
    const h = w.admin.headers();
    for (const [method, path] of [
      ["GET", "/api/ai/keys"],
      ["GET", "/api/ai/spend"],
      ["PUT", "/api/ai/budget"],
      ["GET", "/api/ai/preferences"],
      ["GET", "/api/users"],
      ["POST", "/api/users"],
      ["GET", "/api/audit-log"],
      ["GET", "/api/workers/tokens"],
      ["GET", "/api/workers/claude"],
      ["GET", "/api/workers/providers"],
      ["POST", "/api/publishing/sync"],
      ["GET", "/api/devices"],
      ["GET", "/api/publishing/status"],
      ["POST", "/api/maintenance/purge"],
      ["POST", "/api/brands"],
      ["GET", "/api/tools"],
      [`PUT`, `/api/brands/${w.a.id}/ai-cap`],
    ] as const) {
      expectCode(
        await call(method, path, h, method === "GET" ? undefined : {}),
        403,
        "forbidden",
        `${method} ${path}`,
      );
    }
  });

  it("reads its own brand's comments and statistics now, never every account", async () => {
    const w = await world();
    const h = w.admin.headers();
    // Without a brand the job would read every account: refused.
    expectCode(await call("POST", "/api/comments/sync", h, {}), 404, "not_found", "comments {}");
    expectCode(await call("POST", "/api/insights/sync", h, {}), 404, "not_found", "insights {}");
    expectCode(await call("POST", "/api/comments/sync", h, { brandId: w.b.id }), 404, "not_found");
    expectCode(await call("POST", "/api/insights/sync", h, { brandId: w.b.id }), 404, "not_found");
    expectCode(
      await call("POST", "/api/insights/sync", h, { contentId: w.inB.content.id }),
      404,
      "not_found",
    );
    const comments = await call<{ type: string; brandId?: string; payload: unknown }>(
      "POST",
      "/api/comments/sync",
      h,
      { brandId: w.a.id },
    );
    expect(comments.status, JSON.stringify(comments.body)).toBe(202);
    expect(comments.body).toMatchObject({
      type: "comments.sync",
      brandId: w.a.id,
      payload: { brandId: w.a.id },
    });
    const insights = await call<{ type: string; brandId?: string; payload: unknown }>(
      "POST",
      "/api/insights/sync",
      h,
      { contentId: w.inA.content.id },
    );
    expect(insights.status, JSON.stringify(insights.body)).toBe(202);
    expect(insights.body).toMatchObject({
      type: "insights.sync",
      brandId: w.a.id,
      payload: { brandId: w.a.id, contentId: w.inA.content.id },
    });
  });

  it("loses its open streams when the owner takes a brand away", async () => {
    const w = await world();
    const res = await exports.default.fetch(`${BASE}/api/jobs/stream?brandId=${w.a.id}`, {
      headers: { ...w.admin.headers(), Upgrade: "websocket" },
    });
    expect(res.status).toBe(101);
    const socket = res.webSocket;
    if (!socket) throw new Error("no socket");
    const closed = new Promise<number>((resolve) =>
      socket.addEventListener("close", (event) => resolve(event.code)),
    );
    socket.accept();
    const moved = await call("PATCH", `/api/users/${w.admin.user.id}`, LOCAL, {
      brandIds: [w.b.id],
    });
    expect(moved.status, JSON.stringify(moved.body)).toBe(200);
    const code = await Promise.race([
      closed,
      new Promise<never>((_, reject) => setTimeout(() => reject(new Error("not closed")), 2000)),
    ]);
    expect(code).toBe(4004);
    // Brand A is gone for it now.
    expectCode(await call("GET", `/api/brands/${w.a.id}`, w.admin.headers()), 404, "not_found");
  });

  it("reads a reduced presence (online, anonymous workers, model readiness)", async () => {
    const w = await world();
    const res = await call<Record<string, unknown>>(
      "GET",
      "/api/workers/presence",
      w.admin.headers(),
    );
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body).toMatchObject({ currentJobs: [], queueLength: 0 });
    expect(res.body).not.toHaveProperty("usage");
    expect(res.body).not.toHaveProperty("tools");
  });

  it("reports its role, brands and capabilities in /api/auth/me", async () => {
    const w = await world();
    const me = AuthMe.parse((await call("GET", "/api/auth/me", w.admin.headers())).body);
    expect(me.access.role).toBe("member");
    expect(me.access.roleLabel).toBe("Admin");
    expect(me.access.allBrands).toBe(false);
    expect(me.access.brands).toEqual([{ id: w.a.id, name: "Kuzenin markası" }]);
    expect(me.access.capabilities).toContain("brand.clients.manage");
    expect(me.access.capabilities).not.toContain("owner.settings");
    expect(me.access.capabilities).not.toContain("brand.admins.manage");
  });
});

describe("brand users", () => {
  it("lets an admin add, re-invite and remove customers of its brand, never admins", async () => {
    const w = await world();
    const h = w.admin.headers();
    // The owner adds a second admin to brand A through the brand's users tab.
    const second = await call<BrandUserWithInvite>("POST", `/api/brands/${w.a.id}/users`, LOCAL, {
      name: "İkinci admin",
      email: `${uniq("admin")}@example.com`,
      role: "member",
    });
    expect(second.status, JSON.stringify(second.body)).toBe(201);
    expect(second.body.user.roleLabel).toBe("Admin");
    // The admin may not add admins, nor anyone to another brand.
    expectCode(
      await call("POST", `/api/brands/${w.a.id}/users`, h, {
        name: "x",
        email: `${uniq("x")}@example.com`,
        role: "member",
      }),
      403,
      "forbidden",
    );
    expectCode(
      await call("POST", `/api/brands/${w.b.id}/users`, h, {
        name: "x",
        email: `${uniq("x")}@example.com`,
        role: "client",
      }),
      404,
      "not_found",
    );
    // A customer of its own brand.
    const client = await call<BrandUserWithInvite>("POST", `/api/brands/${w.a.id}/users`, h, {
      name: "Müşteri Ayşe",
      email: `${uniq("ayse")}@example.com`,
      role: "client",
    });
    expect(client.status, JSON.stringify(client.body)).toBe(201);
    expect(client.body.invite.token.startsWith("sui_")).toBe(true);
    expect(client.body.user.brandIds).toEqual([w.a.id]);
    // The list: only brand A's admins and customers, other brands' ids hidden.
    const shared = await account("client", [w.a.id, w.b.id]);
    const list = BrandUserList.parse((await call("GET", `/api/brands/${w.a.id}/users`, h)).body);
    const names = list.items.map((u) => u.id);
    expect(names).toContain(client.body.user.id);
    expect(names).toContain(w.admin.user.id);
    expect(names).toContain(shared.user.id);
    for (const u of list.items) expect(u.brandIds.every((b) => b === w.a.id)).toBe(true);
    expectCode(await call("GET", `/api/brands/${w.b.id}/users`, h), 404, "not_found");
    // Role changes are the owner's; admins are not the admin's to manage.
    expectCode(
      await call("PATCH", `/api/brands/${w.a.id}/users/${client.body.user.id}`, h, {
        role: "member",
      }),
      403,
      "forbidden",
    );
    expectCode(
      await call("DELETE", `/api/brands/${w.a.id}/users/${second.body.user.id}`, h),
      403,
      "forbidden",
    );
    // Re-invite: its own customer yes; a customer that also belongs to brand B no.
    const again = await call<BrandUserWithInvite>(
      "POST",
      `/api/brands/${w.a.id}/users/${client.body.user.id}/invite`,
      h,
    );
    expect(again.status, JSON.stringify(again.body)).toBe(201);
    expectCode(
      await call("POST", `/api/brands/${w.a.id}/users/${shared.user.id}/invite`, h),
      403,
      "forbidden",
    );
    // Remove: the customer leaves brand A (and, without brands, is disabled).
    expect(
      (await call("DELETE", `/api/brands/${w.a.id}/users/${client.body.user.id}`, h)).status,
    ).toBe(204);
    const after = BrandUserList.parse((await call("GET", `/api/brands/${w.a.id}/users`, h)).body);
    expect(after.items.map((u) => u.id)).not.toContain(client.body.user.id);
    // The owner changes a role from the tab.
    const promoted = await call<{ role: string }>(
      "PATCH",
      `/api/brands/${w.a.id}/users/${shared.user.id}`,
      LOCAL,
      { role: "member" },
    );
    expect(promoted.status, JSON.stringify(promoted.body)).toBe(200);
    expect(promoted.body.role).toBe("member");
  });

  it("asks an admin for a recent password before re-invites and removals", async () => {
    const w = await world();
    const client = await call<BrandUserWithInvite>(
      "POST",
      `/api/brands/${w.a.id}/users`,
      w.admin.headers(),
      { name: "Müşteri", email: `${uniq("m")}@example.com`, role: "client" },
    );
    expect(client.status).toBe(201);
    await env.DB.prepare("update user_sessions set reauthed_at = ? where user_id = ?")
      .bind(Date.now() - 24 * 3600_000, w.admin.user.id)
      .run();
    expectCode(
      await call(
        "POST",
        `/api/brands/${w.a.id}/users/${client.body.user.id}/invite`,
        w.admin.headers(),
      ),
      403,
      "reauth_required",
    );
    expectCode(
      await call("DELETE", `/api/brands/${w.a.id}/users/${client.body.user.id}`, w.admin.headers()),
      403,
      "reauth_required",
    );
  });
});

describe("brand AI cap", () => {
  it("refuses a capped brand's new paid jobs, attributes spend, and only the owner sets it", async () => {
    const w = await world();
    const h = w.admin.headers();
    // The worker reports spend of brand A's job: the API attributes it to brand A.
    const report = await call("POST", "/api/worker/ai/usage", WORKER(), {
      records: [
        {
          provider: "gemini",
          model: "gemini-test",
          kind: "brand",
          jobId: w.inA.job.id,
          runId: null,
          inputTokens: 10,
          outputTokens: 10,
          costUsd: 2,
          occurredAt: new Date().toISOString(),
        },
      ],
    });
    expect(report.status, JSON.stringify(report.body)).toBe(200);
    const row = await env.DB.prepare("select brand_id from ai_usage where job_id = ?")
      .bind(w.inA.job.id)
      .first<{ brand_id: string }>();
    expect(row?.brand_id).toBe(w.a.id);
    // Before a cap: allowed.
    const before = await call("POST", "/api/jobs", h, {
      type: "content.generate",
      contentId: w.inA.content.id,
      payload: {},
    });
    expect(before.status, JSON.stringify(before.body)).toBe(201);
    await call("POST", `/api/jobs/${(before.body as { id: string }).id}/cancel`, LOCAL);
    // The admin reads the spend, cannot set the cap.
    expectCode(
      await call("PUT", `/api/brands/${w.a.id}/ai-cap`, h, { monthlyUsd: 1 }),
      403,
      "forbidden",
    );
    const capped = await call("PUT", `/api/brands/${w.a.id}/ai-cap?tzOffset=-180`, LOCAL, {
      monthlyUsd: 1,
    });
    expect(capped.status, JSON.stringify(capped.body)).toBe(200);
    const spend = BrandAiSpend.parse(
      (await call("GET", `/api/brands/${w.a.id}/ai-spend?tzOffset=-180`, h)).body,
    );
    expect(spend.monthlyCapUsd).toBe(1);
    expect(spend.month.costUsd).toBe(2);
    expect(spend.exhausted).toBe(true);
    expectCode(await call("GET", `/api/brands/${w.b.id}/ai-spend`, h), 404, "not_found");
    // Paid work of brand A is refused (admin and owner alike); brand B goes on.
    const refused = await call<{ error: { message: string } }>("POST", "/api/jobs", h, {
      type: "content.generate",
      contentId: w.inA.content.id,
      payload: {},
    });
    expectCode(refused, 409, "brand_budget_exhausted");
    expect(refused.body.error.message).toContain("tavanı doldu");
    expectCode(
      await call("POST", "/api/jobs", LOCAL, {
        type: "content.generate",
        contentId: w.inA.content.id,
        payload: {},
      }),
      409,
      "brand_budget_exhausted",
    );
    const other = await call("POST", "/api/jobs", LOCAL, {
      type: "content.generate",
      contentId: w.inB.content.id,
      payload: {},
    });
    expect(other.status).toBe(201);
    // The worker sees the caps.
    const settings = WorkerAiSettings.parse(
      (await call("GET", "/api/worker/ai/settings?tzOffset=-180", WORKER())).body,
    );
    expect(settings.brandBudgets).toContainEqual({
      brandId: w.a.id,
      monthlyUsd: 1,
      spentUsd: 2,
    });
    // Removing the cap opens it again.
    await call("PUT", `/api/brands/${w.a.id}/ai-cap`, LOCAL, { monthlyUsd: null });
    const open = await call("POST", "/api/jobs", h, {
      type: "brand.analyze",
      brandId: w.a.id,
      payload: {},
    });
    expect(open.status).toBe(201);
  });
});

describe("an agent run an admin started", () => {
  async function adminRun() {
    const w = await world();
    const conv = await call<{ id: string }>("POST", "/api/conversations", w.admin.headers(), {
      brandId: w.a.id,
      title: "Kuzenin sohbeti",
    });
    expect(conv.status).toBe(201);
    const sent = await call(
      "POST",
      `/api/conversations/${conv.body.id}/messages`,
      w.admin.headers(),
      {
        text: "Bu haftanın postlarını hazırla",
      },
    );
    expect(sent.status, JSON.stringify(sent.body)).toBe(201);
    const runs = AgentRunList.parse(
      (await call("GET", `/api/conversations/${conv.body.id}/runs`, LOCAL)).body,
    );
    const runId = runs.items[0]?.id;
    if (!runId) throw new Error("no run");
    return { w, runId, conversationId: conv.body.id };
  }

  it("records the admin on the run and limits the worker's calls to that brand", async () => {
    const { w, runId } = await adminRun();
    const row = await env.DB.prepare("select scope_user_id from agent_runs where id = ?")
      .bind(runId)
      .first<{ scope_user_id: string }>();
    expect(row?.scope_user_id).toBe(w.admin.user.id);
    const scoped = { ...WORKER(), "X-Studio-Run": runId };
    // The run's own turn API: only with the header naming it.
    expectCode(
      await call("POST", `/api/worker/runs/${runId}/start`, WORKER(), { attempt: 1 }),
      403,
      "forbidden",
    );
    const start = await call("POST", `/api/worker/runs/${runId}/start`, scoped, { attempt: 1 });
    expect(start.status, JSON.stringify(start.body)).toBe(200);
    // Owner routes through the table, with brand A as the scope.
    const brands = await call<{ items: { id: string }[] }>("GET", "/api/brands?limit=100", scoped);
    expect(brands.body.items.map((b) => b.id)).toEqual([w.a.id]);
    expect((await call("GET", `/api/contents/${w.inA.content.id}`, scoped)).status).toBe(200);
    expectCode(await call("GET", `/api/contents/${w.inB.content.id}`, scoped), 404, "not_found");
    expectCode(
      await call("POST", "/api/jobs", scoped, {
        type: "content.generate",
        contentId: w.inB.content.id,
        payload: {},
      }),
      404,
      "not_found",
    );
    const contents = await call<{ items: { id: string }[] }>(
      "GET",
      "/api/contents?limit=100",
      scoped,
    );
    expect(contents.body.items.map((c) => c.id)).not.toContain(w.inB.content.id);
    // The owner's settings and other worker routes are closed to the run.
    expectCode(await call("GET", "/api/ai/keys", scoped), 403, "forbidden");
    expectCode(
      await call("POST", "/api/brands", scoped, { name: "x", slug: uniq("s") }),
      403,
      "forbidden",
    );
    expectCode(await call("GET", "/api/worker/schedules/due", scoped), 403, "forbidden");
    // The same worker without a run header is the owner's worker, unchanged.
    const all = await call<{ items: { id: string }[] }>("GET", "/api/brands?limit=100", WORKER());
    expect(all.body.items.map((b) => b.id)).toContain(w.b.id);
  });

  it("scopes the run to nothing once the admin loses the brand", async () => {
    const { w, runId } = await adminRun();
    expect(
      (await call("PATCH", `/api/users/${w.admin.user.id}`, LOCAL, { brandIds: [] })).status,
    ).toBe(200);
    const scoped = { ...WORKER(), "X-Studio-Run": runId };
    expectCode(await call("GET", `/api/contents/${w.inA.content.id}`, scoped), 404, "not_found");
    const brands = await call<{ items: unknown[] }>("GET", "/api/brands", scoped);
    expect(brands.body.items).toEqual([]);
  });

  it("leaves the owner's runs unscoped", async () => {
    const w = await world();
    const sent = await api("POST", `/api/conversations/${w.inA.conversation.id}/messages`, {
      text: "Merhaba",
    });
    expect(sent.status).toBe(201);
    const runs = AgentRunList.parse(
      (await api("GET", `/api/conversations/${w.inA.conversation.id}/runs`)).body,
    );
    const runId = runs.items[0]?.id ?? newId();
    const row = await env.DB.prepare("select scope_user_id from agent_runs where id = ?")
      .bind(runId)
      .first<{ scope_user_id: string | null }>();
    expect(row?.scope_user_id).toBeNull();
    const scoped = { ...WORKER(), "X-Studio-Run": runId };
    const all = await call<{ items: { id: string }[] }>("GET", "/api/brands?limit=100", scoped);
    expect(all.body.items.map((b) => b.id)).toContain(w.b.id);
    expect(
      (await call("POST", `/api/worker/runs/${runId}/start`, WORKER(), { attempt: 1 })).status,
    ).toBe(200);
  });
});
