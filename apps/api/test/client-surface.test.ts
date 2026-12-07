import { env, exports } from "cloudflare:workers";
import {
  type AuditEntry,
  ClientBrandList,
  ClientCalendar,
  ClientContent,
  ClientContentList,
  ClientFeedbackList,
  ClientFeedbackPage,
  ClientPerformance,
  ClientShareStatus,
  ClientUpload,
  ClientUploadList,
  type Content,
  type ContentVersion,
  type SessionIssued,
  type UserList,
  type UserWithInvite,
} from "@studio/contract";
import { beforeEach, describe, expect, it } from "vitest";
import { app } from "../src/app.ts";
import { resetAutoShareRuns } from "../src/lib/client-scope.ts";
import { newId } from "../src/lib/ids.ts";
import { CLIENT_ROUTES, clientMayReach } from "../src/middleware/access.ts";
import {
  api,
  BASE,
  createAccount,
  createBrand,
  createContent,
  LOCAL,
  slide,
  uniq,
} from "./helpers.ts";
import { solidPng, uploadFile } from "./lifecycle-helpers.ts";

/*
 * The customer surface (Aşama 5): a `client` session reaches only its allow-list (/api/client/* +
 * /api/auth/*), sees only posts the owner sent it, of its own brands, in the version sent, and can
 * download only the files of those posts, its brand's customer uploads and the brand's logos.
 * Local mode (the Mac); test/cloud/client-surface.test.ts repeats the core in cloud mode.
 */

const PASSWORD = "dogru-parola-123";

