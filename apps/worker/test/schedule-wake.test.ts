/**
 * The schedule loop sleeps until there is something to do (request budget): it wakes when the
 * next schedule comes due, when the hub nudges it (`hub.notify`), and otherwise only every few
 * minutes as a safety net. Fake clock throughout; every API call is counted.
 */
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { Schedule } from "@studio/contract";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { loadAgentSettings } from "../src/agent.ts";
import type { StudioApi } from "../src/api.ts";
import { ClaudeGate } from "../src/claude/gate.ts";
import { silentLogger } from "../src/log.ts";
import { cloudState, pushKey } from "../src/publish/cloud-state.ts";
import { createSchedulePublishHandler, type SchedulePublishDeps } from "../src/publish/handler.ts";
import { SchedulePoller } from "../src/publish/poller.ts";

const T0 = Date.parse("2026-11-26T09:00:00.000Z");
const MIN = 60_000;

interface Call {
  path: string;
  at: number;
}

function pending(id: string, at: number, extra: Partial<Schedule> = {}): Schedule {
  return {
    id,
    contentId: `cnt_${id}`,
    brandId: "brand_1",
    platform: "instagram",
    socialAccountId: "acc_ig",
    versionId: `ver_${id}`,
    contentHash: "d".repeat(64),
    scheduledAt: new Date(at).toISOString(),
    status: "pending",
    cancelledAt: null,
    createdAt: new Date(T0).toISOString(),
    updatedAt: new Date(T0).toISOString(),
    ...extra,
  };
}

/** The worker routes the loop uses, counting every call. */
function fakeApi(opts: { cloud?: boolean; oldApi?: boolean; apiPublishes?: boolean } = {}) {
  const calls: Call[] = [];
  const schedules: Schedule[] = [];
  /** Local publishes started (the credentials read is the first step of one). */
  const published: { id: string; at: number }[] = [];
  const record = (p: string) => calls.push({ path: p, at: Date.now() });
  const cloud = opts.cloud ? { url: "https://pub.test", token: "cloud-token-xyz" } : null;
  const config = {
    cloud,
    syncRequestedAt: null,
    maxLatenessMs: 120 * MIN,
    ...(opts.apiPublishes ? { apiPublishes: true } : {}),
  };
  const client = {
    workerPublishing: {
      config: async () => {
        record("GET /api/worker/publishing/config");
        return config;
      },
      report: async () => {
        record("POST /api/worker/publishing/report");
        return config;
      },
    },
    workerSchedules: {
      due: async (q: { before?: string; mode?: string; limit?: number }) => {
        record("GET /api/worker/schedules/due");
        const live = schedules.filter((s) => s.status === "pending");
        if (!q.before) return { items: live };
        const before = Date.parse(q.before);
        const items = live.filter((s) => Date.parse(s.scheduledAt) <= before);
        const later = live
          .map((s) => Date.parse(s.scheduledAt))
          .filter((at) => at > before)
          .sort((a, b) => a - b);
        if (opts.oldApi) return { items };
        return { items, nextAt: later[0] ? new Date(later[0]).toISOString() : null };
      },
      stale: async () => {
        record("GET /api/worker/schedules/stale");
        return { items: [] };
      },
      cancelled: async () => {
        record("GET /api/worker/schedules/cancelled");
        return { items: [] };
      },
      credentials: async (id: string) => {
        record("GET /api/worker/schedules/:id/credentials");
        published.push({ id, at: Date.now() });
        // Local mode: the publish took it (cloud mode: the push fails here and is retried).
        const s = schedules.find((x) => x.id === id);
        if (s && !opts.cloud) s.status = "published";
        throw new Error("stop here: the publish itself is tested elsewhere");
      },
    },
  };
  return { api: { client } as unknown as StudioApi, calls, schedules, published };
}

/** The cloud publisher: nothing to report back. */
const emptyCloud: typeof fetch = async () => Response.json({ items: [], nextCursor: null });

function deps(api: StudioApi): SchedulePublishDeps {
  return {
    api,
    gate: new ClaudeGate({
      runner: async () => {
        throw new Error("unused");
      },
    }),
    settings: loadAgentSettings({ STUDIO_WORKER_TOKEN: "t" }),
    logger: silentLogger,
    health: () => ({ state: "ok", message: "ok", checkedAt: new Date(T0).toISOString() }),
    stateDir: mkdtempSync(path.join(tmpdir(), "worker-wake-")),
    renderer: () => {
      throw new Error("no render in these tests");
    },
    publisherFetch: emptyCloud,
    publisherSleep: async () => {},
    inFlightSchedules: new Set(),
    now: () => new Date(Date.now()),
  };
}

