import { abortAllDurableObjects, runInDurableObject } from "cloudflare:test";
import { env, exports } from "cloudflare:workers";
import {
  CLOUD_API_WORKER_ID,
  CLOUD_NO_GEMINI_KEY_NOTICE,
  type Content,
  decodeMessage,
  encodeMessage,
  type Job,
  MAC_WORKER_FEATURES,
  type MessageList,
  macNeededNotice,
  type ProtocolMessage,
  REELS_NEED_MAC_NOTICE,
  type UserMessageResult,
  WECRA_NEEDS_MAC_NOTICE,
  type WorkerToHubMessage,
  type WorkerTokenIssued,
} from "@studio/contract";
import { beforeEach, describe, expect, it } from "vitest";
import { CLOUD_CHAT_TOOLS, CLOUD_QUEUED_FOR_MAC } from "../../src/cloud-run/chat.ts";
import { cloudApiVerdict } from "../../src/cloud-run/eligibility.ts";
import type { CloudRunner } from "../../src/cloud-run/runner.ts";
import { createDb } from "../../src/db/client.ts";
import { saveKey } from "../../src/lib/ai-keys.ts";
import { bearer, CLOUD_BASE, call, signedIn } from "./cloud-helpers.ts";

/*
 * Bulut kipi, Mac kapalı (bağlı worker yok), konteyner yok. 2026-12-04'ten beri (Aşama 1, maliyet
 * temizliği) bulutta hiçbir üretim yok: API'nin kendi koşucusu (src/cloud-run) yalnızca sohbet
 * turunu Gemini anahtarıyla yanıtlar. Her `content.generate` (HTML post da) Mac'i bekler ve sohbete
 * açık bir Türkçe not düşülür; Mac bağlıyken her iş bugünkü gibi Mac'e gider. Gemini sahte: dışarı
 * hiçbir istek çıkmaz.
 */

const runner = () => env.CLOUD_RUNNER.getByName("cloud");
const hub = () => env.HUB.getByName("main");

beforeEach(async () => {
  await abortAllDurableObjects();
  await env.DB.prepare("delete from rate_limits").run();
  await env.DB.prepare("delete from ai_keys").run();
  await env.DB.prepare(
    "update jobs set status = 'cancelled', lease_expires_at = null where status in ('queued', 'running')",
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
    models: ["gemini-2.5-flash", "gemini-2.5-flash-image"],
  });
}

interface GeminiBody {
  tools?: unknown;
  generationConfig?: { responseMimeType?: string; responseModalities?: string[] };
}

const reply = (parts: unknown[]) =>
  Response.json({
    candidates: [{ content: { role: "model", parts } }],
    usageMetadata: { promptTokenCount: 120, candidatesTokenCount: 40 },
    modelVersion: "gemini-2.5-flash",
  });

/** A fake Gemini: chat rounds answer with `chat` in order. */
function fakeGemini(chat: unknown[][] = [[{ text: "Tamam." }]]) {
  const calls: { url: string; body: GeminiBody }[] = [];
  const queue = [...chat];
  const fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input);
    if (!url.startsWith("https://generativelanguage.googleapis.com/")) {
      throw new Error(`unexpected outbound request: ${url}`);
    }
    const body = JSON.parse(String(init?.body)) as GeminiBody;
    calls.push({ url, body });
    return reply(queue.shift() ?? [{ text: "Tamam." }]);
  }) as typeof globalThis.fetch;
  return { fetch, calls };
}

async function setRunner(overrides: CloudRunner["overrides"]) {
  await runInDurableObject(runner(), async (instance: CloudRunner) => {
    instance.overrides = { sleep: async () => {}, ...overrides };
  });
}

async function jobRow(id: string) {
  return env.DB.prepare(
    "select status, worker_id, progress_message, error, output from jobs where id = ?",
  )
    .bind(id)
    .first<{
      status: string;
      worker_id: string | null;
      progress_message: string | null;
      error: string | null;
      output: string | null;
    }>();
}

async function waitFor<T>(read: () => Promise<T>, done: (v: T) => boolean, ms = 8_000) {
  const deadline = Date.now() + ms;
  for (;;) {
    const value = await read();
    if (done(value)) return value;
    if (Date.now() > deadline) throw new Error(`timed out; last: ${JSON.stringify(value)}`);
    await new Promise((r) => setTimeout(r, 50));
  }
}

