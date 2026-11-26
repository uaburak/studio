import { describe, expect, it } from "vitest";
import {
  DEFAULT_WATCHDOG_POLICY,
  HealthWatchdog,
  type ProbeResult,
  type WatchdogPolicy,
  type WatchedService,
} from "../../src/main/host/watchdog.ts";
import type { ServicePhase } from "../../src/shared/ipc.ts";

/** The stretch logic is tested at a 30 s poll (the timings below); the defaults further down. */
const POLICY_30S: Partial<WatchdogPolicy> = { pollMs: 30_000, minFailures: 4, jumpMs: 75_000 };

/** A fake host: a hand-moved clock, phases and probe answers set by the test. */
function setup(policy: Partial<WatchdogPolicy> = POLICY_30S) {
  const clock = { t: 1_000_000 };
  const state = {
    active: true,
    phases: {
      api: { kind: "running", pid: 10 } as ServicePhase,
      worker: { kind: "running", pid: 20 } as ServicePhase,
    },
    probe: { apiOk: true, worker: "ok" } as ProbeResult,
    /** Time the probe itself takes (a hung request, or a sleep in the middle of it). */
    probeTakesMs: 0,
  };
  const restarts: WatchedService[] = [];
  const logs: string[] = [];
  const dog = new HealthWatchdog(
    {
      active: () => state.active,
      phase: (s) => state.phases[s],
      probe: async () => {
        clock.t += state.probeTakesMs;
        return state.probe;
      },
      restart: async (service) => {
        restarts.push(service);
        // The supervisor launches a new process.
        const old = state.phases[service];
        state.phases[service] = {
          kind: "running",
          pid: (old.kind === "running" ? old.pid : 0) + 1,
        };
      },
      log: (m) => logs.push(m),
    },
    () => clock.t,
    policy,
  );
  /** `n` checks, one poll interval apart. */
  const run = async (n: number, stepMs = dog.policy.pollMs) => {
    for (let i = 0; i < n; i++) {
      clock.t += stepMs;
      await dog.check();
    }
  };
  return { clock, state, restarts, logs, dog, run };
}

