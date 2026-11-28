import { env, exports } from "cloudflare:workers";
import {
  type AuditEntry,
  ClientContent,
  ClientContentList,
  ClientFeedbackList,
  ClientFeedbackPage,
  ClientShareStatus,
  type Content,
  ContentList,
  type ContentVersion,
  type SessionIssued,
  type UserWithInvite,
} from "@studio/contract";
import { beforeEach, describe, expect, it } from "vitest";
import { resetAutoShareRuns } from "../src/lib/client-scope.ts";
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
 * Sending posts to the brand's customers from the agency side (2026-11-29): send / withdraw /
 * send again, the share summary on the owner's post list (`Content.clientShare`, brand-scoped in
 * the SQL), the customer's "Onay bekleyenler" (approval + pending only), verbal approvals
 * ("Müşteri onayladı (sözlü)"), the Admin's brand scope, and that a customer's approval is never
 * required to schedule or publish.
 */

const PASSWORD = "dogru-parola-123";
let ipCounter = 0;
const lan = () => ({
  "CF-Connecting-IP": `10.53.${Math.floor(ipCounter / 250)}.${(ipCounter++ % 250) + 1}`,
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

function expectCode(res: Res<unknown>, status: number, code: string, what = "") {
  expect(res.status, `${what} ${JSON.stringify(res.body)}`).toBe(status);
  expect((res.body as { error: { code: string } }).error.code).toBe(code);
}

async function account(role: "client" | "member", brandIds: string[]) {
  const created = await call<UserWithInvite>("POST", "/api/users", LOCAL, {
    name: role === "client" ? "Ayşe Müşteri" : "Kuzen Admin",
    email: `${uniq(role)}@example.com`,
    role,
    brandIds,
  });
  expect(created.status, JSON.stringify(created.body)).toBe(201);
  const accepted = await call<SessionIssued>("POST", "/api/auth/invites/accept", lan(), {
    token: created.body.invite.token,
    password: PASSWORD,
    deviceName: "Telefon",
    platform: "ios",
  });
  expect(accepted.status, JSON.stringify(accepted.body)).toBe(200);
  const token = accepted.body.token;
  return { user: created.body.user, headers: () => ({ ...lan(), ...bearer(token) }) };
}

async function renderedPost(brandId: string, title = "İç başlık") {
  const render = await uploadFile(brandId, await solidPng(4, 4), "image/png", "render.png");
  const content = await createContent(brandId, { title, caption: "Hasat başladı!" });
  const version = await newVersion(content.id, render.id);
  return { content, version, render };
}

async function newVersion(contentId: string, renderId?: string) {
  const res = await api<ContentVersion>("POST", `/api/contents/${contentId}/versions`, {
    origin: "generated",
    slides: [slide(`<html><body>${uniq("s")}</body></html>`)],
    ...(renderId ? { renderedAssetIds: [renderId] } : {}),
  });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  return res.body;
}

async function share(
  contentId: string,
  body: Record<string, unknown> = {},
  headers: Record<string, string> = LOCAL,
) {
  const res = await call<ClientShareStatus>(
    "POST",
    `/api/contents/${contentId}/client-share`,
    headers,
    body,
  );
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  return ClientShareStatus.parse(res.body);
}

async function ownerList(brandId: string, headers: Record<string, string> = LOCAL) {
  const res = await call<ContentList>("GET", `/api/contents?brandId=${brandId}&limit=100`, headers);
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  return ContentList.parse(res.body).items;
}

async function ownerPost(id: string, headers: Record<string, string> = LOCAL): Promise<Content> {
  const res = await call<Content>("GET", `/api/contents/${id}`, headers);
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  return res.body;
}

async function clientList(headers: Record<string, string>, state?: string) {
  const res = await call<ClientContentList>(
    "GET",
    `/api/client/contents?limit=100${state ? `&state=${state}` : ""}`,
    headers,
  );
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  return ClientContentList.parse(res.body).items;
}

async function auditActions(entityId: string): Promise<string[]> {
  const res = await api<{ items: AuditEntry[] }>(
    "GET",
    `/api/audit-log?entityType=content&entityId=${encodeURIComponent(entityId)}&limit=100`,
  );
  expect(res.status).toBe(200);
  return res.body.items.map((e) => e.action);
}

const setStatus = (id: string, status: string) =>
  env.DB.prepare("update contents set status = ? where id = ?").bind(status, id).run();

beforeEach(async () => {
  await env.DB.prepare("delete from rate_limits").run();
  resetAutoShareRuns();
});

describe("sending to the customer (agency side)", () => {
  it("sends, shows the decision on the owner's list, goes stale, sends again and withdraws", async () => {
    const brand = await createBrand();
    const client = await account("client", [brand.id]);
    const post = await renderedPost(brand.id);
    // Not sent: null on the list and the post.
    expect((await ownerList(brand.id)).find((c) => c.id === post.content.id)?.clientShare).toBe(
      null,
    );

    const sent = await share(post.content.id, { mode: "approval", message: "Bakar mısın?" });
    expect(sent).toMatchObject({ state: "pending", stale: false, visible: true });
    expect(sent.decisionSource).toBeNull();
    let item = (await ownerList(brand.id)).find((c) => c.id === post.content.id);
    expect(item?.clientShare).toMatchObject({
      mode: "approval",
      state: "pending",
      stale: false,
      decisionSource: null,
      visible: true,
      unansweredNotes: 0,
    });

    // The customer asks for changes: the owner's list shows it, with one unanswered note.
    const changes = await call(
      "POST",
      `/api/client/contents/${post.content.id}/request-changes`,
      client.headers(),
      { body: "Logo daha büyük olsun" },
    );
    expect(changes.status, JSON.stringify(changes.body)).toBe(200);
    item = (await ownerList(brand.id)).find((c) => c.id === post.content.id);
    expect(item?.clientShare).toMatchObject({
      state: "changes_requested",
      decisionSource: "client",
      unansweredNotes: 1,
    });
    // The agency answers: nothing waits any more.
    const reply = await call("POST", `/api/contents/${post.content.id}/client-feedback`, LOCAL, {
      body: "Düzeltiyoruz",
    });
    expect(reply.status, JSON.stringify(reply.body)).toBe(201);
    expect((await ownerPost(post.content.id)).clientShare?.unansweredNotes).toBe(0);

    // A new version: the customer still sees the old one; the owner sees "stale".
    await newVersion(post.content.id);
    expect((await ownerPost(post.content.id)).clientShare).toMatchObject({
      stale: true,
      state: "changes_requested",
    });

    // Sending again resets the decision and is no longer stale.
    const again = await share(post.content.id, { mode: "approval" });
    expect(again).toMatchObject({ state: "pending", stale: false, decidedAt: null });
    expect((await ownerPost(post.content.id)).clientShare).toMatchObject({
      state: "pending",
      stale: false,
      decisionSource: null,
    });
    // The customer approves: "Müşteri onayladı".
    const detail = ClientContent.parse(
      (await call("GET", `/api/client/contents/${post.content.id}`, client.headers())).body,
    );
    const approved = await call(
      "POST",
      `/api/client/contents/${post.content.id}/approve`,
      client.headers(),
      { contentHash: detail.contentHash },
    );
    expect(approved.status, JSON.stringify(approved.body)).toBe(200);
    expect((await ownerPost(post.content.id)).clientShare).toMatchObject({
      state: "approved",
      decisionSource: "client",
    });

    // Withdraw: gone for the customer and on the list.
    const withdrawn = await call("DELETE", `/api/contents/${post.content.id}/client-share`, LOCAL);
    expect(withdrawn.status).toBe(204);
    expect((await ownerPost(post.content.id)).clientShare).toBeNull();
    expectCode(
      await call("GET", `/api/client/contents/${post.content.id}`, client.headers()),
      404,
      "not_found",
    );
  });

  it("refuses a post without a version, and shows the delta of share changes", async () => {
    const brand = await createBrand();
    const empty = await createContent(brand.id);
    expectCode(
      await call("POST", `/api/contents/${empty.id}/client-share`, LOCAL, {}),
      409,
      "conflict",
    );
    expectCode(
      await call("POST", `/api/contents/${empty.id}/client-share/verbal-approval`, LOCAL, {}),
      409,
      "conflict",
    );
    const post = await renderedPost(brand.id);
    const first = await call<ContentList>(
      "GET",
      `/api/contents?brandId=${brand.id}&updatedSince=0&limit=100`,
      LOCAL,
    );
    expect(first.status, JSON.stringify(first.body)).toBe(200);
    const token = ContentList.parse(first.body).syncToken;
    expect(token).toBeTruthy();
    await new Promise((r) => setTimeout(r, 5));
    await share(post.content.id);
    const delta = ContentList.parse(
      (
        await call<ContentList>(
          "GET",
          `/api/contents?brandId=${brand.id}&updatedSince=${encodeURIComponent(token ?? "")}&limit=100`,
          LOCAL,
        )
      ).body,
    );
    expect(delta.items.map((c) => c.id)).toContain(post.content.id);
    expect(delta.items.find((c) => c.id === post.content.id)?.clientShare?.state).toBe("pending");
  });
});

describe("the customer's Onay bekleyenler", () => {
  it("holds only posts sent for approval and waiting; change requests separately", async () => {
    const brand = await createBrand();
    const client = await account("client", [brand.id]);
    const waiting = await renderedPost(brand.id);
    const info = await renderedPost(brand.id);
    const auto = await renderedPost(brand.id);
    const revise = await renderedPost(brand.id);
    await share(waiting.content.id, { mode: "approval" });
    await share(info.content.id, { mode: "info" });
    await share(revise.content.id, { mode: "approval" });
    await setStatus(auto.content.id, "approved"); // automatic "info" share
    const r = await call(
      "POST",
      `/api/client/contents/${revise.content.id}/request-changes`,
      client.headers(),
      { body: "Rengi değişsin" },
    );
    expect(r.status).toBe(200);

    const all = await clientList(client.headers());
    expect(all.map((i) => i.id)).toEqual(
      expect.arrayContaining([waiting.content.id, info.content.id, auto.content.id]),
    );
    const awaiting = await clientList(client.headers(), "awaiting_approval");
    expect(awaiting.map((i) => i.id)).toEqual([waiting.content.id]);
    const changes = await clientList(client.headers(), "changes_requested");
    expect(changes.map((i) => i.id)).toEqual([revise.content.id]);
    expect(all.find((i) => i.id === info.content.id)?.state).toBe("shared");
    expect(all.find((i) => i.id === auto.content.id)?.state).toBe("shared");
    // The owner sees which shares are automatic (no tile label for those).
    expect((await ownerPost(auto.content.id)).clientShare).toMatchObject({
      mode: "info",
      automatic: true,
    });
    expect((await ownerPost(info.content.id)).clientShare).toMatchObject({
      mode: "info",
      automatic: false,
    });
  });
});

describe("verbal approvals", () => {
  it("records a verbal approval on a sent post: approved, by the agency, audited", async () => {
    const brand = await createBrand();
    const client = await account("client", [brand.id]);
    const post = await renderedPost(brand.id);
    await share(post.content.id, { mode: "approval" });
    const res = await call<ClientShareStatus>(
      "POST",
      `/api/contents/${post.content.id}/client-share/verbal-approval`,
      LOCAL,
      { note: "Telefonda onayladı" },
    );
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(ClientShareStatus.parse(res.body)).toMatchObject({
      state: "approved",
      decisionSource: "agency",
      decisionNote: "Telefonda onayladı",
      visible: true,
      stale: false,
    });
    expect((await ownerPost(post.content.id)).clientShare).toMatchObject({
      state: "approved",
      decisionSource: "agency",
    });
    expect(await auditActions(post.content.id)).toContain("client.verbal_approval");

    // The customer sees it approved, marked as the agency's record (not their own approval).
    const item = (await clientList(client.headers())).find((i) => i.id === post.content.id);
    expect(item).toMatchObject({ state: "approved", decisionSource: "agency" });
    expect((await clientList(client.headers(), "awaiting_approval")).map((i) => i.id)).toEqual([]);
    const thread = ClientFeedbackList.parse(
      (await call("GET", `/api/client/contents/${post.content.id}/feedback`, client.headers()))
        .body,
    ).items;
    expect(thread.at(-1)).toMatchObject({
      kind: "approved",
      author: { kind: "agency" },
      body: "Telefonda onayladı",
    });

    // The customer may still ask for changes; then the decision is theirs.
    const changes = await call(
      "POST",
      `/api/client/contents/${post.content.id}/request-changes`,
      client.headers(),
      { body: "Bir şey daha" },
    );
    expect(changes.status).toBe(200);
    expect((await ownerPost(post.content.id)).clientShare).toMatchObject({
      state: "changes_requested",
      decisionSource: "client",
    });
  });

  it("keeps a verbal approval of a post never sent away from the customer until it is settled", async () => {
    const brand = await createBrand();
    const client = await account("client", [brand.id]);
    const post = await renderedPost(brand.id);
    const res = await call<ClientShareStatus>(
      "POST",
      `/api/contents/${post.content.id}/client-share/verbal-approval`,
      LOCAL,
      {},
    );
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(ClientShareStatus.parse(res.body)).toMatchObject({
      state: "approved",
      decisionSource: "agency",
      visible: false,
    });
    expect((await ownerPost(post.content.id)).clientShare).toMatchObject({
      state: "approved",
      decisionSource: "agency",
      visible: false,
    });
    // No automatic share: nothing for the customer (list, post, media, thread).
    expect((await clientList(client.headers())).map((i) => i.id)).not.toContain(post.content.id);
    expectCode(
      await call("GET", `/api/client/contents/${post.content.id}`, client.headers()),
      404,
      "not_found",
    );
    expectCode(
      await call("GET", `/api/client/media/${post.render.id}`, client.headers()),
      404,
      "not_found",
    );
    expectCode(
      await call("GET", `/api/client/contents/${post.content.id}/feedback`, client.headers()),
      404,
      "not_found",
    );
    // Settled by the agency: the customer sees it, approved by the agency's record.
    await setStatus(post.content.id, "approved");
    resetAutoShareRuns();
    const item = (await clientList(client.headers())).find((i) => i.id === post.content.id);
    expect(item).toMatchObject({ state: "approved", decisionSource: "agency" });
  });

  it("refuses when the customer already approved this version", async () => {
    const brand = await createBrand();
    const client = await account("client", [brand.id]);
    const post = await renderedPost(brand.id);
    const sent = await share(post.content.id);
    const ok = await call(
      "POST",
      `/api/client/contents/${post.content.id}/approve`,
      client.headers(),
      { contentHash: sent.contentHash },
    );
    expect(ok.status).toBe(200);
    expectCode(
      await call(
        "POST",
        `/api/contents/${post.content.id}/client-share/verbal-approval`,
        LOCAL,
        {},
      ),
      409,
      "conflict",
    );
  });
});

describe("no customer approval gate", () => {
  it("schedules and publishes posts the customer has not approved or asked to change", async () => {
    const brand = await createBrand();
    const client = await account("client", [brand.id]);
    const social = await createAccount(brand.id);
    for (const decision of ["pending", "changes_requested"] as const) {
      const post = await renderedPost(brand.id);
      await share(post.content.id, { mode: "approval" });
      if (decision === "changes_requested") {
        const r = await call(
          "POST",
          `/api/client/contents/${post.content.id}/request-changes`,
          client.headers(),
          { body: "Değişsin" },
        );
        expect(r.status).toBe(200);
      }
      const approved = await api<Content>("POST", `/api/contents/${post.content.id}/approve`, {
        hash: post.version.contentHash,
        acknowledgeChecks: true,
      });
      expect(approved.status, JSON.stringify(approved.body)).toBe(200);
      const scheduled = await api("POST", "/api/schedules", {
        contentId: post.content.id,
        socialAccountId: social.id,
        scheduledAt: new Date(Date.now() + 86_400_000).toISOString(),
      });
      expect(scheduled.status, JSON.stringify(scheduled.body)).toBe(201);
      const now = await api("POST", "/api/schedules/publish-now", {
        contentId: post.content.id,
        socialAccountIds: [social.id],
      });
      expect(now.status, JSON.stringify(now.body)).toBeLessThan(300);
    }
  });
});

describe("an Admin and customer shares", () => {
  it("sends, records verbal approvals and reads notes on its brand only; another brand is 404", async () => {
    const a = await createBrand({ name: "Adminin markası" });
    const b = await createBrand({ name: "Başka marka" });
    const admin = await account("member", [a.id]);
    const clientB = await account("client", [b.id]);
    const inA = await renderedPost(a.id);
    const inB = await renderedPost(b.id);
    await share(inB.content.id, { mode: "approval" });
    const note = await call(
      "POST",
      `/api/client/contents/${inB.content.id}/comments`,
      clientB.headers(),
      { body: "B markasının notu" },
    );
    expect(note.status).toBe(201);

    // Its own brand: like the owner.
    const sent = await share(inA.content.id, { mode: "info" }, admin.headers());
    expect(sent.mode).toBe("info");
    const verbal = await call(
      "POST",
      `/api/contents/${inA.content.id}/client-share/verbal-approval`,
      admin.headers(),
      { note: "Yüz yüze" },
    );
    expect(verbal.status, JSON.stringify(verbal.body)).toBe(200);
    expect(ClientShareStatus.parse(verbal.body).decidedBy).toBe("Kuzen Admin");

    // Another brand's post: 404 on every share route, nothing changed.
    const h = admin.headers;
    for (const [method, path, body] of [
      ["POST", `/api/contents/${inB.content.id}/client-share`, { mode: "approval" }],
      ["GET", `/api/contents/${inB.content.id}/client-share`, undefined],
      ["DELETE", `/api/contents/${inB.content.id}/client-share`, undefined],
      ["POST", `/api/contents/${inB.content.id}/client-share/verbal-approval`, {}],
      ["POST", `/api/contents/${inB.content.id}/client-feedback`, { body: "x" }],
    ] as const) {
      expectCode(await call(method, path, h(), body), 404, "not_found", `${method} ${path}`);
    }
    expect((await ownerPost(inB.content.id)).clientShare).toMatchObject({
      state: "pending",
      decisionSource: null,
    });

    // The list: its brand's summaries only, never another brand's posts.
    const res = await call<ContentList>("GET", "/api/contents?limit=100", h());
    expect(res.status).toBe(200);
    const items = ContentList.parse(res.body).items;
    expect(items.every((c) => c.brandId === a.id)).toBe(true);
    expect(items.find((c) => c.id === inA.content.id)?.clientShare?.decisionSource).toBe("agency");
    expect(items.map((c) => c.id)).not.toContain(inB.content.id);
    expectCode(await call("GET", `/api/contents?brandId=${b.id}&limit=100`, h()), 404, "not_found");

    // The note inbox: its brand only.
    const inbox = ClientFeedbackPage.parse(
      (await call("GET", "/api/client-feedback?limit=100", h())).body,
    );
    expect(inbox.items.map((f) => f.contentId)).not.toContain(inB.content.id);
    expect(inbox.items.map((f) => f.contentId)).toContain(inA.content.id);
    expectCode(await call("GET", `/api/client-feedback?brandId=${b.id}`, h()), 404, "not_found");
  });
});
