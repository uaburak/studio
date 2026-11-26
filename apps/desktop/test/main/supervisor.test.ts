import { describe, expect, it } from "vitest";
import type { ProcessLauncher, ProcessSpec, RunningProcess } from "../../src/main/host/process.ts";
import { waitOneShot } from "../../src/main/host/process.ts";
import {
  backoffDelay,
  DEFAULT_POLICY,
  failedRetryDelay,
  ServiceSupervisor,
} from "../../src/main/host/supervisor.ts";
import type { ServicePhase } from "../../src/shared/ipc.ts";

const spec: ProcessSpec = {
  name: "api",
  executable: "/usr/bin/true",
  args: [],
  env: {},
  cwd: "/",
  logFile: "/tmp/x.log",
};

/** A process the test ends by hand. */
class FakeProcess implements RunningProcess {
  private resolveExit!: (code: number) => void;
  private readonly exit = new Promise<number>((r) => {
    this.resolveExit = r;
  });
  terminated = false;
  signals: NodeJS.Signals[] = [];
  constructor(readonly pid: number) {}
  signalGroup(signal: NodeJS.Signals) {
    this.signals.push(signal);
    this.resolveExit(137);
  }
  waitForExit() {
    return this.exit;
  }
  end(code: number) {
    this.resolveExit(code);
  }
  async terminate() {
    this.terminated = true;
    this.resolveExit(143);
    await this.exit;
  }
}

class FakeLauncher implements ProcessLauncher {
  launched: FakeProcess[] = [];
  fail = false;
  launch(): RunningProcess {
    if (this.fail) throw new Error("kaboom");
    const p = new FakeProcess(100 + this.launched.length);
    this.launched.push(p);
    return p;
  }
}

const tick = async () => {
  for (let i = 0; i < 6; i++) await new Promise((r) => setTimeout(r, 0));
};

describe("backoffDelay", () => {
  it("doubles from the base delay and caps at the maximum", () => {
    expect([1, 2, 3, 4, 5, 6, 7].map((n) => backoffDelay(DEFAULT_POLICY, n))).toEqual([
      1_000, 2_000, 4_000, 8_000, 16_000, 30_000, 30_000,
    ]);
    expect(backoffDelay({ ...DEFAULT_POLICY, baseDelayMs: 500, maxDelayMs: 1_500 }, 3)).toBe(1_500);
  });
});

