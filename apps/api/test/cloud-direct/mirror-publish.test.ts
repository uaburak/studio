import { env } from "cloudflare:workers";
import type { MirrorBatchResult, MirrorChanges, MirrorTokenIssued } from "@studio/contract";
import { beforeEach, describe, expect, it } from "vitest";
import { newId } from "../../src/lib/ids.ts";
import { bearer, call, signedIn } from "../cloud/cloud-helpers.ts";
import {
  approvedPost,
  HOUR,
  owner,
  runUntilIdle,
  schedulePost,
  scheduleRow,
  setup,
} from "./harness.ts";

/*
 * Aşama 5'in çift yayın güvencesi, bulutun gerçek yayıncısıyla (sahte Graph): Mac'ten aynalanan
 * zamanlamayı bulut bir kez yayınlar; Mac'in eski kopyası (bekliyor ya da iptal) yeniden gelse de
 * ikinci kez yayınlanmaz, yayın başladıktan sonra bulutun kaydı geçerlidir. Mac'in aynalamadan önce
 * kendisi yayınladığı bir post bulutta yeniden yayınlanmaz.
 */

beforeEach(async () => {
  await env.DB.prepare("delete from rate_limits").run();
});

async function mirror() {
  const me = await signedIn("owner");
  const res = await call<MirrorTokenIssued>("POST", "/api/mirror-tokens", bearer(me.token), {
    name: "Mac",
  });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  const m = bearer(res.body.token);
  return {
    m,
    batch: async (items: unknown[]) => {
      const out = await call<MirrorBatchResult>("POST", "/api/mirror/batch", m, { items });
      expect(out.status, JSON.stringify(out.body)).toBe(200);
      expect(out.body.rejected).toEqual([]);
      return out.body;
    },
  };
}

describe("a schedule the Mac mirrors is published by the cloud exactly once", () => {
  it("publishes at its time; the Mac's stale copies afterwards change nothing", async () => {
    const h = await setup();
    const me = await owner();
    const post = await approvedPost(me.token, h);
    const { m, batch } = await mirror();
    const at = h.clock.now() + HOUR;
    const now = Date.now();
    const mac = {
      id: newId(),
      content_id: post.content.id,
      brand_id: post.brandId,
      platform: "instagram",
      social_account_id: post.account.id,
      version_id: post.version.id,
      content_hash: post.version.contentHash,
      scheduled_at: at,
      status: "pending",
      permalink: null,
      delivery: null,
      last_error: null,
      external_post_id: null,
      published_at: null,
      publish_warnings: null,
      details_rev: 0,
      cancelled_at: null,
      created_at: now,
      updated_at: now,
      rev: 0,
      rev_at: null,
      rev_source: null,
    };
    await batch([{ op: "upsert", table: "schedules", row: mac }]);
    expect(await scheduleRow(mac.id)).toMatchObject({
      status: "pending",
      publisher: "api",
      delivery: "cloud",
    });

    h.clock.t = at + 1_000;
    await runUntilIdle(h);
    expect((await scheduleRow(mac.id)).status).toBe("published");
    expect(post.published()).toBe(1);

    // The Mac had not heard yet: its pending copy, then its cancel, then its delete.
    const kept = await batch([
      { op: "upsert", table: "schedules", row: { ...mac, rev: 4, rev_at: Date.now() } },
      {
        op: "upsert",
        table: "schedules",
        row: { ...mac, status: "cancelled", cancelled_at: Date.now(), rev: 5 },
      },
      { op: "delete", table: "schedules", id: mac.id },
    ]);
    expect(kept.kept).toBe(3);
    h.clock.t += 2 * HOUR;
    await runUntilIdle(h);
    expect((await scheduleRow(mac.id)).status).toBe("published");
    expect(post.published()).toBe(1);
    expect(h.fake.stats.duplicatePublishAttempts).toBe(0);

    // The change feed tells the Mac what happened.
    let since: string | undefined;
    let row: Record<string, unknown> | undefined;
    for (let i = 0; i < 50 && !row; i++) {
      const page = await call<MirrorChanges>(
        "GET",
        `/api/mirror/changes${since ? `?since=${encodeURIComponent(since)}` : ""}`,
        m,
      );
      row = page.body.items.find((c) => c.table === "schedules" && c.row.id === mac.id)?.row;
      since = page.body.cursor;
      if (!page.body.more) break;
    }
    expect(row).toMatchObject({ status: "published", external_post_id: expect.any(String) });
  });

  it("never publishes what the Mac already published itself (before mirroring)", async () => {
    const h = await setup();
    const me = await owner();
    const post = await approvedPost(me.token, h);
    const at = h.clock.now() + HOUR;
    // A pending copy the cloud still held from before.
    const s = await schedulePost(me.token, post.content.id, post.account.id, at);
    const { batch } = await mirror();
    const now = Date.now();
    await batch([
      {
        op: "upsert",
        table: "schedules",
        row: {
          id: s.id,
          content_id: post.content.id,
          brand_id: post.brandId,
          platform: "instagram",
          social_account_id: post.account.id,
          version_id: post.version.id,
          content_hash: post.version.contentHash,
          scheduled_at: at,
          status: "published",
          permalink: "https://www.instagram.com/p/yerel/",
          delivery: "local",
          last_error: null,
          external_post_id: "yerel-1",
          published_at: now,
          publish_warnings: null,
          details_rev: 0,
          cancelled_at: null,
          created_at: now,
          updated_at: now,
          rev: 0,
          rev_at: null,
          rev_source: null,
        },
      },
    ]);
    expect(await scheduleRow(s.id)).toMatchObject({ status: "published", publisher: null });
    h.clock.t = at + 1_000;
    await runUntilIdle(h);
    expect(post.published()).toBe(0);
  });
});
