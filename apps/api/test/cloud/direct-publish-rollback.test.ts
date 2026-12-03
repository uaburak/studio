import { env } from "cloudflare:workers";
import type { Content, ContentVersion, Schedule, SocialAccount } from "@studio/contract";
import { beforeEach, describe, expect, it } from "vitest";
import { bearer, call, signedIn } from "./cloud-helpers.ts";

/*
 * Geri alma: bulut kipinde doğrudan yayın anahtarı kapalıyken (STUDIO_DIRECT_PUBLISH yok) API'nin
 * elinde kalan bekleyen zamanlamalar worker'ın ilk listesinde ona geri verilir; worker bunları
 * eskisi gibi bulut yayıncıya gönderir ya da kendisi yayınlar. Yayında olanlara dokunulmaz.
 */

beforeEach(async () => {
  await env.DB.prepare("delete from rate_limits").run();
});

async function scheduled(token: string) {
  const o = bearer(token);
  const brand = await call<{ id: string }>("POST", "/api/brands", o, {
    name: "Geri Alma",
    slug: `geri-${crypto.randomUUID().slice(0, 8)}`,
  });
  const content = await call<Content>("POST", "/api/contents", o, {
    brandId: brand.body.id,
    type: "post",
    title: "Geri alınan",
    targetPlatforms: ["linkedin"],
    caption: "Merhaba",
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
  await call("POST", `/api/contents/${content.body.id}/approve`, o, {
    hash: version.body.contentHash,
    acknowledgeChecks: true,
  });
  const account = await call<SocialAccount>("POST", "/api/social-accounts", o, {
    brandId: brand.body.id,
    platform: "linkedin",
    handle: "@geri",
    externalId: `urn:li:person:${crypto.randomUUID().slice(0, 8)}`,
  });
  await call("PUT", `/api/social-accounts/${account.body.id}/token`, o, {
    accessToken: "AQX-geri",
  });
  const s = await call<Schedule>("POST", "/api/schedules", o, {
    contentId: content.body.id,
    socialAccountId: account.body.id,
    scheduledAt: new Date(Date.now() + 3_600_000).toISOString(),
  });
  expect(s.status, JSON.stringify(s.body)).toBe(201);
  return s.body;
}

describe("direct publishing switched off again", () => {
  it("new schedules are the worker's; the API's pending ones go back to it", async () => {
    const owner = await signedIn("owner");
    const minted = await call<{ token: string }>(
      "POST",
      "/api/workers/tokens",
      bearer(owner.token),
      {
        name: "Mac",
      },
    );
    const w = bearer(minted.body.token);

    // Switch off: a new schedule is undecided as before (the worker decides).
    const fresh = await scheduled(owner.token);
    expect(fresh.delivery ?? null).toBeNull();
    const row = await env.DB.prepare("select publisher from schedules where id = ?")
      .bind(fresh.id)
      .first<{ publisher: string | null }>();
    expect(row?.publisher).toBeNull();

    // One the API held while the switch was on, and one it is publishing.
    const held = await scheduled(owner.token);
    const busy = await scheduled(owner.token);
    await env.DB.prepare(
      "update schedules set publisher = 'api', delivery = 'cloud', cloud_synced_at = ? where id in (?, ?)",
    )
      .bind(Date.now(), held.id, busy.id)
      .run();
    await env.DB.prepare("update schedules set status = 'publishing' where id = ?")
      .bind(busy.id)
      .run();

    const config = await call<{ apiPublishes?: boolean }>(
      "GET",
      "/api/worker/publishing/config",
      w,
    );
    expect(config.body.apiPublishes).toBeUndefined();
    const due = await call<{ items: Schedule[] }>("GET", "/api/worker/schedules/due", w);
    const ids = due.body.items.map((s) => s.id);
    expect(ids).toContain(held.id);
    expect(ids).toContain(fresh.id);
    const back = await env.DB.prepare(
      "select publisher, delivery, cloud_synced_at from schedules where id = ?",
    )
      .bind(held.id)
      .first<{
        publisher: string | null;
        delivery: string | null;
        cloud_synced_at: number | null;
      }>();
    expect(back).toEqual({ publisher: null, delivery: null, cloud_synced_at: null });
    // The one being published stays the API's (it finishes it); no worker gets its token.
    const still = await env.DB.prepare("select publisher, status from schedules where id = ?")
      .bind(busy.id)
      .first<{ publisher: string | null; status: string }>();
    expect(still).toEqual({ publisher: "api", status: "publishing" });
    const creds = await call("GET", `/api/worker/schedules/${busy.id}/credentials`, w);
    expect(creds.status).toBe(409);
    const stale = await call<{ items: Schedule[] }>(
      "GET",
      "/api/worker/schedules/stale?staleAfterMs=0",
      w,
    );
    expect(stale.body.items.map((s) => s.id)).not.toContain(busy.id);
  });
});