describe("ServiceSupervisor", () => {
  function make(now: { t: number }, sleeps: number[]) {
    const launcher = new FakeLauncher();
    const phases: ServicePhase[] = [];
    const supervisor = new ServiceSupervisor("API", () => spec, launcher, {
      now: () => now.t,
      sleep: async (ms) => {
        sleeps.push(ms);
      },
      // The retries out of "failed" have their own tests below.
      policy: { maxQuickFailures: 3, failedRetryBaseMs: 0 },
    });
    supervisor.onChange = (p) => phases.push(p);
    return { launcher, phases, supervisor };
  }

  /** Pauses of a minute or more wait for `wake()`; shorter ones (backoff) pass at once. */
  function makeRetrying(now: { t: number }) {
    const launcher = new FakeLauncher();
    const phases: ServicePhase[] = [];
    const pauses: number[] = [];
    let wakeUp: (() => void) | undefined;
    const supervisor = new ServiceSupervisor("API", () => spec, launcher, {
      now: () => now.t,
      sleep: (ms, signal) => {
        pauses.push(ms);
        if (ms < 60_000) return Promise.resolve();
        return new Promise((resolve) => {
          wakeUp = resolve;
          signal.addEventListener("abort", () => resolve(), { once: true });
        });
      },
      policy: { maxQuickFailures: 1 },
    });
    supervisor.onChange = (p) => phases.push(p);
    const crashAll = async (n: number) => {
      for (let i = 0; i < n; i++) {
        await tick();
        launcher.launched.at(-1)?.end(1);
        await tick();
      }
    };
    return { launcher, phases, pauses, supervisor, crashAll, wake: () => wakeUp?.() };
  }

  it("tries again out of failed after growing pauses (2, 4, 8 … at most 30 min)", async () => {
    expect([1, 2, 3, 4, 5, 6, 9].map((n) => failedRetryDelay(DEFAULT_POLICY, n))).toEqual([
      120_000, 240_000, 480_000, 960_000, 1_800_000, 1_800_000, 1_800_000,
    ]);
    expect(failedRetryDelay({ ...DEFAULT_POLICY, failedRetryBaseMs: 0 }, 1)).toBeNull();

    const now = { t: 0 };
    const s = makeRetrying(now);
    s.supervisor.start();
    await s.crashAll(2); // backoff once, then failed
    expect(s.supervisor.phase.kind).toBe("failed");
    expect(s.pauses).toEqual([1_000, 120_000]);
    expect(s.launcher.launched).toHaveLength(2);
    expect(s.supervisor.isActive).toBe(true);

    s.wake();
    await tick();
    expect(s.launcher.launched).toHaveLength(3);
    expect(s.supervisor.phase).toEqual({ kind: "running", pid: 102 });
    await s.crashAll(2); // fails again: the next pause is longer
    expect(s.pauses.slice(2)).toEqual([1_000, 240_000]);

    // A stable run afterwards starts the pauses over.
    s.wake();
    await tick();
    now.t = 10 * 60_000;
    await s.crashAll(1);
    await s.crashAll(1);
    expect(s.pauses.slice(4)).toEqual([1_000, 120_000]);

    // stop() ends the pause at once and nothing more is launched.
    const launched = s.launcher.launched.length;
    await s.supervisor.stop();
    expect(s.supervisor.phase).toEqual({ kind: "stopped" });
    expect(s.supervisor.isActive).toBe(false);
    expect(s.launcher.launched).toHaveLength(launched);
  });

  it("a launch error is retried after the pause too", async () => {
    const s = makeRetrying({ t: 0 });
    s.launcher.fail = true;
    s.supervisor.start();
    await tick();
    expect(s.supervisor.phase).toEqual({ kind: "failed", message: "kaboom" });
    s.launcher.fail = false;
    s.wake();
    await tick();
    expect(s.supervisor.phase).toEqual({ kind: "running", pid: 100 });
    await s.supervisor.stop();
  });

  it("restart ends the child and launches a new one without counting a crash", async () => {
    const now = { t: 0 };
    const sleeps: number[] = [];
    const { launcher, supervisor } = make(now, sleeps);
    supervisor.start();
    await tick();
    for (let i = 0; i < 5; i++) {
      await supervisor.restart();
      await tick();
    }
    // Five restarts with maxQuickFailures 3: never "failed", always the base delay.
    expect(launcher.launched).toHaveLength(6);
    expect(launcher.launched.slice(0, 5).every((p) => p.terminated)).toBe(true);
    expect(sleeps).toEqual([1_000, 1_000, 1_000, 1_000, 1_000]);
    expect(supervisor.phase).toEqual({ kind: "running", pid: 105 });
    await supervisor.stop();
    await supervisor.restart(); // no child: nothing happens
    expect(launcher.launched).toHaveLength(6);
  });

  it("relaunches a crashed child with growing delays and gives up after too many quick crashes", async () => {
    const now = { t: 0 };
    const sleeps: number[] = [];
    const { launcher, phases, supervisor } = make(now, sleeps);
    supervisor.start();
    for (let i = 0; i < 4; i++) {
      await tick();
      launcher.launched.at(-1)?.end(1);
      await tick();
    }
    await tick();
    expect(launcher.launched).toHaveLength(4);
    expect(sleeps).toEqual([1_000, 2_000, 4_000]);
    expect(supervisor.phase).toEqual({
      kind: "failed",
      message: "API art arda 3 kez kapandı (son çıkış kodu 1).",
    });
    expect(phases.some((p) => p.kind === "restarting")).toBe(true);
    expect(supervisor.isActive).toBe(false);
  });

  it("a long, stable run resets the crash counter", async () => {
    const now = { t: 0 };
    const sleeps: number[] = [];
    const { launcher, supervisor } = make(now, sleeps);
    supervisor.start();
    await tick();
    launcher.launched[0]?.end(1); // quick crash → 1 s
    await tick();
    await tick();
    now.t = 120_000; // the second run lasts two minutes
    launcher.launched[1]?.end(1);
    await tick();
    await tick();
    expect(sleeps).toEqual([1_000, 1_000]);
    await supervisor.stop();
  });

  it("stop terminates the child and does not relaunch it", async () => {
    const now = { t: 0 };
    const { launcher, supervisor } = make(now, []);
    supervisor.start();
    await tick();
    expect(supervisor.phase).toEqual({ kind: "running", pid: 100 });
    await supervisor.stop();
    expect(launcher.launched[0]?.terminated).toBe(true);
    expect(launcher.launched).toHaveLength(1);
    expect(supervisor.phase).toEqual({ kind: "stopped" });
  });

  it("killNow signals the child's group at once and does not relaunch it", async () => {
    const { launcher, supervisor } = make({ t: 0 }, []);
    supervisor.start();
    await tick();
    supervisor.killNow();
    expect(launcher.launched[0]?.signals).toEqual(["SIGKILL"]);
    await tick();
    expect(launcher.launched).toHaveLength(1);
    expect(supervisor.phase).toEqual({ kind: "stopped" });
    expect(supervisor.isActive).toBe(false);
  });

  it("a launch error fails at once", async () => {
    const { launcher, supervisor } = make({ t: 0 }, []);
    launcher.fail = true;
    supervisor.start();
    await tick();
    expect(supervisor.phase).toEqual({ kind: "failed", message: "kaboom" });
  });
});

describe("waitOneShot", () => {
  it("reports the exit code", async () => {
    const p = new FakeProcess(1);
    const outcome = waitOneShot(p, 1_000);
    p.end(0);
    expect(await outcome).toEqual({ kind: "exited", code: 0 });
  });

  it("times out and terminates a hung child", async () => {
    const p = new FakeProcess(1);
    const outcome = await waitOneShot(p, 10, { graceMs: 5 });
    expect(outcome).toEqual({ kind: "timedOut" });
    expect(p.terminated).toBe(true);
  });

  it("cancels with the host", async () => {
    const p = new FakeProcess(1);
    const abort = new AbortController();
    const outcome = waitOneShot(p, 10_000, { signal: abort.signal });
    abort.abort();
    expect(await outcome).toEqual({ kind: "cancelled" });
    expect(p.terminated).toBe(true);
  });
});
