import {
  abortAllDurableObjects,
  evictDurableObject,
  runDurableObjectAlarm,
  runInDurableObject,
} from "cloudflare:test";
import { env } from "cloudflare:workers";
import {
  decodeJobStreamMessage,
  decodeMessage,
  encodeMessage,
  Job,
  type JobDispatchMessage,
  type JobStreamMessage,
  type ProtocolMessage,
  WorkerPresence,
  type WorkerToHubMessage,
} from "@studio/contract";
import { beforeEach, describe, expect, it } from "vitest";
import { newId } from "../src/lib/ids.ts";
import { api, BASE, createBrand, createContent, expectError, localFetch } from "./helpers.ts";

const hub = () => env.HUB.getByName("main");

/** A WebSocket opened through the Worker, with an inbox of decoded frames. */
async function openSocket<M>(path: string, decode: (raw: unknown) => M, headers = {}) {
  const res = await localFetch(`${BASE}${path}`, {
    headers: { Upgrade: "websocket", ...headers },
  });
  if (res.status !== 101) throw new Error(`upgrade failed: ${res.status} ${await res.text()}`);
  const ws = res.webSocket;
  if (!ws) throw new Error("no webSocket on response");
  ws.accept();
  const inbox: M[] = [];
  const waiters: Array<() => void> = [];
  ws.addEventListener("message", (event) => {
    inbox.push(decode(event.data));
    for (const wake of waiters.splice(0)) wake();
  });
  async function next(timeoutMs = 2000): Promise<M> {
    const deadline = Date.now() + timeoutMs;
    while (inbox.length === 0) {
      if (Date.now() > deadline) throw new Error("timed out waiting for a frame");
      await new Promise<void>((resolve) => {
        waiters.push(resolve);
        setTimeout(resolve, 50);
      });
    }
    return inbox.shift() as M;
  }
  return { ws, inbox, next };
}

let pingSeq = 1000;

/** A fake Mac worker speaking the hub protocol. */
async function connectWorker(
  opts: {
    workerId?: string;
    capabilities?: string[];
    concurrency?: number;
    lightConcurrency?: number;
    activeJobIds?: string[];
  } = {},
) {
  const socket = await openSocket(
    "/api/hub",
    (raw) => {
      const decoded = decodeMessage(raw);
      if (!decoded.ok) throw new Error(decoded.error);
      return decoded.message;
    },
    { Authorization: `Bearer ${env.WORKER_TOKEN}` },
  );
  const send = (message: WorkerToHubMessage) => socket.ws.send(encodeMessage(message));
  /** Everything the hub sent before it answered a fresh ping (i.e. after processing all prior frames). */
  async function sync(): Promise<ProtocolMessage[]> {
    const ts = ++pingSeq;
    send({ type: "ping", ts });
    const got: ProtocolMessage[] = [];
    for (;;) {
      const m = await socket.next();
      if (m.type === "pong" && m.ts === ts) return got;
      got.push(m);
    }
  }
  send({
    type: "hello",
    protocolVersion: 1,
    workerId: opts.workerId ?? "mac-test",
    capabilities: opts.capabilities ?? ["demo.echo"],
    ...(opts.concurrency ? { concurrency: opts.concurrency } : {}),
    ...(opts.lightConcurrency !== undefined ? { lightConcurrency: opts.lightConcurrency } : {}),
    ...(opts.activeJobIds ? { activeJobIds: opts.activeJobIds } : {}),
  });
  const initial = await sync();
  return { ...socket, send, sync, initial };
}

const dispatches = (messages: ProtocolMessage[]) =>
  messages.filter((m): m is JobDispatchMessage => m.type === "job.dispatch");

async function createJob(body: Record<string, unknown> = {}): Promise<Job> {
  const res = await api("POST", "/api/jobs", {
    type: "demo.echo",
    payload: { text: "merhaba" },
    ...body,
  });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  return Job.parse(res.body);
}

async function getJob(id: string): Promise<Job> {
  const res = await api("GET", `/api/jobs/${id}`);
  expect(res.status).toBe(200);
  return Job.parse(res.body);
}

async function expireLease(id: string) {
  await env.DB.prepare("update jobs set lease_expires_at = ? where id = ?")
    .bind(Date.now() - 1000, id)
    .run();
}

async function presence(): Promise<WorkerPresence> {
  const res = await api("GET", "/api/workers/presence");
  expect(res.status).toBe(200);
  return WorkerPresence.parse(res.body);
}

beforeEach(async () => {
  // Fresh hub instance (sockets dropped), no leftover open jobs, no alarm.
  await abortAllDurableObjects();
  await env.DB.prepare(
    "update jobs set status = 'cancelled', lease_expires_at = null where status in ('queued', 'running')",
  ).run();
  await runInDurableObject(hub(), async (_instance, state) => {
    await state.storage.deleteAlarm();
    await state.storage.deleteAll();
  });
});

describe("worker authentication", () => {
  it("rejects a missing or wrong token and accepts the right one", async () => {
    const noToken = await localFetch(`${BASE}/api/hub`, {
      headers: { Upgrade: "websocket" },
    });
    expect(noToken.status).toBe(401);
    const wrong = await localFetch(`${BASE}/api/hub`, {
      headers: { Upgrade: "websocket", Authorization: "Bearer nope" },
    });
    expect(wrong.status).toBe(401);
    const worker = await connectWorker();
    expect(worker.initial).toEqual([]);
    worker.ws.close(1000);
  });
});

