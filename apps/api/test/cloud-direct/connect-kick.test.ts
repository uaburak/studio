import { runInDurableObject } from "cloudflare:test";
import { env, exports } from "cloudflare:workers";
import type { WorkerTokenIssued } from "@studio/contract";
import { beforeEach, describe, expect, it } from "vitest";
import { bearer, CLOUD_BASE, call } from "../cloud/cloud-helpers.ts";
import { approvedPost, HOUR, owner, publisherStub, schedulePost, setup } from "./harness.ts";

/*
 * `STUDIO_DIRECT_PUBLISH=1` açıldıktan sonra devralma bir zamanlama değişikliğini beklemesin: Hub'a
 * bir uygulama, worker ya da Mac'in aynalaması bağlanınca yayıncı dürtülür. Saatte en fazla bir
 * kez (Hub'ın deposunda son dürtme zamanı): sık bağlanan bir uygulama istek maliyeti doğurmaz.
 */

const hub = () => env.HUB.getByName("main");

beforeEach(async () => {
  await env.DB.prepare("delete from rate_limits").run();
  await runInDurableObject(hub(), async (_i, state) => {
    await state.storage.delete("publisher:kickedAt");
  });
});

/** A pending schedule the earlier paths left (no `publisher`): only a round takes it over. */
async function leftOver(token: string) {
  const h = await setup();
  const post = await approvedPost(token, h);
  const s = await schedulePost(token, post.content.id, post.account.id, Date.now() + HOUR);
  await env.DB.prepare(
    "update schedules set publisher = null, delivery = null, cloud_synced_at = null where id = ?",
  )
    .bind(s.id)
    .run();
  await runInDurableObject(publisherStub(), (_i, state) => state.storage.deleteAlarm());
  expect(await publisherStub().alarmAt()).toBeNull();
  return s;
}

async function openWorkerSocket(token: string) {
  const res = await exports.default.fetch(`${CLOUD_BASE}/api/hub`, {
    headers: { Upgrade: "websocket", ...bearer(token), "CF-Connecting-IP": "203.0.113.90" },
  });
  const ws = res.webSocket;
  if (!ws) throw new Error(`no webSocket: ${res.status}`);
  ws.accept();
  return ws;
}

async function waitForAlarm(ms = 3_000): Promise<number | null> {
  const deadline = Date.now() + ms;
  for (;;) {
    const at = await publisherStub().alarmAt();
    if (at !== null || Date.now() > deadline) return at;
    await new Promise((r) => setTimeout(r, 25));
  }
}

describe("a connection wakes the publisher (hourly at most)", () => {
  it("a worker connecting starts the takeover round; a second connection within the hour does not", async () => {
    const me = await owner();
    await leftOver(me.token);
    const minted = await call<WorkerTokenIssued>("POST", "/api/workers/tokens", me.o, {
      name: "Mac",
    });
    expect(minted.status, JSON.stringify(minted.body)).toBe(201);

    const first = await openWorkerSocket(minted.body.token);
    const alarm = await waitForAlarm();
    expect(alarm).not.toBeNull();
    expect(alarm ?? 0).toBeLessThanOrEqual(Date.now() + 2_000);
    const kickedAt = await runInDurableObject(hub(), (_i, state) =>
      state.storage.get<number>("publisher:kickedAt"),
    );
    expect(kickedAt).toBeTypeOf("number");
    first.close();

    // Within the hour: no second Durable Object call (the alarm stays as the test left it).
    await runInDurableObject(publisherStub(), (_i, state) => state.storage.deleteAlarm());
    const second = await openWorkerSocket(minted.body.token);
    await new Promise((r) => setTimeout(r, 200));
    expect(await publisherStub().alarmAt()).toBeNull();
    second.close();

    // An hour later the next connection wakes it again.
    await runInDurableObject(hub(), (_i, state) =>
      state.storage.put("publisher:kickedAt", Date.now() - HOUR - 1_000),
    );
    const third = await openWorkerSocket(minted.body.token);
    expect(await waitForAlarm()).not.toBeNull();
    third.close();
  });

  it("an app following jobs wakes it too", async () => {
    const me = await owner();
    await leftOver(me.token);
    const res = await exports.default.fetch(`${CLOUD_BASE}/api/jobs/stream`, {
      headers: { Upgrade: "websocket", ...me.o, "CF-Connecting-IP": "203.0.113.91" },
    });
    const ws = res.webSocket;
    expect(ws, `status ${res.status}`).toBeTruthy();
    ws?.accept();
    expect(await waitForAlarm()).not.toBeNull();
    ws?.close();
  });
});
