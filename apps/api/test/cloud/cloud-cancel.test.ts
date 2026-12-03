import { env } from "cloudflare:workers";
import type { Content, ContentVersion, Schedule, SocialAccount } from "@studio/contract";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { bearer, call, signedIn } from "./cloud-helpers.ts";

/*
 * Bulut kipi: telefondan iptal edilen (iptal, çöp, onayın geri alınması) ve bulut yayıncıya
 * gitmiş bir zamanlamanın siparişi, Mac kapalıyken de (bağlı worker yokken) bulut yayıncıda hemen
 * iptal edilir; yoksa bulut yayıncı iptal edilmiş postu yine yayınlardı.
 */

const PUBLISHER = "https://publish.example.test";
const TOKEN = "cloud-token-0123456789abcdef";

beforeEach(async () => {
  await env.DB.prepare("delete from rate_limits").run();
});

afterEach(() => {
  vi.restoreAllMocks();
});

/** A fake cloud publisher: `/health`, the order list, and cancels (`started` ones answer 409). */
function fakePublisher(started: Set<string> = new Set()) {
  const cancels: string[] = [];
  const realFetch = globalThis.fetch;
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const url = new URL(String(input instanceof Request ? input.url : input));
    if (url.origin !== PUBLISHER) return realFetch(input, init);
    const auth = new Headers(init?.headers).get("authorization");
    if (url.pathname === "/health") return Response.json({ ok: true });
    if (auth !== `Bearer ${TOKEN}`) return new Response("no", { status: 401 });
    if (url.pathname === "/v1/orders") return Response.json({ items: [], nextCursor: null });
    const m = url.pathname.match(/^\/v1\/orders\/([^/]+)\/cancel$/);
    if (m && init?.method === "POST") {
      const id = decodeURIComponent(m[1] ?? "");
      cancels.push(id);
      if (started.has(id)) {
        return Response.json({ error: { code: "conflict", message: "started" } }, { status: 409 });
      }
      return Response.json({ id, status: "cancelled" });
    }
    return new Response("not found", { status: 404 });
  });
  return cancels;
}

async function scheduledAtCloud(token: string, workerToken: string) {
  const o = bearer(token);
  const brand = await call<{ id: string }>("POST", "/api/brands", o, {
    name: "İptal Markası",
    slug: `iptal-${crypto.randomUUID().slice(0, 8)}`,
  });
  const content = await call<Content>("POST", "/api/contents", o, {
    brandId: brand.body.id,
    type: "post",
    title: "İptal edilecek post",
    targetPlatforms: ["instagram"],
  });
  const version = await call<ContentVersion>(
    "POST",
    `/api/contents/${content.body.id}/versions`,
    o,
    {
      origin: "generated",
      slides: [{ html: "<html><body>x</body></html>", width: 1080, height: 1350 }],
    },
  );
  const approved = await call("POST", `/api/contents/${content.body.id}/approve`, o, {
    hash: version.body.contentHash,
    acknowledgeChecks: true,
  });
  expect(approved.status, JSON.stringify(approved.body)).toBe(200);
  const account = await call<SocialAccount>("POST", "/api/social-accounts", o, {
    brandId: brand.body.id,
    platform: "instagram",
    handle: "@iptal",
    externalId: `${Math.floor(Math.random() * 1e12)}`,
  });
  const put = await call("PUT", `/api/social-accounts/${account.body.id}/token`, o, {
    accessToken: "EAAG-cancel-token",
  });
  expect(put.status, JSON.stringify(put.body)).toBe(200);
  const schedule = await call<Schedule>("POST", "/api/schedules", o, {
    contentId: content.body.id,
    socialAccountId: account.body.id,
    scheduledAt: new Date(Date.now() + 3 * 3_600_000).toISOString(),
  });
  expect(schedule.status, JSON.stringify(schedule.body)).toBe(201);
  // The worker handed it to the cloud publisher (while the Mac was on).
  const delivered = await call(
    "POST",
    `/api/worker/schedules/${schedule.body.id}/delivery`,
    bearer(workerToken),
    { delivery: "cloud", cloudSyncedAt: new Date().toISOString() },
  );
  expect(delivered.status, JSON.stringify(delivered.body)).toBe(200);
  return schedule.body.id;
}

async function deliveryOf(id: string) {
  return env.DB.prepare("select status, delivery, cloud_synced_at from schedules where id = ?")
    .bind(id)
    .first<{ status: string; delivery: string | null; cloud_synced_at: number | null }>();
}

describe("a cancel with no worker connected", () => {
  it("reaches the cloud publisher at once; one that already started stays for the worker", async () => {
    const owner = await signedIn("owner");
    const o = bearer(owner.token);
    const started = new Set<string>();
    const cancels = fakePublisher(started);
    const saved = await call("PUT", "/api/publishing/cloud", o, { url: PUBLISHER, token: TOKEN });
    expect(saved.status, JSON.stringify(saved.body)).toBe(200);
    const minted = await call<{ token: string }>("POST", "/api/workers/tokens", o, { name: "Mac" });
    expect(minted.status).toBe(201);

    const id = await scheduledAtCloud(owner.token, minted.body.token);
    expect(await deliveryOf(id)).toMatchObject({ status: "pending", delivery: "cloud" });
    const cancelled = await call("POST", `/api/schedules/${id}/cancel`, o);
    expect(cancelled.status, JSON.stringify(cancelled.body)).toBe(200);
    await vi.waitFor(() => expect(cancels).toContain(id));
    await vi.waitFor(async () =>
      expect(await deliveryOf(id)).toEqual({
        status: "cancelled",
        delivery: "local",
        cloud_synced_at: null,
      }),
    );

    // Already publishing there: left as it is, the worker records what really happened.
    const busy = await scheduledAtCloud(owner.token, minted.body.token);
    started.add(busy);
    expect((await call("POST", `/api/schedules/${busy}/cancel`, o)).status).toBe(200);
    await vi.waitFor(() => expect(cancels).toContain(busy));
    expect(await deliveryOf(busy)).toMatchObject({ status: "cancelled", delivery: "cloud" });
  });
});
