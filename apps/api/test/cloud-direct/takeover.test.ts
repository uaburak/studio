import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CLOUD_CHECK_GRACE_MS } from "../../src/publisher/driver.ts";
import { bearer, call } from "../cloud/cloud-helpers.ts";
import {
  approvedPost,
  type Harness,
  HOUR,
  MIN,
  owner,
  round,
  runUntilIdle,
  schedulePost,
  scheduleRow,
  setup,
} from "./harness.ts";

/*
 * Geçiş: anahtar açıldığında bulut yayıncıya gitmiş (ya da hiç gitmemiş) bekleyen zamanlamalar çift
 * yayın olmadan devralınır. Sipariş bulut yayıncıda iptal edilir (iptal edilen sipariş orada bir daha
 * ne yayınlanır ne canlanır) ya da orada hiç yoktur; ancak o zaman API yayınlar. Orada yayına
 * başlamış olan orada biter; API sonucunu okuyup yazar.
 */

const PUBLISHER = "https://publish.example.test";
const TOKEN = "cloud-token-0123456789abcdef";

beforeEach(async () => {
  await env.DB.prepare("delete from rate_limits").run();
});

afterEach(() => {
  vi.restoreAllMocks();
});

/** Saves a cloud publisher in Ayarlar → Yayın (its probe answered by a fake). */
async function cloudPublisherSet(token: string) {
  const realFetch = globalThis.fetch;
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const url = new URL(String(input instanceof Request ? input.url : input));
    if (url.origin !== PUBLISHER) return realFetch(input, init);
    if (url.pathname === "/health") return Response.json({ ok: true });
    return Response.json({ items: [], nextCursor: null });
  });
  const saved = await call("PUT", "/api/publishing/cloud", bearer(token), {
    url: PUBLISHER,
    token: TOKEN,
  });
  expect(saved.status, JSON.stringify(saved.body)).toBe(200);
  vi.restoreAllMocks();
}

/** A pending schedule as the earlier paths left it (the worker had pushed it, or not yet). */
async function earlierSchedule(h: Harness, pushed: boolean) {
  const me = await owner();
  await cloudPublisherSet(me.token);
  const post = await approvedPost(me.token, h);
  const at = Date.now() + HOUR;
  const s = await schedulePost(me.token, post.content.id, post.account.id, at);
  await env.DB.prepare(
    "update schedules set publisher = null, delivery = ?, cloud_synced_at = ? where id = ?",
  )
    .bind(pushed ? "cloud" : null, pushed ? Date.now() : null, s.id)
    .run();
  return { me, post, at, s };
}