describe("dispatch", () => {
  it("keeps a job queued while no worker is connected and dispatches it on connect", async () => {
    const job = await createJob({ payload: { text: "kuyruk" } });
    expect(job).toMatchObject({ status: "queued", attempts: 0, maxAttempts: 3, priority: 0 });
    expect(await presence()).toMatchObject({ online: false, queueLength: 1 });

    const worker = await connectWorker();
    const [dispatch] = dispatches(worker.initial);
    expect(dispatch?.job.id).toBe(job.id);
    expect(dispatch?.attempt).toBe(1);
    expect(await getJob(job.id)).toMatchObject({
      status: "running",
      workerId: "mac-test",
      attempts: 1,
    });

    worker.send({ type: "job.ack", jobId: job.id, attempt: 1 });
    worker.send({
      type: "job.progress",
      jobId: job.id,
      progress: 0.4,
      message: "yarısı",
      attempt: 1,
    });
    await worker.sync();
    const running = await getJob(job.id);
    expect(running).toMatchObject({ progress: 0.4, progressMessage: "yarısı" });
    expect(running.startedAt).toBeDefined();
    const live = await presence();
    expect(live).toMatchObject({ online: true, queueLength: 0 });
    expect(live.currentJobs.map((j) => j.id)).toEqual([job.id]);
    expect(live.workers[0]).toMatchObject({ workerId: "mac-test", concurrency: 1 });

    worker.send({
      type: "job.result",
      jobId: job.id,
      status: "succeeded",
      output: { text: "kuyruk" },
      attempt: 1,
    });
    expect(await worker.sync()).toEqual([{ type: "job.result.ack", jobId: job.id }]);
    const done = await getJob(job.id);
    expect(done).toMatchObject({ status: "succeeded", output: { text: "kuyruk" }, progress: 1 });
    expect(done.finishedAt).toBeDefined();
    worker.ws.close(1000);
  });

  it("dispatches a job created while the worker is connected", async () => {
    const worker = await connectWorker();
    const job = await createJob();
    expect(dispatches(await worker.sync()).map((d) => d.job.id)).toEqual([job.id]);
    worker.ws.close(1000);
  });

  it("respects concurrency, priority, then FIFO", async () => {
    const a = await createJob();
    const b = await createJob();
    const urgent = await createJob({ priority: 5 });

    const worker = await connectWorker({ concurrency: 1 });
    expect(dispatches(worker.initial).map((d) => d.job.id)).toEqual([urgent.id]);

    for (const [finished, expected] of [
      [urgent, a],
      [a, b],
    ] as const) {
      worker.send({ type: "job.result", jobId: finished.id, status: "succeeded", output: {} });
      const got = await worker.sync();
      expect(dispatches(got).map((d) => d.job.id)).toEqual([expected.id]);
    }
    worker.ws.close(1000);
  });

  it("fills up to the announced concurrency", async () => {
    await createJob();
    await createJob();
    await createJob();
    const worker = await connectWorker({ concurrency: 2 });
    expect(dispatches(worker.initial)).toHaveLength(2);
    expect((await presence()).queueLength).toBe(1);
    worker.ws.close(1000);
  });

  it("leaves job types the worker cannot run in the queue", async () => {
    const brand = await createBrand();
    const job = await createJob({ type: "brand.analyze", brandId: brand.id, payload: {} });
    const worker = await connectWorker({ capabilities: ["demo.echo"] });
    expect(dispatches(worker.initial)).toEqual([]);
    expect((await getJob(job.id)).status).toBe("queued");
    worker.ws.close(1000);
  });

  it("gives canvas jobs to the Mac app's canvas runner, which is not the Mac worker", async () => {
    const brand = await createBrand();
    const content = await createContent(brand.id);
    const canvas = await createJob({
      type: "canvas.apply",
      contentId: content.id,
      payload: {
        version: 1,
        operations: [
          { tool: "update_nodes", args: { updates: [{ nodeId: "1:2", characters: "A" }] } },
        ],
      },
    });
    // An operation outside Wecra's write tools is refused when the job is created.
    expectError(
      await api("POST", "/api/jobs", {
        type: "canvas.apply",
        contentId: content.id,
        payload: { version: 1, operations: [{ tool: "run_command", args: {} }] },
      }),
      400,
      "validation_error",
    );
    const echo = await createJob();
    const runner = await connectWorker({
      workerId: "studio-canvas",
      capabilities: ["canvas.read", "canvas.apply"],
    });
    expect(dispatches(runner.initial).map((d) => d.job.id)).toEqual([canvas.id]);
    // The runner alone: the Mac is not online (no chat, no generation), its time is not "last seen".
    const alone = await presence();
    expect(alone.online).toBe(false);
    expect(alone.lastSeenAt).toBeNull();
    expect(alone.workers.map((w) => w.workerId)).toEqual(["studio-canvas"]);
    expect((await getJob(echo.id)).status).toBe("queued");
    // Claude commands go to the Mac worker only.
    expectError(await api("POST", "/api/workers/claude/status"), 409, "conflict");

    const worker = await connectWorker();
    expect(dispatches(worker.initial).map((d) => d.job.id)).toEqual([echo.id]);
    const both = await presence();
    expect(both.online).toBe(true);
    expect(both.workers.map((w) => w.workerId)).toEqual(["mac-test", "studio-canvas"]);
    expect((await runner.sync()).filter((m) => m.type === "worker.command")).toEqual([]);
    runner.ws.close(1000);
    worker.ws.close(1000);
  });
});

