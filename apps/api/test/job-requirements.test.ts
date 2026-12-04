import { abortAllDurableObjects, runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import {
  CLOUD_WORKER_FEATURES,
  decodeMessage,
  encodeMessage,
  Job,
  type JobDispatchMessage,
  MAC_WORKER_FEATURES,
  type ProtocolMessage,
  UserMessageResult,
  WorkerPresence,
  type WorkerToHubMessage,
} from "@studio/contract";
import { beforeEach, describe, expect, it } from "vitest";
import { addVersion, api, BASE, createBrand, createContent, localFetch } from "./helpers.ts";

/*
 * Job requirements (contract worker-features.ts): the API computes them from the payload when a
 * job is created, the Hub gives the job only to a worker whose `hello.features` meet them.
 */

const hub = () => env.HUB.getByName("main");

beforeEach(async () => {
  await abortAllDurableObjects();
  await env.DB.prepare(
    "update jobs set status = 'cancelled', lease_expires_at = null where status in ('queued', 'running')",
  ).run();
  await runInDurableObject(hub(), async (_instance, state) => {
    await state.storage.deleteAlarm();
    await state.storage.deleteAll();
  });
});

async function storedRequirements(jobId: string): Promise<string[] | null> {
  const row = await env.DB.prepare("select requirements from jobs where id = ?")
    .bind(jobId)
    .first<{ requirements: string | null }>();
  return row?.requirements ? (JSON.parse(row.requirements) as string[]) : null;
}

async function createJob(body: Record<string, unknown>): Promise<Job> {
  const res = await api("POST", "/api/jobs", body);
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  return Job.parse(res.body);
}

async function getJob(id: string): Promise<Job> {
  return Job.parse((await api("GET", `/api/jobs/${id}`)).body);
}

async function generateJob(payload: Record<string, unknown>, contentId?: string) {
  const brand = await createBrand();
  const content = contentId ? { id: contentId } : await createContent(brand.id);
  return createJob({
    type: "content.generate",
    contentId: content.id,
    payload: { brief: "Hasat duyurusu", ...payload },
  });
}

describe("job requirements from the payload", () => {
  it("stores what a Wecra / code / default-engine design needs", async () => {
    const chosen = await generateJob({ engine: "wecra", engineSource: "requested" });
    expect(await storedRequirements(chosen.id)).toEqual(["engine:wecra", "canvas"]);

    const older = await generateJob({ engine: "wecra" });
    expect(await storedRequirements(older.id)).toEqual(["engine:wecra", "canvas"]);

    const fallback = await generateJob({ engine: "wecra", engineSource: "default" });
    expect(await storedRequirements(fallback.id)).toEqual(["engine:wecra|engine:html"]);

    const code = await generateJob({ engine: "code" });
    expect(await storedRequirements(code.id)).toEqual(["engine:code"]);

    const html = await generateJob({ engine: "html" });
    expect(await storedRequirements(html.id)).toBeNull();

    const claude = await generateJob({ engine: "svg", model: "opus" });
    expect(await storedRequirements(claude.id)).toEqual(["ai:claude"]);
    const gemini = await generateJob({ engine: "svg", model: "gemini-pro" });
    expect(await storedRequirements(gemini.id)).toBeNull();
  });

  it("reads the base version of a revision: a code post's revision needs the code engine", async () => {
    const brand = await createBrand();
    const content = await createContent(brand.id);
    await addVersion(content.id, {
      slides: [
        {
          html: '<html data-studio-engine="code"><body><img src="/media/x.jpg"></body></html>',
          width: 1080,
          height: 1350,
        },
      ],
    });
    const revision = await createJob({
      type: "content.generate",
      contentId: content.id,
      payload: { brief: "Daha sade", baseVersion: 1 },
    });
    expect(await storedRequirements(revision.id)).toEqual(["engine:code"]);
  });

  it("labels, code params and pinned chat models", async () => {
    const brand = await createBrand();
    const label = await createJob({
      type: "image.generate",
      brandId: brand.id,
      payload: { prompt: "tarlada ürün", preserveProductLabel: true },
    });
    expect(await storedRequirements(label.id)).toEqual(["vision:apple"]);
    const plain = await createJob({
      type: "image.generate",
      brandId: brand.id,
      payload: { prompt: "tarlada ürün" },
    });
    expect(await storedRequirements(plain.id)).toBeNull();

    // A chat turn pinned to Claude (the model is on the run, not in the turn's payload).
    const conv = await api("POST", "/api/conversations", { brandId: brand.id });
    expect(conv.status).toBe(201);
    const convId = (conv.body as { id: string }).id;
    const pinned = UserMessageResult.parse(
      (await api("POST", `/api/conversations/${convId}/messages`, { text: "selam", model: "opus" }))
        .body,
    );
    expect(await storedRequirements(pinned.run.jobId ?? "")).toEqual(["ai:claude"]);
    const other = await api("POST", "/api/conversations", { brandId: brand.id });
    const otherId = (other.body as { id: string }).id;
    const free = UserMessageResult.parse(
      (await api("POST", `/api/conversations/${otherId}/messages`, { text: "selam yine" })).body,
    );
    expect(await storedRequirements(free.run.jobId ?? "")).toBeNull();
  });
});

// --- dispatch ------------------------------------------------------------------------

let pingSeq = 90_000;

async function connectWorker(opts: {
  workerId: string;
  preference?: number;
  capabilities?: string[];
  features?: readonly string[];
  concurrency?: number;
}) {
  const res = await localFetch(`${BASE}/api/hub`, {
    headers: { Upgrade: "websocket", Authorization: `Bearer ${env.WORKER_TOKEN}` },
  });
  if (res.status !== 101) throw new Error(`upgrade failed: ${res.status}`);
  const ws = res.webSocket;
  if (!ws) throw new Error("no webSocket");
  const inbox: ProtocolMessage[] = [];
  ws.addEventListener("message", (event) => {
    const decoded = decodeMessage(event.data);
    if (decoded.ok) inbox.push(decoded.message);
  });
  ws.accept();
  const send = (m: WorkerToHubMessage) => ws.send(encodeMessage(m));
  async function sync(): Promise<ProtocolMessage[]> {
    const ts = ++pingSeq;
    send({ type: "ping", ts });
    const deadline = Date.now() + 3000;
    for (;;) {
      const i = inbox.findIndex((m) => m.type === "pong" && m.ts === ts);
      if (i >= 0) return inbox.splice(0, i + 1).slice(0, -1);
      if (Date.now() > deadline) throw new Error("no pong");
      await new Promise((r) => setTimeout(r, 20));
    }
  }
  send({
    type: "hello",
    protocolVersion: 1,
    workerId: opts.workerId,
    capabilities: opts.capabilities ?? ["content.generate", "demo.echo"],
    concurrency: opts.concurrency ?? 4,
    ...(opts.preference !== undefined ? { preference: opts.preference } : {}),
    ...(opts.features ? { features: [...opts.features] } : {}),
  });
  const initial = await sync();
  return { ws, send, sync, initial };
}

const dispatched = (messages: ProtocolMessage[]) =>
  messages.filter((m): m is JobDispatchMessage => m.type === "job.dispatch").map((m) => m.job.id);

const mac = (extra: { capabilities?: string[] } = {}) =>
  connectWorker({ workerId: "mac", preference: 10, features: MAC_WORKER_FEATURES, ...extra });
const cloud = (extra: { capabilities?: string[] } = {}) =>
  connectWorker({ workerId: "cloud", preference: 0, features: CLOUD_WORKER_FEATURES, ...extra });

describe("dispatch by requirements", () => {
  it("waits with a Wecra job while only the cloud worker is there, then gives it to the Mac", async () => {
    const c = await cloud();
    const job = await generateJob({ engine: "wecra", engineSource: "requested" });
    expect(dispatched(await c.sync())).toEqual([]);
    const waiting = await getJob(job.id);
    expect(waiting.status).toBe("queued");
    expect(waiting.progressMessage).toBe(
      "Bekliyor: Bu tasarım Wecra ile yapılıyor; Wecra yalnızca Mac'te çalışıyor. Lütfen Mac'te Studio'yu aç; açılınca bu iş otomatik başlayacak.",
    );

    // An HTML job behind it still goes to the cloud worker.
    const html = await generateJob({ engine: "html" });
    expect(dispatched(await c.sync())).toEqual([html.id]);

    const m = await mac();
    expect(dispatched(m.initial)).toEqual([job.id]);
    const running = await getJob(job.id);
    expect(running).toMatchObject({ status: "running", workerId: "mac" });
    expect(running.progressMessage).toBeUndefined();
    m.ws.close(1000);
    c.ws.close(1000);
  });

  it("marks the reason again when the Mac goes away", async () => {
    const m = await mac({ capabilities: ["demo.echo"] });
    const c = await cloud();
    const job = await generateJob({ engine: "code" });
    // The Mac does not run content.generate here: nobody can take it.
    expect(dispatched(await c.sync())).toEqual([]);
    expect((await getJob(job.id)).progressMessage).toContain("Kod motoru");
    m.ws.close(1000);
    c.ws.close(1000);
  });

  it("makes a default-engine design with HTML on the cloud worker only while the Mac is gone", async () => {
    const c = await cloud();
    const m = await mac({ capabilities: ["content.generate"] });
    const withMac = await generateJob({ engine: "wecra", engineSource: "default" });
    expect(dispatched(await m.sync())).toEqual([withMac.id]);
    expect(dispatched(await c.sync())).toEqual([]);
    m.ws.close(1000);
    await c.sync();
    const withoutMac = await generateJob({ engine: "wecra", engineSource: "default" });
    expect(dispatched(await c.sync())).toEqual([withoutMac.id]);
    expect((await getJob(withoutMac.id)).progressMessage).toBeUndefined();
    c.ws.close(1000);
  });

  it("sends a job without requirements to the Mac first and to the cloud without it", async () => {
    const c = await cloud();
    const m = await mac();
    const first = await generateJob({ engine: "html" });
    expect(dispatched(await m.sync())).toEqual([first.id]);
    expect(dispatched(await c.sync())).toEqual([]);
    m.ws.close(1000);
    await c.sync();
    const second = await generateJob({ engine: "html" });
    expect(dispatched(await c.sync())).toEqual([second.id]);
    c.ws.close(1000);
  });

  it("gives everything to a worker that announces no features (older Mac workers)", async () => {
    const old = await connectWorker({ workerId: "old-mac" });
    const job = await generateJob({ engine: "wecra", engineSource: "brand" });
    expect(dispatched(await old.sync())).toEqual([job.id]);
    // Presence: an older worker is the Mac; the cloud worker is not.
    const c = await cloud();
    const presence = WorkerPresence.parse((await api("GET", "/api/workers/presence")).body);
    expect(presence.online).toBe(true);
    expect(presence.workers.find((w) => w.workerId === "cloud")?.features).toEqual([
      ...CLOUD_WORKER_FEATURES,
    ]);
    old.ws.close(1000);
    await c.sync();
    const alone = WorkerPresence.parse((await api("GET", "/api/workers/presence")).body);
    expect(alone.online).toBe(false);
    c.ws.close(1000);
  });

  it("leaves a canvas-only runner alone", async () => {
    const runner = await connectWorker({
      workerId: "canvas-runner",
      capabilities: ["canvas.read", "canvas.apply", "canvas.create", "canvas.session"],
    });
    const c = await cloud();
    const job = await generateJob({ engine: "wecra", engineSource: "requested" });
    expect(dispatched(await runner.sync())).toEqual([]);
    expect(dispatched(await c.sync())).toEqual([]);
    expect((await getJob(job.id)).status).toBe("queued");
    runner.ws.close(1000);
    c.ws.close(1000);
  });
});
