// Request budget (the API will be billed per request on Cloudflare): changes are pushed as nudges
// on the sockets that are open anyway instead of being polled for, an idle hub sleeps, keepalive
// pings never wake it, and the API counts its requests in memory.
import { abortAllDurableObjects, runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import {
  decodeJobStreamMessage,
  decodeMessage,
  encodeMessage,
  HealthResponse,
  type JobStreamMessage,
  KEEPALIVE_PING_FRAME,
  KEEPALIVE_PONG_FRAME,
  type ProtocolMessage,
  WorkerDueSchedules,
  type WorkerToHubMessage,
} from "@studio/contract";
import { beforeEach, describe, expect, it } from "vitest";
import { MemoryRateLimiter } from "../src/lib/rate-limit.ts";
import { RequestMeter, routePattern } from "../src/lib/request-meter.ts";
import {
  api,
  approvedContent,
  BASE,
  createAccount,
  createBrand,
  inOneHour,
  localFetch,
} from "./helpers.ts";

const hub = () => env.HUB.getByName("main");

/** A socket through the Worker that keeps every text frame (raw) it receives. */
async function open(path: string, headers: Record<string, string> = {}) {
  const res = await localFetch(`${BASE}${path}`, { headers: { Upgrade: "websocket", ...headers } });
  if (res.status !== 101) throw new Error(`upgrade failed: ${res.status}`);
  const ws = res.webSocket;
  if (!ws) throw new Error("no webSocket");
  ws.accept();
  const raw: string[] = [];
  ws.addEventListener("message", (event) => raw.push(String(event.data)));
  /** Wait until `pred` holds over the frames so far (or time out). */
  async function until(pred: (frames: string[]) => boolean, timeoutMs = 2000) {
    const deadline = Date.now() + timeoutMs;
    while (!pred(raw)) {
      if (Date.now() > deadline) throw new Error(`timed out; got ${JSON.stringify(raw)}`);
      await new Promise((r) => setTimeout(r, 20));
    }
  }
  return { ws, raw, until };
}

async function worker(opts: { notify?: boolean; workerId?: string } = {}) {
  const socket = await open("/api/hub", { Authorization: `Bearer ${env.WORKER_TOKEN}` });
  const send = (m: WorkerToHubMessage) => socket.ws.send(encodeMessage(m));
  const messages = () =>
    socket.raw
      .map((r) => decodeMessage(r))
      .filter((d): d is { ok: true; message: ProtocolMessage } => d.ok)
      .map((d) => d.message);
  let seq = 5000;
  /** Everything up to the answer of a fresh (normal) ping. */
  async function sync() {
    const ts = ++seq;
    send({ type: "ping", ts });
    await socket.until(() => messages().some((m) => m.type === "pong" && m.ts === ts));
  }
  send({
    type: "hello",
    protocolVersion: 1,
    workerId: opts.workerId ?? "mac-budget",
    capabilities: ["demo.echo"],
    ...(opts.notify ? { notify: true } : {}),
  });
  await sync();
  const notifies = () => messages().filter((m) => m.type === "hub.notify");
  return { ...socket, send, sync, notifies };
}

async function client() {
  const socket = await open("/api/jobs/stream");
  const events = () =>
    socket.raw
      .map((r) => decodeJobStreamMessage(r))
      .filter((d): d is { ok: true; message: JobStreamMessage } => d.ok)
      .map((d) => d.message);
  await socket.until(() => events().some((e) => e.type === "jobs.snapshot"));
  const changes = () => events().filter((e) => e.type === "studio.changed");
  return { ...socket, events, changes };
}

const WORKER = () => ({ Authorization: `Bearer ${env.WORKER_TOKEN}` });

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

describe("change nudges instead of polling", () => {
  it("a publishing settings change tells the apps and the workers that understand hub.notify", async () => {
    const modern = await worker({ notify: true, workerId: "mac-new" });
    const older = await worker({ workerId: "mac-old" });
    const app = await client();
    const res = await api("PATCH", "/api/publishing/settings", { maxLatenessMinutes: 90 });
    expect(res.status).toBe(200);
    await modern.until(() => modern.notifies().length > 0);
    expect(modern.notifies()).toEqual([{ type: "hub.notify", topics: ["publishing"] }]);
    await app.until(() => app.changes().length > 0);
    expect(app.changes()).toEqual([{ type: "studio.changed", topics: ["publishing"] }]);
    // An older worker never gets a frame it cannot read.
    await older.sync();
    expect(older.notifies()).toEqual([]);
    for (const s of [modern, older, app]) s.ws.close(1000);
  });

  it("the app's sync request (window focus) wakes only the worker", async () => {
    const w = await worker({ notify: true });
    const app = await client();
    expect((await api("POST", "/api/publishing/sync")).status).toBe(200);
    await w.until(() => w.notifies().length > 0);
    expect(w.notifies()[0]).toEqual({ type: "hub.notify", topics: ["publishing"] });
    await new Promise((r) => setTimeout(r, 100));
    expect(app.changes()).toEqual([]);
    w.ws.close(1000);
    app.ws.close(1000);
  });

  it("creating, moving and cancelling a schedule wakes the worker and refreshes calendars", async () => {
    const brand = await createBrand();
    const account = await createAccount(brand.id);
    const { content } = await approvedContent(brand.id);
    const w = await worker({ notify: true });
    const app = await client();
    const created = await api<{ id: string }>("POST", "/api/schedules", {
      contentId: content.id,
      socialAccountId: account.id,
      scheduledAt: inOneHour(),
    });
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    await w.until(() => w.notifies().length >= 1);
    await app.until(() => app.changes().length >= 1);
    expect(app.changes()[0]).toEqual({
      type: "studio.changed",
      topics: ["schedules"],
      brandId: brand.id,
    });
    const moved = await api("PATCH", `/api/schedules/${created.body.id}`, {
      scheduledAt: new Date(Date.now() + 2 * 3_600_000).toISOString(),
    });
    expect(moved.status).toBe(200);
    await w.until(() => w.notifies().length >= 2);
    expect((await api("POST", `/api/schedules/${created.body.id}/cancel`)).status).toBe(200);
    await w.until(() => w.notifies().length >= 3);
    // One nudge per change (the sync-request check does not add a second one here).
    await w.sync();
    expect(w.notifies()).toHaveLength(3);
    expect(w.notifies().every((n) => n.type === "hub.notify" && n.topics[0] === "schedules")).toBe(
      true,
    );
    w.ws.close(1000);
    app.ws.close(1000);
  });

  it("a write elsewhere that asks for a cloud sync (a post trashed) wakes the worker too", async () => {
    const brand = await createBrand();
    const account = await createAccount(brand.id);
    const { content } = await approvedContent(brand.id);
    expect(
      (
        await api("POST", "/api/schedules", {
          contentId: content.id,
          socialAccountId: account.id,
          scheduledAt: inOneHour(),
        })
      ).status,
    ).toBe(201);
    const w = await worker({ notify: true });
    // Editing the post's text revokes its approval and cancels its pending schedule.
    const res = await api("PATCH", `/api/contents/${content.id}`, { caption: "Yeni metin" });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    await w.until(() => w.notifies().length >= 1);
    expect(w.notifies()[0]).toEqual({ type: "hub.notify", topics: ["schedules"] });
    w.ws.close(1000);
  });

  it("approving a post nudges the apps with `contents` (the Mac's output folder copies it)", async () => {
    const brand = await createBrand();
    const app = await client();
    const { content } = await approvedContent(brand.id);
    await app.until(() => app.changes().length >= 1);
    expect(app.changes()).toEqual([
      { type: "studio.changed", topics: ["contents"], brandId: brand.id },
    ]);
    // Approving the same hash again changes nothing: no second nudge.
    const current = content.currentVersion;
    if (!current) throw new Error("no version");
    const again = await api("POST", `/api/contents/${content.id}/approve`, {
      hash: current.contentHash,
    });
    expect(again.status).toBe(200);
    await new Promise((r) => setTimeout(r, 100));
    expect(app.changes()).toHaveLength(1);
    app.ws.close(1000);
  });

  it("conversation, comment and phone-settings writes nudge the apps; reads never do", async () => {
    const app = await client();
    await api("GET", "/api/conversations");
    const created = await api<{ id: string }>("POST", "/api/conversations", { title: "Kasım" });
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    await app.until(() => app.changes().length >= 1);
    expect(app.changes()).toEqual([{ type: "studio.changed", topics: ["conversations"] }]);
    const queued = await api("POST", "/api/host/settings/changes", {
      values: { ownerName: "Burak" },
    });
    expect(queued.status, JSON.stringify(queued.body)).toBeLessThan(300);
    await app.until(() => app.changes().length >= 2);
    expect(app.changes()[1]).toEqual({ type: "studio.changed", topics: ["host-settings"] });
    app.ws.close(1000);
  });

  it("the due list says when the next schedule comes due", async () => {
    const brand = await createBrand();
    const account = await createAccount(brand.id);
    const { content } = await approvedContent(brand.id);
    const at = inOneHour();
    expect(
      (
        await api("POST", "/api/schedules", {
          contentId: content.id,
          socialAccountId: account.id,
          scheduledAt: at,
        })
      ).status,
    ).toBe(201);
    const q = `/api/worker/schedules/due?mode=local&before=${encodeURIComponent(new Date().toISOString())}`;
    const res = await localFetch(`${BASE}${q}`, { headers: WORKER() });
    const due = WorkerDueSchedules.parse(await res.json());
    // Other tests' schedules share the database: the next one is this one or an earlier one.
    expect(typeof due.nextAt).toBe("string");
    expect(Date.parse(due.nextAt ?? "")).toBeLessThanOrEqual(Date.parse(at));
    // Without `before` (the cloud push list) there is no `nextAt`.
    const all = await localFetch(`${BASE}/api/worker/schedules/due`, { headers: WORKER() });
    expect(WorkerDueSchedules.parse(await all.json()).nextAt).toBeUndefined();
  });
});

describe("the hub sleeps while idle", () => {
  it("answers the keepalive ping without waking and still knows the worker lives", async () => {
    const w = await worker({ notify: true });
    w.ws.send(KEEPALIVE_PING_FRAME);
    await w.until((frames) => frames.includes(KEEPALIVE_PONG_FRAME));
    // Old-style pings (another ts) still get their normal answer.
    await w.sync();
    const presence = (await api<{ online: boolean }>("GET", "/api/workers/presence")).body;
    expect(presence.online).toBe(true);
    w.ws.close(1000);
  });

  it("with a worker connected and no job, the sweep is planned 5 minutes out (1 minute when busy)", async () => {
    const w = await worker();
    const idle = await runInDurableObject(hub(), async (_i, state) => state.storage.getAlarm());
    expect((idle ?? 0) - Date.now()).toBeGreaterThan(4 * 60_000);
    // A job nobody here can run waits: the safety net comes back to a minute.
    const res = await api("POST", "/api/jobs", { type: "image.generate", payload: {} });
    expect([201, 400]).toContain(res.status);
    if (res.status === 201) {
      await runInDurableObject(hub(), async (instance) => {
        await (instance as unknown as { scheduleAlarm(): Promise<void> }).scheduleAlarm();
      });
      const busy = await runInDurableObject(hub(), async (_i, state) => state.storage.getAlarm());
      expect((busy ?? 0) - Date.now()).toBeLessThanOrEqual(60_000);
    }
    w.ws.close(1000);
  });

  it("idle workers' pings and presence never write D1 (no job row touched)", async () => {
    const w = await worker();
    const before = await env.DB.prepare(
      "select count(*) as n, max(updated_at) as u from jobs",
    ).first();
    for (let i = 0; i < 5; i++) w.ws.send(KEEPALIVE_PING_FRAME);
    await w.sync();
    await w.sync();
    const after = await env.DB.prepare(
      "select count(*) as n, max(updated_at) as u from jobs",
    ).first();
    expect(after).toEqual(before);
    w.ws.close(1000);
  });
});

describe("request meter", () => {
  it("folds ids into route patterns", () => {
    expect(routePattern("get", "/api/schedules/0193b6a2-1f2e-7c3d-8e4f-0123456789ab/logs")).toBe(
      "GET /api/schedules/:id/logs",
    );
    expect(routePattern("POST", "/api/host/settings/sync")).toBe("POST /api/host/settings/sync");
    expect(routePattern("GET", "/api/jobs/123")).toBe("GET /api/jobs/:id");
  });

  it("counts by hour, reports the top routes and logs one line per finished hour", () => {
    const clock = { t: Date.parse("2026-11-26T09:10:00.000Z") };
    const lines: string[] = [];
    const meter = new RequestMeter(
      () => clock.t,
      (l) => lines.push(l),
    );
    for (let i = 0; i < 30; i++) meter.record("GET", "/api/worker/publishing/config");
    meter.record("POST", "/api/host/settings/sync");
    clock.t += 60 * 60_000; // 10:10
    meter.record("GET", "/api/health");
    const snap = meter.snapshot();
    expect(snap.total).toBe(32);
    expect(snap.since).toBe("2026-11-26T09:00:00.000Z");
    expect(snap.top[0]).toEqual({ route: "GET /api/worker/publishing/config", count: 30 });
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain("31 request(s)");
  });

  it("shows the budget to the owner in /api/health, never to an anonymous caller", async () => {
    await api("GET", "/api/brands");
    const owner = HealthResponse.parse((await api("GET", "/api/health")).body);
    expect(owner.requests?.total).toBeGreaterThan(0);
    expect(owner.requests?.top.length).toBeGreaterThan(0);
    const anon = await localFetch(`${BASE}/api/health`, {
      headers: { "CF-Connecting-IP": "192.168.1.20", "X-Studio-Gateway": "1" },
    });
    expect(HealthResponse.parse(await anon.json()).requests).toBeUndefined();
  });
});

describe("in-memory request limit", () => {
  it("limits per subject per window and starts over in the next window", () => {
    const limiter = new MemoryRateLimiter();
    const rule = { name: "req:session", limit: 3, windowMs: 60_000 };
    const t = 1_000_000;
    expect([1, 2, 3].map(() => limiter.hit(rule, "s1", t).ok)).toEqual([true, true, true]);
    expect(limiter.hit(rule, "s1", t + 10_000)).toEqual({ ok: false, retryAfterSeconds: 50 });
    expect(limiter.hit(rule, "s2", t + 10_000).ok).toBe(true);
    expect(limiter.hit(rule, "s1", t + 60_000).ok).toBe(true);
  });

  it("keeps its memory bounded", () => {
    const limiter = new MemoryRateLimiter(100);
    const rule = { name: "req:session", limit: 3, windowMs: 60_000 };
    for (let i = 0; i < 1_000; i++) limiter.hit(rule, `s${i}`, 1_000_000);
    expect(limiter.size).toBeLessThanOrEqual(100);
  });
});
