import { abortAllDurableObjects, runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import {
  ApiError,
  type ClientConversation,
  type ClientMessageResult,
  type Content,
  type ContentVersion,
  type Message,
  type MessageList,
  type Schedule,
  type SocialAccount,
  type UserMessageResult,
} from "@studio/contract";
import { beforeEach, describe, expect, it } from "vitest";
import { inProcessClientForRun, inProcessFetch } from "../../src/cloud-run/api-client.ts";
import {
  CLIENT_REQUEST_FORWARDED,
  CLOUD_CHAT_TOOLS,
  CLOUD_CLIENT_CHAT_TOOLS,
  CLOUD_QUEUED_FOR_MAC,
} from "../../src/cloud-run/chat.ts";
import type { CloudRunner } from "../../src/cloud-run/runner.ts";
import { createDb } from "../../src/db/client.ts";
import { saveKey } from "../../src/lib/ai-keys.ts";
import { bearer, call, signedIn } from "./cloud-helpers.ts";

/*
 * Aşama 8, bulut sohbet araçları (Mac kapalı, Gemini sahte). Sahip ve Admin: zamanlamaları okur,
 * tarih değiştirme ve iptal yalnızca onay kartıyla (kart "Evet" ile cevaplanınca, cevabın turu
 * uygular). Üretim istekleri aynalama açıkken `mac_requests`'e gider, hiçbir yerde iki kez
 * üretilmez. Müşteri: kendi markasının postlarını ve takvimini okur, üretim isteğini ajansa iletir;
 * tarih değiştiremez, iptal edemez, başka markaya ulaşamaz.
 */

const runner = () => env.CLOUD_RUNNER.getByName("cloud");
const hub = () => env.HUB.getByName("main");

beforeEach(async () => {
  await abortAllDurableObjects();
  await env.DB.prepare("delete from rate_limits").run();
  await env.DB.prepare("delete from ai_keys").run();
  await env.DB.prepare("delete from mirror_tokens").run();
  await env.DB.prepare("delete from mac_requests").run();
  await env.DB.prepare(
    "update jobs set status = 'cancelled', lease_expires_at = null where status in ('queued', 'running')",
  ).run();
  await env.DB.prepare(
    "update agent_runs set status = 'cancelled' where status in ('queued', 'running')",
  ).run();
  for (const stub of [hub(), runner()]) {
    await runInDurableObject(stub, async (_i, state) => {
      await state.storage.deleteAlarm();
      await state.storage.deleteAll();
    });
  }
});

async function storeGeminiKey() {
  await saveKey(createDb(env.DB), env, "gemini", "AIza-test-key-0123456789", {
    valid: true,
    detail: "ok",
    models: ["gemini-2.5-flash"],
  });
}

interface GeminiBody {
  tools?: { functionDeclarations: { name: string }[] }[];
  contents: { role: string; parts: { text?: string }[] }[];
}

/** A fake Gemini answering the chat rounds in order (across turns). */
function fakeGemini(rounds: unknown[][]) {
  const calls: GeminiBody[] = [];
  const queue = [...rounds];
  const fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input);
    if (!url.startsWith("https://generativelanguage.googleapis.com/")) {
      throw new Error(`unexpected outbound request: ${url}`);
    }
    calls.push(JSON.parse(String(init?.body)) as GeminiBody);
    return Response.json({
      candidates: [{ content: { role: "model", parts: queue.shift() ?? [{ text: "Tamam." }] } }],
      usageMetadata: { promptTokenCount: 100, candidatesTokenCount: 20 },
    });
  }) as typeof globalThis.fetch;
  return { fetch, calls };
}

async function setRunner(fetch: typeof globalThis.fetch) {
  await runInDurableObject(runner(), async (instance: CloudRunner) => {
    instance.overrides = { sleep: async () => {}, fetch };
  });
}

const fn = (name: string, args: Record<string, unknown> = {}) => [
  { functionCall: { id: `c-${name}`, name, args } },
];

