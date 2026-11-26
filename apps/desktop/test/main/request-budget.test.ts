// Request budget of the Mac app's main process: keep-awake decides from the job stream instead of
// polling the API every minute, and the stream's nudges reach the parts that used to poll.
import { describe, expect, it, vi } from "vitest";
import { ActivityNotices, type ActivitySocketEvents } from "../../src/main/activity-notices.ts";
import { KeepAwake, KeepAwakeSource } from "../../src/main/system-services.ts";

const T0 = Date.parse("2026-11-26T09:00:00.000Z");
const MIN = 60_000;

function source(clock: { t: number }, nextAt: number | null) {
  const calls: string[] = [];
  const s = new KeepAwakeSource({
    isUp: () => true,
    now: () => clock.t,
    getJson: async <T>(path: string): Promise<T | null> => {
      calls.push(path.split("?")[0] as string);
      if (path.startsWith("/api/workers/presence")) {
        return { currentJobs: [], queueLength: 0 } as T;
      }
      return {
        items:
          nextAt !== null && nextAt > clock.t - 6 * 3_600_000
            ? [{ scheduledAt: new Date(nextAt).toISOString() }]
            : [],
      } as T;
    },
  });
  return { s, calls };
}

describe("keep-awake: request budget", () => {
  it("an idle hour with the stream up: 4 schedule reads, no presence reads (was 120 requests)", async () => {
    const clock = { t: T0 };
    const { s, calls } = source(clock, null);
    s.setPresence({ currentJobs: [], queueLength: 0, online: true });
    for (let i = 0; i < 60; i++, clock.t += MIN) await s.busy();
    expect(calls.filter((c) => c === "/api/workers/presence")).toEqual([]);
    expect(calls.filter((c) => c === "/api/schedules")).toHaveLength(4);
  });

  it("the stream down: presence from the API as before", async () => {
    const clock = { t: T0 };
    const { s, calls } = source(clock, null);
    s.setPresence(null);
    for (let i = 0; i < 5; i++, clock.t += MIN) await s.busy();
    expect(calls.filter((c) => c === "/api/workers/presence")).toHaveLength(5);
  });

  it("still holds the Mac awake an hour before a schedule (looked up 2 hours ahead)", async () => {
    const clock = { t: T0 };
    const at = T0 + 100 * MIN;
    const { s } = source(clock, at);
    s.setPresence({ currentJobs: [], queueLength: 0 });
    const holds: number[] = [];
    const awake = new KeepAwake({
      enabled: () => true,
      busy: () => s.busy(),
      now: () => clock.t,
      start: () => 1,
      stop: () => undefined,
    });
    for (let i = 0; i <= 100; i++, clock.t += MIN) {
      await awake.check();
      if (awake.active) holds.push(Math.round((clock.t - T0) / MIN));
    }
    expect(holds[0]).toBe(40);
  });

  it("a running job from the stream is seen without a request; a schedule change reads again", async () => {
    const clock = { t: T0 };
    const { s, calls } = source(clock, null);
    s.setPresence({ currentJobs: [{ id: "j1" }], queueLength: 1 });
    expect((await s.busy())?.jobs).toBe(2);
    const reads = calls.length;
    await s.busy();
    expect(calls.length).toBe(reads);
    s.schedulesChanged();
    await s.busy();
    expect(calls.length).toBe(reads + 1);
  });
});

describe("ActivityNotices: nudges and presence for other parts", () => {
  function stream() {
    let events: ActivitySocketEvents | undefined;
    const notices = new ActivityNotices({
      target: () => ({ port: 8790, ownerSecret: "own" }),
      socket: (_url, _headers, e) => {
        events = e;
        return { close: () => e.onClose() };
      },
      getJson: vi.fn(async () => null),
      post: () => undefined,
      windowFocused: () => false,
      setTimer: () => 1,
      clearTimer: () => undefined,
    });
    notices.start();
    const push = (frame: unknown) => events?.onMessage(JSON.stringify(frame));
    return { notices, push, close: () => events?.onClose() };
  }

  it("passes studio.changed topics, presence and reconnects on", () => {
    const { notices, push, close } = stream();
    const changed: string[][] = [];
    const presence: unknown[] = [];
    let connected = 0;
    notices.listen({
      changed: (t) => changed.push(t),
      presence: (p) => presence.push(p),
      connected: () => connected++,
    });
    const p = { online: true, currentJobs: [], queueLength: 0, workers: [], lastSeenAt: null };
    push({ type: "jobs.snapshot", jobs: [], presence: p });
    push({ type: "studio.changed", topics: ["host-settings", "schedules"] });
    push({ type: "studio.changed", topics: [] });
    push({ type: "presence", presence: { ...p, queueLength: 2 } });
    close();
    expect(changed).toEqual([["host-settings", "schedules"]]);
    expect(connected).toBe(1);
    expect(presence).toEqual([p, { ...p, queueLength: 2 }, null]);
    notices.stop();
  });
});