describe("fast lane (heavy and light slots)", () => {
  // brand.analyze is heavy, demo.echo light (contract JOB_TYPE_LANES).
  const capabilities = ["demo.echo", "brand.analyze"];
  let brandId = "";
  beforeEach(async () => {
    brandId = (await createBrand()).id;
  });
  const heavy = (body: Record<string, unknown> = {}) =>
    createJob({ type: "brand.analyze", brandId, payload: {}, ...body });
  const light = (body: Record<string, unknown> = {}) => createJob(body);
  const ids = (messages: ProtocolMessage[]) =>
    dispatches(messages)
      .map((d) => d.job.id)
      .sort();
  const finish = (worker: Awaited<ReturnType<typeof connectWorker>>, job: Job) =>
    worker.send({ type: "job.result", jobId: job.id, status: "succeeded", output: {} });

  it("dispatches light jobs while every heavy slot is taken", async () => {
    const h1 = await heavy();
    const h2 = await heavy();
    const h3 = await heavy();
    const h4 = await heavy();
    const l1 = await light();
    const l2 = await light();
    const worker = await connectWorker({ capabilities, concurrency: 3, lightConcurrency: 2 });
    expect(ids(worker.initial)).toEqual([h1, h2, h3, l1, l2].map((j) => j.id).sort());
    expect((await getJob(h4.id)).status).toBe("queued");

    // All five slots busy: a new light job waits, then takes the light slot that frees up —
    // never the queued heavy job.
    const late = await light();
    expect(ids(await worker.sync())).toEqual([]);
    finish(worker, l1);
    expect(ids(await worker.sync())).toEqual([late.id]);
    // A heavy slot frees up: the queued heavy job gets it.
    finish(worker, h1);
    expect(ids(await worker.sync())).toEqual([h4.id]);
    worker.ws.close(1000);
  });

  it("never gives a reserved light slot to a heavy job", async () => {
    for (let i = 0; i < 5; i++) await heavy();
    const worker = await connectWorker({ capabilities, concurrency: 3, lightConcurrency: 2 });
    expect(dispatches(worker.initial)).toHaveLength(3);
    expect((await presence()).queueLength).toBe(2);
    // A light job still finds a free slot at once.
    const quick = await light();
    expect(ids(await worker.sync())).toEqual([quick.id]);
    worker.ws.close(1000);
  });

  it("lets light jobs use idle heavy slots, priority then FIFO", async () => {
    const first = [await light(), await light(), await light(), await light()];
    const last = await light();
    const urgent = await light({ priority: 5 });
    const worker = await connectWorker({ capabilities, concurrency: 3, lightConcurrency: 2 });
    expect(dispatches(worker.initial).map((d) => d.job.id)).toEqual([
      urgent.id,
      ...first.map((j) => j.id),
    ]);
    expect((await getJob(last.id)).status).toBe("queued");
    worker.ws.close(1000);
  });

  it("keeps priority and FIFO within each lane", async () => {
    const h1 = await heavy();
    const h2 = await heavy();
    const hUrgent = await heavy({ priority: 5 });
    const l1 = await light();
    const l2 = await light();
    const lUrgent = await light({ priority: 5 });
    const worker = await connectWorker({ capabilities, concurrency: 1, lightConcurrency: 1 });
    expect(dispatches(worker.initial).map((d) => d.job.id)).toEqual([hUrgent.id, lUrgent.id]);

    finish(worker, lUrgent);
    expect(ids(await worker.sync())).toEqual([l1.id]); // the heavy slot is still busy
    finish(worker, hUrgent);
    expect(ids(await worker.sync())).toEqual([h1.id]); // older than l2
    finish(worker, l1);
    expect(ids(await worker.sync())).toEqual([l2.id]);
    finish(worker, h1);
    expect(ids(await worker.sync())).toEqual([h2.id]);
    worker.ws.close(1000);
  });

  it("never gives the last free slot to a chat turn, so waiting chats cannot starve publishing (C-08)", async () => {
    // chat.turn jobs are created by the conversation API; here they are written straight to D1.
    const chatTurn = async () => {
      const id = newId();
      const now = Date.now();
      await env.DB.prepare(
        "insert into jobs (id, type, status, payload, priority, attempts, max_attempts, created_at, updated_at) values (?, 'chat.turn', 'queued', '{}', 0, 0, 1, ?, ?)",
      )
        .bind(id, now, now)
        .run();
      return id;
    };
    const caps = [...capabilities, "chat.turn"];
    const h = [await heavy(), await heavy(), await heavy()];
    const chats = [await chatTurn(), await chatTurn(), await chatTurn()];
    const worker = await connectWorker({ capabilities: caps, concurrency: 3, lightConcurrency: 2 });
    // Three heavy jobs, one chat turn; the fifth slot stays free although two chats wait.
    expect(ids(worker.initial)).toEqual([...h.map((j) => j.id), chats[0]].sort());
    expect((await getJob(chats[1] as string)).status).toBe("queued");

    // A due light job (here demo.echo, as schedule.publish / content.check would) gets it at once.
    const due = await light();
    expect(ids(await worker.sync())).toEqual([due.id]);

    // With the heavy slots idle, chat turns may fill all but one slot.
    for (const job of h) finish(worker, job);
    expect(ids(await worker.sync())).toEqual([chats[1], chats[2]].sort());
    const due2 = await light();
    expect(ids(await worker.sync())).toEqual([due2.id]);
    worker.ws.close(1000);
  });

  it("keeps one shared pool for a worker that announces no light slots", async () => {
    const h1 = await heavy();
    const h2 = await heavy();
    const quick = await light();
    const worker = await connectWorker({ capabilities, concurrency: 2 });
    expect(ids(worker.initial)).toEqual([h1.id, h2.id].sort());
    expect((await getJob(quick.id)).status).toBe("queued");
    finish(worker, h1);
    expect(ids(await worker.sync())).toEqual([quick.id]);
    worker.ws.close(1000);

    // lightConcurrency 0 means the same.
    const h3 = await heavy();
    const quick2 = await light();
    const zero = await connectWorker({
      workerId: "mac-zero",
      capabilities,
      concurrency: 1,
      lightConcurrency: 0,
    });
    expect(ids(zero.initial)).toEqual([h3.id]);
    expect((await getJob(quick2.id)).status).toBe("queued");
    zero.ws.close(1000);
  });

  it("hands released jobs back to their lane and reconnects keep the lanes", async () => {
    const h1 = await heavy();
    await heavy();
    const l = await light();
    const worker = await connectWorker({ capabilities, concurrency: 1, lightConcurrency: 1 });
    expect(ids(worker.initial)).toEqual([h1.id, l.id].sort());
    for (const id of [h1.id, l.id]) worker.send({ type: "job.ack", jobId: id });
    await worker.sync();

    // A reconnect that still holds both: the lanes stay full, nothing more is sent.
    worker.ws.close(1000);
    const again = await connectWorker({
      capabilities,
      concurrency: 1,
      lightConcurrency: 1,
      activeJobIds: [h1.id, l.id],
    });
    expect(dispatches(again.initial)).toEqual([]);

    // Shutdown hand-back: the heavy job returns to the queue without using up an attempt.
    again.send({ type: "worker.drain" });
    again.send({ type: "job.release", jobId: h1.id, reason: "shutdown" });
    expect(dispatches(await again.sync())).toEqual([]);
    const back = await getJob(h1.id);
    expect(back.status).toBe("queued");
    expect(back.attempts).toBe(0);
    again.ws.close(1000);

    // The next start gets it first (FIFO in the heavy lane), the light slot is still held.
    const fresh = await connectWorker({ capabilities, concurrency: 1, lightConcurrency: 1 });
    expect(ids(fresh.initial)).toEqual([h1.id]);
    fresh.ws.close(1000);
  });
});

