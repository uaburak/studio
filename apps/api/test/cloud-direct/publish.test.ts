import { env } from "cloudflare:workers";
import type { Schedule } from "@studio/contract";
import { beforeEach, describe, expect, it } from "vitest";
import { bearer, call } from "../cloud/cloud-helpers.ts";
import {
  approvedPost,
  HOUR,
  MIN,
  owner,
  publisherStub,
  round,
  runUntilIdle,
  schedulePost,
  scheduleRow,
  setup,
} from "./harness.ts";

/*
 * Bulut kipi, API kendisi yayınlar (STUDIO_DIRECT_PUBLISH=1): Mac kapalıyken (hiçbir worker bağlı
 * değil) oluşturulan, taşınan, iptal edilen ve "hemen yayınla"nan zamanlamalar doğru yayınlanır;
 * sonuç hemen API'ye yazılır.
 */

beforeEach(async () => {
  await env.DB.prepare("delete from rate_limits").run();
});

describe("a schedule created while the Mac is off", () => {
  it("is held by the API at once and published at its time, the result written at once", async () => {
    const h = await setup();
    const me = await owner();
    const post = await approvedPost(me.token, h);
    const at = Date.now() + HOUR;
    const s = await schedulePost(me.token, post.content.id, post.account.id, at);
    // Shown "in the cloud" right away: the API holds it, no worker is needed.
    expect(s.delivery).toBe("cloud");
    expect(s.cloudSyncedAt).toBeTruthy();
    expect((await scheduleRow(s.id)).publisher).toBe("api");
    // The publisher's alarm is set for it (no polling).
    expect(await publisherStub().alarmAt()).toBe(at);

    // Not before its time.
    await round();
    expect((await scheduleRow(s.id)).status).toBe("pending");
    expect(post.published()).toBe(0);

    h.clock.t = at + 1_000;
    await runUntilIdle(h);
    const row = await scheduleRow(s.id);
    expect(row.status).toBe("published");
    expect(row.external_post_id).toBeTruthy();
    expect(row.permalink).toContain("instagram.com");
    expect(post.published()).toBe(1);
    expect(h.fake.stats.duplicatePublishAttempts).toBe(0);

    // Meta got a signed URL of a JPEG at the slide's own size (the render was a 2x PNG).
    const created = h.fake.routeCalls("ig.media.create");
    const imageUrl = created[0]?.form.image_url ?? created[0]?.query.image_url ?? "";
    expect(imageUrl).toMatch(
      /^https:\/\/api\.studio\.test\/media\/[^/]+\/\d+\/[A-Za-z0-9_-]+\/slide-1\.jpg$/,
    );

    // Everything the worker used to sync back is there now.
    const o = bearer(me.token);
    const logs = await call<{ items: { status: string; attempt: number }[] }>(
      "GET",
      `/api/schedules/${s.id}/logs`,
      o,
    );
    expect(logs.body.items.map((l) => l.status)).toEqual(["succeeded"]);
    const content = await call<{ status: string }>("GET", `/api/contents/${post.content.id}`, o);
    expect(content.body.status).toBe("published");
    // The statistics row (first read an hour later) exists.
    const insight = await env.DB.prepare(
      "select status, next_sync_at from post_insights where schedule_id = ?",
    )
      .bind(s.id)
      .first<{ status: string; next_sync_at: number }>();
    expect(insight?.status).toBe("pending");
    // The audit log names the API's publisher.
    const audit = await env.DB.prepare(
      "select actor_label from audit_log where entity_id = ? and action = 'publish.succeeded'",
    )
      .bind(s.id)
      .first<{ actor_label: string }>();
    expect(audit?.actor_label).toBe("Bulut yayın");
    // Nothing waits any more.
    expect((await scheduleRow(s.id)).publish_lease).toBeNull();
  });

  it("a moved schedule goes out at the new time, not the old one", async () => {
    const h = await setup();
    const me = await owner();
    const post = await approvedPost(me.token, h);
    const first = Date.now() + HOUR;
    const s = await schedulePost(me.token, post.content.id, post.account.id, first);
    const later = first + 2 * HOUR;
    const moved = await call<Schedule>("PATCH", `/api/schedules/${s.id}`, bearer(me.token), {
      scheduledAt: new Date(later).toISOString(),
    });
    expect(moved.status, JSON.stringify(moved.body)).toBe(200);
    // Still "in the cloud" (the API reads the new time itself; nothing to push again).
    expect(moved.body.cloudSyncedAt).toBeTruthy();

    h.clock.t = first + 1_000;
    await round();
    expect((await scheduleRow(s.id)).status).toBe("pending");
    expect(post.published()).toBe(0);

    h.clock.t = later + 1_000;
    await runUntilIdle(h);
    expect((await scheduleRow(s.id)).status).toBe("published");
    expect(post.published()).toBe(1);
  });

  it("publish now goes out within seconds, with no worker job", async () => {
    const h = await setup();
    const me = await owner();
    const post = await approvedPost(me.token, h);
    const res = await call<{ schedules: Schedule[]; jobs: unknown[] }>(
      "POST",
      "/api/schedules/publish-now",
      bearer(me.token),
      { contentId: post.content.id, socialAccountIds: [post.account.id] },
    );
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    expect(res.body.jobs).toEqual([]);
    const id = res.body.schedules[0]?.id ?? "";
    const jobs = await env.DB.prepare(
      "select count(*) as n from jobs where type = 'schedule.publish' and payload like ?",
    )
      .bind(`%${id}%`)
      .first<{ n: number }>();
    expect(jobs?.n).toBe(0);
    // The alarm was brought to now.
    const alarm = await publisherStub().alarmAt();
    expect(alarm).not.toBeNull();
    expect(alarm ?? 0).toBeLessThanOrEqual(h.clock.now() + 2_000);

    h.clock.advance(1_000);
    await runUntilIdle(h);
    expect((await scheduleRow(id)).status).toBe("published");
    expect(post.published()).toBe(1);
  });

  it("cancel, trash and a revoked approval: never published", async () => {
    const h = await setup();
    const me = await owner();
    const o = bearer(me.token);
    const at = Date.now() + HOUR;

    const a = await approvedPost(me.token, h);
    const cancelled = await schedulePost(me.token, a.content.id, a.account.id, at);
    expect((await call("POST", `/api/schedules/${cancelled.id}/cancel`, o)).status).toBe(200);

    // A new design revokes the approval and cancels the schedule.
    const b = await approvedPost(me.token, h);
    const revoked = await schedulePost(me.token, b.content.id, b.account.id, at);
    const edited = await call("POST", `/api/contents/${b.content.id}/versions`, o, {
      origin: "manual_edit",
      slides: [{ html: "<html><body>yeni</body></html>", width: 540, height: 675 }],
    });
    expect(edited.status, JSON.stringify(edited.body)).toBe(201);

    // Cancelled first, then the post goes to the trash.
    const c = await approvedPost(me.token, h);
    const trashed = await schedulePost(me.token, c.content.id, c.account.id, at);
    expect((await call("POST", `/api/schedules/${trashed.id}/cancel`, o)).status).toBe(200);
    expect((await call("DELETE", `/api/contents/${c.content.id}`, o)).status).toBe(204);

    h.clock.t = at + 1_000;
    await runUntilIdle(h);
    for (const id of [cancelled.id, revoked.id, trashed.id]) {
      expect((await scheduleRow(id)).status).toBe("cancelled");
    }
    expect(a.published() + b.published() + c.published()).toBe(0);
    expect(h.fake.routeCalls("ig.media.create")).toHaveLength(0);
  });

  it("nothing is due: the alarm is cleared (no wake-ups while idle)", async () => {
    const h = await setup();
    await round();
    expect(await publisherStub().alarmAt()).toBeNull();
    h.clock.advance(10 * MIN);
  });

  it("a schedule created while a round runs is not missed by the alarm that round sets", async () => {
    const h = await setup();
    const me = await owner();
    const later = await approvedPost(me.token, h);
    const sooner = await approvedPost(me.token, h);
    const far = Date.now() + 5 * HOUR;
    await schedulePost(me.token, later.content.id, later.account.id, far);
    const near = Date.now() + HOUR;
    await Promise.all([
      round(),
      schedulePost(me.token, sooner.content.id, sooner.account.id, near),
      round(),
    ]);
    // Whatever the order, the alarm is at the sooner one, not the far one.
    const alarm = await publisherStub().alarmAt();
    expect(alarm).not.toBeNull();
    expect(alarm ?? 0).toBeLessThanOrEqual(near);
    h.clock.t = near + 1_000;
    await round();
    await runUntilIdle(h, HOUR);
    expect(sooner.published()).toBe(1);
    expect(later.published()).toBe(0);
  });
});
