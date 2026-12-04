import { abortAllDurableObjects, runInDurableObject } from "cloudflare:test";
import { env, exports } from "cloudflare:workers";
import {
  CLOUD_API_WORKER_ID,
  CLOUD_NO_GEMINI_KEY_NOTICE,
  type Content,
  type ContentVersion,
  decodeMessage,
  encodeMessage,
  type Job,
  MAC_WORKER_FEATURES,
  type MessageList,
  type ProtocolMessage,
  REELS_NEED_MAC_NOTICE,
  type UserMessageResult,
  WECRA_NEEDS_MAC_NOTICE,
  type WorkerToHubMessage,
  type WorkerTokenIssued,
} from "@studio/contract";
import { beforeEach, describe, expect, it } from "vitest";
import {
  BROWSER_MONTHLY_BUDGET_MS,
  BrowserQuota,
  BrowserRunRenderer,
  inlineForRender,
  type RenderSlide,
  type SlideRenderer,
} from "../../src/cloud-run/render.ts";
import type { CloudRunner } from "../../src/cloud-run/runner.ts";
import { createDb } from "../../src/db/client.ts";
import { saveKey } from "../../src/lib/ai-keys.ts";
import { bearer, CLOUD_BASE, call, signedIn } from "./cloud-helpers.ts";

/*
 * Bulut kipi, Mac kapalı (bağlı worker yok), konteyner yok (2026-12-04): sohbet ve HTML postları
 * API'nin kendi koşucusu (src/cloud-run) Gemini anahtarıyla yapar; Reels ve Wecra Mac'i bekler ve
 * sohbete açık bir Türkçe not düşülür; Mac bağlıyken her iş bugünkü gibi Mac'e gider; Browser Run
 * kotası dolunca çizim Mac'e kalır. Gemini ve Browser Run sahte: dışarı hiçbir istek çıkmaz.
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

const DESIGN = {
  slides: [
    {
      css: ".h{position:absolute;left:96px;top:240px;font-size:96px;color:var(--color-ink)}",
      body: '<h1 data-layer="headline" data-type="text" data-role="headline" class="h">Hasat başladı</h1>',
    },
  ],
  caption: "Yeni hasat raflarda.",
  hashtags: ["hasat", "#doğal"],
};

const reply = (parts: unknown[]) =>
  Response.json({
    candidates: [{ content: { role: "model", parts } }],
    usageMetadata: { promptTokenCount: 120, candidatesTokenCount: 40 },
    modelVersion: "gemini-2.5-flash",
  });

/** A fake Gemini: designs answer with DESIGN, chat rounds with `chat` in order. */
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
    if (body.generationConfig?.responseMimeType === "application/json") {
      return reply([{ text: JSON.stringify(DESIGN) }]);
    }
    return reply(queue.shift() ?? [{ text: "Tamam." }]);
  }) as typeof globalThis.fetch;
  return { fetch, calls };
}

