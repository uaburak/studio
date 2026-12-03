import { env, exports } from "cloudflare:workers";
import {
  AgentRunList,
  ClientContentList,
  type ClientConversation,
  ClientConversationList,
  type ClientConversationStreamMessage,
  ClientConversationSummary,
  ClientFeedbackList,
  ClientMessageList,
  ClientMessageResult,
  type ClientShareStatus,
  type ContentVersion,
  Conversation,
  ConversationList,
  decodeClientConversationStreamMessage,
  Message,
  MessageList,
  type SessionIssued,
  TurnContext,
  type UserWithInvite,
} from "@studio/contract";
import { beforeEach, describe, expect, it } from "vitest";
import { BASE, createBrand, createContent, LOCAL, slide, uniq } from "./helpers.ts";
import { solidPng, uploadFile } from "./lifecycle-helpers.ts";

/*
 * Customer conversations (client-chat.ts): a `client` account sees and writes only in the
 * customer conversations of its brands (never owner chats, never other brands), in reduced
 * shapes, live too; the agency reads them and answers; the agent of such a conversation runs in
 * customer mode and the API refuses production, approval, scheduling… from its runs.
 */

const PASSWORD = "dogru-parola-123";
let ipCounter = 0;
const lan = () => ({
  "CF-Connecting-IP": `10.43.${Math.floor(ipCounter / 250)}.${(ipCounter++ % 250) + 1}`,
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

function expectCode(res: Res<unknown>, status: number, code: string) {
  expect(res.status, JSON.stringify(res.body)).toBe(status);
  expect((res.body as { error: { code: string } }).error.code).toBe(code);
}

async function account(brandIds: string[], name = "Ayşe") {
  const created = await call<UserWithInvite>("POST", "/api/users", LOCAL, {
    name,
    email: `${uniq("musteri")}@example.com`,
    role: "client",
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
  return { user: created.body.user, token, headers: () => ({ ...lan(), ...bearer(token) }) };
}

async function sharedPost(brandId: string, title = "Hasat duyurusu") {
  const content = await createContent(brandId, { title: "İç başlık", caption: "Hasat!" });
  const version = await call<ContentVersion>(
    "POST",
    `/api/contents/${content.id}/versions`,
    LOCAL,
    {
      origin: "generated",
      slides: [slide(`<html><body>${uniq("s")}</body></html>`)],
    },
  );
  expect(version.status, JSON.stringify(version.body)).toBe(201);
  const shared = await call<ClientShareStatus>(
    "POST",
    `/api/contents/${content.id}/client-share`,
    LOCAL,
    { title },
  );
  expect(shared.status, JSON.stringify(shared.body)).toBe(200);
  return content;
}

async function world() {
  const a = await createBrand({ name: "Marka A" });
  const b = await createBrand({ name: "Marka B" });
  const client = await account([a.id]);
  const clientB = await account([b.id], "Mehmet");
  const ownerChat = await call<Conversation>("POST", "/api/conversations", LOCAL, {
    brandId: a.id,
    title: "İç strateji",
  });
  expect(ownerChat.status).toBe(201);
  return { a, b, client, clientB, ownerChat: ownerChat.body };
}

async function openClientConversation(headers: Record<string, string>, brandId: string) {
  const res = await call<ClientConversation>("POST", "/api/client/conversations", headers, {
    brandId,
  });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  return res.body;
}

async function clientSend(headers: Record<string, string>, id: string, text: string) {
  const res = await call<ClientMessageResult>(
    "POST",
    `/api/client/conversations/${id}/messages`,
    headers,
    { text },
  );
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  return ClientMessageResult.parse(res.body);
}

async function latestRunId(conversationId: string): Promise<string> {
  const res = await call<AgentRunList>("GET", `/api/conversations/${conversationId}/runs`, LOCAL);
  expect(res.status).toBe(200);
  const run = AgentRunList.parse(res.body).items[0];
  if (!run) throw new Error("no run");
  return run.id;
}

async function startRun(runId: string) {
  const res = await call<TurnContext>("POST", `/api/worker/runs/${runId}/start`, WORKER(), {
    attempt: 1,
  });
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  return TurnContext.parse(res.body);
}

beforeEach(async () => {
  await env.DB.prepare("delete from rate_limits").run();
});

describe("customer conversations: scope", () => {
  it("lets a customer open, list, read and write only its brand's customer conversations", async () => {
    const { a, b, client, clientB, ownerChat } = await world();
    const conv = await openClientConversation(client.headers(), a.id);
    expect(conv.brandId).toBe(a.id);
    expect(conv.agentBusy).toBe(false);
    // Another brand: 404 (not 403), as for every customer route.
    expectCode(
      await call("POST", "/api/client/conversations", client.headers(), { brandId: b.id }),
      404,
      "not_found",
    );
    const sent = await clientSend(client.headers(), conv.id, "Gelecek haftanın postları hazır mı?");
    expect(sent.agentReplying).toBe(true);
    expect(sent.message.author).toBe("client");

    const list = ClientConversationList.parse(
      (await call("GET", "/api/client/conversations", client.headers())).body,
    );
    expect(list.items.map((c) => c.id)).toContain(conv.id);
    expect(list.items.map((c) => c.id)).not.toContain(ownerChat.id);
    expect(list.items.every((c) => c.brandId === a.id)).toBe(true);
    const page = ClientMessageList.parse(
      (await call("GET", `/api/client/conversations/${conv.id}/messages`, client.headers())).body,
    );
    expect(page.items[0]?.parts[0]).toEqual({
      type: "text",
      text: "Gelecek haftanın postları hazır mı?",
    });
    // The reduced shape: nothing of the owner's (agent session, run, usage…).
    const one = await call("GET", `/api/client/conversations/${conv.id}`, client.headers());
    expect(one.status).toBe(200);
    expect(Object.keys(one.body as object).sort()).toEqual(
      [
        "agentBusy",
        "brandId",
        "createdAt",
        "id",
        "lastActivityAt",
        "lastSeq",
        "status",
        "title",
      ].sort(),
    );

    // The owner's chat and the other brand's customer: 404 on every route.
    for (const [headers, id] of [
      [client.headers(), ownerChat.id],
      [clientB.headers(), conv.id],
    ] as const) {
      expectCode(await call("GET", `/api/client/conversations/${id}`, headers), 404, "not_found");
      expectCode(
        await call("GET", `/api/client/conversations/${id}/messages`, headers),
        404,
        "not_found",
      );
      expectCode(
        await call("POST", `/api/client/conversations/${id}/messages`, headers, { text: "x" }),
        404,
        "not_found",
      );
      const ws = await exports.default.fetch(`${BASE}/api/client/conversations/${id}/stream`, {
        headers: { ...headers, Upgrade: "websocket" },
      });
      expect(ws.status).toBe(404);
    }
    const otherList = ClientConversationList.parse(
      (await call("GET", "/api/client/conversations", clientB.headers())).body,
    );
    expect(otherList.items.map((c) => c.id)).not.toContain(conv.id);
    // The owner's routes stay closed to customers.
    expectCode(await call("GET", "/api/conversations", client.headers()), 403, "forbidden");
    expectCode(
      await call("GET", `/api/conversations/${conv.id}/messages`, client.headers()),
      403,
      "forbidden",
    );
  });

  it("refuses attachments that are not the brand's customer uploads", async () => {
    const { a, client } = await world();
    const conv = await openClientConversation(client.headers(), a.id);
    const asset = await uploadFile(a.id, await solidPng(3, 3), "image/png", "kutuphane.png");
    const res = await call(
      "POST",
      `/api/client/conversations/${conv.id}/messages`,
      client.headers(),
      { text: "Şu dosya", attachmentAssetIds: [asset.id] },
    );
    expectCode(res, 400, "validation_error");
  });
});

describe("customer conversations: the agency", () => {
  it("shows the agency customer messages, a waiting badge, and lets it answer", async () => {
    const { a, client, ownerChat } = await world();
    const conv = await openClientConversation(client.headers(), a.id);
    await clientSend(client.headers(), conv.id, "Logoyu büyütebilir miyiz?");

    // Default owner list: own chats only (unchanged); `audience=client` lists customers'.
    const own = ConversationList.parse((await call("GET", "/api/conversations", LOCAL)).body);
    expect(own.items.map((c) => c.id)).toContain(ownerChat.id);
    expect(own.items.map((c) => c.id)).not.toContain(conv.id);
    const customers = ConversationList.parse(
      (await call("GET", "/api/conversations?audience=client", LOCAL)).body,
    );
    const seen = customers.items.find((c) => c.id === conv.id);
    expect(seen?.audience).toBe("client");
    expect(seen?.clientWaitingSince).toBeTruthy();
    const summary = ClientConversationSummary.parse(
      (await call("GET", "/api/conversations/client-summary", LOCAL)).body,
    );
    expect(summary.waiting.map((w) => w.conversationId)).toContain(conv.id);
    expect(summary.waitingCount).toBeGreaterThanOrEqual(1);

    const messages = MessageList.parse(
      (await call("GET", `/api/conversations/${conv.id}/messages`, LOCAL)).body,
    );
    expect(messages.items[0]?.authorKind).toBe("client");

    // The owner does not talk to the agent here: 409 with a pointer to agency-reply.
    expectCode(
      await call("POST", `/api/conversations/${conv.id}/messages`, LOCAL, { text: "x" }),
      409,
      "conflict",
    );
    // An agency reply: no run, visible to the customer as the agency's, the badge clears.
    const reply = await call<Message>("POST", `/api/conversations/${conv.id}/agency-reply`, LOCAL, {
      text: "Elbette, yarın yeni hâlini paylaşırız.",
    });
    expect(reply.status, JSON.stringify(reply.body)).toBe(201);
    expect(Message.parse(reply.body).authorKind).toBe("agency");
    const after = Conversation.parse(
      (await call("GET", `/api/conversations/${conv.id}`, LOCAL)).body,
    );
    expect(after.clientWaitingSince).toBeNull();
    const clientView = ClientMessageList.parse(
      (await call("GET", `/api/client/conversations/${conv.id}/messages`, client.headers())).body,
    );
    expect(clientView.items[0]?.author).toBe("agency");

    // Mark read without answering.
    await clientSend(client.headers(), conv.id, "Teşekkürler");
    const read = await call<Conversation>(
      "POST",
      `/api/conversations/${conv.id}/client-read`,
      LOCAL,
    );
    expect(read.status).toBe(200);
    expect(Conversation.parse(read.body).clientWaitingSince).toBeNull();

    // Not for the owner's own chats; never for the worker.
    expectCode(
      await call("POST", `/api/conversations/${ownerChat.id}/agency-reply`, LOCAL, { text: "x" }),
      409,
      "conflict",
    );
    expectCode(
      await call("POST", `/api/conversations/${conv.id}/agency-reply`, WORKER(), { text: "x" }),
      403,
      "forbidden",
    );
  });
});

describe("customer conversations: the agent in customer mode", () => {
  it("gives the run no internal context and refuses owner cards, plans and other routes", async () => {
    const { a, client } = await world();
    const visible = await sharedPost(a.id);
    const hidden = await createContent(a.id, { title: "Gizli taslak" });
    const conv = await openClientConversation(client.headers(), a.id);
    await clientSend(client.headers(), conv.id, "Takvimde neler var?");
    const runId = await latestRunId(conv.id);
    const context = await startRun(runId);
    expect(context.conversation.audience).toBe("client");
    expect(context.brandProfile).toBeNull();
    expect(context.openPlan).toBeNull();
    expect(context.brandSkills).toEqual([]);
    expect(context.brandNotes).toBeUndefined();

    const scoped = { ...WORKER(), "X-Studio-Run": runId };
    // Its own customer-scoped views: only what the customer sees.
    const posts = ClientContentList.parse(
      (await call("GET", `/api/worker/runs/${runId}/client/contents`, scoped)).body,
    );
    expect(posts.items.map((p) => p.id)).toEqual([visible.id]);
    expectCode(
      await call("GET", `/api/worker/runs/${runId}/client/contents/${hidden.id}`, scoped),
      404,
      "not_found",
    );
    expect((await call("GET", `/api/worker/runs/${runId}/client/calendar`, scoped)).status).toBe(
      200,
    );
    // Everything else, named with this run: 403 (production, approval, settings, other chats).
    for (const [method, path, body] of [
      ["GET", "/api/contents", undefined],
      ["POST", "/api/jobs", { type: "content.generate", brandId: a.id, payload: {} }],
      ["POST", `/api/contents/${visible.id}/approve`, {}],
      ["PATCH", `/api/conversations/${conv.id}`, { title: "x" }],
      ["GET", `/api/brands/${a.id}`, undefined],
    ] as const) {
      expectCode(await call(method, path, scoped, body), 403, "forbidden");
    }
    // Owner cards and plans are refused in the turn API itself.
    for (const part of [
      {
        type: "consent",
        consentId: "c1",
        tool: "schedule_content",
        title: "Zamanlansın mı?",
        detail: "",
        state: "pending",
      },
      {
        type: "question",
        questionId: "q1",
        prompt: "?",
        mode: "text",
        options: [],
        allowText: true,
      },
    ]) {
      expectCode(
        await call("POST", `/api/worker/runs/${runId}/ops`, scoped, {
          attempt: 1,
          ops: [{ op: "part.set", index: 0, part }],
        }),
        403,
        "forbidden",
      );
    }
    expectCode(
      await call("POST", `/api/worker/runs/${runId}/ops`, scoped, {
        attempt: 1,
        ops: [
          {
            op: "part.set",
            index: 0,
            part: { type: "content_ref", contentId: hidden.id, version: null, note: null },
          },
        ],
      }),
      403,
      "forbidden",
    );
    expectCode(
      await call("PUT", `/api/worker/runs/${runId}/plan`, scoped, {
        attempt: 1,
        title: "Plan",
        periodStart: "2026-12-01",
        periodEnd: "2026-12-31",
        items: [{ date: "2026-12-02", platforms: ["instagram"], contentType: "post", title: "x" }],
      }),
      403,
      "forbidden",
    );
    // Third lock, even without the header: no job reports back to a customer conversation.
    expectCode(
      await call("POST", "/api/jobs", WORKER(), {
        type: "content.generate",
        brandId: a.id,
        payload: { conversationId: conv.id },
      }),
      403,
      "forbidden",
    );
    // Text and a visible post are fine.
    const ok = await call("POST", `/api/worker/runs/${runId}/ops`, scoped, {
      attempt: 1,
      ops: [
        { op: "text.delta", index: 0, seq: 1, text: "Bu hafta bir post yayımlanacak." },
        {
          op: "part.set",
          index: 1,
          part: { type: "content_ref", contentId: visible.id, version: null, note: null },
        },
      ],
    });
    expect(ok.status, JSON.stringify(ok.body)).toBe(200);

    // A change request lands on the post's thread as the customer's.
    const rev = await call("POST", `/api/worker/runs/${runId}/client/revisions`, scoped, {
      contentId: visible.id,
      body: "Logo daha büyük olsun.",
    });
    expect(rev.status, JSON.stringify(rev.body)).toBe(201);
    const thread = ClientFeedbackList.parse(
      (await call("GET", `/api/client/contents/${visible.id}/feedback`, client.headers())).body,
    );
    expect(thread.items.some((f) => f.body === "Logo daha büyük olsun.")).toBe(true);
  });

  it("keeps the customer views closed to runs of owner chats", async () => {
    const { ownerChat } = await world();
    const sent = await call<{ run: { id: string } }>(
      "POST",
      `/api/conversations/${ownerChat.id}/messages`,
      LOCAL,
      { text: "Merhaba" },
    );
    expect(sent.status).toBe(201);
    const runId = sent.body.run.id;
    await startRun(runId);
    expectCode(
      await call("GET", `/api/worker/runs/${runId}/client/contents`, WORKER()),
      403,
      "forbidden",
    );
    // An owner run naming itself keeps every route (owner behaviour unchanged).
    expect(
      (await call("GET", "/api/contents", { ...WORKER(), "X-Studio-Run": runId })).status,
    ).toBe(200);
  });
});

describe("customer conversations: the stream", () => {
  it("sends the customer reduced frames with gap-free seqs", async () => {
    const { a, client } = await world();
    const conv = await openClientConversation(client.headers(), a.id);
    const res = await exports.default.fetch(`${BASE}/api/client/conversations/${conv.id}/stream`, {
      headers: { ...client.headers(), Upgrade: "websocket" },
    });
    expect(res.status).toBe(101);
    const ws = res.webSocket;
    if (!ws) throw new Error("no socket");
    ws.accept();
    const frames: ClientConversationStreamMessage[] = [];
    const raw: string[] = [];
    ws.addEventListener("message", (event) => {
      raw.push(String(event.data));
      const decoded = decodeClientConversationStreamMessage(event.data);
      if (!decoded.ok) throw new Error(decoded.error);
      frames.push(decoded.message);
    });
    const waitFor = async (pred: (f: ClientConversationStreamMessage) => boolean) => {
      const deadline = Date.now() + 3000;
      while (!frames.some(pred)) {
        if (Date.now() > deadline) throw new Error(`timed out: ${JSON.stringify(frames)}`);
        await new Promise((r) => setTimeout(r, 30));
      }
    };
    await waitFor((f) => f.type === "conversation.snapshot");

    await clientSend(client.headers(), conv.id, "Merhaba");
    const runId = await latestRunId(conv.id);
    await startRun(runId);
    const scoped = { ...WORKER(), "X-Studio-Run": runId };
    const ops = await call("POST", `/api/worker/runs/${runId}/ops`, scoped, {
      attempt: 1,
      ops: [
        {
          op: "part.set",
          index: 0,
          part: {
            type: "tool_step",
            id: "t1",
            name: "client_list_posts",
            label: "Postlar listeleniyor…",
            state: "running",
          },
        },
        { op: "text.delta", index: 1, seq: 1, text: "Merhaba! " },
      ],
    });
    expect(ops.status, JSON.stringify(ops.body)).toBe(200);
    const done = await call("POST", `/api/worker/runs/${runId}/complete`, scoped, {
      usage: { costUsd: 0.4273 },
    });
    expect(done.status, JSON.stringify(done.body)).toBe(200);
    await waitFor((f) => f.type === "conversation.updated" && !f.conversation.agentBusy);

    const seqs = frames.flatMap((f) =>
      "seq" in f && f.type !== "conversation.snapshot" && f.type !== "conversation.resumed"
        ? [f.seq]
        : [],
    );
    for (let i = 1; i < seqs.length; i++) expect(seqs[i]).toBe((seqs[i - 1] ?? 0) + 1);
    expect(frames.some((f) => f.type === "event.hidden")).toBe(true);
    const step = frames.find((f) => f.type === "part.added");
    expect(step?.type === "part.added" && step.part).toEqual({
      type: "status",
      label: "Bilgilere bakılıyor…",
      state: "running",
      detail: null,
    });
    // No owner detail leaks: tool names, usage / cost, presence internals.
    const all = raw.join("\n");
    expect(all).not.toContain("client_list_posts");
    expect(all).not.toContain("costUsd");
    // Dört basamak: "0.42" milisaniyeli zaman damgalarında (…10.423Z) rastgele çıkıp testi düşürüyordu.
    expect(all).not.toContain("0.4273");
    expect(all).not.toContain("currentJobs");
    expect(all).not.toContain("agentSession");
    ws.close();
  });
});

describe("customer conversations: messages written while the agent answers", () => {
  async function runs(conversationId: string) {
    const res = await call<AgentRunList>("GET", `/api/conversations/${conversationId}/runs`, LOCAL);
    expect(res.status).toBe(200);
    return AgentRunList.parse(res.body).items;
  }

  async function complete(runId: string) {
    const done = await call("POST", `/api/worker/runs/${runId}/complete`, {
      ...WORKER(),
      "X-Studio-Run": runId,
    });
    expect(done.status, JSON.stringify(done.body)).toBe(200);
  }

  it("answers the waiting customer message with one more turn when the turn ends", async () => {
    const { a, client } = await world();
    const conv = await openClientConversation(client.headers(), a.id);
    const first = await clientSend(client.headers(), conv.id, "Merhaba");
    expect(first.agentReplying).toBe(true);
    const r1 = await latestRunId(conv.id);
    await startRun(r1);
    // Written while the agent answers: no turn yet.
    const second = await clientSend(client.headers(), conv.id, "Bir de takvim?");
    expect(second.agentReplying).toBe(false);
    const third = await clientSend(client.headers(), conv.id, "Bir de sonuçlar?");
    expect(third.agentReplying).toBe(false);
    expect(await runs(conv.id)).toHaveLength(1);

    await complete(r1);
    const after = await runs(conv.id);
    // Exactly one more turn, for the newest waiting message (it reads the whole conversation).
    expect(after).toHaveLength(2);
    const r2 = after.find((r) => r.id !== r1);
    expect(r2?.status).toBe("queued");
    expect(r2?.triggerMessageId).toBe(third.message.id);
    // Finishing the run again (worker retry) starts nothing more.
    await complete(r1);
    expect(await runs(conv.id)).toHaveLength(2);

    // The follow-up turn reads the messages and ends: nothing waits any more.
    await startRun(r2?.id as string);
    await complete(r2?.id as string);
    expect(await runs(conv.id)).toHaveLength(2);
  });

  it("starts no follow-up for messages the turn read or after a cancel", async () => {
    const { a, client } = await world();
    // Written before the queued turn started: the turn reads it, no follow-up.
    const conv = await openClientConversation(client.headers(), a.id);
    await clientSend(client.headers(), conv.id, "Merhaba");
    const r1 = await latestRunId(conv.id);
    await clientSend(client.headers(), conv.id, "Ek soru");
    await startRun(r1);
    await complete(r1);
    expect(await runs(conv.id)).toHaveLength(1);

    // The agency cancels the turn: the waiting message stays for the agency.
    const conv2 = await openClientConversation(client.headers(), a.id);
    await clientSend(client.headers(), conv2.id, "Merhaba");
    const c1 = await latestRunId(conv2.id);
    await startRun(c1);
    await clientSend(client.headers(), conv2.id, "Orada mısınız?");
    const cancel = await call("POST", `/api/agent-runs/${c1}/cancel`, LOCAL);
    expect(cancel.status, JSON.stringify(cancel.body)).toBe(200);
    expect(await runs(conv2.id)).toHaveLength(1);
  });
});
