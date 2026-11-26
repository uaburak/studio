import { abortAllDurableObjects, runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import {
  decodeMessage,
  encodeMessage,
  Job,
  type JobDispatchMessage,
  type ProtocolMessage,
  WorkerPresence,
  type WorkerToHubMessage,
} from "@studio/contract";
import { beforeEach, describe, expect, it } from "vitest";
import { api, BASE, localFetch } from "./helpers.ts";

/*
 * "Mac first" (hello.preference): when several connected workers can run a job and have room,
 * the most preferred one gets it; the next one gets what the first cannot take (full, missing
 * capability, gone). Equal preferences keep the earlier behaviour.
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

let pingSeq = 70_000;

async function connectWorker(opts: {
  workerId: string;
  preference?: number;
  concurrency?: number;
  capabilities?: string[];
}) {
  const res = await localFetch(`${BASE}/api/hub`, {
    headers: { Upgrade: "websocket", Authorization: `Bearer ${env.WORKER_TOKEN}` },
  });
  if (res.status !== 101) throw new Error(`upgrade failed: ${res.status}`);
  const ws = res.webSocket;
  if (!ws) throw new Error("no webSocket");
  const inbox: ProtocolMessage[] = [];
  const closed = new Promise<void>((resolve) => ws.addEventListener("close", () => resolve()));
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
    capabilities: opts.capabilities ?? ["demo.echo"],
    concurrency: opts.concurrency ?? 1,
    ...(opts.preference !== undefined ? { preference: opts.preference } : {}),
  });
  const initial = await sync();
  return { ws, send, sync, initial, closed };
}

const dispatched = (messages: ProtocolMessage[]) =>
  messages.filter((m): m is JobDispatchMessage => m.type === "job.dispatch").map((m) => m.job.id);

async function createJob(type = "demo.echo"): Promise<Job> {
  const res = await api("POST", "/api/jobs", { type, payload: { text: "tercih" } });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  return Job.parse(res.body);
}

async function workerOf(id: string): Promise<string | undefined> {
  const res = await api("GET", `/api/jobs/${id}`);
  return Job.parse(res.body).workerId;
}

describe("worker preference", () => {
  it("gives a job to the most preferred worker, whatever the connection order", async () => {
    const cloud = await connectWorker({ workerId: "cloud", preference: 0 });
    const mac = await connectWorker({ workerId: "mac", preference: 100 });
    const job = await createJob();
    expect(dispatched(await mac.sync())).toEqual([job.id]);
    expect(dispatched(await cloud.sync())).toEqual([]);
    expect(await workerOf(job.id)).toBe("mac");

    // Presence shows the preference.
    const presence = WorkerPresence.parse((await api("GET", "/api/workers/presence")).body);
    expect(presence.workers.find((w) => w.workerId === "mac")?.preference).toBe(100);
    expect(presence.workers.find((w) => w.workerId === "cloud")?.preference).toBe(0);
    mac.ws.close(1000);
    cloud.ws.close(1000);
  });

  it("sends the overflow to the next worker while the preferred one is full", async () => {
    const mac = await connectWorker({ workerId: "mac", preference: 10, concurrency: 1 });
    const cloud = await connectWorker({ workerId: "cloud", preference: 1, concurrency: 2 });
    const first = await createJob();
    const second = await createJob();
    expect(dispatched(await mac.sync())).toEqual([first.id]);
    expect(dispatched(await cloud.sync())).toEqual([second.id]);
    mac.ws.close(1000);
    cloud.ws.close(1000);
  });

  it("sends a job the preferred worker cannot run to the one that can", async () => {
    const mac = await connectWorker({
      workerId: "mac",
      preference: 10,
      capabilities: ["content.check"],
    });
    const cloud = await connectWorker({ workerId: "cloud", preference: 0 });
    const job = await createJob();
    expect(dispatched(await cloud.sync())).toEqual([job.id]);
    expect(dispatched(await mac.sync())).toEqual([]);
    mac.ws.close(1000);
    cloud.ws.close(1000);
  });

  it("hands queued jobs to the next worker once the preferred one is gone", async () => {
    const mac = await connectWorker({ workerId: "mac", preference: 10, concurrency: 1 });
    const cloud = await connectWorker({ workerId: "cloud", preference: 0, concurrency: 1 });
    // Fill both, then queue one more.
    const a = await createJob();
    const b = await createJob();
    expect(dispatched(await mac.sync())).toEqual([a.id]);
    expect(dispatched(await cloud.sync())).toEqual([b.id]);
    const c = await createJob();
    expect(await workerOf(c.id)).toBeUndefined();

    // The Mac goes away (its running job keeps its lease); the cloud worker frees its slot.
    mac.ws.close(1000);
    cloud.send({ type: "job.ack", jobId: b.id, attempt: 1 });
    cloud.send({ type: "job.result", jobId: b.id, status: "succeeded", attempt: 1 });
    const after = await cloud.sync();
    expect(dispatched(after)).toEqual([c.id]);
    // A new job also goes to the cloud worker (the only one left).
    cloud.send({ type: "job.ack", jobId: c.id, attempt: 1 });
    cloud.send({ type: "job.result", jobId: c.id, status: "succeeded", attempt: 1 });
    await cloud.sync();
    const d = await createJob();
    expect(dispatched(await cloud.sync())).toEqual([d.id]);
    // The Mac's running job is untouched: still running, still its (lease logic unchanged).
    const running = Job.parse((await api("GET", `/api/jobs/${a.id}`)).body);
    expect(running).toMatchObject({ status: "running", workerId: "mac" });
    cloud.ws.close(1000);
  });

  it("keeps the old order when no worker sends a preference", async () => {
    const first = await connectWorker({ workerId: "first" });
    const second = await connectWorker({ workerId: "second" });
    const job = await createJob();
    expect(dispatched(await first.sync())).toEqual([job.id]);
    expect(dispatched(await second.sync())).toEqual([]);
    first.ws.close(1000);
    second.ws.close(1000);
  });
});