describe("leases", () => {
  it("requeues a job whose lease expired and dispatches it again as attempt 2", async () => {
    const job = await createJob();
    const worker = await connectWorker();
    worker.send({ type: "job.ack", jobId: job.id, attempt: 1 });
    await worker.sync();

    await expireLease(job.id);
    expect(await runDurableObjectAlarm(hub())).toBe(true);
    const [again] = dispatches(await worker.sync());
    expect(again).toMatchObject({ attempt: 2, job: { id: job.id } });
    expect(await getJob(job.id)).toMatchObject({ status: "running", attempts: 2 });
    worker.ws.close(1000);
  });

  it("does not count a dispatch the worker never acknowledged", async () => {
    const job = await createJob();
    const worker = await connectWorker();
    await expireLease(job.id);
    await runDurableObjectAlarm(hub());
    const [again] = dispatches(await worker.sync());
    expect(again?.attempt).toBe(1);
    expect((await getJob(job.id)).attempts).toBe(1);
    worker.ws.close(1000);
  });

  it("fails the job with a clear error after max attempts", async () => {
    const job = await createJob({ maxAttempts: 2 });
    const worker = await connectWorker();
    for (const attempt of [1, 2]) {
      worker.send({ type: "job.ack", jobId: job.id, attempt });
      await worker.sync();
      await expireLease(job.id);
      await runDurableObjectAlarm(hub());
      await worker.sync();
    }
    const failed = await getJob(job.id);
    expect(failed).toMatchObject({ status: "failed", attempts: 2 });
    expect(failed.error).toMatch(/lost the job.*gave up after 2 attempt/);
    worker.ws.close(1000);
  });

  it("heartbeats keep the lease alive and unknown jobs get a cancel", async () => {
    const job = await createJob();
    const worker = await connectWorker();
    worker.send({ type: "job.ack", jobId: job.id, attempt: 1 });
    await expireLease(job.id);
    worker.send({ type: "job.heartbeat", jobIds: [job.id, "no-such-job"] });
    expect(await worker.sync()).toEqual([
      {
        type: "job.cancel",
        jobId: "no-such-job",
        reason: "job is no longer assigned to this worker",
      },
    ]);
    await runDurableObjectAlarm(hub());
    expect(dispatches(await worker.sync())).toEqual([]);
    expect(await getJob(job.id)).toMatchObject({ status: "running", attempts: 1 });
    worker.ws.close(1000);
  });

  it("puts a job left running by a worker that stopped back in the queue when its lease runs out", async () => {
    const job = await createJob();
    const worker = await connectWorker({ workerId: "mac-stopped" });
    worker.send({ type: "job.ack", jobId: job.id, attempt: 1 });
    await worker.sync();
    expect(await getJob(job.id)).toMatchObject({ status: "running", attempts: 1 });
    // The app (and its worker) stops: nobody is connected, the job still says "running".
    worker.ws.close(1000);
    await new Promise((r) => setTimeout(r, 100));
    await expireLease(job.id);
    expect(await runDurableObjectAlarm(hub())).toBe(true);
    expect(await getJob(job.id)).toMatchObject({ status: "queued", attempts: 1 });

    // The next worker runs it as the second attempt.
    const next = await connectWorker({ workerId: "mac-started" });
    const [again] = dispatches(next.initial);
    expect(again).toMatchObject({ attempt: 2, job: { id: job.id } });
    next.ws.close(1000);
  });

  it("requeues at once the jobs a restarted worker no longer holds, also after a hub restart", async () => {
    const job = await createJob();
    const worker = await connectWorker({ workerId: "mac-restart" });
    worker.send({ type: "job.ack", jobId: job.id, attempt: 1 });
    await worker.sync();
    worker.ws.close(1000);
    await new Promise((r) => setTimeout(r, 100));
    // The whole app restarts: the hub instance too (its state is in D1 and storage).
    await abortAllDurableObjects();
    const back = await connectWorker({ workerId: "mac-restart", activeJobIds: [] });
    const [again] = dispatches(back.initial);
    expect(again).toMatchObject({ attempt: 2, job: { id: job.id } });
    expect(await getJob(job.id)).toMatchObject({ status: "running", attempts: 2 });
    back.ws.close(1000);
  });

  it("requeues retryable failures while attempts remain", async () => {
    const job = await createJob();
    const worker = await connectWorker();
    worker.send({ type: "job.ack", jobId: job.id, attempt: 1 });
    worker.send({
      type: "job.result",
      jobId: job.id,
      status: "failed",
      error: "rate limited",
      retryable: true,
    });
    const got = await worker.sync();
    expect(got[0]).toEqual({ type: "job.result.ack", jobId: job.id });
    expect(dispatches(got)[0]?.attempt).toBe(2);
    worker.ws.close(1000);
  });
});