/** A renderer that "draws" every slide (a few JPEG-looking bytes). */
function fakeRenderer() {
  const rendered: RenderSlide[][] = [];
  const renderer: SlideRenderer = {
    async render(slides) {
      rendered.push([...slides]);
      return slides.map(() => new Uint8Array([0xff, 0xd8, 0xff, 0xd9]));
    },
  };
  return { renderer, rendered };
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
  it("makes an HTML post in the cloud: Gemini design, render, version, caption", async () => {
    const owner = await signedIn("owner");
    await storeGeminiKey();
    const gemini = fakeGemini();
    const draw = fakeRenderer();
    await setRunner({ fetch: gemini.fetch, renderer: draw.renderer });
    const { brandId, contentId, conversationId } = await brandAndPost(owner.token);
    const job = await createJob(owner.token, {
      type: "content.generate",
      contentId,
      payload: { brief: "Yeni hasat duyurusu", conversationId },
    });

    const done = await waitFor(
      () => jobRow(job.id),
      (r) => r?.status === "succeeded" || r?.status === "failed",
    );
    expect(done?.error ?? null).toBeNull();
    expect(done?.status).toBe("succeeded");
    expect(done?.worker_id).toBe(CLOUD_API_WORKER_ID);
    expect(JSON.parse(done?.output ?? "{}")).toMatchObject({ cloud: true, rendered: true });

    // One design call to Gemini (structured), the key from the vault, nothing else outbound.
    expect(gemini.calls).toHaveLength(1);
    expect(gemini.calls[0]?.url).toContain("gemini-2.5-flash:generateContent");
    expect(draw.rendered).toHaveLength(1);

    const version = await call<ContentVersion>(
      "GET",
      `/api/contents/${contentId}/versions/1`,
      bearer(owner.token),
    );
    expect(version.status, JSON.stringify(version.body)).toBe(200);
    expect(version.body.origin).toBe("generated");
    const slide = version.body.slides[0];
    expect(slide?.renderedAssetId).toBeTruthy();
    expect(slide?.html).toContain("data-artboard");
    expect(slide?.html).toContain('href="/brand/brand.css"');
    expect(slide?.html).toContain("Hasat başladı");
    const content = await call<Content>("GET", `/api/contents/${contentId}`, bearer(owner.token));
    expect(content.body.caption).toContain("Yeni hasat raflarda.");
    expect(content.body.caption).toContain("#hasat #doğal");

    // The spend is recorded like a worker's.
    const spend = await env.DB.prepare(
      "select count(*) as n from ai_usage where job_id = ? and provider = 'gemini'",
    )
      .bind(job.id)
      .first<{ n: number }>();
    expect(spend?.n).toBe(1);
    expect(brandId).toBeTruthy();
  });

  it("answers a chat turn, starts a post with a tool, and the post is made after it", async () => {
    const owner = await signedIn("owner");
    await storeGeminiKey();
    const gemini = fakeGemini([
      [
        {
          functionCall: {
            id: "c1",
            name: "generate_post",
            args: { brief: "Hasat duyurusu", title: "Hasat" },
          },
        },
      ],
      [{ text: "Postu başlattım; Postlar'da hazırlanacak." }],
    ]);
    const draw = fakeRenderer();
    await setRunner({ fetch: gemini.fetch, renderer: draw.renderer });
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

    // The tool queued a normal content.generate, which the runner then made too.
    const post = await waitFor(
      () =>
        env.DB.prepare(
          "select id, status, worker_id from jobs where type = 'content.generate' order by id desc limit 1",
        ).first<{ id: string; status: string; worker_id: string | null }>(),
      (r) => r?.status === "succeeded" || r?.status === "failed",
    );
    expect(post?.status).toBe("succeeded");
    expect(post?.worker_id).toBe(CLOUD_API_WORKER_ID);

    const texts = await messageTexts(owner.token, conversationId);
    expect(texts).toContain("Postu başlattım; Postlar'da hazırlanacak.");
    // The chat round sent Studio's tools; the design call did not.
    expect(gemini.calls.filter((c) => c.body.tools)).toHaveLength(2);
  });

  it("queues a Reels for the Mac: the job waits and the chat says why", async () => {
    const owner = await signedIn("owner");
    await storeGeminiKey();
    const gemini = fakeGemini();
    await setRunner({ fetch: gemini.fetch, renderer: fakeRenderer().renderer });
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
    await setRunner({ fetch: gemini.fetch, renderer: fakeRenderer().renderer });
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

  it("leaves the render to the Mac when the month's browser time is used up", async () => {
    const owner = await signedIn("owner");
    await storeGeminiKey();
    const gemini = fakeGemini();
    let browserCalls = 0;
    // The real renderer with a fake binding and a quota already at its limit.
    await runInDurableObject(runner(), async (instance: CloudRunner, state) => {
      const quota = new BrowserQuota(state.storage);
      await state.storage.put(quota.key(), BROWSER_MONTHLY_BUDGET_MS - 1_000);
      instance.overrides = {
        sleep: async () => {},
        fetch: gemini.fetch,
        renderer: new BrowserRunRenderer(
          {
            quickAction: async () => {
              browserCalls++;
              return new Response(new Uint8Array([0xff, 0xd8]));
            },
          },
          quota,
        ),
      };
    });
    const { contentId, conversationId } = await brandAndPost(owner.token);
    const job = await createJob(owner.token, {
      type: "content.generate",
      contentId,
      payload: { brief: "Hasat", conversationId },
    });
    const done = await waitFor(
      () => jobRow(job.id),
      (r) => r?.status === "succeeded" || r?.status === "failed",
    );
    expect(done?.status, done?.error ?? "").toBe("succeeded");
    expect(JSON.parse(done?.output ?? "{}")).toMatchObject({ rendered: false });
    expect(browserCalls).toBe(0);

    // The version is stored without a render; a content.render job waits for the Mac.
    const version = await call<ContentVersion>(
      "GET",
      `/api/contents/${contentId}/versions/1`,
      bearer(owner.token),
    );
    expect(version.body.slides[0]?.renderedAssetId).toBeNull();
    const render = await env.DB.prepare(
      "select status, worker_id from jobs where type = 'content.render' and content_id = ?",
    )
      .bind(contentId)
      .first<{ status: string; worker_id: string | null }>();
    expect(render).toMatchObject({ status: "queued", worker_id: null });
    const texts = await messageTexts(owner.token, conversationId);
    expect(texts.some((t) => t.includes("Mac'te Studio açılınca çizilecek"))).toBe(true);
  });
});

describe("cloud runner: the Mac is on", () => {
  it("gives everything to the Mac; the cloud runner is never woken", async () => {
    const owner = await signedIn("owner");
    await storeGeminiKey();
    const gemini = fakeGemini();
    await setRunner({ fetch: gemini.fetch, renderer: fakeRenderer().renderer });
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

describe("Browser Run quota guard", () => {
  function memoryStorage() {
    const map = new Map<string, unknown>();
    return {
      map,
      get: async <T>(key: string) => map.get(key) as T | undefined,
      put: async <T>(key: string, value: T) => {
        map.set(key, value);
      },
    };
  }

  it("counts each call's browser time per month and refuses beyond the budget", async () => {
    const storage = memoryStorage();
    let now = Date.parse("2026-12-04T10:00:00Z");
    const quota = new BrowserQuota(storage, 100_000, () => new Date(now));
    let calls = 0;
    const renderer = new BrowserRunRenderer(
      {
        quickAction: async () => {
          calls++;
          now += 3_000;
          return new Response(new Uint8Array([1, 2, 3]), {
            headers: { "x-browser-ms-used": "7000" },
          });
        },
      },
      quota,
      () => now,
    );
    const slide = { html: "<html><body>x</body></html>", width: 1080, height: 1350 };
    const load = async () => null;
    expect(await renderer.render([slide, slide], "", load)).toHaveLength(2);
    // The larger of wall time (3 s) and the reported 7 s, per slide.
    expect(await quota.used()).toBe(14_000);
    expect(quota.key()).toBe("browser:2026-12");
    // 3 slides × 30 s estimate no longer fit in what is left (86 s): nothing is rendered.
    expect(await renderer.render([slide, slide, slide], "", load)).toBeNull();
    expect(calls).toBe(2);
    // A new month starts from zero.
    now = Date.parse("2027-01-01T00:00:01Z");
    expect(await quota.used()).toBe(0);
  });

  it("charges a failed call too", async () => {
    const storage = memoryStorage();
    const quota = new BrowserQuota(storage, 1_000_000);
    const renderer = new BrowserRunRenderer(
      { quickAction: async () => new Response("down", { status: 503 }) },
      quota,
    );
    await expect(
      renderer.render([{ html: "<p>x</p>", width: 10, height: 10 }], "", async () => null),
    ).rejects.toThrow(/Browser Run HTTP 503/);
    expect(await quota.used()).toBeGreaterThanOrEqual(5_000);
  });

  it("sends one self-contained document: brand.css and files inlined", async () => {
    const html =
      '<html><head><link rel="stylesheet" href="/brand/brand.css"></head><body><img src="/brand/logos/a.png"></body></html>';
    const css = "@font-face{font-family:X;src:url(fonts/x.woff2)}";
    const out = await inlineForRender(html, css, async (path) =>
      path === "/brand/logos/a.png" || path === "/brand/fonts/x.woff2"
        ? {
            bytes: new Uint8Array([65, 66]),
            type: path.endsWith(".png") ? "image/png" : "font/woff2",
          }
        : null,
    );
    expect(out).not.toContain('href="/brand/brand.css"');
    expect(out).toContain("data:image/png;base64,QUI=");
    expect(out).toContain("url(data:font/woff2;base64,QUI=)");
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