async function brandAndPost(token: string, type: "post" | "reel" = "post") {
  const o = bearer(token);
  const brand = await call<{ id: string }>("POST", "/api/brands", o, {
    name: "Bulut Markası",
    slug: `bulut-${crypto.randomUUID().slice(0, 8)}`,
  });
  expect(brand.status, JSON.stringify(brand.body)).toBe(201);
  const content = await call<Content>("POST", "/api/contents", o, {
    brandId: brand.body.id,
    type,
    title: "Hasat",
    targetPlatforms: ["instagram"],
  });
  expect(content.status, JSON.stringify(content.body)).toBe(201);
  const conversation = await call<{ id: string }>("POST", "/api/conversations", o, {
    brandId: brand.body.id,
  });
  expect(conversation.status, JSON.stringify(conversation.body)).toBe(201);
  return {
    brandId: brand.body.id,
    contentId: content.body.id,
    conversationId: conversation.body.id,
  };
}

async function createJob(token: string, body: Record<string, unknown>): Promise<Job> {
  const res = await call<Job>("POST", "/api/jobs", bearer(token), body);
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  return res.body;
}

async function messageTexts(token: string, conversationId: string): Promise<string[]> {
  const res = await call<MessageList>(
    "GET",
    `/api/conversations/${conversationId}/messages`,
    bearer(token),
  );
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  return res.body.items.flatMap((m) => m.parts.flatMap((p) => (p.type === "text" ? [p.text] : [])));
}

async function runnerAlarm(): Promise<number | null> {
  return runInDurableObject(runner(), (_i, state) => state.storage.getAlarm());
}

/** A Mac worker (its own swt_ token) that announces chat and generation. */
async function connectMac(ownerToken: string) {
  const minted = await call<WorkerTokenIssued>("POST", "/api/workers/tokens", bearer(ownerToken), {
    name: "Mac",
  });
  expect(minted.status, JSON.stringify(minted.body)).toBe(201);
  const res = await exports.default.fetch(`${CLOUD_BASE}/api/hub`, {
    headers: {
      Upgrade: "websocket",
      ...bearer(minted.body.token),
      "CF-Connecting-IP": "203.0.113.60",
    },
  });
  const ws = res.webSocket;
  if (!ws) throw new Error(`no webSocket: ${res.status}`);
  const inbox: ProtocolMessage[] = [];
  ws.addEventListener("message", (event) => {
    const decoded = decodeMessage(event.data);
    if (decoded.ok) inbox.push(decoded.message);
  });
  ws.accept();
  const send = (m: WorkerToHubMessage) => ws.send(encodeMessage(m));
  let seq = 0;
  const sync = async () => {
    const ts = 70_000 + ++seq;
    send({ type: "ping", ts });
    const deadline = Date.now() + 3_000;
    for (;;) {
      const i = inbox.findIndex((m) => m.type === "pong" && m.ts === ts);
      if (i >= 0) return inbox.splice(0, i + 1).slice(0, -1);
      if (Date.now() > deadline) throw new Error("no pong");
      await new Promise((r) => setTimeout(r, 20));
    }
  };
  send({
    type: "hello",
    protocolVersion: 1,
    workerId: "mac-1",
    capabilities: ["chat.turn", "content.generate", "content.render"],
    concurrency: 1,
    features: [...MAC_WORKER_FEATURES],
  });
  await sync();
  return { ws, sync };
}

