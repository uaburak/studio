import { abortAllDurableObjects, runInDurableObject } from "cloudflare:test";
import { env, exports } from "cloudflare:workers";
import {
  decodeMessage,
  encodeMessage,
  type Job,
  type ProtocolMessage,
  type WorkerToHubMessage,
  type WorkerTokenIssued,
  type WorkerTokenList,
} from "@studio/contract";
import { beforeEach, describe, expect, it } from "vitest";
import { createDb } from "../../src/db/client.ts";
import { auditActor } from "../../src/lib/audit.ts";
import { bearer, CLOUD_BASE, call, signedIn } from "./cloud-helpers.ts";

/*
 * Worker tokens in cloud mode: the owner mints one per worker (`swt_…`, shown once), the worker
 * connects to the hub and calls /api/worker/* with it, revoking closes its socket; the shared
 * WORKER_TOKEN is refused.
 */

beforeEach(async () => {
  await abortAllDurableObjects();
  await env.DB.prepare("delete from rate_limits").run();
  await env.DB.prepare(
    "update jobs set status = 'cancelled', lease_expires_at = null where status in ('queued', 'running')",
  ).run();
  await runInDurableObject(env.HUB.getByName("main"), async (_i, state) => {
    await state.storage.deleteAlarm();
    await state.storage.deleteAll();
  });
});

async function connect(token: string, workerId: string, preference?: number) {
  const res = await exports.default.fetch(`${CLOUD_BASE}/api/hub`, {
    headers: { Upgrade: "websocket", ...bearer(token), "CF-Connecting-IP": "203.0.113.50" },
  });
  if (res.status !== 101) throw new Error(`upgrade failed: ${res.status} ${await res.text()}`);
  const ws = res.webSocket;
  if (!ws) throw new Error("no webSocket");
  const inbox: ProtocolMessage[] = [];
  const closed = new Promise<number>((resolve) =>
    ws.addEventListener("close", (event) => resolve(event.code)),
  );
  ws.addEventListener("message", (event) => {
    const decoded = decodeMessage(event.data);
    if (decoded.ok) inbox.push(decoded.message);
  });
  ws.accept();
  const send = (m: WorkerToHubMessage) => ws.send(encodeMessage(m));
  let seq = 0;
  async function sync(): Promise<ProtocolMessage[]> {
    const ts = 50_000 + ++seq;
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
    workerId,
    capabilities: ["demo.echo"],
    ...(preference !== undefined ? { preference } : {}),
  });
  const initial = await sync();
  return { ws, send, sync, closed, initial };
}

const timeout = (ms: number) =>
  new Promise<never>((_, reject) => setTimeout(() => reject(new Error("timed out")), ms));

