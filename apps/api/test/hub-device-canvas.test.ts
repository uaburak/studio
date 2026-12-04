import { abortAllDurableObjects, runInDurableObject } from "cloudflare:test";
import { env, exports } from "cloudflare:workers";
import {
  decodeMessage,
  encodeMessage,
  Job,
  type JobDispatchMessage,
  type ProtocolMessage,
  type SessionIssued,
  type UserWithInvite,
  type WorkerToHubMessage,
} from "@studio/contract";
import { beforeEach, describe, expect, it } from "vitest";
import { deviceMayRun } from "../src/hub.ts";
import { api, BASE, createBrand, createContent, LOCAL, localFetch, uniq } from "./helpers.ts";

/*
 * A phone's Wecra engine as a canvas worker (`GET /api/hub/canvas`, Aşama 4): an owner or Admin
 * session, never a customer; only `DEVICE_CANVAS_JOB_TYPES`; an Admin's phone only its brands'
 * jobs; the Mac app's canvas runner first — while it is connected the phone gets no canvas job,
 * even when the Mac is full; ending the session closes the phone's socket.
 */

const hub = () => env.HUB.getByName("main");
const PASSWORD = "dogru-parola-123";

let ipCounter = 0;
const lan = () => ({
  "CF-Connecting-IP": `10.61.${Math.floor(ipCounter / 250)}.${(ipCounter++ % 250) + 1}`,
  "X-Studio-Gateway": "1",
});

beforeEach(async () => {
  await abortAllDurableObjects();
  await env.DB.prepare(
    "update jobs set status = 'cancelled', lease_expires_at = null where status in ('queued', 'running')",
  ).run();
  await env.DB.prepare("delete from rate_limits").run();
  await runInDurableObject(hub(), async (_instance, state) => {
    await state.storage.deleteAlarm();
    await state.storage.deleteAll();
  });
});

async function signedIn(role: "owner" | "member" | "client", brandIds: string[] = []) {
  const created = await exports.default.fetch(`${BASE}/api/users`, {
    method: "POST",
    headers: { ...LOCAL, "content-type": "application/json" },
    body: JSON.stringify({ name: "Telefon", email: `${uniq(role)}@example.com`, role, brandIds }),
  });
  const user = (await created.json()) as UserWithInvite;
  expect(created.status, JSON.stringify(user)).toBe(201);
  const accepted = await exports.default.fetch(`${BASE}/api/auth/invites/accept`, {
    method: "POST",
    headers: { ...lan(), "content-type": "application/json" },
    body: JSON.stringify({
      token: user.invite.token,
      password: PASSWORD,
      deviceName: "iPhone",
      platform: "ios",
    }),
  });
  const session = (await accepted.json()) as SessionIssued;
  expect(accepted.status, JSON.stringify(session)).toBe(200);
  return { token: session.token, userId: user.user.id };
}

let pingSeq = 90_000;