describe("taking over from the cloud publisher", () => {
  it("an order still waiting there is cancelled there first, then the API publishes it", async () => {
    const h = await setup();
    const { post, at, s } = await earlierSchedule(h, true);
    h.cloudOrders.set(s.id, { cancel: 200 });

    await round();
    const taken = await scheduleRow(s.id);
    expect(taken).toMatchObject({ publisher: "api", status: "pending", cloud_check_after: null });
    expect(h.cloudCalls).toContainEqual({ method: "POST", path: `/v1/orders/${s.id}/cancel` });

    h.clock.t = at + 1_000;
    await runUntilIdle(h);
    expect((await scheduleRow(s.id)).status).toBe("published");
    expect(post.published()).toBe(1);
  });

  it("an order that already started there finishes there; the API only records the result", async () => {
    const h = await setup();
    const { post, at, s } = await earlierSchedule(h, true);
    const target = (status: string) => ({
      id: s.id,
      status,
      attempts: 1,
      nextRunAt: null,
      externalId: status === "published" ? "17890000000000001" : null,
      postId: status === "published" ? "17890000000000001" : null,
      permalink: status === "published" ? "https://www.instagram.com/p/BULUT/" : null,
      error: null,
    });
    // Its time came there and it is publishing there.
    h.clock.t = at + 1_000;
    h.cloudOrders.set(s.id, { cancel: 409, order: { id: s.id, targets: [target("publishing")] } });
    await round();
    expect(await scheduleRow(s.id)).toMatchObject({
      publisher: null,
      delivery: "cloud",
      status: "publishing",
    });
    // Followed, not taken over again: one cancel, and the next look in about a minute.
    expect(h.cloudCalls.filter((c) => c.method === "POST")).toHaveLength(1);
    const { publisherStub } = await import("./harness.ts");
    expect((await publisherStub().alarmAt()) ?? 0).toBeGreaterThan(h.clock.now() + 30_000);

    h.cloudOrders.set(s.id, { cancel: 409, order: { id: s.id, targets: [target("published")] } });
    await runUntilIdle(h);
    const row = await scheduleRow(s.id);
    expect(row.status).toBe("published");
    expect(row.permalink).toBe("https://www.instagram.com/p/BULUT/");
    // Published once, by the cloud publisher: the API sent nothing to Meta.
    expect(post.published()).toBe(0);
    expect(h.fake.routeCalls("ig.media.create")).toHaveLength(0);
    expect(h.cloudCalls).toContainEqual({ method: "GET", path: `/v1/orders/${s.id}` });
  });

  it("before it is taken over, no (older) worker can publish or push it", async () => {
    const h = await setup();
    const { me, s } = await earlierSchedule(h, false);
    const minted = await call<{ token: string }>("POST", "/api/workers/tokens", bearer(me.token), {
      name: "Eski Mac",
    });
    const w = bearer(minted.body.token);
    const due = await call<{ items: unknown[] }>("GET", "/api/worker/schedules/due", w);
    expect(due.body.items).toEqual([]);
    const creds = await call<{ error: { code: string } }>(
      "GET",
      `/api/worker/schedules/${s.id}/credentials`,
      w,
    );
    expect(creds.status).toBe(409);
    expect(creds.body.error.code).toBe("invalid_transition");
    const claim = await call<{ claimed: boolean; reason: string }>(
      "POST",
      `/api/worker/schedules/${s.id}/claim`,
      w,
      { attempt: 1 },
    );
    expect(claim.body).toMatchObject({ claimed: false, reason: "cloud" });
    expect(await scheduleRow(s.id)).toMatchObject({ status: "pending", publisher: null });
  });

  it("one never pushed waits out the grace, then is checked and published", async () => {
    const h = await setup();
    const { post, at, s } = await earlierSchedule(h, false);
    // Due right away: still not published before a worker that read it could have pushed it.
    h.clock.t = at + 1_000;
    await round();
    const held = await scheduleRow(s.id);
    expect(held.publisher).toBe("api");
    expect(held.status).toBe("pending");
    expect(held.cloud_check_after).toBeGreaterThan(h.clock.now());
    expect(post.published()).toBe(0);

    h.clock.advance(CLOUD_CHECK_GRACE_MS + 1_000);
    await runUntilIdle(h);
    expect(h.cloudCalls).toContainEqual({ method: "POST", path: `/v1/orders/${s.id}/cancel` });
    expect((await scheduleRow(s.id)).status).toBe("published");
    expect(post.published()).toBe(1);
  });

  it("the cloud publisher cannot be asked: nothing is published meanwhile", async () => {
    const h = await setup();
    const { post, at, s } = await earlierSchedule(h, true);
    h.cloudOrders.set(s.id, { cancel: 503 });
    h.clock.t = at + 1_000;
    for (let i = 0; i < 3; i++) {
      await round();
      h.clock.advance(2 * MIN);
    }
    expect(await scheduleRow(s.id)).toMatchObject({ status: "pending", publisher: "api" });
    expect(post.published()).toBe(0);
    // It answers again: checked, then published.
    h.cloudOrders.set(s.id, { cancel: 200 });
    await runUntilIdle(h);
    expect((await scheduleRow(s.id)).status).toBe("published");
    expect(post.published()).toBe(1);
  });

  it("never confirmed and long past its time: missed (the owner checks), never published", async () => {
    const h = await setup();
    const { post, at, s } = await earlierSchedule(h, true);
    h.cloudOrders.set(s.id, { cancel: 503 });
    h.clock.t = at + 3 * HOUR;
    await runUntilIdle(h);
    const row = await scheduleRow(s.id);
    expect(row.status).toBe("failed");
    expect(row.last_error).toContain("doğrulanamadı");
    expect(post.published()).toBe(0);
  });

  it("an unreadable cloud publisher token: nothing taken over, and no busy alarm", async () => {
    const h = await setup();
    const { post, at, s } = await earlierSchedule(h, true);
    await env.DB.prepare("update publishing_settings set cloud_token_ciphertext = 'bozuk'").run();
    h.clock.t = at + 1_000;
    await round();
    expect(await scheduleRow(s.id)).toMatchObject({ publisher: null, status: "pending" });
    expect(h.cloudCalls).toHaveLength(0);
    expect(post.published()).toBe(0);
    const { publisherStub } = await import("./harness.ts");
    const alarm = await publisherStub().alarmAt();
    // Nothing it could do: no wake-up every second for it.
    expect(alarm === null || alarm > h.clock.now() + 30_000).toBe(true);
  });

  it("the app's sync after the switch wakes the publisher to take over at once", async () => {
    const h = await setup();
    const { me, s } = await earlierSchedule(h, true);
    h.cloudOrders.set(s.id, { cancel: 200 });
    const { publisherStub } = await import("./harness.ts");
    // As right after the deploy that turned the switch on: no alarm for it yet.
    await runInDurableObject(publisherStub(), (_p, state) => state.storage.deleteAlarm());
    expect(await publisherStub().alarmAt()).toBeNull();
    const synced = await call("POST", "/api/publishing/sync", bearer(me.token));
    expect(synced.status).toBe(200);
    const alarm = await publisherStub().alarmAt();
    expect(alarm).not.toBeNull();
    expect(alarm ?? 0).toBeLessThanOrEqual(h.clock.now() + 2_000);
  });
});