async function waitFor<T>(read: () => Promise<T>, done: (v: T) => boolean, ms = 10_000) {
  const deadline = Date.now() + ms;
  for (;;) {
    const value = await read();
    if (done(value)) return value;
    if (Date.now() > deadline) throw new Error(`timed out; last: ${JSON.stringify(value)}`);
    await new Promise((r) => setTimeout(r, 50));
  }
}

async function runFinished(jobId: string) {
  const row = await waitFor(
    () =>
      env.DB.prepare("select status, error from jobs where id = ?")
        .bind(jobId)
        .first<{ status: string; error: string | null }>(),
    (r) => r?.status === "succeeded" || r?.status === "failed",
  );
  expect(row?.status, row?.error ?? "").toBe("succeeded");
}

/** A brand with an approved post scheduled on LinkedIn an hour from now (no worker connected). */
async function scheduledPost(token: string, name = "Bulut Markası") {
  const o = bearer(token);
  const brand = await call<{ id: string }>("POST", "/api/brands", o, {
    name,
    slug: `bulut-${crypto.randomUUID().slice(0, 8)}`,
  });
  expect(brand.status, JSON.stringify(brand.body)).toBe(201);
  const content = await call<Content>("POST", "/api/contents", o, {
    brandId: brand.body.id,
    type: "post",
    title: "Hasat duyurusu",
    targetPlatforms: ["linkedin"],
    caption: "Merhaba",
  });
  const version = await call<ContentVersion>(
    "POST",
    `/api/contents/${content.body.id}/versions`,
    o,
    {
      origin: "generated",
      slides: [{ html: "<html><body>x</body></html>", width: 1080, height: 1350 }],
    },
  );
  await call("POST", `/api/contents/${content.body.id}/approve`, o, {
    hash: version.body.contentHash,
    acknowledgeChecks: true,
  });
  const account = await call<SocialAccount>("POST", "/api/social-accounts", o, {
    brandId: brand.body.id,
    platform: "linkedin",
    handle: "@bulut",
    externalId: `urn:li:person:${crypto.randomUUID().slice(0, 8)}`,
  });
  await call("PUT", `/api/social-accounts/${account.body.id}/token`, o, {
    accessToken: "AQX-bulut",
  });
  const at = Math.floor((Date.now() + 3_600_000) / 60_000) * 60_000;
  const s = await call<Schedule>("POST", "/api/schedules", o, {
    contentId: content.body.id,
    socialAccountId: account.body.id,
    scheduledAt: new Date(at).toISOString(),
  });
  expect(s.status, JSON.stringify(s.body)).toBe(201);
  const conversation = await call<{ id: string }>("POST", "/api/conversations", o, {
    brandId: brand.body.id,
  });
  expect(conversation.status, JSON.stringify(conversation.body)).toBe(201);
  return {
    brandId: brand.body.id,
    content: content.body,
    version: version.body,
    schedule: s.body,
    conversationId: conversation.body.id,
  };
}

async function scheduleRow(id: string) {
  return env.DB.prepare(
    "select status, scheduled_at, rev, rev_source, cancelled_at from schedules where id = ?",
  )
    .bind(id)
    .first<{
      status: string;
      scheduled_at: number;
      rev: number;
      rev_source: string | null;
      cancelled_at: number | null;
    }>();
}

async function messages(token: string, conversationId: string): Promise<Message[]> {
  const res = await call<MessageList>(
    "GET",
    `/api/conversations/${conversationId}/messages`,
    bearer(token),
  );
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  return res.body.items;
}

async function send(token: string, conversationId: string, text: string) {
  const sent = await call<UserMessageResult>(
    "POST",
    `/api/conversations/${conversationId}/messages`,
    bearer(token),
    { text },
  );
  expect(sent.status, JSON.stringify(sent.body)).toBe(201);
  await runFinished(sent.body.run.jobId as string);
}

