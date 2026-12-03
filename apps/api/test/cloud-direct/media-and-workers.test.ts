import { env, exports } from "cloudflare:workers";
import { beforeEach, describe, expect, it } from "vitest";
import { signMediaUrl } from "../../src/publisher/media-url.ts";
import { bearer, call } from "../cloud/cloud-helpers.ts";
import {
  approvedPost,
  HOUR,
  owner,
  round,
  runUntilIdle,
  schedulePost,
  scheduleRow,
  setup,
} from "./harness.ts";

/*
 * İmzalı medya adresleri (Meta'nın indirdiği /media/…) ve worker'ın geri çekilmesi: API'nin kendi
 * zamanlamaları hiçbir worker ucundan verilmez, değiştirilmez; worker yapılandırması "API yayınlıyor"
 * der ve bulut yayıncı anahtarı vermez.
 */

const BASE = "https://api.studio.test";

beforeEach(async () => {
  await env.DB.prepare("delete from rate_limits").run();
});

const get = (url: string, init: RequestInit = {}) => exports.default.fetch(url, init);

describe("signed media URLs", () => {
  it("serve a publish's files only with a valid, unexpired signature", async () => {
    const h = await setup();
    const me = await owner();
    const post = await approvedPost(me.token, h);
    const at = Date.now() + HOUR;
    const s = await schedulePost(me.token, post.content.id, post.account.id, at);

    // Pending: nothing is served yet, even with a valid signature.
    const early = await signMediaUrl(env, BASE, s.id, "slide-1.jpg", Date.now());
    expect((await get(early)).status).toBe(404);

    h.clock.t = at + 1_000;
    await runUntilIdle(h);
    expect((await scheduleRow(s.id)).status).toBe("published");
    const created = h.fake.routeCalls("ig.media.create")[0];
    const url = created?.form.image_url ?? "";

    const ok = await get(url);
    expect(ok.status).toBe(200);
    expect(ok.headers.get("content-type")).toBe("image/jpeg");
    expect(ok.headers.get("cache-control")).toBe("private, no-store");
    const bytes = new Uint8Array(await ok.arrayBuffer());
    expect([...bytes.subarray(0, 3)]).toEqual([0xff, 0xd8, 0xff]);
    const head = await get(url, { method: "HEAD" });
    expect(head.status).toBe(200);
    expect(head.headers.get("content-length")).toBe(String(bytes.byteLength));

    // Tampered signature, another file under the same signature, an expired one.
    const parts = new URL(url).pathname.split("/");
    const tampered = `${BASE}${parts.slice(0, 4).join("/")}/${"A".repeat(43)}/${parts[5]}`;
    expect((await get(tampered)).status).toBe(403);
    expect((await get(url.replace("slide-1.jpg", "slide-2.jpg"))).status).toBe(403);
    const expired = await signMediaUrl(env, BASE, s.id, "slide-1.jpg", Date.now() - 2 * HOUR);
    expect((await get(expired)).status).toBe(410);
    // Signed for a file this publish does not have.
    const other = await signMediaUrl(env, BASE, s.id, "slide-9.jpg", Date.now());
    expect((await get(other)).status).toBe(404);
    // Not a route of the API's session world: no session needed, none accepted as a key.
    expect((await get(`${BASE}/media/${s.id}/1/x/slide-1.jpg`)).status).toBe(403);
  });
});

describe("workers keep out of the API's schedules", () => {
  it("lists nothing, hands out no token, takes no claim or result, gets no cloud token", async () => {
    const h = await setup();
    const me = await owner();
    const o = bearer(me.token);
    const minted = await call<{ token: string }>("POST", "/api/workers/tokens", o, { name: "Mac" });
    expect(minted.status, JSON.stringify(minted.body)).toBe(201);
    const w = bearer(minted.body.token);
    const post = await approvedPost(me.token, h);
    const s = await schedulePost(me.token, post.content.id, post.account.id, Date.now() + HOUR);

    const config = await call<{ cloud: unknown; apiPublishes?: boolean }>(
      "GET",
      "/api/worker/publishing/config",
      w,
    );
    expect(config.status).toBe(200);
    expect(config.body.cloud).toBeNull();
    expect(config.body.apiPublishes).toBe(true);

    const due = await call<{ items: { id: string }[] }>(
      "GET",
      `/api/worker/schedules/due?before=${encodeURIComponent(new Date(Date.now() + 2 * HOUR).toISOString())}`,
      w,
    );
    expect(due.status).toBe(200);
    expect(due.body.items.map((i) => i.id)).not.toContain(s.id);
    const all = await call<{ items: { id: string }[] }>("GET", "/api/worker/schedules/due", w);
    expect(all.body.items.map((i) => i.id)).not.toContain(s.id);

    const creds = await call<{ error: { code: string } }>(
      "GET",
      `/api/worker/schedules/${s.id}/credentials`,
      w,
    );
    expect(creds.status).toBe(409);
    expect(creds.body.error.code).toBe("invalid_transition");
    expect(JSON.stringify(creds.body)).not.toContain("EAA");

    const claim = await call<{ claimed: boolean; reason: string }>(
      "POST",
      `/api/worker/schedules/${s.id}/claim`,
      w,
      { attempt: 1 },
    );
    expect(claim.body).toMatchObject({ claimed: false, reason: "cloud" });

    const outcome = await call("POST", `/api/worker/schedules/${s.id}/outcome`, w, {
      status: "published",
      attempt: 1,
      externalPostId: "fake",
    });
    expect(outcome.status).toBe(409);
    const delivery = await call("POST", `/api/worker/schedules/${s.id}/delivery`, w, {
      delivery: "local",
    });
    expect(delivery.status).toBe(409);
    const state = await call("PUT", `/api/worker/schedules/${s.id}/publish-state`, w, {
      state: { phase: "x" },
    });
    expect(state.status).toBe(409);

    // Untouched by all of that; the API still publishes it.
    const row = await scheduleRow(s.id);
    expect(row).toMatchObject({ status: "pending", publisher: "api", delivery: "cloud" });
    h.clock.t = row.scheduled_at + 1_000;
    await runUntilIdle(h);
    expect((await scheduleRow(s.id)).status).toBe("published");
    expect(post.published()).toBe(1);
  });

  it("the status says the API publishes (cloud mode, no cloud publisher needed)", async () => {
    await setup();
    const me = await owner();
    const status = await call<{
      mode: string;
      apiPublishes?: boolean;
      cloud: { configured: boolean };
    }>("GET", "/api/publishing/status", bearer(me.token));
    expect(status.body).toMatchObject({ mode: "cloud", apiPublishes: true });
    expect(status.body.cloud.configured).toBe(false);
    await round();
  });
});