describe("requeued jobs the worker still runs (C-09, C-10)", () => {
  /** A job running on a draining worker (so nothing is re-dispatched) whose lease ran out. */
  async function requeuedOnDrainingWorker() {
    const job = await createJob();
    const worker = await connectWorker();
    worker.send({ type: "job.ack", jobId: job.id, attempt: 1 });
    worker.send({ type: "worker.drain" });
    await worker.sync();
    await expireLease(job.id);
    await runDurableObjectAlarm(hub());
    expect(await getJob(job.id)).toMatchObject({
      status: "queued",
      workerId: "mac-test",
      attempts: 1,
    });
    return { job, worker };
  }

  it("does not end a requeued job on a failure or cancellation from its last worker", async () => {
    const { job, worker } = await requeuedOnDrainingWorker();
    worker.send({ type: "job.result", jobId: job.id, status: "cancelled", error: "cancelled" });
    worker.send({ type: "job.result", jobId: job.id, status: "failed", error: "boom" });
    expect(await worker.sync()).toEqual([
      { type: "job.result.ack", jobId: job.id },
      { type: "job.result.ack", jobId: job.id },
    ]);
    expect(await getJob(job.id)).toMatchObject({ status: "queued", attempts: 1 });
    // A finished result is still taken: the work is done.
    worker.send({ type: "job.result", jobId: job.id, status: "succeeded", output: { ok: 1 } });
    await worker.sync();
    expect(await getJob(job.id)).toMatchObject({ status: "succeeded", output: { ok: 1 } });
    worker.ws.close(1000);
  });

  it("takes a requeued job back on a heartbeat instead of cancelling it", async () => {
    const { job, worker } = await requeuedOnDrainingWorker();
    worker.send({ type: "job.heartbeat", jobIds: [job.id] });
    expect(await worker.sync()).toEqual([]); // no job.cancel
    expect(await getJob(job.id)).toMatchObject({
      status: "running",
      workerId: "mac-test",
      attempts: 1,
    });
    worker.send({ type: "job.progress", jobId: job.id, progress: 0.7, attempt: 1 });
    worker.send({ type: "job.result", jobId: job.id, status: "succeeded", output: {} });
    await worker.sync();
    expect(await getJob(job.id)).toMatchObject({ status: "succeeded", attempts: 1 });
    worker.ws.close(1000);
  });

  it("does not count a re-dispatch to a worker that still runs the job, and keeps its progress", async () => {
    const job = await createJob({ maxAttempts: 2 });
    const worker = await connectWorker();
    worker.send({ type: "job.ack", jobId: job.id, attempt: 1 });
    await worker.sync();
    for (let sleep = 0; sleep < 3; sleep++) {
      await expireLease(job.id);
      await runDurableObjectAlarm(hub());
      const [again] = dispatches(await worker.sync());
      expect(again).toMatchObject({ attempt: 2, job: { id: job.id } });
      // The worker runs it still: it adopts attempt 2 and says so.
      worker.send({ type: "job.ack", jobId: job.id, attempt: 2, resumed: true });
      worker.send({ type: "job.progress", jobId: job.id, progress: 0.5, attempt: 2 });
      await worker.sync();
      expect(await getJob(job.id)).toMatchObject({ status: "running", attempts: 1, progress: 0.5 });
    }
    worker.send({ type: "job.result", jobId: job.id, status: "succeeded", output: { n: 1 } });
    await worker.sync();
    expect(await getJob(job.id)).toMatchObject({ status: "succeeded", output: { n: 1 } });
    worker.ws.close(1000);
  });

  it("gives running jobs one more lease when the hub itself was suspended (the Mac slept)", async () => {
    const job = await createJob({ maxAttempts: 1 });
    const worker = await connectWorker();
    worker.send({ type: "job.ack", jobId: job.id, attempt: 1 });
    await worker.sync();
    // The last sweep was ten minutes ago; meanwhile the lease ran out.
    await runInDurableObject(hub(), async (_instance, state) => {
      await state.storage.put("sweep:lastAt", Date.now() - 10 * 60_000);
    });
    await expireLease(job.id);
    await runDurableObjectAlarm(hub());
    const after = await getJob(job.id);
    expect(after).toMatchObject({ status: "running", attempts: 1 });
    expect(dispatches(await worker.sync())).toEqual([]);
    // The next sweep is normal again: a lease that runs out now does expire.
    await expireLease(job.id);
    await runDurableObjectAlarm(hub());
    expect(await getJob(job.id)).toMatchObject({ status: "failed" });
    worker.ws.close(1000);
  });
});