function wire(ws: WebSocket) {
  const inbox: ProtocolMessage[] = [];
  let closed = false;
  ws.addEventListener("message", (event) => {
    const decoded = decodeMessage(event.data);
    if (decoded.ok) inbox.push(decoded.message);
  });
  ws.addEventListener("close", () => {
    closed = true;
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
  return { ws, send, sync, isClosed: () => closed };
}

/** `/api/hub/canvas` with a session: the upgrade's status (a refusal's). */
async function upgradeStatus(token: string): Promise<number> {
  const res = await exports.default.fetch(`${BASE}/api/hub/canvas`, {
    headers: { ...lan(), Upgrade: "websocket", Authorization: `Bearer ${token}` },
  });
  res.webSocket?.accept();
  res.webSocket?.close(1000);
  return res.status;
}

/** The phone: `/api/hub/canvas` with a session, then `hello`. */
async function connectPhone(token: string, capabilities: string[], workerId = uniq("iphone")) {
  const res = await exports.default.fetch(`${BASE}/api/hub/canvas`, {
    headers: { ...lan(), Upgrade: "websocket", Authorization: `Bearer ${token}` },
  });
  const ws = res.webSocket;
  if (res.status !== 101 || !ws)
    throw new Error(`upgrade failed: ${res.status} ${await res.text()}`);
  const socket = wire(ws);
  socket.send({
    type: "hello",
    protocolVersion: 1,
    workerId,
    capabilities,
    concurrency: 4,
    preference: 500,
  });
  await socket.sync();
  return { ...socket, workerId };
}

/** The Mac app's canvas runner (the worker token, canvas types only). */
async function connectMacRunner() {
  const res = await localFetch(`${BASE}/api/hub`, {
    headers: { Upgrade: "websocket", Authorization: `Bearer ${env.WORKER_TOKEN}` },
  });
  if (res.status !== 101 || !res.webSocket) throw new Error(`upgrade failed: ${res.status}`);
  const socket = wire(res.webSocket);
  socket.send({
    type: "hello",
    protocolVersion: 1,
    workerId: "mac-canvas",
    capabilities: [
      "canvas.read",
      "canvas.apply",
      "canvas.create",
      "canvas.session",
      "canvas.import",
    ],
    concurrency: 1,
  });
  await socket.sync();
  return socket;
}

const dispatched = (messages: ProtocolMessage[]) =>
  messages.filter((m): m is JobDispatchMessage => m.type === "job.dispatch").map((m) => m.job.id);

async function canvasRead(brandId: string): Promise<Job> {
  const content = await createContent(brandId);
  const res = await api("POST", "/api/jobs", {
    type: "canvas.read",
    brandId,
    contentId: content.id,
    payload: {},
  });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  return Job.parse(res.body);
}

describe("a phone's canvas worker", () => {
  it("lets an owner's phone run canvas jobs, and nothing else", async () => {
    const brand = await createBrand();
    const owner = await signedIn("owner");
    const phone = await connectPhone(owner.token, ["canvas.read", "canvas.apply", "demo.echo"]);
    const job = await canvasRead(brand.id);
    expect(dispatched(await phone.sync())).toEqual([job.id]);
    // Never another type, whatever it announced.
    const echo = await api("POST", "/api/jobs", { type: "demo.echo", payload: { text: "x" } });
    expect(echo.status).toBe(201);
    expect(dispatched(await phone.sync())).toEqual([]);
    // One at a time: a second canvas job waits for the first.
    const second = await canvasRead(brand.id);
    expect(dispatched(await phone.sync())).toEqual([]);
    phone.send({ type: "job.ack", jobId: job.id, attempt: 1 });
    phone.send({ type: "job.result", jobId: job.id, status: "succeeded", output: {}, attempt: 1 });
    expect(dispatched(await phone.sync())).toEqual([second.id]);
    const done = Job.parse((await api("GET", `/api/jobs/${job.id}`)).body);
    expect(done).toMatchObject({ status: "succeeded", workerId: phone.workerId });
    // Presence: the phone is not "the Mac" (online stays false).
    const presence = await api<{ online: boolean }>("GET", "/api/workers/presence");
    expect(presence.body.online).toBe(false);
    phone.ws.close(1000);
  });

  it("refuses a customer, and a request without a session", async () => {
    const brand = await createBrand();
    const client = await signedIn("client", [brand.id]);
    expect(await upgradeStatus(client.token)).toBe(403);
    const anonymous = await exports.default.fetch(`${BASE}/api/hub/canvas`, {
      headers: { ...lan(), Upgrade: "websocket" },
    });
    expect(anonymous.status).toBe(401);
  });

  it("keeps the canvas jobs on the Mac while its canvas runner is connected, even when it is full", async () => {
    const brand = await createBrand();
    const owner = await signedIn("owner");
    const phone = await connectPhone(owner.token, ["canvas.read"]);
    const mac = await connectMacRunner();
    const first = await canvasRead(brand.id);
    const second = await canvasRead(brand.id);
    expect(dispatched(await mac.sync())).toEqual([first.id]);
    expect(dispatched(await phone.sync())).toEqual([]);
    expect(Job.parse((await api("GET", `/api/jobs/${second.id}`)).body).status).toBe("queued");
    // The Mac goes away: the phone takes what waits.
    mac.ws.close(1000);
    await new Promise((r) => setTimeout(r, 50));
    const third = await canvasRead(brand.id);
    const got = dispatched(await phone.sync());
    expect(got[0]).toBe(second.id);
    expect(got).not.toContain(third.id);
    phone.ws.close(1000);
  });

  it("gives an Admin's phone only its brands' canvas jobs", async () => {
    const mine = await createBrand({ name: "Kendi markası" });
    const other = await createBrand({ name: "Başka marka" });
    const admin = await signedIn("member", [mine.id]);
    const phone = await connectPhone(admin.token, ["canvas.read"]);
    const foreign = await canvasRead(other.id);
    expect(dispatched(await phone.sync())).toEqual([]);
    const own = await canvasRead(mine.id);
    expect(dispatched(await phone.sync())).toEqual([own.id]);
    expect(Job.parse((await api("GET", `/api/jobs/${foreign.id}`)).body).status).toBe("queued");
    phone.ws.close(1000);
  });

  it("closes the phone's socket when its session ends", async () => {
    const owner = await signedIn("owner");
    const phone = await connectPhone(owner.token, ["canvas.read"]);
    const out = await exports.default.fetch(`${BASE}/api/auth/logout`, {
      method: "POST",
      headers: { ...lan(), Authorization: `Bearer ${owner.token}` },
    });
    expect(out.status, await out.text()).toBeLessThan(300);
    const deadline = Date.now() + 3000;
    while (!phone.isClosed() && Date.now() < deadline) await new Promise((r) => setTimeout(r, 20));
    expect(phone.isClosed()).toBe(true);
  });

  it("decides brand scope and Mac first in one place", () => {
    const row = { type: "canvas.read", brandId: "b1" };
    const phoneOnly = [{ att: { capabilities: ["canvas.read"], device: {} } }];
    expect(deviceMayRun({ brands: null }, row, phoneOnly)).toBe(true);
    expect(deviceMayRun({ brands: ["b1"] }, row, phoneOnly)).toBe(true);
    expect(deviceMayRun({ brands: ["b2"] }, row, phoneOnly)).toBe(false);
    expect(deviceMayRun({ brands: ["b1"] }, { ...row, brandId: null }, phoneOnly)).toBe(false);
    const withMac = [...phoneOnly, { att: { capabilities: ["canvas.read"] } }];
    expect(deviceMayRun({ brands: null }, row, withMac)).toBe(false);
    const drainingMac = [...phoneOnly, { att: { capabilities: ["canvas.read"], draining: true } }];
    expect(deviceMayRun({ brands: null }, row, drainingMac)).toBe(true);
    const macWithoutType = [...phoneOnly, { att: { capabilities: ["canvas.import"] } }];
    expect(deviceMayRun({ brands: null }, row, macWithoutType)).toBe(true);
  });
});