describe("HealthWatchdog", () => {
  it("defaults: one look a minute, the API still restarted after two silent minutes", async () => {
    expect(DEFAULT_WATCHDOG_POLICY.pollMs).toBe(60_000);
    const t = setup({});
    await t.run(1);
    t.state.probe = { apiOk: false, worker: "unknown" };
    await t.run(2); // failures at 0 s and 60 s: not yet
    expect(t.restarts).toEqual([]);
    await t.run(1); // 120 s
    expect(t.restarts).toEqual(["api"]);
    // A night's sleep between two looks never counts.
    const s = setup({});
    s.state.probe = { apiOk: false, worker: "unknown" };
    await s.run(2);
    s.clock.t += 8 * 60 * 60_000;
    await s.dog.check();
    await s.run(1);
    expect(s.restarts).toEqual([]);
  });

  it("restarts an API that stays unanswered for two minutes (not sooner)", async () => {
    const t = setup();
    await t.run(2);
    t.state.probe = { apiOk: false, worker: "unknown" };
    await t.run(4); // first failure at 0 s, 4th at 90 s: not yet
    expect(t.restarts).toEqual([]);
    await t.run(1); // 120 s
    expect(t.restarts).toEqual(["api"]);
    expect(t.logs.at(-1)).toContain("API 120 sn");
  });

  it("one good answer starts the stretch over", async () => {
    const t = setup();
    t.state.probe = { apiOk: false, worker: "unknown" };
    await t.run(4);
    t.state.probe = { apiOk: true, worker: "ok" };
    await t.run(1);
    t.state.probe = { apiOk: false, worker: "unknown" };
    await t.run(4);
    expect(t.restarts).toEqual([]);
    await t.run(1);
    expect(t.restarts).toEqual(["api"]);
  });

  it("gives a freshly launched API its own start-up time", async () => {
    const t = setup();
    t.state.probe = { apiOk: false, worker: "unknown" };
    await t.run(5);
    expect(t.restarts).toEqual(["api"]);
    // Still silent after the restart: another full two minutes before the next one.
    await t.run(4);
    expect(t.restarts).toEqual(["api"]);
    await t.run(1);
    expect(t.restarts).toEqual(["api", "api"]);
  });

  it("a crash relaunch by the supervisor (new pid) also starts over", async () => {
    const t = setup();
    t.state.probe = { apiOk: false, worker: "unknown" };
    await t.run(4);
    t.state.phases.api = { kind: "running", pid: 99 };
    await t.run(4);
    expect(t.restarts).toEqual([]);
  });

  it("leaves a child that is not running to the supervisor", async () => {
    const t = setup();
    t.state.probe = { apiOk: false, worker: "unknown" };
    t.state.phases.api = { kind: "restarting", exitStatus: 1, delayMs: 1000 };
    await t.run(10);
    t.state.phases.api = { kind: "failed", message: "x" };
    await t.run(10);
    expect(t.restarts).toEqual([]);
  });

  it("a sleep of the Mac (or a clock jump) never counts as unanswered time", async () => {
    const t = setup();
    t.state.probe = { apiOk: false, worker: "unknown" };
    await t.run(3); // 60 s of silence so far
    t.clock.t += 8 * 60 * 60_000; // the lid was closed overnight
    await t.dog.check();
    expect(t.logs.at(-1)).toContain("uyku");
    await t.run(4); // 90 s after waking: not yet
    expect(t.restarts).toEqual([]);
    // The clock set back: starts over as well.
    t.clock.t -= 60 * 60_000;
    await t.dog.check();
    await t.run(4);
    expect(t.restarts).toEqual([]);
    await t.run(1);
    expect(t.restarts).toEqual(["api"]);
  });

  it("a check that spans a sleep is ignored", async () => {
    const t = setup();
    t.state.probe = { apiOk: false, worker: "unknown" };
    await t.run(4);
    t.state.probeTakesMs = 30 * 60_000;
    await t.run(1);
    t.state.probeTakesMs = 0;
    expect(t.restarts).toEqual([]);
  });

  it("restarts a worker that stays disconnected for three minutes while the API answers", async () => {
    const t = setup();
    t.state.probe = { apiOk: true, worker: "down" };
    await t.run(6); // 150 s
    expect(t.restarts).toEqual([]);
    await t.run(1); // 180 s
    expect(t.restarts).toEqual(["worker"]);
    expect(t.logs.at(-1)).toContain("worker 180 sn");
  });

  it("does not blame the worker while the API is silent, nor when the answer does not say", async () => {
    const t = setup();
    t.state.probe = { apiOk: true, worker: "down" };
    await t.run(5);
    t.state.probe = { apiOk: false, worker: "down" };
    await t.run(1); // resets the worker's stretch
    t.state.probe = { apiOk: true, worker: "down" };
    await t.run(6);
    expect(t.restarts).toEqual([]);
    t.state.probe = { apiOk: true, worker: "unknown" };
    await t.run(20);
    expect(t.restarts).toEqual([]);
  });

  it("does nothing while the host is not running (backup / restore) and starts over after", async () => {
    const t = setup();
    t.state.probe = { apiOk: false, worker: "down" };
    await t.run(4);
    t.state.active = false;
    await t.run(20);
    expect(t.restarts).toEqual([]);
    t.state.active = true;
    await t.run(4);
    expect(t.restarts).toEqual([]);
  });

  it("drops a check while the previous one is still running", async () => {
    const t = setup();
    let release: (() => void) | undefined;
    let probes = 0;
    const dog = new HealthWatchdog(
      {
        active: () => true,
        phase: (s) => t.state.phases[s],
        probe: () => {
          probes++;
          return new Promise((r) => {
            release = () => r({ apiOk: true, worker: "ok" });
          });
        },
        restart: async () => undefined,
        log: () => undefined,
      },
      () => t.clock.t,
    );
    const first = dog.check();
    await dog.check();
    expect(probes).toBe(1);
    release?.();
    await first;
  });
});
