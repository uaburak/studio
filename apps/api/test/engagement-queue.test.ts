/**
 * Statistics and comment jobs while no worker is connected (N15, N16; bulut kipi eksiği): the Hub
 * sleeps (no periodic sweep), wakes once when statistics come due, queues `insights.sync` so it is
 * not missed (and the cloud worker could take it), then sleeps until a worker takes it. A worker
 * that connects gets what came due at once. The 15-minute comment reads wait for a worker.
 */
import { abortAllDurableObjects, runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import {
  decodeMessage,
  encodeMessage,
  type JobDispatchMessage,
  type ProtocolMessage,
  Schedule,
  type WorkerToHubMessage,
} from "@studio/contract";
import { beforeEach, describe, expect, it } from "vitest";
import { createDb } from "../src/db/client.ts";
import { jobs } from "../src/db/schema.ts";
import { dueEngagementJobs, nextEngagementDueAt } from "../src/lib/insights.ts";
import {
  api,
  approvedContent,
  BASE,
  createAccount,
  createBrand,
  inOneHour,
  localFetch,
  uniq,
} from "./helpers.ts";

const hub = () => env.HUB.getByName("main");
const H = 3_600_000;
const AUTH = { Authorization: `Bearer ${env.WORKER_TOKEN}` };

let pingSeq = 5000;

/** A fake worker on the hub socket (the hub protocol), with what the hub sent on hello. */
async function hubWorker(capabilities: string[]) {
  const res = await localFetch(`${BASE}/api/hub`, { headers: { Upgrade: "websocket", ...AUTH } });
  const ws = res.webSocket;
  if (res.status !== 101 || !ws) throw new Error(`upgrade failed: ${res.status}`);
  ws.accept();
  const inbox: ProtocolMessage[] = [];
  ws.addEventListener("message", (event) => {
    const decoded = decodeMessage(event.data);
    if (decoded.ok) inbox.push(decoded.message);
  });
  const send = (message: WorkerToHubMessage) => ws.send(encodeMessage(message));
  async function sync(): Promise<ProtocolMessage[]> {
    const ts = ++pingSeq;
    send({ type: "ping", ts });
    const deadline = Date.now() + 3000;
    for (;;) {
      const at = inbox.findIndex((m) => m.type === "pong" && m.ts === ts);
      if (at >= 0) return inbox.splice(0, at + 1).slice(0, -1);
      if (Date.now() > deadline) throw new Error("no pong");
      await new Promise((r) => setTimeout(r, 20));
    }
  }
  send({ type: "hello", protocolVersion: 1, workerId: uniq("w"), capabilities, concurrency: 4 });
  const initial = await sync();
  return { ws, initial };
}

const dispatched = (frames: ProtocolMessage[]) =>
  frames
    .filter((m): m is JobDispatchMessage => m.type === "job.dispatch")
    .map((m) => m.job.type)
    .sort();

async function hubAlarm(): Promise<number | null> {
  return runInDurableObject(hub(), (_i, state) => state.storage.getAlarm());
}

/** What the Hub does after a worker left: plan its next alarm. */
async function planAlarm(): Promise<void> {
  await runInDurableObject(hub(), async (instance) => {
    await (instance as unknown as { scheduleAlarm(): Promise<void> }).scheduleAlarm();
  });
}

async function activeTypes(): Promise<string[]> {
  const rows = await env.DB.prepare(
    "select type from jobs where status in ('queued', 'running') and type in ('insights.sync', 'comments.sync') order by type",
  ).all<{ type: string }>();
  return rows.results.map((r) => r.type);
}

/** An Instagram post published from Studio, its statistics row reading `nextSyncAt`. */
async function publishedPost(nextSyncAt: number) {
  const brand = await createBrand();
  const externalId = `${Math.floor(Math.random() * 1e12)}`;
  const account = await createAccount(brand.id, {
    platform: "instagram",
    handle: "@gituar",
    externalId,
  });
  const put = await api("PUT", `/api/social-accounts/${account.id}/token`, {
    accessToken: `EAAtoken${uniq("x")}`,
    externalId,
  });
  expect(put.status, JSON.stringify(put.body)).toBe(200);
  const { content } = await approvedContent(brand.id, { targetPlatforms: ["instagram"] });
  const created = await api("POST", "/api/schedules", {
    contentId: content.id,
    socialAccountId: account.id,
    scheduledAt: inOneHour(),
  });
  expect(created.status, JSON.stringify(created.body)).toBe(201);
  const schedule = Schedule.parse(created.body);
  const out = await localFetch(`${BASE}/api/worker/schedules/${schedule.id}/outcome`, {
    method: "POST",
    headers: { ...AUTH, "content-type": "application/json" },
    body: JSON.stringify({
      status: "published",
      attempt: 1,
      externalPostId: `1789${Math.floor(Math.random() * 1e9)}`,
    }),
  });
  expect(out.status).toBe(200);
  // The follower count was asked for just now (no permission): next one in 6 hours.
  await env.DB.prepare(
    "insert into engagement_sync (social_account_id, status, updated_at) values (?, 'permission', ?)",
  )
    .bind(account.id, Date.now())
    .run();
  await env.DB.prepare("update post_insights set next_sync_at = ? where schedule_id = ?")
    .bind(nextSyncAt, schedule.id)
    .run();
  return { accountId: account.id, scheduleId: schedule.id };
}

beforeEach(async () => {
  // Fresh hub (sockets dropped, no alarm, no storage); no open jobs; one post per test.
  await abortAllDurableObjects();
  await env.DB.prepare(
    "update jobs set status = 'cancelled', lease_expires_at = null where status in ('queued', 'running')",
  ).run();
  await env.DB.prepare("update post_insights set next_sync_at = null").run();
  await env.DB.prepare("update social_accounts set status = 'disabled'").run();
  await runInDurableObject(hub(), async (_i, state) => {
    await state.storage.deleteAlarm();
    await state.storage.deleteAll();
  });
});

describe("statistics while no worker is connected", () => {
  it("the hub sleeps until they come due, queues them once, then sleeps until a worker takes them", async () => {
    const post = await publishedPost(Date.now() + 2 * H);
    // Statistics due in 2 hours: one alarm then, nothing before.
    await planAlarm();
    const planned = await hubAlarm();
    expect(planned).not.toBeNull();
    expect(Math.abs((planned ?? 0) - (Date.now() + 2 * H))).toBeLessThan(60_000);

    // Now due: the alarm queues insights.sync (not the 15-minute comment read).
    await env.DB.prepare("update post_insights set next_sync_at = ? where schedule_id = ?")
      .bind(Date.now() - 60_000, post.scheduleId)
      .run();
    await planAlarm();
    expect(await runDurableObjectAlarm(hub())).toBe(true);
    expect(await activeTypes()).toEqual(["insights.sync"]);
    // The queued job covers every read: no more alarms until a worker takes it.
    expect(await hubAlarm()).toBeNull();

    // A worker connects: it gets the job at once.
    const w = await hubWorker(["insights.sync", "comments.sync"]);
    expect(dispatched(w.initial)).toContain("insights.sync");
    w.ws.close(1000);
  });

  it("nothing due: no alarm at all", async () => {
    await planAlarm();
    expect(await hubAlarm()).toBeNull();
  });

  it("a worker that connects gets what came due meanwhile, comments included", async () => {
    await publishedPost(Date.now() - H);
    expect(await activeTypes()).toEqual([]);
    const w = await hubWorker(["insights.sync", "comments.sync"]);
    expect(dispatched(w.initial)).toEqual(["comments.sync", "insights.sync"]);
    w.ws.close(1000);
  });

  it("plans by the same rule the alarm queues by (pauses, follower counts, a waiting job)", async () => {
    const db = createDb(env.DB);
    const post = await publishedPost(Date.now() + 3 * H);
    const now = new Date();
    // The post in 3 hours; the follower count 6 hours after the last report.
    const next = await nextEngagementDueAt(db, now);
    expect(Math.abs((next ?? 0) - (now.getTime() + 3 * H))).toBeLessThan(2000);
    // Meta paused the account for an hour: the end of the pause is the next moment.
    await env.DB.prepare("update engagement_sync set retry_at = ? where social_account_id = ?")
      .bind(now.getTime() + H, post.accountId)
      .run();
    const paused = await nextEngagementDueAt(db, now);
    expect(Math.abs((paused ?? 0) - (now.getTime() + H))).toBeLessThan(2000);
    // A due count queues insights.sync; with it queued there is nothing to wake up for.
    await env.DB.prepare(
      "update engagement_sync set retry_at = null, updated_at = ? where social_account_id = ?",
    )
      .bind(now.getTime() - 7 * H, post.accountId)
      .run();
    expect(await nextEngagementDueAt(db, now)).toBeLessThanOrEqual(now.getTime());
    expect((await dueEngagementJobs(db, now, 0, { cadence: false })).insights).toBe(true);
    await db.insert(jobs).values({
      id: uniq("job"),
      type: "insights.sync",
      status: "queued",
      payload: {},
      createdAt: now,
      updatedAt: now,
    });
    expect(await nextEngagementDueAt(db, now)).toBeNull();
    // Without a worker the comment cadence waits; with one it comes due.
    expect((await dueEngagementJobs(db, now, 0, { cadence: false })).comments).toBe(false);
    expect((await dueEngagementJobs(db, now, 0)).comments).toBe(true);
  });
});