describe("cloud runner: the Mac is off", () => {
  it("never makes an HTML post in the cloud: it waits for the Mac and the chat says why", async () => {
    const owner = await signedIn("owner");
    await storeGeminiKey();
    const gemini = fakeGemini();
    await setRunner({ fetch: gemini.fetch });
    const { contentId, conversationId } = await brandAndPost(owner.token);
    const job = await createJob(owner.token, {
      type: "content.generate",
      contentId,
      payload: { brief: "Yeni hasat duyurusu", conversationId },
    });

    const waiting = await waitFor(
      () => jobRow(job.id),
      (r) => r?.progress_message != null,
    );
    expect(waiting?.status).toBe("queued");
    expect(waiting?.worker_id).toBeNull();
    expect(waiting?.progress_message).toBe("Bekliyor: Mac'teki Studio açılınca üretilecek");
    const texts = await waitFor(
      () => messageTexts(owner.token, conversationId),
      (t) => t.length > 0,
    );
    expect(texts).toEqual([macNeededNotice("content.generate", [])]);
    // The cloud never touched it: no Gemini call, no runner wake-up, nothing to take.
    expect(gemini.calls).toHaveLength(0);
    expect(await runnerAlarm()).toBeNull();
    expect(await hub().cloudTake()).toBeNull();
    expect((await jobRow(job.id))?.status).toBe("queued");
  });

  it("only chat turns are cloud work (Aşama 1: no production in the cloud)", () => {
    const ctx = { geminiReady: true };
    expect(cloudApiVerdict({ type: "chat.turn", payload: {}, requirements: [] }, ctx)).toEqual({
      ok: true,
    });
    for (const type of ["content.generate", "content.render", "image.generate", "media.convert"]) {
      expect(cloudApiVerdict({ type, payload: {}, requirements: [] }, ctx)).toEqual({
        ok: false,
        why: "type",
      });
    }
    // The owner's chat has read tools, the plan card, the Mac queue and the schedule tools that
    // only ask for confirmation (cloud-chat-tools.test.ts); no production tool.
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
  });

  it("answers a chat turn and queues an asked-for post for the Mac", async () => {
    const owner = await signedIn("owner");
    await storeGeminiKey();
    const gemini = fakeGemini([
      [
        {
          functionCall: {
            id: "c1",
            name: "queue_for_mac",
            args: { brief: "Hasat duyurusu", title: "Hasat" },
          },
        },
      ],
      [{ text: CLOUD_QUEUED_FOR_MAC }],
    ]);
    await setRunner({ fetch: gemini.fetch });
    const { conversationId } = await brandAndPost(owner.token);
    const sent = await call<UserMessageResult>(
      "POST",
      `/api/conversations/${conversationId}/messages`,
      bearer(owner.token),
      { text: "Hasat için bir post hazırla" },
    );
    expect(sent.status, JSON.stringify(sent.body)).toBe(201);
    const turnJob = sent.body.run.jobId as string;

    const turn = await waitFor(
      () => jobRow(turnJob),
      (r) => r?.status === "succeeded" || r?.status === "failed",
    );
    expect(turn?.status, turn?.error ?? "").toBe("succeeded");
    expect(turn?.worker_id).toBe(CLOUD_API_WORKER_ID);
    const run = await env.DB.prepare("select status, model from agent_runs where job_id = ?")
      .bind(turnJob)
      .first<{ status: string; model: string | null }>();
    expect(run?.status).toBe("completed");

    // The tool queued a normal content.generate, which waits for the Mac (the cloud never takes it).
    const post = await waitFor(
      () =>
        env.DB.prepare(
          "select id, status, worker_id, progress_message from jobs where type = 'content.generate' order by id desc limit 1",
        ).first<{
          id: string;
          status: string;
          worker_id: string | null;
          progress_message: string | null;
        }>(),
      (r) => r?.progress_message != null,
    );
    expect(post).toMatchObject({
      status: "queued",
      worker_id: null,
      progress_message: "Bekliyor: Mac'teki Studio açılınca üretilecek",
    });
    expect(await hub().cloudTake()).toBeNull();

    const texts = await messageTexts(owner.token, conversationId);
    expect(texts).toContain(CLOUD_QUEUED_FOR_MAC);
    // Only the two chat rounds went to Gemini (with Studio's tools); no design, no image call.
    expect(gemini.calls).toHaveLength(2);
    expect(gemini.calls.filter((c) => c.body.tools)).toHaveLength(2);
  });

  it("queues a Reels for the Mac: the job waits and the chat says why", async () => {
    const owner = await signedIn("owner");
    await storeGeminiKey();
    const gemini = fakeGemini();
    await setRunner({ fetch: gemini.fetch });
    const { contentId, conversationId } = await brandAndPost(owner.token, "reel");
    const job = await createJob(owner.token, {
      type: "content.generate",
      contentId,
      payload: { brief: "Hasat videosu", type: "reel", reel: {}, conversationId },
    });
    const waiting = await waitFor(
      () => jobRow(job.id),
      (r) => r?.progress_message != null,
    );
    expect(waiting?.status).toBe("queued");
    expect(waiting?.worker_id).toBeNull();
    expect(waiting?.progress_message).toBe(`Bekliyor: ${REELS_NEED_MAC_NOTICE}`);
    const texts = await waitFor(
      () => messageTexts(owner.token, conversationId),
      (t) => t.length > 0,
    );
    expect(texts).toEqual([REELS_NEED_MAC_NOTICE]);
    // The cloud never touched it: no Gemini call, no runner wake-up for it.
    expect(gemini.calls).toHaveLength(0);
    expect((await jobRow(job.id))?.status).toBe("queued");
  });

  it("queues a Wecra post for the Mac with its own notice", async () => {
    const owner = await signedIn("owner");
    await storeGeminiKey();
    const gemini = fakeGemini();
    await setRunner({ fetch: gemini.fetch });
    const { contentId, conversationId } = await brandAndPost(owner.token);
    const job = await createJob(owner.token, {
      type: "content.generate",
      contentId,
      payload: {
        brief: "Hasat",
        engine: "wecra",
        engineSource: "requested",
        conversationId,
      },
    });
    const waiting = await waitFor(
      () => jobRow(job.id),
      (r) => r?.progress_message != null,
    );
    expect(waiting?.status).toBe("queued");
    expect(waiting?.progress_message).toBe(`Bekliyor: ${WECRA_NEEDS_MAC_NOTICE}`);
    expect(await messageTexts(owner.token, conversationId)).toEqual([WECRA_NEEDS_MAC_NOTICE]);
    expect(gemini.calls).toHaveLength(0);
  });

  it("a chat turn with no Gemini key waits and says so", async () => {
    const owner = await signedIn("owner");
    const gemini = fakeGemini();
    await setRunner({ fetch: gemini.fetch });
    const { conversationId } = await brandAndPost(owner.token);
    const sent = await call<UserMessageResult>(
      "POST",
      `/api/conversations/${conversationId}/messages`,
      bearer(owner.token),
      { text: "Merhaba" },
    );
    expect(sent.status, JSON.stringify(sent.body)).toBe(201);
    const row = await waitFor(
      () => jobRow(sent.body.run.jobId as string),
      (r) => r?.progress_message != null,
    );
    expect(row?.status).toBe("queued");
    expect(row?.progress_message).toBe(`Bekliyor: ${CLOUD_NO_GEMINI_KEY_NOTICE}`);
    const texts = await messageTexts(owner.token, conversationId);
    expect(texts).toContain(CLOUD_NO_GEMINI_KEY_NOTICE);
    expect(gemini.calls).toHaveLength(0);
    expect(await runnerAlarm()).toBeNull();
  });
});