/** The confirmation card of the conversation still waiting for an answer. */
async function lastCard(token: string, conversationId: string) {
  for (const m of await messages(token, conversationId)) {
    const part = m.parts.find((p) => p.type === "question" && p.answer === null);
    if (part && part.type === "question") return { messageId: m.id, question: part };
  }
  throw new Error("no open card");
}

async function answer(token: string, conversationId: string, optionId: "yes" | "no") {
  const { messageId, question } = await lastCard(token, conversationId);
  const res = await call<{ run: { jobId: string | null } | null }>(
    "POST",
    `/api/conversations/${conversationId}/messages/${messageId}/answer`,
    bearer(token),
    { questionId: question.questionId, optionIds: [optionId] },
  );
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  const jobId = res.body.run?.jobId;
  expect(jobId).toBeTruthy();
  await runFinished(jobId as string);
}

/** Marks a Mac as mirroring to this cloud (a used mirror token). */
async function mirroring() {
  const now = Date.now();
  await env.DB.prepare(
    "insert into mirror_tokens (id, name, token_hash, created_at, last_seen_at) values (?, 'Mac', ?, ?, ?)",
  )
    .bind(crypto.randomUUID(), crypto.randomUUID(), now, now)
    .run();
}

describe("cloud chat tools: owner", () => {
  it("lists the owner's and the customer's tools", () => {
    expect(CLOUD_CHAT_TOOLS.map((t) => t.name)).toEqual([
      "list_brands",
      "get_brand",
      "list_contents",
      "propose_plan",
      "queue_for_mac",
      "list_schedules",
      "reschedule",
      "cancel_schedule",
      "approval_status",
    ]);
    expect(CLOUD_CLIENT_CHAT_TOOLS.map((t) => t.name)).toEqual([
      "list_my_posts",
      "my_publish_calendar",
      "request_production",
    ]);
  });

  it("moves a schedule only after the card is answered yes", async () => {
    const owner = await signedIn("owner");
    await storeGeminiKey();
    const { schedule, conversationId } = await scheduledPost(owner.token);
    const from = Date.parse(schedule.scheduledAt);
    const to = from + 24 * 3_600_000;
    const gemini = fakeGemini([
      fn("list_schedules"),
      fn("reschedule", { scheduleId: schedule.id, scheduledAt: new Date(to).toISOString() }),
      [{ text: "Onay kartını gönderdim." }],
      [{ text: "Tarih değişti." }],
    ]);
    await setRunner(gemini.fetch);
    const before = await scheduleRow(schedule.id);

    await send(owner.token, conversationId, "Hasat postunu bir gün ileri al");
    // The tool only wrote a card: nothing moved.
    expect(await scheduleRow(schedule.id)).toEqual(before);
    const { question } = await lastCard(owner.token, conversationId);
    expect(question.questionId.startsWith(`crs:${schedule.id}:`)).toBe(true);
    expect(question.options.map((o) => o.id)).toEqual(["yes", "no"]);
    // list_schedules gave the model the schedule.
    const listed = JSON.stringify(gemini.calls[1]?.contents);
    expect(listed).toContain(schedule.id);
    expect(listed).toContain("Hasat duyurusu");

    await answer(owner.token, conversationId, "yes");
    const after = await scheduleRow(schedule.id);
    expect(after?.status).toBe("pending");
    expect(after?.scheduled_at).toBe(to);
    expect(after?.rev).toBe((before?.rev ?? 0) + 1);
    expect(after?.rev_source).toBe("cloud");
    // The answer's turn told the model what happened.
    expect(JSON.stringify(gemini.calls.at(-1)?.contents)).toContain("Onay kartı cevaplandı");
    const steps = (await messages(owner.token, conversationId))
      .flatMap((m) => m.parts)
      .filter((p) => p.type === "tool_step" && p.name === "reschedule");
    expect(steps.map((p) => (p.type === "tool_step" ? p.label : ""))).toContain(
      "Yayın tarihi değişti",
    );
  });

  it("cancels only on yes; no leaves the schedule as it was", async () => {
    const owner = await signedIn("owner");
    await storeGeminiKey();
    const { schedule, conversationId } = await scheduledPost(owner.token);
    const gemini = fakeGemini([
      fn("cancel_schedule", { scheduleId: schedule.id }),
      [{ text: "Onaylarsan iptal edeceğim." }],
      [{ text: "Vazgeçtin, dokunmadım." }],
      fn("cancel_schedule", { scheduleId: schedule.id }),
      [{ text: "Onaylarsan iptal edeceğim." }],
      [{ text: "İptal edildi." }],
    ]);
    await setRunner(gemini.fetch);

    await send(owner.token, conversationId, "Bu paylaşımı iptal et");
    expect((await scheduleRow(schedule.id))?.status).toBe("pending");
    await answer(owner.token, conversationId, "no");
    expect((await scheduleRow(schedule.id))?.status).toBe("pending");

    await send(owner.token, conversationId, "Yine de iptal et");
    await answer(owner.token, conversationId, "yes");
    const row = await scheduleRow(schedule.id);
    expect(row?.status).toBe("cancelled");
    expect(row?.rev_source).toBe("cloud");
  });

  it("approval_status reads the customer's decision", async () => {
    const owner = await signedIn("owner");
    await storeGeminiKey();
    const { content, conversationId } = await scheduledPost(owner.token);
    await call("POST", `/api/contents/${content.id}/client-share`, bearer(owner.token), {
      title: "Müşteri başlığı",
    });
    const gemini = fakeGemini([fn("approval_status"), [{ text: "Müşteri bekliyor." }]]);
    await setRunner(gemini.fetch);
    await send(owner.token, conversationId, "Onay durumu ne?");
    const reply = JSON.stringify(gemini.calls[1]?.contents);
    expect(reply).toContain(content.id);
    expect(reply).toContain('"state":"pending"');
  });

  it("queue_for_mac writes mac_requests while a Mac mirrors; no job, nothing made twice", async () => {
    const owner = await signedIn("owner");
    await storeGeminiKey();
    await mirroring();
    const { brandId, conversationId } = await scheduledPost(owner.token);
    const gemini = fakeGemini([
      fn("queue_for_mac", { brief: "Kış hasadı", title: "Kış", type: "reel" }),
      [{ text: CLOUD_QUEUED_FOR_MAC }],
    ]);
    await setRunner(gemini.fetch);
    const jobsBefore = await env.DB.prepare(
      "select count(*) as n from jobs where type = 'content.generate'",
    ).first<{ n: number }>();

    await send(owner.token, conversationId, "Kış hasadı için bir Reels");
    const request = await env.DB.prepare(
      "select brand_id, kind, payload, requested_by_kind, conversation_id, status from mac_requests",
    ).first<Record<string, string>>();
    expect(request).toMatchObject({
      brand_id: brandId,
      kind: "content.generate",
      requested_by_kind: "owner",
      conversation_id: conversationId,
      status: "queued",
    });
    expect(JSON.parse(request?.payload ?? "{}")).toMatchObject({
      brief: "Kış hasadı",
      title: "Kış",
      type: "reel",
    });
    const jobsAfter = await env.DB.prepare(
      "select count(*) as n from jobs where type = 'content.generate'",
    ).first<{ n: number }>();
    expect(jobsAfter?.n).toBe(jobsBefore?.n);
  });
});