describe("idempotency", () => {
  it("accepts a result once and acknowledges duplicates", async () => {
    const job = await createJob();
    const worker = await connectWorker();
    worker.send({ type: "job.ack", jobId: job.id, attempt: 1 });
    worker.send({ type: "job.ack", jobId: job.id, attempt: 1 });
    worker.send({ type: "job.progress", jobId: job.id, progress: 0.5 });
    worker.send({ type: "job.progress", jobId: job.id, progress: 0.5 });
    worker.send({ type: "job.result", jobId: job.id, status: "succeeded", output: { n: 1 } });
    await worker.sync();
    const first = await getJob(job.id);

    worker.send({ type: "job.result", jobId: job.id, status: "failed", error: "late duplicate" });
    worker.send({ type: "job.progress", jobId: job.id, progress: 0.1 });
    expect(await worker.sync()).toEqual([
      { type: "job.result.ack", jobId: job.id },
      { type: "job.cancel", jobId: job.id, reason: "job is no longer assigned to this worker" },
    ]);
    expect(await getJob(job.id)).toEqual(first);
    expect(first).toMatchObject({ status: "succeeded", output: { n: 1 }, attempts: 1 });
    worker.ws.close(1000);
  });

  it("acknowledges results for unknown jobs so the worker can forget them", async () => {
    const worker = await connectWorker();
    worker.send({ type: "job.result", jobId: "ghost", status: "succeeded", output: {} });
    expect(await worker.sync()).toEqual([{ type: "job.result.ack", jobId: "ghost" }]);
    worker.ws.close(1000);
  });
});

describe("cancellation", () => {
  it("cancels a queued job immediately", async () => {
    const job = await createJob();
    const res = await api("POST", `/api/jobs/${job.id}/cancel`);
    expect(res.status).toBe(200);
    expect(Job.parse(res.body).status).toBe("cancelled");
    const worker = await connectWorker();
    expect(dispatches(worker.initial)).toEqual([]);
    worker.ws.close(1000);
  });

  it("asks the worker to abort a running job and records its confirmation", async () => {
    const job = await createJob();
    const worker = await connectWorker();
    worker.send({ type: "job.ack", jobId: job.id, attempt: 1 });
    await worker.sync();

    const res = await api("POST", `/api/jobs/${job.id}/cancel`);
    expect(res.status).toBe(200);
    const pending = Job.parse(res.body);
    expect(pending.status).toBe("running");
    expect(pending.cancelRequestedAt).toBeDefined();
    expect(await worker.sync()).toEqual([
      { type: "job.cancel", jobId: job.id, reason: "cancelled by user" },
    ]);

    worker.send({ type: "job.result", jobId: job.id, status: "cancelled", error: "aborted" });
    await worker.sync();
    expect((await getJob(job.id)).status).toBe("cancelled");
    expectError(await api("POST", `/api/jobs/${job.id}/cancel`), 409, "invalid_transition");
    expectError(await api("POST", "/api/jobs/missing/cancel"), 404, "not_found");
    worker.ws.close(1000);
  });

  it("marks the job cancelled when the worker never confirms", async () => {
    const job = await createJob();
    const worker = await connectWorker();
    worker.send({ type: "job.ack", jobId: job.id, attempt: 1 });
    await worker.sync();
    worker.ws.close(1000);

    await api("POST", `/api/jobs/${job.id}/cancel`);
    await expireLease(job.id);
    await runDurableObjectAlarm(hub());
    expect((await getJob(job.id)).status).toBe("cancelled");
  });
});

describe("frames that arrive while hello is still running", () => {
  it("never take the worker's identity away", async () => {
    // A worker leaving keeps the hub busy with D1 (presence, the next alarm) while the next one
    // says hello: frames queue up behind both.
    const leaving = await connectWorker({ workerId: "mac-race-old" });
    leaving.ws.close(1001, "gone");
    const socket = await openSocket(
      "/api/hub",
      (raw) => {
        const decoded = decodeMessage(raw);
        if (!decoded.ok) throw new Error(decoded.error);
        return decoded.message;
      },
      { Authorization: `Bearer ${env.WORKER_TOKEN}` },
    );
    const send = (message: WorkerToHubMessage) => socket.ws.send(encodeMessage(message));
    // hello awaits D1 (reconcile, dispatch, the statistics check); these come in meanwhile.
    send({
      type: "hello",
      protocolVersion: 1,
      workerId: "mac-race",
      capabilities: ["demo.echo"],
    });
    send({ type: "ping", ts: 1 });
    send({ type: "ping", ts: 2 });
    for (;;) {
      const m = await socket.next();
      if (m.type === "pong" && m.ts === 2) break;
    }
    // Still the worker it said it was: a new job goes to it.
    const job = await createJob();
    for (;;) {
      const m = await socket.next();
      if (m.type === "job.dispatch") {
        expect(m.job.id).toBe(job.id);
        break;
      }
    }
    expect((await presence()).online).toBe(true);
    socket.ws.close(1000);
  });
});