describe("worker tokens (cloud)", () => {
  it("mints a token once, lets the worker in with it, lists it as connected, revokes it", async () => {
    const owner = await signedIn("owner");
    const minted = await call<WorkerTokenIssued>(
      "POST",
      "/api/workers/tokens",
      bearer(owner.token),
      {
        name: "Bulut worker",
      },
    );
    expect(minted.status, JSON.stringify(minted.body)).toBe(201);
    expect(minted.body.token).toMatch(/^swt_[A-Za-z0-9_-]{43}$/);
    expect(minted.body.worker).toMatchObject({
      name: "Bulut worker",
      createdBy: owner.userId,
      revokedAt: null,
    });
    // Only the hash is stored.
    const stored = await env.DB.prepare("select token_hash from worker_tokens where id = ?")
      .bind(minted.body.worker.id)
      .first<{ token_hash: string }>();
    expect(stored?.token_hash).not.toContain(minted.body.token);
    expect(stored?.token_hash).toMatch(/^[0-9a-f]{64}$/);

    // The worker routes and the hub accept it.
    const due = await call("GET", "/api/worker/schedules/due", bearer(minted.body.token));
    expect(due.status, JSON.stringify(due.body)).toBe(200);
    const worker = await connect(minted.body.token, "cloud-1");
    const job = await call<Job>("POST", "/api/jobs", bearer(owner.token), {
      type: "demo.echo",
      payload: { text: "bulut" },
    });
    expect(job.status).toBe(201);
    const got = await worker.sync();
    expect(got.some((m) => m.type === "job.dispatch" && m.job.id === job.body.id)).toBe(true);

    const list = await call<WorkerTokenList>("GET", "/api/workers/tokens", bearer(owner.token));
    expect(list.status).toBe(200);
    const row = list.body.items.find((t) => t.id === minted.body.worker.id);
    expect(row).toMatchObject({ connected: true, revokedAt: null });
    expect(row?.lastSeenAt).not.toBeNull();
    expect(JSON.stringify(list.body)).not.toContain(minted.body.token);

    // Revoking closes the socket at once and the token stops working.
    const revoked = await call(
      "DELETE",
      `/api/workers/tokens/${minted.body.worker.id}`,
      bearer(owner.token),
    );
    expect(revoked.status).toBe(204);
    expect(await Promise.race([worker.closed, timeout(2000)])).toBe(4004);
    expect((await call("GET", "/api/worker/schedules/due", bearer(minted.body.token))).status).toBe(
      401,
    );
    const again = await exports.default.fetch(`${CLOUD_BASE}/api/hub`, {
      headers: { Upgrade: "websocket", ...bearer(minted.body.token) },
    });
    expect(again.status).toBe(401);
    const after = await call<WorkerTokenList>("GET", "/api/workers/tokens", bearer(owner.token));
    expect(after.body.items.find((t) => t.id === minted.body.worker.id)).toMatchObject({
      connected: false,
    });
    expect(after.body.items.find((t) => t.id === minted.body.worker.id)?.revokedAt).not.toBeNull();
    // Revoking twice changes nothing; an unknown id is 404.
    expect(
      (await call("DELETE", `/api/workers/tokens/${minted.body.worker.id}`, bearer(owner.token)))
        .status,
    ).toBe(204);
    expect((await call("DELETE", "/api/workers/tokens/nope", bearer(owner.token))).status).toBe(
      404,
    );

    // Both acts are in the audit log, once each.
    const facts = await env.DB.prepare(
      "select action from audit_log where entity_type = 'worker_token' and entity_id = ? order by at",
    )
      .bind(minted.body.worker.id)
      .all<{ action: string }>();
    expect(facts.results.map((r) => r.action)).toEqual([
      "worker_token.create",
      "worker_token.revoke",
    ]);
  });

  it("revoking one worker's token leaves the other worker connected", async () => {
    const owner = await signedIn("owner");
    const mint = async (name: string) =>
      (await call<WorkerTokenIssued>("POST", "/api/workers/tokens", bearer(owner.token), { name }))
        .body;
    const mac = await mint("Mac");
    const cloud = await mint("Bulut");
    const macWorker = await connect(mac.token, "mac");
    const cloudWorker = await connect(cloud.token, "cloud");
    let cloudClosed = false;
    void cloudWorker.closed.then(() => {
      cloudClosed = true;
    });
    await call("DELETE", `/api/workers/tokens/${mac.worker.id}`, bearer(owner.token));
    expect(await Promise.race([macWorker.closed, timeout(2000)])).toBe(4004);
    await cloudWorker.sync();
    expect(cloudClosed).toBe(false);
    cloudWorker.ws.close(1000, "done");
  });

  it("shows the worker token's name as the audit actor", async () => {
    const actor = await auditActor(createDb(env.DB), {
      kind: "worker",
      workerTokenId: "wt-1",
      tenantId: "00000000-0000-7000-8000-000000000001",
      name: "Bulut worker",
    });
    expect(actor).toMatchObject({ kind: "worker", id: "wt-1", label: "Bulut worker" });
  });

  it("refuses malformed and unknown swt_ tokens without falling through", async () => {
    for (const token of ["swt_short", `swt_${"A".repeat(43)}`]) {
      expect((await call("GET", "/api/worker/schedules/due", bearer(token))).status).toBe(401);
      expect((await call("GET", "/api/brands", bearer(token))).status).toBe(401);
    }
  });
});