let ipCounter = 0;
const lan = () => ({
  "CF-Connecting-IP": `10.42.${Math.floor(ipCounter / 250)}.${(ipCounter++ % 250) + 1}`,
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

/** A customer (or another role) of `brandIds`, created by the Mac, invite accepted. */
async function account(role: "client" | "member" | "owner", brandIds: string[], name = "Ayşe") {
  const created = await call<UserWithInvite>("POST", "/api/users", LOCAL, {
    name,
    email: `${uniq("musteri")}@example.com`,
    role,
    brandIds,
  });
  expect(created.status, JSON.stringify(created.body)).toBe(201);
  const accepted = await call<SessionIssued>("POST", "/api/auth/invites/accept", lan(), {
    token: created.body.invite.token,
    password: PASSWORD,
    deviceName: "Müşterinin iPhone'u",
    platform: "ios",
  });
  expect(accepted.status, JSON.stringify(accepted.body)).toBe(200);
  const token = accepted.body.token;
  return {
    user: created.body.user,
    token,
    headers: () => ({ ...lan(), ...bearer(token) }),
  };
}

/** A post with one rendered slide (an uploaded picture of the brand as its render). */
async function renderedPost(brandId: string, title = "İç çalışma başlığı") {
  const render = await uploadFile(brandId, await solidPng(4, 4), "image/png", "render.png");
  const content = await createContent(brandId, { title, caption: "Hasat başladı! 🌾" });
  const res = await api<ContentVersion>("POST", `/api/contents/${content.id}/versions`, {
    origin: "generated",
    slides: [slide(`<html><body>${uniq("s")}</body></html>`)],
    renderedAssetIds: [render.id],
  });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  return { content, version: res.body, render };
}

async function share(contentId: string, body: Record<string, unknown> = {}) {
  const res = await call<ClientShareStatus>(
    "POST",
    `/api/contents/${contentId}/client-share`,
    LOCAL,
    { title: "Hasat duyurusu", ...body },
  );
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  return ClientShareStatus.parse(res.body);
}

async function auditOf(
  entityId: string,
  entityType: "content" | "user" | "asset" = "content",
): Promise<AuditEntry[]> {
  const res = await api<{ items: AuditEntry[] }>(
    "GET",
    `/api/audit-log?entityType=${entityType}&entityId=${encodeURIComponent(entityId)}&limit=100`,
  );
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  return res.body.items;
}

/** Two brands, a customer of A, a shared and an unshared post in A, a shared post in B. */
async function world() {
  const a = await createBrand({ name: "Marka A" });
  const b = await createBrand({ name: "Marka B" });
  const sharedA = await renderedPost(a.id);
  const draftA = await renderedPost(a.id, "Gizli taslak");
  const sharedB = await renderedPost(b.id);
  await share(sharedA.content.id);
  await share(sharedB.content.id);
  const libraryA = await uploadFile(a.id, await solidPng(3, 3), "image/png", "kutuphane.png");
  const client = await account("client", [a.id]);
  return { a, b, sharedA, draftA, sharedB, libraryA, client };
}

beforeEach(async () => {
  await env.DB.prepare("delete from rate_limits").run();
});

const ID = "00000000-0000-7000-8000-00000000abcd";
const concrete = (path: string) => path.replace(/\{[^}]+\}/g, ID);

describe("client policy (allow-list)", () => {
  it("answers 401 on every client route without a session", async () => {
    for (const route of CLIENT_ROUTES) {
      const res = await call(route.method, concrete(route.path), lan());
      expectCode(res, 401, "unauthorized");
    }
  });

  it("answers 403 to a client session on every registered route outside the allow-list", {
    timeout: 60_000,
  }, async () => {
    const brand = await createBrand();
    const client = await account("client", [brand.id]);
    const seen = new Set<string>();
    let checked = 0;
    for (const route of app.routes) {
      if (route.method === "ALL") continue;
      const path = route.path.replace(/:[^/]+/g, ID).replace(/\*/g, "x");
      const key = `${route.method} ${path}`;
      if (seen.has(key) || !path.startsWith("/api/")) continue;
      seen.add(key);
      const isPublic = [
        "/api/health",
        "/api/pairing/claim",
        "/api/pairing/ticket",
        "/api/auth/login",
        "/api/auth/invites/inspect",
        "/api/auth/invites/accept",
        "/api/auth/bootstrap",
        // Public browser redirects of the cloud connect flow (404 in local mode).
        "/api/oauth/meta/callback",
        "/api/oauth/linkedin/callback",
      ].includes(path);
      if (isPublic || path.startsWith("/api/auth/") || clientMayReach(route.method, path)) {
        continue;
      }
      const res = await call(
        route.method,
        path,
        client.headers(),
        ["POST", "PUT", "PATCH"].includes(route.method) ? {} : undefined,
      );
      expect(res.status, `${key}: ${JSON.stringify(res.body)}`).toBe(403);
      checked++;
    }
    // The sweep really covered the API (owner data, media, sync, streams, hub, accounts).
    expect(checked).toBeGreaterThan(150);
    for (const must of [
      "GET /api/contents",
      "GET /api/assets",
      `GET /api/assets/${ID}/content`,
      `GET /api/assets/${ID}/thumbnail`,
      "GET /api/jobs/stream",
      "GET /api/hub",
      "GET /api/users",
      "POST /api/assets",
      "GET /api/client-feedback",
      `POST /api/contents/${ID}/client-share`,
    ]) {
      expect(seen.has(must), must).toBe(true);
    }
  });

  it("keeps member sessions at /api/auth/* only, and client routes for clients only", async () => {
    const brand = await createBrand();
    const member = await account("member", [brand.id]);
    for (const route of CLIENT_ROUTES) {
      const res = await call(
        route.method,
        concrete(route.path),
        member.headers(),
        route.method === "POST" ? {} : undefined,
      );
      expectCode(res, 403, "forbidden");
    }
    // The owner (the Mac itself) has its own routes; the customer surface is not one of them.
    expectCode(await call("GET", "/api/client/brands", LOCAL), 403, "forbidden");
    // Worker token: refused as well.
    expectCode(
      await call("GET", "/api/client/brands", { ...lan(), ...bearer("test-worker-token") }),
      403,
      "forbidden",
    );
  });

  it("does not change what the owner and the worker may do", async () => {
    const brand = await createBrand();
    expect((await api("GET", "/api/contents")).status).toBe(200);
    expect((await api("GET", `/api/brands/${brand.id}`)).status).toBe(200);
    expect(
      (await call("GET", "/api/jobs", { ...lan(), ...bearer("test-worker-token") })).status,
    ).toBe(200);
  });
});

describe("client brand scope", () => {
  it("lists only the customer's brands", async () => {
    const { a, client } = await world();
    const res = await call<ClientBrandList>("GET", "/api/client/brands", client.headers());
    expect(res.status).toBe(200);
    const parsed = ClientBrandList.parse(res.body);
    expect(parsed.items).toEqual([{ id: a.id, name: "Marka A", logoAssetId: null }]);
  });

  it("lists only shared posts of its brands, in a reduced shape", async () => {
    const { a, b, sharedA, client } = await world();
    const res = await call<ClientContentList>("GET", "/api/client/contents", client.headers());
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    const list = ClientContentList.parse(res.body);
    expect(list.items.map((i) => i.id)).toEqual([sharedA.content.id]);
    const item = list.items[0];
    expect(item).toMatchObject({
      brandId: a.id,
      title: "Hasat duyurusu",
      state: "awaiting_approval",
      mode: "approval",
      version: 1,
      contentHash: sharedA.version.contentHash,
      coverAssetId: sharedA.render.id,
    });
    // No internal fields: brief, internal title, approval, check or cost data.
    const raw = JSON.stringify(res.body);
    expect(raw).not.toContain("İç çalışma başlığı");
    for (const key of ["brief", "approval", "publishDetails", "pendingApprovals", "deletedAt"]) {
      expect(Object.keys(item ?? {})).not.toContain(key);
    }
    expect(
      ClientContentList.parse(
        (await call("GET", `/api/client/contents?brandId=${a.id}`, client.headers())).body,
      ).items,
    ).toHaveLength(1);
    expectCode(
      await call("GET", `/api/client/contents?brandId=${b.id}`, client.headers()),
      404,
      "not_found",
    );
    expect(
      ClientContentList.parse(
        (await call("GET", "/api/client/contents?state=published", client.headers())).body,
      ).items,
    ).toHaveLength(0);
  });

  it("answers 404 for other brands' and unshared posts on every post route", async () => {
    const { sharedA, draftA, sharedB, client } = await world();
    const ok = await call<ClientContent>(
      "GET",
      `/api/client/contents/${sharedA.content.id}`,
      client.headers(),
    );
    expect(ok.status).toBe(200);
    const detail = ClientContent.parse(ok.body);
    expect(detail.slides).toEqual([
      { index: 0, width: 1080, height: 1350, imageAssetId: sharedA.render.id, videoAssetId: null },
    ]);
    for (const hidden of [sharedB.content.id, draftA.content.id, ID]) {
      for (const [method, suffix, body] of [
        ["GET", "", undefined],
        ["GET", "/feedback", undefined],
        ["POST", "/approve", { contentHash: sharedB.version.contentHash }],
        ["POST", "/request-changes", { body: "Rengi değişsin" }],
        ["POST", "/comments", { body: "Merhaba" }],
      ] as const) {
        const res = await call(
          method,
          `/api/client/contents/${hidden}${suffix}`,
          client.headers(),
          body,
        );
        expectCode(res, 404, "not_found");
      }
    }
  });

  it("shows the agency's approved, scheduled and published posts without sending them", async () => {
    const { a, b, draftA, client } = await world();
    resetAutoShareRuns();
    const scheduledA = await renderedPost(a.id, "Zamanlanan iç başlık");
    const publishedA = await renderedPost(a.id);
    const approvedB = await renderedPost(b.id);
    const setStatus = (id: string, status: string) =>
      env.DB.prepare("update contents set status = ? where id = ?").bind(status, id).run();
    await setStatus(scheduledA.content.id, "scheduled");
    await setStatus(publishedA.content.id, "published");
    await setStatus(approvedB.content.id, "approved");
    await setStatus(draftA.content.id, "in_review");

    const list = await call<ClientContentList>(
      "GET",
      "/api/client/contents?limit=50",
      client.headers(),
    );
    expect(list.status, JSON.stringify(list.body)).toBe(200);
    const ids = ClientContentList.parse(list.body).items.map((i) => i.id);
    expect(ids).toContain(scheduledA.content.id);
    expect(ids).toContain(publishedA.content.id);
    expect(ids).not.toContain(approvedB.content.id); // another brand
    expect(ids).not.toContain(draftA.content.id); // still with the agency
    const item = ClientContentList.parse(list.body).items.find(
      (i) => i.id === scheduledA.content.id,
    );
    expect(item?.mode).toBe("info");
    expect(item?.title).toBeNull(); // the internal title never goes out

    // The file of an automatically shown post is downloadable; the draft's is not.
    const media = await call("GET", `/api/client/media/${scheduledA.render.id}`, client.headers());
    expect(media.status).toBe(200);
    expectCode(
      await call("GET", `/api/client/media/${draftA.render.id}`, client.headers()),
      404,
      "not_found",
    );

    // A newer current version replaces the shown one.
    const render2 = await uploadFile(a.id, await solidPng(5, 5), "image/png", "render2.png");
    const v2 = await api<ContentVersion>(
      "POST",
      `/api/contents/${scheduledA.content.id}/versions`,
      {
        origin: "generated",
        slides: [slide(`<html><body>${uniq("s2")}</body></html>`)],
        renderedAssetIds: [render2.id],
      },
    );
    expect(v2.status, JSON.stringify(v2.body)).toBe(201);
    await setStatus(scheduledA.content.id, "scheduled");
    resetAutoShareRuns();
    await call("GET", "/api/client/contents?limit=50", client.headers());
    const detail = await call<ClientContent>(
      "GET",
      `/api/client/contents/${scheduledA.content.id}`,
      client.headers(),
    );
    expect(ClientContent.parse(detail.body).slides[0]?.imageAssetId).toBe(render2.id);
  });

  it("follows a change of the account's brands at once", async () => {
    const { a, b, sharedA, sharedB, client } = await world();
    const patched = await call("PATCH", `/api/users/${client.user.id}`, LOCAL, {
      brandIds: [b.id],
    });
    expect(patched.status, JSON.stringify(patched.body)).toBe(200);
    expectCode(
      await call("GET", `/api/client/contents/${sharedA.content.id}`, client.headers()),
      404,
      "not_found",
    );
    expect(
      (await call("GET", `/api/client/contents/${sharedB.content.id}`, client.headers())).status,
    ).toBe(200);
    expectCode(
      await call("GET", `/api/client/contents?brandId=${a.id}`, client.headers()),
      404,
      "not_found",
    );
  });

  it("hides trashed and withdrawn posts", async () => {
    const { sharedA, client } = await world();
    expect((await api("DELETE", `/api/contents/${sharedA.content.id}`)).status).toBe(204);
    expectCode(
      await call("GET", `/api/client/contents/${sharedA.content.id}`, client.headers()),
      404,
      "not_found",
    );
    expect((await api("POST", `/api/contents/${sharedA.content.id}/restore`)).status).toBe(200);
    expect(
      (await call("GET", `/api/client/contents/${sharedA.content.id}`, client.headers())).status,
    ).toBe(200);
    expect((await api("DELETE", `/api/contents/${sharedA.content.id}/client-share`)).status).toBe(
      204,
    );
    expectCode(
      await call("GET", `/api/client/contents/${sharedA.content.id}`, client.headers()),
      404,
      "not_found",
    );
  });

  it("shows the version that was sent, never a newer draft", async () => {
    const { sharedA, client } = await world();
    const v2 = await api<ContentVersion>("POST", `/api/contents/${sharedA.content.id}/versions`, {
      origin: "manual_edit",
      slides: [slide("<html><body>taslak v2</body></html>")],
    });
    expect(v2.status).toBe(201);
    const seen = ClientContent.parse(
      (await call("GET", `/api/client/contents/${sharedA.content.id}`, client.headers())).body,
    );
    expect(seen.version).toBe(1);
    expect(seen.contentHash).toBe(sharedA.version.contentHash);
    const status = ClientShareStatus.parse(
      (await api("GET", `/api/contents/${sharedA.content.id}/client-share`)).body,
    );
    expect(status.stale).toBe(true);
    // Sending again shows v2 and asks for a new decision.
    const again = await share(sharedA.content.id);
    expect(again).toMatchObject({ version: 2, state: "pending", stale: false });
    const now = ClientContent.parse(
      (await call("GET", `/api/client/contents/${sharedA.content.id}`, client.headers())).body,
    );
    expect(now.version).toBe(2);
    expect(now.slides[0]?.imageAssetId).toBeNull();
  });
});

describe("client decisions and notes", () => {
  it("approves the version sent by its hash, once, audit-logged", async () => {
    const { sharedA, client } = await world();
    const path = `/api/client/contents/${sharedA.content.id}/approve`;
    expectCode(
      await call("POST", path, client.headers(), { contentHash: "0".repeat(64) }),
      409,
      "hash_mismatch",
    );
    const ok = await call<ClientContent>("POST", path, client.headers(), {
      contentHash: sharedA.version.contentHash,
      comment: "Harika!",
    });
    expect(ok.status, JSON.stringify(ok.body)).toBe(200);
    expect(ClientContent.parse(ok.body).state).toBe("approved");
    // Again: unchanged, no second entry.
    expect(
      (
        await call("POST", path, client.headers(), {
          contentHash: sharedA.version.contentHash,
        })
      ).status,
    ).toBe(200);
    const audit = (await auditOf(sharedA.content.id)).filter((e) => e.action === "client.approve");
    expect(audit).toHaveLength(1);
    expect(audit[0]?.actor).toMatchObject({ kind: "user", id: client.user.id, label: "Ayşe" });
    const thread = ClientFeedbackList.parse(
      (await call("GET", `/api/client/contents/${sharedA.content.id}/feedback`, client.headers()))
        .body,
    );
    expect(thread.items.map((f) => [f.kind, f.body, f.mine])).toEqual([
      ["approved", "Harika!", true],
    ]);
    const status = ClientShareStatus.parse(
      (await api("GET", `/api/contents/${sharedA.content.id}/client-share`)).body,
    );
    expect(status).toMatchObject({ state: "approved", decidedBy: "Ayşe" });
  });

  it("records change requests pinned on a slide and comments, and lets the agency answer", async () => {
    const { sharedA, client } = await world();
    const base = `/api/client/contents/${sharedA.content.id}`;
    expectCode(
      await call("POST", `${base}/request-changes`, client.headers(), {
        body: "Logo büyüsün",
        slideIndex: 3,
        x: 0.5,
        y: 0.5,
      }),
      400,
      "validation_error",
    );
    expectCode(
      await call("POST", `${base}/request-changes`, client.headers(), { body: "x", x: 0.5 }),
      400,
      "validation_error",
    );
    const changed = await call<ClientContent>("POST", `${base}/request-changes`, client.headers(), {
      body: "Logo büyüsün",
      slideIndex: 0,
      x: 0.25,
      y: 0.75,
    });
    expect(changed.status, JSON.stringify(changed.body)).toBe(200);
    expect(ClientContent.parse(changed.body).state).toBe("changes_requested");
    const commented = await call("POST", `${base}/comments`, client.headers(), {
      body: "Bir de tarih?",
    });
    expect(commented.status).toBe(201);
    const reply = await call("POST", `/api/contents/${sharedA.content.id}/client-feedback`, LOCAL, {
      body: "Tamam, düzeltiyoruz.",
    });
    expect(reply.status, JSON.stringify(reply.body)).toBe(201);
    const thread = ClientFeedbackList.parse(
      (await call("GET", `${base}/feedback`, client.headers())).body,
    );
    expect(thread.items.map((f) => [f.author.kind, f.kind, f.body])).toEqual([
      ["client", "changes_requested", "Logo büyüsün"],
      ["client", "comment", "Bir de tarih?"],
      ["agency", "comment", "Tamam, düzeltiyoruz."],
    ]);
    expect(thread.items[0]).toMatchObject({ slideIndex: 0, x: 0.25, y: 0.75, version: 1 });
    expect(thread.items[2]?.author.name).toBe("Ajans");
    // Owner inbox.
    const inbox = ClientFeedbackPage.parse(
      (await api("GET", `/api/client-feedback?contentId=${sharedA.content.id}`)).body,
    );
    expect(inbox.items).toHaveLength(3);
    const actions = (await auditOf(sharedA.content.id)).map((e) => e.action);
    expect(actions).toEqual(
      expect.arrayContaining(["client.share", "client.request_changes", "client.comment"]),
    );
  });

  it("refuses decisions on posts sent for information", async () => {
    const { a, client } = await world();
    const info = await renderedPost(a.id);
    await share(info.content.id, { mode: "info" });
    const detail = ClientContent.parse(
      (await call("GET", `/api/client/contents/${info.content.id}`, client.headers())).body,
    );
    expect(detail.state).toBe("shared");
    expectCode(
      await call("POST", `/api/client/contents/${info.content.id}/approve`, client.headers(), {
        contentHash: info.version.contentHash,
      }),
      409,
      "conflict",
    );
    expect(
      (
        await call("POST", `/api/client/contents/${info.content.id}/comments`, client.headers(), {
          body: "Güzel",
        })
      ).status,
    ).toBe(201);
  });

  it("limits a customer's writes", async () => {
    const { sharedA } = await world();
    const client = await account("client", [sharedA.content.brandId], "Hızlı");
    const path = `/api/client/contents/${sharedA.content.id}/comments`;
    let limited: Res<unknown> | null = null;
    for (let i = 0; i < 32; i++) {
      const res = await call("POST", path, client.headers(), {
        body: `not ${i}`,
      });
      if (res.status === 429) {
        limited = res;
        break;
      }
      expect(res.status).toBe(201);
    }
    expect(limited).not.toBeNull();
    expectCode(limited as Res<unknown>, 429, "rate_limited");
  });
});

describe("client media", () => {
  it("serves only files of shared posts, customer uploads and logos of its brands", async () => {
    const { a, sharedA, draftA, sharedB, libraryA, client } = await world();
    const ok = await localOrLan(`/api/client/media/${sharedA.render.id}`, client.token);
    expect(ok.status).toBe(200);
    expect(ok.headers.get("x-content-type-options")).toBe("nosniff");
    const thumb = await localOrLan(
      `/api/client/media/${sharedA.render.id}/thumbnail?w=64`,
      client.token,
    );
    expect(thumb.status).toBe(200);
    for (const id of [sharedB.render.id, draftA.render.id, libraryA.id, ID]) {
      for (const suffix of ["", "/thumbnail"]) {
        const res = await localOrLan(`/api/client/media/${id}${suffix}`, client.token);
        expect(res.status, `${id}${suffix}`).toBe(404);
      }
    }
    // The generic media routes stay closed.
    expect(
      (await localOrLan(`/api/assets/${sharedA.render.id}/content`, client.token)).status,
    ).toBe(403);
    // A logo of the brand kit becomes visible.
    const logo = await uploadFile(a.id, await solidPng(2, 2), "image/png", "logo.png");
    const kit = await api("PUT", `/api/brands/${a.id}/kit`, {
      logos: [{ assetId: logo.id }],
      fonts: [],
      palette: [],
      samples: [],
      notes: "",
    });
    expect(kit.status, JSON.stringify(kit.body)).toBe(200);
    expect((await localOrLan(`/api/client/media/${logo.id}`, client.token)).status).toBe(200);
    const brands = ClientBrandList.parse(
      (await call("GET", "/api/client/brands", client.headers())).body,
    );
    expect(brands.items[0]?.logoAssetId).toBe(logo.id);
  });

  it("accepts uploads to its brands only and lists them", async () => {
    const { a, b, client } = await world();
    const png = await solidPng(5, 5);
    const up = await upload(client.token, a.id, png, "image/png", "urun.png", "Yeni ürün");
    expect(up.status, JSON.stringify(up.body)).toBe(201);
    const stored = ClientUpload.parse(up.body);
    expect(stored).toMatchObject({ brandId: a.id, kind: "image", note: "Yeni ürün", mine: true });
    expect((await localOrLan(`/api/client/media/${stored.id}`, client.token)).status).toBe(200);
    const list = ClientUploadList.parse(
      (await call("GET", "/api/client/uploads", client.headers())).body,
    );
    expect(list.items.map((i) => i.id)).toEqual([stored.id]);
    expect((await upload(client.token, b.id, png, "image/png", "x.png")).status).toBe(404);
    const svg = new Uint8Array(
      new TextEncoder().encode('<svg xmlns="http://www.w3.org/2000/svg"></svg>'),
    );
    expect((await upload(client.token, a.id, svg, "image/svg+xml", "x.svg")).status).toBe(415);
    expectCode(
      await call("GET", `/api/client/uploads?brandId=${b.id}`, client.headers()),
      404,
      "not_found",
    );
    const audit = await auditOf(stored.id, "asset");
    expect(audit.map((e) => e.action)).toEqual(["client.upload"]);
    // The owner sees it among the brand's files.
    expect((await api("GET", `/api/assets/${stored.id}`)).status).toBe(200);
  });
});

describe("client media of reels", () => {
  it("serves a shared reel's video and cover, named in its slide", async () => {
    const { a, client } = await world();
    const video = await uploadFile(
      a.id,
      new Uint8Array([0, 0, 0, 24, 102, 116, 121, 112, 109, 112, 52, 50]),
      "video/mp4",
      "reel.mp4",
      "generated",
    );
    const cover = await uploadFile(a.id, await solidPng(4, 4), "image/png", "x-kapak.jpg.png");
    const reel = await createContent(a.id, { type: "reel", title: "Reel" });
    const html = `<html><body><div data-video-asset-id="${video.id}" data-cover-asset-id="${cover.id}" data-duration-ms="9000"></div></body></html>`;
    const version = await api<ContentVersion>("POST", `/api/contents/${reel.id}/versions`, {
      origin: "generated",
      slides: [slide(html)],
    });
    expect(version.status, JSON.stringify(version.body)).toBe(201);
    // Not shared yet: nothing.
    expect((await localOrLan(`/api/client/media/${video.id}`, client.token)).status).toBe(404);
    await share(reel.id);
    const detail = ClientContent.parse(
      (await call("GET", `/api/client/contents/${reel.id}`, client.headers())).body,
    );
    expect(detail.slides[0]).toMatchObject({ imageAssetId: cover.id, videoAssetId: video.id });
    expect(detail.coverAssetId).toBe(cover.id);
    expect((await localOrLan(`/api/client/media/${video.id}`, client.token)).status).toBe(200);
    expect((await localOrLan(`/api/client/media/${cover.id}`, client.token)).status).toBe(200);
  });
});

describe("client calendar and results", () => {
  it("shows scheduled times of shared and agency-scheduled posts of its brands", async () => {
    const { a, sharedA, draftA, client } = await world();
    const social = await createAccount(a.id);
    for (const post of [sharedA, draftA]) {
      const approved = await api<Content>("POST", `/api/contents/${post.content.id}/approve`, {
        hash: post.version.contentHash,
        acknowledgeChecks: true,
      });
      expect(approved.status, JSON.stringify(approved.body)).toBe(200);
      const scheduled = await api("POST", "/api/schedules", {
        contentId: post.content.id,
        socialAccountId: social.id,
        scheduledAt: new Date(Date.now() + 2 * 86_400_000).toISOString(),
      });
      expect(scheduled.status, JSON.stringify(scheduled.body)).toBe(201);
    }
    const cal = ClientCalendar.parse(
      (await call("GET", "/api/client/calendar", client.headers())).body,
    );
    // A scheduled post reaches the customer whether or not it was sent (automatic share).
    expect(
      cal.items
        .map((i) => [i.contentId, i.status, i.platform])
        .sort((x, y) => String(x[0]).localeCompare(String(y[0]))),
    ).toEqual(
      [
        [sharedA.content.id, "scheduled", "instagram"],
        [draftA.content.id, "scheduled", "instagram"],
      ].sort((x, y) => String(x[0]).localeCompare(String(y[0]))),
    );
    const detail = ClientContent.parse(
      (await call("GET", `/api/client/contents/${sharedA.content.id}`, client.headers())).body,
    );
    expect(detail.state).toBe("scheduled");
    expect(detail.schedules).toHaveLength(1);
    expectCode(
      await call(
        "GET",
        `/api/client/calendar?from=2026-01-01T00:00:00.000Z&to=2026-12-31T00:00:00.000Z`,
        client.headers(),
      ),
      400,
      "validation_error",
    );

    // Published, with statistics: counted in the totals; listed because it was shared.
    const scheduleId = (
      await env.DB.prepare("select id from schedules where content_id = ?")
        .bind(sharedA.content.id)
        .first<{ id: string }>()
    )?.id as string;
    const now = Date.now();
    await env.DB.batch([
      env.DB.prepare(
        "update schedules set status = 'published', published_at = ?, permalink = 'https://instagram.com/p/x' where id = ?",
      ).bind(now - 3_600_000, scheduleId),
      env.DB.prepare("update contents set status = 'published' where id = ?").bind(
        sharedA.content.id,
      ),
      env.DB.prepare(
        `insert into post_insights (schedule_id, brand_id, content_id, social_account_id, platform,
         external_post_id, status, metrics, updated_at) values (?, ?, ?, ?, 'instagram', ?, 'ok', ?, ?)`,
      ).bind(
        scheduleId,
        a.id,
        sharedA.content.id,
        social.id,
        newId(),
        JSON.stringify({ reach: 120, likes: 10, comments: 2 }),
        now,
      ),
    ]);
    const perf = ClientPerformance.parse(
      (await call("GET", "/api/client/performance", client.headers())).body,
    );
    expect(perf.posts).toBe(1);
    expect(perf.totals).toMatchObject({ reach: 120, likes: 10, comments: 2, saves: null });
    expect(perf.top.map((t) => [t.contentId, t.title, t.permalink])).toEqual([
      [sharedA.content.id, "Hasat duyurusu", "https://instagram.com/p/x"],
    ]);
    const published = ClientContent.parse(
      (await call("GET", `/api/client/contents/${sharedA.content.id}`, client.headers())).body,
    );
    expect(published.state).toBe("published");
    expectCode(
      await call("POST", `/api/client/contents/${sharedA.content.id}/approve`, client.headers(), {
        contentHash: sharedA.version.contentHash,
      }),
      409,
      "conflict",
    );
  });

  it("answers 404 for another brand's calendar and results", async () => {
    const { b, client } = await world();
    for (const path of ["/api/client/calendar", "/api/client/performance"]) {
      expectCode(await call("GET", `${path}?brandId=${b.id}`, client.headers()), 404, "not_found");
    }
  });
});

describe("client accounts", () => {
  it("needs at least one brand and can be listed by brand", async () => {
    const brand = await createBrand();
    expectCode(
      await call("POST", "/api/users", LOCAL, {
        name: "Boş",
        email: `${uniq("bos")}@example.com`,
        role: "client",
        brandIds: [],
      }),
      400,
      "validation_error",
    );
    const client = await account("client", [brand.id]);
    expectCode(
      await call("PATCH", `/api/users/${client.user.id}`, LOCAL, { brandIds: [] }),
      400,
      "validation_error",
    );
    const list = await call<UserList>("GET", `/api/users?role=client&brandId=${brand.id}`, LOCAL);
    expect(list.body.items.map((u) => u.id)).toEqual([client.user.id]);
  });

  it("audits invite acceptance and stops a disabled customer at once", async () => {
    const brand = await createBrand();
    const client = await account("client", [brand.id]);
    expect((await auditOf(client.user.id, "user")).map((e) => e.action)).toEqual(
      expect.arrayContaining(["user.create", "user.invite_accept"]),
    );
    expect((await call("GET", "/api/client/brands", client.headers())).status).toBe(200);
    await call("PATCH", `/api/users/${client.user.id}`, LOCAL, { disabled: true });
    expectCode(await call("GET", "/api/client/brands", client.headers()), 401, "unauthorized");
  });

  it("lets any account delete itself with its password, except the last owner", async () => {
    const brand = await createBrand();
    const client = await account("client", [brand.id]);
    expectCode(
      await call("POST", "/api/auth/account/delete", client.headers(), {
        password: "yanlis-parola",
      }),
      401,
      "unauthorized",
    );
    expect(
      (await call("POST", "/api/auth/account/delete", client.headers(), { password: PASSWORD }))
        .status,
    ).toBe(204);
    expectCode(await call("GET", "/api/auth/me", client.headers()), 401, "unauthorized");
    expect(
      (
        await env.DB.prepare("select count(*) as n from users where id = ?")
          .bind(client.user.id)
          .first<{
            n: number;
          }>()
      )?.n,
    ).toBe(0);
    expect((await auditOf(client.user.id, "user")).map((e) => e.action)).toContain(
      "user.self_delete",
    );

    // Owners: the last enabled one stays.
    await env.DB.prepare("update users set disabled_at = ? where role = 'owner'")
      .bind(Date.now())
      .run();
    const first = await account("owner", [], "Sahip 1");
    expectCode(
      await call("POST", "/api/auth/account/delete", first.headers(), { password: PASSWORD }),
      409,
      "conflict",
    );
    const second = await account("owner", [], "Sahip 2");
    expect(
      (await call("POST", "/api/auth/account/delete", first.headers(), { password: PASSWORD }))
        .status,
    ).toBe(204);
    expectCode(
      await call("POST", "/api/auth/account/delete", second.headers(), { password: PASSWORD }),
      409,
      "conflict",
    );
  });
});

async function localOrLan(path: string, token: string) {
  return exports.default.fetch(`${BASE}${path}`, { headers: { ...lan(), ...bearer(token) } });
}

async function upload(
  token: string,
  brandId: string,
  bytes: Uint8Array<ArrayBuffer>,
  type: string,
  name: string,
  note?: string,
) {
  const form = new FormData();
  form.set("brandId", brandId);
  if (note) form.set("note", note);
  form.set("file", new File([bytes], name, { type }));
  const res = await exports.default.fetch(`${BASE}/api/client/uploads`, {
    method: "POST",
    headers: { ...lan(), ...bearer(token) },
    body: form,
  });
  const text = await res.text();
  return {
    status: res.status,
    body: res.headers.get("content-type")?.includes("json") ? JSON.parse(text) : text,
  };
}