describe("cloud chat tools: scope", () => {
  it("an Admin's turn reaches only its own brand", async () => {
    const owner = await signedIn("owner");
    const mine = await scheduledPost(owner.token, "Admin Markası");
    const other = await scheduledPost(owner.token, "Başka Marka");
    const admin = await signedIn("member");
    await env.DB.prepare("insert into user_brands (user_id, brand_id, created_at) values (?, ?, ?)")
      .bind(admin.userId, mine.brandId, Date.now())
      .run();
    // No Gemini key: the turn waits; the test plays the runner with the run's own client.
    const conversation = await call<{ id: string }>(
      "POST",
      "/api/conversations",
      bearer(admin.token),
      {
        brandId: mine.brandId,
      },
    );
    expect(conversation.status, JSON.stringify(conversation.body)).toBe(201);
    const sent = await call<UserMessageResult>(
      "POST",
      `/api/conversations/${conversation.body.id}/messages`,
      bearer(admin.token),
      { text: "Merhaba" },
    );
    expect(sent.status, JSON.stringify(sent.body)).toBe(201);
    const runId = sent.body.run.id;
    await env.DB.prepare("update agent_runs set status = 'running' where id = ?").bind(runId).run();
    await mirroring();
    const api = inProcessClientForRun(
      inProcessFetch(env, () => {}),
      runId,
    );

    expect((await api.schedules.get(mine.schedule.id)).id).toBe(mine.schedule.id);
    await expect(api.schedules.get(other.schedule.id)).rejects.toMatchObject({ status: 404 });
    await expect(
      api.schedules.update(other.schedule.id, {
        scheduledAt: new Date(Date.now() + 7_200_000).toISOString(),
      }),
    ).rejects.toMatchObject({ status: 404 });
    await expect(
      api.workerTurns.macRequest(runId, { brandId: other.brandId, brief: "x" }),
    ).rejects.toMatchObject({ status: 404 });
    const queued = await api.workerTurns.macRequest(runId, { brief: "Kendi markam" });
    expect(queued).toMatchObject({ queued: true, brandId: mine.brandId });
    const row = await env.DB.prepare(
      "select requested_by, requested_by_kind from mac_requests where id = ?",
    )
      .bind(queued.requestId)
      .first();
    expect(row).toEqual({ requested_by: admin.userId, requested_by_kind: "member" });
  });

  it("without a mirroring Mac the owner's request is not written (the legacy job path)", async () => {
    const owner = await signedIn("owner");
    const { conversationId } = await scheduledPost(owner.token);
    const sent = await call<UserMessageResult>(
      "POST",
      `/api/conversations/${conversationId}/messages`,
      bearer(owner.token),
      { text: "Merhaba" },
    );
    const runId = sent.body.run.id;
    await env.DB.prepare("update agent_runs set status = 'running' where id = ?").bind(runId).run();
    const api = inProcessClientForRun(
      inProcessFetch(env, () => {}),
      runId,
    );
    expect(await api.workerTurns.macRequest(runId, { brief: "x" })).toMatchObject({
      queued: false,
      requestId: null,
      reason: "mirror_off",
    });
    expect(
      (await env.DB.prepare("select count(*) as n from mac_requests").first<{ n: number }>())?.n,
    ).toBe(0);
  });
});

