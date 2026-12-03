import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { SCHEDULE_MISSED_PREFIX, type Schedule } from "@studio/contract";
import { beforeEach, describe, expect, it } from "vitest";
import { DUE_SKEW_MS, runPublishRound } from "../../src/publisher/driver.ts";
import { bearer, call } from "../cloud/cloud-helpers.ts";
import {
  approvedPost,
  type Harness,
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
 * Güvenlik kuralları API'nin kendi yayınında aynen geçerli: onay kapısı, ön kontrol, jeton süresi,
 * gecikme sınırı (S6) ve saat kayması payı (Y-08), atomik claim ile tek yayın (alarm iki kez
 * çalışsa, alarm ile "Hemen yayınla" çakışsa, adımın ortasında çökse), "elle kontrol et" hatasından
 * sonra sahip istemeden yeniden yayın yok (Y-03).
 */

beforeEach(async () => {
  await env.DB.prepare("delete from rate_limits").run();
});

async function due(h: Harness, opts: Parameters<typeof approvedPost>[2] = {}) {
  const me = await owner();
  const post = await approvedPost(me.token, h, opts);
  const at = Date.now() + HOUR;
  const s = await schedulePost(me.token, post.content.id, post.account.id, at);
  return { me, post, at, s };
}

describe("the gates before anything is sent", () => {
  it("a stale approval fails the schedule instead of publishing it (approval gate)", async () => {
    const h = await setup();
    const { post, at, s } = await due(h);
    // The approval no longer covers the frozen version (as after a change that slipped past).
    await env.DB.prepare("update contents set approved_hash = ? where id = ?")
      .bind("f".repeat(64), post.content.id)
      .run();
    h.clock.t = at + 1_000;
    await runUntilIdle(h);
    const row = await scheduleRow(s.id);
    expect(row.status).toBe("failed");
    expect(row.last_error).toContain("onay");
    expect(post.published()).toBe(0);
    expect(h.fake.routeCalls("ig.media.create")).toHaveLength(0);
  });

  it("the platform rules run again at the publish time (preflight)", async () => {
    const h = await setup();
    const { post, at, s } = await due(h);
    // Something the preflight refuses (Instagram: at most 30 hashtags).
    const tags = Array.from({ length: 40 }, (_, i) => `#etiket${i}`).join(" ");
    await env.DB.prepare("update contents set caption = ? where id = ?")
      .bind(`Hasat ${tags}`, post.content.id)
      .run();
    h.clock.t = at + 1_000;
    await runUntilIdle(h);
    const row = await scheduleRow(s.id);
    expect(row.status).toBe("failed");
    expect(row.last_error).toMatch(/^Ön kontrol:/);
    expect(post.published()).toBe(0);
  });

  it("an expired token fails it and asks for a reconnect (token expiry)", async () => {
    const h = await setup();
    const { post, at, s } = await due(h);
    await env.DB.prepare(
      "update social_account_tokens set expires_at = ? where social_account_id = ?",
    )
      .bind(at - MIN, post.account.id)
      .run();
    h.clock.t = at + 1_000;
    await runUntilIdle(h);
    const row = await scheduleRow(s.id);
    expect(row.status).toBe("failed");
    expect(row.last_error).toContain("süresi dolmuş");
    const account = await env.DB.prepare("select status from social_accounts where id = ?")
      .bind(post.account.id)
      .first<{ status: string }>();
    expect(account?.status).toBe("needs_reauth");
    expect(post.published()).toBe(0);
  });

  it("renders only the Mac makes are missing: a clear failure, nothing sent", async () => {
    const h = await setup();
    const { post, at, s } = await due(h, { noRenders: true });
    h.clock.t = at + 1_000;
    await runUntilIdle(h);
    const row = await scheduleRow(s.id);
    expect(row.status).toBe("failed");
    expect(row.last_error).toContain("görsel henüz üretilmemiş");
    expect(post.published()).toBe(0);
  });
});

describe("lateness (S6) and clock skew (Y-08)", () => {
  it("too late: missed, not published", async () => {
    const h = await setup();
    const { post, at, s } = await due(h);
    h.clock.t = at + 121 * MIN;
    await runUntilIdle(h);
    const row = await scheduleRow(s.id);
    expect(row.status).toBe("failed");
    expect(row.last_error?.startsWith(SCHEDULE_MISSED_PREFIX)).toBe(true);
    expect(post.published()).toBe(0);
  });

  it("late within the limit: still published", async () => {
    const h = await setup();
    const { post, at, s } = await due(h);
    h.clock.t = at + 119 * MIN;
    await runUntilIdle(h);
    expect((await scheduleRow(s.id)).status).toBe("published");
    expect(post.published()).toBe(1);
  });

  it("a wake-up a moment early still counts as due; earlier than the skew does not", async () => {
    const h = await setup();
    const { post, at, s } = await due(h);
    h.clock.t = at - DUE_SKEW_MS - 3_000;
    await round();
    expect((await scheduleRow(s.id)).status).toBe("pending");
    h.clock.t = at - DUE_SKEW_MS + 500;
    await runUntilIdle(h);
    expect((await scheduleRow(s.id)).status).toBe("published");
    expect(post.published()).toBe(1);
  });
});

describe("one publish, whatever runs at once", () => {
  it("the alarm firing twice (shared and back to back) publishes once", async () => {
    const h = await setup();
    const { post, at, s } = await due(h);
    h.clock.t = at + 1_000;
    await Promise.all([round(), round(), publisherStub().runNow()]);
    await runUntilIdle(h);
    await round();
    await round();
    expect((await scheduleRow(s.id)).status).toBe("published");
    expect(post.published()).toBe(1);
    expect(h.fake.routeCalls("ig.media_publish")).toHaveLength(1);
    expect(h.fake.stats.duplicatePublishAttempts).toBe(0);
  });

  it("two rounds outside the object's guard (two instances) still publish once (claim + lease)", async () => {
    const h = await setup();
    const { post, at, s } = await due(h, { type: "carousel", slides: 2 });
    h.clock.t = at + 1_000;
    // As if two Publisher instances ran at the same moment: only D1 decides.
    await Promise.all([
      runPublishRound(env, h.deps, "run-a"),
      runPublishRound(env, h.deps, "run-b"),
      runPublishRound(env, h.deps, "run-c"),
    ]);
    for (let i = 0; i < 30; i++) {
      const row = await scheduleRow(s.id);
      if (row.status !== "publishing" && row.status !== "pending") break;
      h.clock.advance(61_000);
      await Promise.all([
        runPublishRound(env, h.deps, `run-a${i}`),
        runPublishRound(env, h.deps, `run-b${i}`),
      ]);
    }
    expect((await scheduleRow(s.id)).status).toBe("published");
    expect(post.published()).toBe(1);
    expect(h.fake.routeCalls("ig.media_publish")).toHaveLength(1);
    expect(h.fake.stats.duplicatePublishAttempts).toBe(0);
    // One claim: one publish log attempt.
    const logs = await env.DB.prepare(
      "select count(*) as n from publish_logs where schedule_id = ?",
    )
      .bind(s.id)
      .first<{ n: number }>();
    expect(logs?.n).toBe(1);
  });

  it("the alarm and publish-now at the same moment publish once", async () => {
    const h = await setup();
    const { me, post, at, s } = await due(h);
    h.clock.t = at + 1_000;
    const [, now] = await Promise.all([
      round(),
      call<{ schedules: Schedule[] }>("POST", "/api/schedules/publish-now", bearer(me.token), {
        contentId: post.content.id,
        socialAccountIds: [post.account.id],
      }),
    ]);
    // Either it moved the pending schedule up (201) or the claim came first (409).
    expect([201, 409]).toContain(now.status);
    if (now.status === 201) expect(now.body.schedules[0]?.id).toBe(s.id);
    h.clock.advance(1_000);
    await runUntilIdle(h);
    expect((await scheduleRow(s.id)).status).toBe("published");
    expect(post.published()).toBe(1);
    expect(h.fake.routeCalls("ig.media_publish")).toHaveLength(1);
  });

  it.each([
    { type: "post" as const, slides: 1 },
    { type: "carousel" as const, slides: 2 },
  ])(
    "a crash after any step resumes and reconciles: $type",
    async ({ type, slides }) => {
      // Baseline: how many steps a clean run takes.
      const base = await setup();
      const clean = await due(base, { type, slides });
      let steps = 0;
      base.hooks.beforePersist = () => {
        steps++;
      };
      base.clock.t = clean.at + 1_000;
      await runUntilIdle(base);
      expect((await scheduleRow(clean.s.id)).status).toBe("published");
      expect(steps).toBeGreaterThan(1);

      for (let crashAt = 0; crashAt < steps; crashAt++) {
        const h = await setup();
        const { post, at, s } = await due(h, { type, slides });
        let n = 0;
        let crashed = 0;
        h.hooks.beforePersist = () => {
          if (n++ === crashAt) {
            crashed++;
            throw new Error("simulated crash");
          }
        };
        h.clock.t = at + 1_000;
        await runUntilIdle(h);
        const label = `${type} crash@${crashAt}`;
        expect(crashed, label).toBe(1);
        expect((await scheduleRow(s.id)).status, label).toBe("published");
        expect(post.published(), label).toBe(1);
        expect(h.fake.stats.duplicatePublishAttempts, label).toBe(0);
      }
      // One full post per crash point: slower than the default timeout under a parallel run.
    },
    60_000,
  );
});

describe("a failure that needs a manual check (Y-03)", () => {
  it("is never published again unless the owner schedules it again", async () => {
    const h = await setup();
    const { me, post, at, s } = await due(h);
    h.fake.failNext("ig.media_publish", { status: 400, code: 987654, message: "Odd failure" });
    h.clock.t = at + 1_000;
    await runUntilIdle(h);
    const failed = await scheduleRow(s.id);
    expect(failed.status).toBe("failed");
    expect(post.published()).toBe(0);
    const calls = h.fake.routeCalls("ig.media_publish").length;

    // More alarms, later: nothing restarts it.
    for (let i = 0; i < 3; i++) {
      h.clock.advance(HOUR);
      await round();
    }
    expect((await scheduleRow(s.id)).status).toBe("failed");
    expect(h.fake.routeCalls("ig.media_publish")).toHaveLength(calls);
    // It cannot be moved back into the queue either (only pending schedules move).
    const moved = await call("PATCH", `/api/schedules/${s.id}`, bearer(me.token), {
      scheduledAt: new Date(Date.now() + 2 * HOUR).toISOString(),
    });
    expect(moved.status).toBe(409);

    // The owner schedules it again (explicit): the same schedule goes out once.
    const again = await schedulePost(me.token, post.content.id, post.account.id, h.clock.t + HOUR);
    expect(again.id).toBe(s.id);
    h.clock.t += HOUR + 1_000;
    await runUntilIdle(h);
    expect((await scheduleRow(s.id)).status).toBe("published");
    expect(post.published()).toBe(1);
    expect(h.fake.stats.duplicatePublishAttempts).toBe(0);
  });
});

describe("the statistics follow the result at once", () => {
  it("the Hub plans the first statistics read with no worker connected", async () => {
    const h = await setup();
    const { at, s } = await due(h);
    await env.DB.prepare("delete from jobs where type = 'insights.sync'").run();
    await runInDurableObject(env.HUB.getByName("main"), async (_hub, state) => {
      await state.storage.deleteAlarm();
    });
    h.clock.t = at + 1_000;
    await runUntilIdle(h);
    expect((await scheduleRow(s.id)).status).toBe("published");
    const insight = await env.DB.prepare(
      "select next_sync_at from post_insights where schedule_id = ?",
    )
      .bind(s.id)
      .first<{ next_sync_at: number }>();
    expect(insight?.next_sync_at).toBeTruthy();
    // The Hub was told: its alarm waits for the statistics deadline, or (an account's follower
    // count is due at once) it already fired and the `insights.sync` job waits for a worker.
    await expect
      .poll(async () => {
        const alarm = await runInDurableObject(env.HUB.getByName("main"), (_hub, state) =>
          state.storage.getAlarm(),
        );
        const queued = await env.DB.prepare(
          "select count(*) as n from jobs where type = 'insights.sync' and status = 'queued'",
        ).first<{ n: number }>();
        return (
          (alarm !== null && alarm <= (insight?.next_sync_at ?? 0) + 5 * MIN) ||
          (queued?.n ?? 0) > 0
        );
      })
      .toBe(true);
  });
});