const realSetTimeout = globalThis.setTimeout;

/**
 * Let `ms` of fake time pass in 5 s steps, letting real file I/O (the poller's state file) settle
 * between steps: it does not move with the fake clock. Timers still fire at their exact times.
 */
async function advance(ms: number): Promise<void> {
  const step = 5_000;
  for (let left = ms; left > 0; left -= step) {
    await new Promise((r) => realSetTimeout(r, 0));
    await vi.advanceTimersByTimeAsync(Math.min(step, left));
  }
  await new Promise((r) => realSetTimeout(r, 0));
}

/**
 * A poller whose state file was read already (real file I/O does not move with the fake clock,
 * so the first round would otherwise finish "late").
 */
async function makePoller(api: StudioApi): Promise<SchedulePoller> {
  const p = new SchedulePoller(deps(api));
  await (p as unknown as { loadState(): Promise<void> }).loadState();
  await new Promise((r) => realSetTimeout(r, 0));
  return p;
}

const count = (calls: Call[], p?: string) =>
  p ? calls.filter((c) => c.path === p).length : calls.length;

let poller: SchedulePoller | undefined;

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(T0);
});

afterEach(async () => {
  await poller?.stop();
  poller = undefined;
  vi.useRealTimers();
});

describe("schedule loop: idle budget", () => {
  it("local mode, nothing scheduled: about 3 requests per 5 minutes (was ~16 per minute)", async () => {
    const { api, calls } = fakeApi();
    poller = await makePoller(api);
    poller.start(30_000);
    await advance(60 * MIN);
    // First round after 5 s, then one every 5 min: config (5 min old), stale (5 min), due.
    expect(count(calls, "GET /api/worker/schedules/due")).toBe(12);
    expect(count(calls, "GET /api/worker/publishing/config")).toBeLessThanOrEqual(12);
    expect(count(calls)).toBeLessThanOrEqual(36);
    // Before: config every 5 s (720/h) + stale and due every 30 s (240/h).
  });

  it("cloud mode, nothing scheduled: an idle hour stays under 60 requests, reports deduplicated", async () => {
    const { api, calls } = fakeApi({ cloud: true });
    poller = await makePoller(api);
    poller.start(30_000);
    await advance(60 * MIN);
    expect(count(calls, "GET /api/worker/schedules/due")).toBe(12);
    expect(count(calls, "GET /api/worker/schedules/cancelled")).toBe(12);
    // The unchanged "ok" result: the first round and then every 9 min (never every round).
    expect(count(calls, "POST /api/worker/publishing/report")).toBeLessThanOrEqual(7);
    // 12 rounds x (config, stale, due, cancelled) + 6 reports = 54. Before: config every 5 s
    // (720/h) + stale, due, cancelled and report every 30 s (480/h).
    expect(count(calls)).toBeLessThanOrEqual(60);
  });

  it("the cloud API publishes itself: nothing is published, pushed, pulled or reported here", async () => {
    // Even with a cloud publisher in the worker's own environment.
    const { api, calls, schedules, published } = fakeApi({ apiPublishes: true });
    schedules.push(pending("sched_api", T0 + 2 * MIN));
    const d = deps(api);
    d.settings = loadAgentSettings({
      STUDIO_WORKER_TOKEN: "t",
      STUDIO_CLOUD_PUBLISHER_URL: "https://pub.test",
      STUDIO_CLOUD_PUBLISHER_TOKEN: "env-cloud-token",
    });
    const pushes: string[] = [];
    d.publisherFetch = async (input) => {
      pushes.push(String(input));
      return Response.json({ items: [], nextCursor: null });
    };
    poller = new SchedulePoller(d);
    await (poller as unknown as { loadState(): Promise<void> }).loadState();
    poller.start(30_000);
    await advance(60 * MIN);
    expect(published).toEqual([]);
    expect(pushes).toEqual([]);
    // Only the config, at the safety-net interval: no due, stale, cancelled or report calls.
    expect(new Set(calls.map((c) => c.path))).toEqual(
      new Set(["GET /api/worker/publishing/config"]),
    );
    expect(count(calls)).toBeLessThanOrEqual(13);
    // A schedule.publish job from before the switch does nothing either.
    const handler = createSchedulePublishHandler(d);
    const result = await handler.run({ scheduleId: "sched_api" }, {
      signal: new AbortController().signal,
      progress: () => {},
      attempt: 1,
    } as unknown as Parameters<typeof handler.run>[1]);
    expect(result).toMatchObject({ skipped: true, reason: "api_publishes" });
    expect(published).toEqual([]);
  });

  it("an older API without `nextAt`: the short interval as before (never misses a due one)", async () => {
    const { api, calls } = fakeApi({ oldApi: true });
    poller = await makePoller(api);
    poller.start(30_000);
    await advance(5 * MIN);
    expect(count(calls, "GET /api/worker/schedules/due")).toBeGreaterThanOrEqual(9);
  });
});