describe("reconnect and restart", () => {
  it("accepts a result produced while disconnected, exactly once, without re-dispatch", async () => {
    const job = await createJob();
    const first = await connectWorker();
    first.send({ type: "job.ack", jobId: job.id, attempt: 1 });
    await first.sync();
    first.ws.close(1001, "gone");

    const second = await connectWorker({ activeJobIds: [job.id] });
    expect(dispatches(second.initial)).toEqual([]);
    second.send({ type: "job.result", jobId: job.id, status: "succeeded", output: { ok: 1 } });
    second.send({ type: "job.result", jobId: job.id, status: "succeeded", output: { ok: 2 } });
    expect(await second.sync()).toEqual([
      { type: "job.result.ack", jobId: job.id },
      { type: "job.result.ack", jobId: job.id },
    ]);
    expect(await getJob(job.id)).toMatchObject({ status: "succeeded", output: { ok: 1 } });
    second.ws.close(1000);
  });

  it("takes a job back that was requeued while the worker was away", async () => {
    const job = await createJob();
    const first = await connectWorker();
    first.send({ type: "job.ack", jobId: job.id, attempt: 1 });
    await first.sync();
    first.ws.close(1001, "gone");

    await expireLease(job.id);
    await runDurableObjectAlarm(hub());
    expect(await getJob(job.id)).toMatchObject({ status: "queued", attempts: 1 });

    const second = await connectWorker({ activeJobIds: [job.id] });
    expect(dispatches(second.initial)).toEqual([]);
    expect(await getJob(job.id)).toMatchObject({ status: "running", attempts: 1 });
    second.send({ type: "job.result", jobId: job.id, status: "succeeded", output: {} });
    await second.sync();
    expect((await getJob(job.id)).status).toBe("succeeded");
    second.ws.close(1000);
  });

  it("requeues jobs a restarted worker no longer has", async () => {
    const job = await createJob();
    const first = await connectWorker();
    first.send({ type: "job.ack", jobId: job.id, attempt: 1 });
    await first.sync();
    first.ws.close(1001, "gone");

    const restarted = await connectWorker({ activeJobIds: [] });
    const [again] = dispatches(restarted.initial);
    expect(again).toMatchObject({ attempt: 2, job: { id: job.id } });
    restarted.ws.close(1000);
  });

  it("recovers after the hub restarts: no job lost, none dispatched twice", async () => {
    const running = await createJob();
    const worker = await connectWorker();
    worker.send({ type: "job.ack", jobId: running.id, attempt: 1 });
    await worker.sync();
    const waiting = await createJob(); // queued behind the running one (concurrency 1)

    await abortAllDurableObjects(); // hub restart: in-memory state and sockets are gone
    const back = await connectWorker({ activeJobIds: [running.id] });
    expect(dispatches(back.initial)).toEqual([]);
    back.send({ type: "job.result", jobId: running.id, status: "succeeded", output: {} });
    const got = await back.sync();
    expect(dispatches(got).map((d) => d.job.id)).toEqual([waiting.id]);
    expect(await getJob(running.id)).toMatchObject({ status: "succeeded", attempts: 1 });
    back.ws.close(1000);
  });

  it("keeps serving a hibernated worker socket after eviction", async () => {
    const job = await createJob();
    const worker = await connectWorker();
    worker.send({ type: "job.ack", jobId: job.id, attempt: 1 });
    await worker.sync();

    await evictDurableObject(hub()); // sockets hibernate, attachments survive
    worker.send({ type: "job.result", jobId: job.id, status: "succeeded", output: { after: 1 } });
    expect(await worker.sync()).toEqual([{ type: "job.result.ack", jobId: job.id }]);
    expect(await getJob(job.id)).toMatchObject({ status: "succeeded", output: { after: 1 } });
    worker.ws.close(1000);
  });

  it("hands back released jobs without consuming an attempt and stops dispatching to a draining worker", async () => {
    const job = await createJob();
    const leaving = await connectWorker();
    leaving.send({ type: "job.ack", jobId: job.id, attempt: 1 });
    leaving.send({ type: "worker.drain" });
    leaving.send({ type: "job.release", jobId: job.id, attempt: 1, reason: "shutdown" });
    expect(dispatches(await leaving.sync())).toEqual([]);
    expect(await getJob(job.id)).toMatchObject({ status: "queued", attempts: 0 });
    expect((await presence()).online).toBe(false);
    leaving.ws.close(1000);

    const next = await connectWorker({ workerId: "mac-test", activeJobIds: [] });
    expect(dispatches(next.initial)[0]?.attempt).toBe(1);
    next.ws.close(1000);
  });
});

