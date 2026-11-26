import { describe, expect, it } from "vitest";
import {
  CloudWorkerHostCore,
  type ContainerPort,
  containerEnv,
  DEFAULT_IDLE_EXIT_S,
  type HostSettings,
  hostSettings,
  MAX_INACTIVITY_MS,
  type StoragePort,
} from "../src/host.ts";

class FakeContainer implements ContainerPort {
  running = false;
  starts: Record<string, string>[] = [];
  timeouts: number[] = [];
  start(options: { env: Record<string, string>; enableInternet: boolean }): void {
    if (this.running) throw new Error("already running");
    if (!options.enableInternet) throw new Error("the worker needs the Internet");
    this.running = true;
    this.starts.push(options.env);
  }
  async setInactivityTimeout(durationMs: number): Promise<void> {
    this.timeouts.push(durationMs);
  }
}

class FakeStorage implements StoragePort {
  readonly map = new Map<string, unknown>();
  alarm: number | null = null;
  async get<T>(key: string): Promise<T | undefined> {
    return structuredClone(this.map.get(key)) as T | undefined;
  }
  async put<T>(key: string, value: T): Promise<void> {
    this.map.set(key, structuredClone(value));
  }
  async delete(key: string): Promise<boolean> {
    return this.map.delete(key);
  }
  async setAlarm(scheduledTime: number): Promise<void> {
    this.alarm = scheduledTime;
  }
}

const settings: HostSettings = {
  env: { STUDIO_API_URL: "https://api.test", STUDIO_WORKER_TOKEN: "swt_test" },
  maxSessionMs: 3 * 60 * 60_000,
  maxStartsPerHour: 3,
  maxStartsPerDay: 5,
  recheckMs: 15_000,
  maxRechecks: 4,
};

function setup(overrides: Partial<HostSettings> = {}) {
  let t = 1_000_000;
  const container = new FakeContainer();
  const storage = new FakeStorage();
  const core = new CloudWorkerHostCore(container, storage, { ...settings, ...overrides }, () => t);
  return {
    container,
    storage,
    core,
    advance: (ms: number) => {
      t += ms;
    },
    now: () => t,
  };
}

describe("wake", () => {
  it("starts a stopped container with the worker's environment and the session backstop", async () => {
    const { core, container } = setup();
    expect(await core.wake("job")).toEqual({ action: "started", startsLastHour: 1 });
    expect(container.starts).toEqual([settings.env]);
    expect(container.timeouts).toEqual([settings.maxSessionMs]);
  });

  it("keeps a running container alive and re-checks in case it was exiting", async () => {
    const { core, container, storage, advance, now } = setup();
    await core.wake("job");
    advance(5_000);
    expect(await core.wake("worker-gone")).toEqual({ action: "running", recheck: true });
    expect(container.starts).toHaveLength(1);
    expect(container.timeouts).toHaveLength(2); // renewed
    expect(storage.alarm).toBe(now() + 15_000);

    // The old worker exited meanwhile: the re-check starts a new container.
    container.running = false;
    advance(15_000);
    expect(await core.alarm()).toEqual({ action: "started", startsLastHour: 2 });
    expect(container.starts).toHaveLength(2);
    // Nothing pending any more: a later alarm does nothing.
    expect(await core.alarm()).toBeNull();
  });

  it("stops re-checking a container that stays up (its worker takes the job)", async () => {
    const { core, container, advance } = setup();
    await core.wake("job");
    await core.wake("job");
    const outcomes = [];
    for (let i = 0; i < 4; i++) {
      advance(15_000);
      outcomes.push(await core.alarm());
    }
    expect(outcomes.at(-1)).toEqual({ action: "running", recheck: false });
    expect(outcomes.slice(0, 3).every((o) => o?.action === "running" && o.recheck)).toBe(true);
    advance(15_000);
    expect(await core.alarm()).toBeNull();
    expect(container.starts).toHaveLength(1);
  });

  it("refuses to start without the API address or the worker token", async () => {
    const { core, container } = setup({ env: { STUDIO_API_URL: "https://api.test" } });
    expect(await core.wake("job")).toEqual({
      action: "misconfigured",
      missing: ["STUDIO_WORKER_TOKEN"],
    });
    expect(container.starts).toEqual([]);
  });
});

describe("start limits (crash loops cannot run up a bill)", () => {
  it("waits for the hour to pass after too many starts, then starts by itself", async () => {
    const { core, container, storage, advance, now } = setup();
    for (let i = 0; i < 3; i++) {
      await core.wake("job");
      container.running = false; // the worker crashed / exited
      advance(60_000);
    }
    const outcome = await core.wake("worker-gone");
    expect(outcome).toMatchObject({ action: "throttled", limit: "hour", willRetry: true });
    expect(container.starts).toHaveLength(3);
    // Retry when the first start of the hour is an hour old.
    expect(storage.alarm).toBe(1_000_000 + 60 * 60_000);
    advance((storage.alarm ?? 0) - now());
    expect(await core.alarm()).toEqual({ action: "started", startsLastHour: 3 });
  });

  it("refuses for the rest of the day after the daily cap, without planning a retry", async () => {
    const { core, container, storage, advance } = setup();
    for (let i = 0; i < 5; i++) {
      await core.wake("job");
      container.running = false;
      advance(61 * 60_000); // spread out: never the hourly limit
    }
    storage.alarm = null;
    expect(await core.wake("job")).toMatchObject({
      action: "throttled",
      limit: "day",
      willRetry: false,
    });
    expect(storage.alarm).toBeNull();
    expect(container.starts).toHaveLength(5);
    expect((await core.status()).startsLastDay).toBe(5);
  });
});

describe("settings from the Worker's vars", () => {
  it("passes only what is set, with the cloud profile and a default idle exit", () => {
    expect(
      containerEnv({
        STUDIO_API_URL: "https://studio-api.example.com",
        STUDIO_WORKER_TOKEN: "swt_x",
        GEMINI_API_KEY: "  ",
      }),
    ).toEqual({
      STUDIO_WORKER_PROFILE: "cloud",
      STUDIO_WORKER_ID: "cloud-1",
      STUDIO_IDLE_EXIT_S: String(DEFAULT_IDLE_EXIT_S),
      STUDIO_API_URL: "https://studio-api.example.com",
      STUDIO_WORKER_TOKEN: "swt_x",
    });
    expect(containerEnv({ STUDIO_IDLE_EXIT_S: "600", STUDIO_WORKER_ID: "c2" })).toMatchObject({
      STUDIO_IDLE_EXIT_S: "600",
      STUDIO_WORKER_ID: "c2",
    });
    expect(containerEnv({ STUDIO_IDLE_EXIT_S: "abc" }).STUDIO_IDLE_EXIT_S).toBe("300");
  });

  it("caps the session at Cloudflare's 6 h and defaults the start limits", () => {
    expect(hostSettings({})).toMatchObject({
      maxSessionMs: 180 * 60_000,
      maxStartsPerHour: 6,
      maxStartsPerDay: 48,
    });
    expect(hostSettings({ MAX_SESSION_MIN: "100000" }).maxSessionMs).toBe(MAX_INACTIVITY_MS);
  });
});