describe("cloud runner: the Mac is on", () => {
  it("gives everything to the Mac; the cloud runner is never woken", async () => {
    const owner = await signedIn("owner");
    await storeGeminiKey();
    const gemini = fakeGemini();
    await setRunner({ fetch: gemini.fetch });
    const mac = await connectMac(owner.token);
    const { contentId, conversationId } = await brandAndPost(owner.token);
    const post = await createJob(owner.token, {
      type: "content.generate",
      contentId,
      payload: { brief: "Hasat", conversationId },
    });
    const reel = await createJob(owner.token, {
      type: "content.generate",
      contentId,
      payload: { brief: "Video", type: "reel", reel: {}, conversationId },
    });
    const frames = await mac.sync();
    const dispatched = frames.flatMap((m) => (m.type === "job.dispatch" ? [m.job.id] : []));
    // One slot: the post goes to the Mac at once, the Reels waits for the Mac's slot (not the cloud).
    expect(dispatched).toEqual([post.id]);
    expect((await jobRow(post.id))?.worker_id).toBe("mac-1");
    const waitingReel = await jobRow(reel.id);
    expect(waitingReel).toMatchObject({
      status: "queued",
      worker_id: null,
      progress_message: null,
    });
    // No notice in the chat, no cloud work, no Gemini call.
    expect(await messageTexts(owner.token, conversationId)).toEqual([]);
    expect(await runnerAlarm()).toBeNull();
    const taken = await hub().cloudTake();
    expect(taken).toBeNull();
    expect(gemini.calls).toHaveLength(0);
    mac.ws.close();
  });
});

describe("in-process principal", () => {
  it("cannot be claimed over the network", async () => {
    const res = await call("GET", "/api/worker/ai/credentials", {
      "X-Studio-Run": "x",
      via: "studio-cloud-runner",
    });
    expect(res.status).toBe(401);
  });
});