describe("client stream", () => {
  const stream = (query = "") =>
    openSocket<JobStreamMessage>(`/api/jobs/stream${query}`, (raw) => {
      const decoded = decodeJobStreamMessage(raw);
      if (!decoded.ok) throw new Error(decoded.error);
      return decoded.message;
    });

  it("sends a snapshot, then every change of the watched job", async () => {
    const job = await createJob();
    const client = await stream(`?jobId=${job.id}`);
    const snapshot = await client.next();
    expect(snapshot.type).toBe("jobs.snapshot");
    if (snapshot.type === "jobs.snapshot") {
      expect(snapshot.jobs.map((j) => j.id)).toEqual([job.id]);
      expect(snapshot.presence.online).toBe(false);
    }

    const worker = await connectWorker();
    worker.send({ type: "job.progress", jobId: job.id, progress: 0.3, message: "çalışıyor" });
    worker.send({ type: "job.result", jobId: job.id, status: "succeeded", output: { x: 1 } });
    await worker.sync();

    const updates: Job[] = [];
    while (updates.at(-1)?.status !== "succeeded") {
      const m = await client.next();
      if (m.type === "job.updated") updates.push(m.job);
    }
    expect(updates.map((j) => j.status)).toEqual(["running", "running", "succeeded"]);
    expect(updates[1]).toMatchObject({ progress: 0.3, progressMessage: "çalışıyor" });

    client.ws.send(JSON.stringify({ type: "ping", ts: 5 }));
    let pong: JobStreamMessage | undefined;
    while (pong?.type !== "pong") pong = await client.next();
    expect(pong).toEqual({ type: "pong", ts: 5 });
    client.ws.close(1000);
    worker.ws.close(1000);
  });

  it("filters by brand and pushes presence changes", async () => {
    const brand = await createBrand();
    const other = await createBrand();
    const client = await stream(`?brandId=${brand.id}`);
    expect((await client.next()).type).toBe("jobs.snapshot");

    const worker = await connectWorker({ capabilities: [] });
    let seen: JobStreamMessage;
    do seen = await client.next();
    while (seen.type !== "presence");
    expect(seen.type === "presence" && seen.presence.online).toBe(true);

    await createJob({ type: "brand.analyze", brandId: other.id, payload: {} });
    const mine = await createJob({ type: "brand.analyze", brandId: brand.id, payload: {} });
    const jobUpdates: string[] = [];
    while (jobUpdates.length === 0) {
      const m = await client.next();
      if (m.type === "job.updated") jobUpdates.push(m.job.id);
    }
    expect(jobUpdates).toEqual([mine.id]);
    client.ws.close(1000);
    worker.ws.close(1000);
  });

  it("validates the stream filter", async () => {
    const notUpgrade = await localFetch(`${BASE}/api/jobs/stream`);
    expect(notUpgrade.status).toBe(426);
    const missing = await localFetch(`${BASE}/api/jobs/stream?jobId=nope`, {
      headers: { Upgrade: "websocket" },
    });
    expect(missing.status).toBe(404);
    const both = await localFetch(`${BASE}/api/jobs/stream?jobId=a&brandId=b`, {
      headers: { Upgrade: "websocket" },
    });
    expect(both.status).toBe(400);
  });
});

describe("worker usage", () => {
  const report = {
    windows: [
      {
        kind: "five_hour" as const,
        usedPercent: 42,
        resetsAt: "2026-11-16T18:00:00.000Z",
        limited: false,
      },
      { kind: "weekly" as const, usedPercent: 91.5, limited: false },
    ],
    source: "claude-cli",
    observedAt: "2026-11-16T14:00:00.000Z",
  };

  it("stores the latest report, serves it in presence and keeps it across hub restarts", async () => {
    expect((await presence()).usage).toBeUndefined();
    const client = await openSocket<JobStreamMessage>("/api/jobs/stream", (raw) => {
      const decoded = decodeJobStreamMessage(raw);
      if (!decoded.ok) throw new Error(decoded.error);
      return decoded.message;
    });
    expect((await client.next()).type).toBe("jobs.snapshot");

    const worker = await connectWorker();
    worker.send({ type: "worker.usage", ...report });
    await worker.sync();
    expect((await presence()).usage).toEqual(report);

    let seen: JobStreamMessage;
    do seen = await client.next();
    while (!(seen.type === "presence" && seen.presence.usage));
    expect(seen.type === "presence" && seen.presence.usage).toEqual(report);

    const newer = { ...report, windows: [{ kind: "other" as const, limited: true }] };
    worker.send({ type: "worker.usage", ...newer });
    await worker.sync();
    expect((await presence()).usage).toEqual(newer);
    client.ws.close(1000);
    worker.ws.close(1000);

    await abortAllDurableObjects(); // hub restart: DO storage survives
    expect((await presence()).usage).toEqual(newer);
  });

  it("ignores a malformed usage report", async () => {
    const worker = await connectWorker();
    worker.ws.send(
      JSON.stringify({ type: "worker.usage", windows: [{ kind: "daily" }], source: "x" }),
    );
    await worker.sync();
    expect((await presence()).usage).toBeUndefined();
    worker.ws.close(1000);
  });
});

describe("WebSocket init safety and Mac worker engagement gating (F3.11)", () => {
  it("closes /conversations socket with 1011 when openConversation fails instead of throwing 500", async () => {
    const res = await hub().fetch(
      new Request("https://hub/conversations?conversationId=nonexistent-conv", {
        headers: { Upgrade: "websocket" },
      }),
    );
    expect(res.status).toBe(101);
    const ws = res.webSocket;
    expect(ws).toBeDefined();
    const closed = new Promise<{ code: number; reason: string }>((resolve) => {
      ws?.addEventListener("close", (ev) => resolve({ code: ev.code, reason: ev.reason }));
    });
    ws?.accept();
    await expect(closed).resolves.toEqual({ code: 1011, reason: "init failed" });
  });

  it("does not run queueEngagementIfDue when only a canvas runner is connected", async () => {
    await runInDurableObject(hub(), async (_instance, state) => {
      await state.storage.delete("engagement:checkedAt");
    });
    const canvasOnly = await connectWorker({
      workerId: "canvas-only",
      capabilities: ["canvas.read", "canvas.apply"],
    });
    await runDurableObjectAlarm(hub());
    const afterCanvas = await runInDurableObject(hub(), async (_instance, state) =>
      state.storage.get<number>("engagement:checkedAt"),
    );
    expect(afterCanvas).toBeUndefined();
    canvasOnly.ws.close(1000);

    const mac = await connectWorker({ workerId: "mac-main", capabilities: [] });
    await runDurableObjectAlarm(hub());
    const afterMac = await runInDurableObject(hub(), async (_instance, state) =>
      state.storage.get<number>("engagement:checkedAt"),
    );
    expect(typeof afterMac).toBe("number");
    mac.ws.close(1000);
  });
});