describe("cloud chat tools: customer", () => {
  async function customerWorld() {
    const owner = await signedIn("owner");
    const mine = await scheduledPost(owner.token, "Müşteri Markası");
    const other = await scheduledPost(owner.token, "Başka Marka");
    for (const p of [mine, other]) {
      const shared = await call(
        "POST",
        `/api/contents/${p.content.id}/client-share`,
        bearer(owner.token),
        {
          title: `Gönderilen ${p.brandId.slice(-4)}`,
        },
      );
      expect(shared.status, JSON.stringify(shared.body)).toBe(200);
    }
    const customer = await signedIn("client");
    await env.DB.prepare("insert into user_brands (user_id, brand_id, created_at) values (?, ?, ?)")
      .bind(customer.userId, mine.brandId, Date.now())
      .run();
    const conversation = await call<ClientConversation>(
      "POST",
      "/api/client/conversations",
      bearer(customer.token),
      { brandId: mine.brandId },
    );
    expect(conversation.status, JSON.stringify(conversation.body)).toBe(201);
    return { owner, mine, other, customer, conversationId: conversation.body.id };
  }

  it("Gemini answers with the customer's own posts and forwards a production request", async () => {
    const { mine, other, customer, conversationId } = await customerWorld();
    await storeGeminiKey();
    const gemini = fakeGemini([
      fn("list_my_posts"),
      fn("my_publish_calendar"),
      fn("request_production", { brief: "Yılbaşı postu", type: "post" }),
      // A tool the customer does not have: refused, nothing changes.
      fn("reschedule", { scheduleId: mine.schedule.id, scheduledAt: "2027-01-02T10:00" }),
      [{ text: CLIENT_REQUEST_FORWARDED }],
    ]);
    await setRunner(gemini.fetch);
    const before = await scheduleRow(mine.schedule.id);
    const sent = await call<ClientMessageResult>(
      "POST",
      `/api/client/conversations/${conversationId}/messages`,
      bearer(customer.token),
      { text: "Postlarım ne durumda? Bir de yılbaşı postu istiyorum." },
    );
    expect(sent.status, JSON.stringify(sent.body)).toBe(201);
    const run = await waitFor(
      () =>
        env.DB.prepare(
          "select r.job_id as job from agent_runs r where r.conversation_id = ? order by r.id desc",
        )
          .bind(conversationId)
          .first<{ job: string }>(),
      (r) => !!r?.job,
    );
    await runFinished(run?.job as string);

    // The customer's tools only (no agency tool was offered).
    const offered = gemini.calls[0]?.tools?.[0]?.functionDeclarations.map((d) => d.name);
    expect(offered).toEqual(["list_my_posts", "my_publish_calendar", "request_production"]);
    // Own brand only.
    const seen = JSON.stringify(gemini.calls.map((c) => c.contents));
    expect(seen).toContain(mine.content.id);
    expect(seen).not.toContain(other.content.id);
    // The request went to the Mac's queue, for the conversation's brand, as the customer's.
    const request = await env.DB.prepare(
      "select brand_id, requested_by, requested_by_kind, status from mac_requests",
    ).first();
    expect(request).toEqual({
      brand_id: mine.brandId,
      requested_by: customer.userId,
      requested_by_kind: "client",
      status: "queued",
    });
    // Nothing was produced and the date did not move.
    expect(await scheduleRow(mine.schedule.id)).toEqual(before);
    expect(seen).toContain("bu sohbette olmayan araç");
  });

  it("a customer's turn can neither move nor cancel a schedule, nor reach another brand", async () => {
    const { mine, other, customer, conversationId } = await customerWorld();
    const sent = await call<ClientMessageResult>(
      "POST",
      `/api/client/conversations/${conversationId}/messages`,
      bearer(customer.token),
      { text: "Merhaba" },
    );
    expect(sent.status, JSON.stringify(sent.body)).toBe(201);
    const runId = (
      await env.DB.prepare("select id from agent_runs where conversation_id = ?")
        .bind(conversationId)
        .first<{ id: string }>()
    )?.id as string;
    await env.DB.prepare("update agent_runs set status = 'running' where id = ?").bind(runId).run();
    const api = inProcessClientForRun(
      inProcessFetch(env, () => {}),
      runId,
    );
    const later = new Date(Date.now() + 7_200_000).toISOString();
    for (const attempt of [
      () => api.schedules.update(mine.schedule.id, { scheduledAt: later }),
      () => api.schedules.cancel(mine.schedule.id),
      () => api.schedules.list({ brandId: mine.brandId }),
      () => api.contents.list({ brandId: other.brandId }),
    ]) {
      const error = await attempt().catch((e: unknown) => e);
      expect(error).toBeInstanceOf(ApiError);
      expect((error as ApiError).status).toBe(403);
    }
    // Its own reads see its brand only, whatever it names.
    const posts = await api.workerTurns.client.contents(runId);
    expect(posts.items.map((p) => p.id)).toEqual([mine.content.id]);
    const queued = await api.workerTurns.macRequest(runId, {
      brandId: other.brandId,
      brief: "Başka markaya",
    });
    expect(queued).toMatchObject({ queued: true, brandId: mine.brandId });
    expect((await scheduleRow(mine.schedule.id))?.status).toBe("pending");
  });
});