describe("schedule loop: on time", () => {
  it("wakes exactly when the next schedule comes due and publishes it (local mode)", async () => {
    const { api, schedules, published, calls } = fakeApi();
    const at = T0 + 12 * MIN + 7_000;
    schedules.push(pending("sched_a", at));
    poller = await makePoller(api);
    poller.start(30_000);
    await advance(12 * MIN);
    expect(published).toEqual([]);
    await advance(7_500);
    expect(published).toEqual([{ id: "sched_a", at }]);
    // Asleep in between: the first round, the safety rounds at 5 and 10 min, the due one.
    expect(count(calls, "GET /api/worker/schedules/due")).toBe(4);
  });

  it("a schedule created later is published on time after the hub's nudge", async () => {
    const { api, schedules, published } = fakeApi();
    poller = await makePoller(api);
    poller.start(30_000);
    await advance(10_000); // first round done; next safety round in 5 min
    const at = T0 + 3 * MIN;
    schedules.push(pending("sched_b", at));
    poller.notify(["schedules"]);
    await advance(3 * MIN);
    expect(published).toEqual([{ id: "sched_b", at }]);
  });

  it("without a nudge (lost), the safety net still publishes it within 5 minutes", async () => {
    const { api, schedules, published } = fakeApi();
    poller = await makePoller(api);
    poller.start(30_000);
    await advance(10_000);
    schedules.push(pending("sched_c", T0 + 2 * MIN));
    await advance(5 * MIN);
    expect(published.map((p) => p.id)).toEqual(["sched_c"]);
    const late = (published[0]?.at ?? 0) - (T0 + 2 * MIN);
    // Late by the rest of the sleep only (the API's lateness limit is 2 hours).
    expect(late).toBeGreaterThan(0);
    expect(late).toBeLessThanOrEqual(5 * MIN);
  });

  it("cloud mode: sleeps until an order's time, then follows its outcome at the short interval", async () => {
    const { api, schedules, calls } = fakeApi({ cloud: true });
    // Already at the cloud publisher (pushed in an earlier round).
    const order = pending("sched_d", T0 + 20 * MIN, {
      delivery: "cloud",
      cloudSyncedAt: new Date(T0).toISOString(),
    });
    schedules.push(order);
    poller = await makePoller(api);
    const shared = cloudState((poller as unknown as { deps: object }).deps);
    shared.url = "https://pub.test";
    shared.pushed.set(order.id, pushKey(order));
    poller.start(30_000);
    await advance(19 * MIN);
    const before = count(calls, "GET /api/worker/schedules/due");
    expect(before).toBeLessThanOrEqual(5);
    await advance(3 * MIN);
    // Woke at its time (+5 s), then every 30 s while its outcome is awaited.
    // 20:05, 20:35, 21:05, 21:35.
    expect(count(calls, "GET /api/worker/schedules/due") - before).toBe(4);
  });
});

describe("schedule loop: hub nudges", () => {
  it("`publishing` reads the config again and runs a round at once", async () => {
    const { api, calls } = fakeApi();
    poller = await makePoller(api);
    poller.start(30_000);
    await advance(10_000);
    const configs = count(calls, "GET /api/worker/publishing/config");
    const rounds = count(calls, "GET /api/worker/schedules/due");
    poller.notify(["publishing"]);
    await advance(1_000);
    expect(count(calls, "GET /api/worker/publishing/config")).toBe(configs + 1);
    expect(count(calls, "GET /api/worker/schedules/due")).toBe(rounds + 1);
  });

  it("several nudges in a row make one round; unknown topics are ignored", async () => {
    const { api, calls } = fakeApi();
    poller = await makePoller(api);
    poller.start(30_000);
    await advance(10_000);
    const rounds = count(calls, "GET /api/worker/schedules/due");
    poller.notify(["schedules"]);
    poller.notify(["schedules"]);
    poller.notify(["publishing", "schedules"]);
    poller.notify(["something-new"]);
    await advance(1_000);
    expect(count(calls, "GET /api/worker/schedules/due")).toBe(rounds + 1);
    poller.notify(["something-new"]);
    await advance(1_000);
    expect(count(calls, "GET /api/worker/schedules/due")).toBe(rounds + 1);
  });
});
