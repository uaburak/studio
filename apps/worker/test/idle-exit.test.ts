import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { Job } from "@studio/contract";
import { afterEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import type { WorkerConfig } from "../src/config.ts";
import { loadConfig } from "../src/config.ts";
import { IdleExit } from "../src/idle-exit.ts";
import { silentLogger } from "../src/log.ts";
import { MemoryOutbox } from "../src/outbox.ts";
import { defineHandler, JobRegistry } from "../src/registry.ts";
import { startWorker } from "../src/worker.ts";
import { fakeSocketFactory } from "./fake-socket.ts";

afterEach(() => {
  vi.useRealTimers();
});

describe("IdleExit (woken-on-demand cloud container)", () => {
  it("fires once after the idle time, counted from start", () => {
    let t = 0;
    const onIdle = vi.fn();
    const idle = new IdleExit({ idleMs: 300_000, busy: () => false, onIdle, now: () => t });
    t = 299_999;
    expect(idle.check()).toBe(false);
    t = 300_000;
    expect(idle.check()).toBe(true);
    expect(onIdle).toHaveBeenCalledWith(300_000);
    t = 900_000;
    expect(idle.check()).toBe(false);
    expect(onIdle).toHaveBeenCalledTimes(1);
  });

  it("never fires while busy, and restarts the clock when work ends", () => {
    let t = 0;
    let busy = true;
    const onIdle = vi.fn();
    const idle = new IdleExit({ idleMs: 60_000, busy: () => busy, onIdle, now: () => t });
    t = 10 * 60_000; // a ten-minute job
    expect(idle.check()).toBe(false);
    busy = false;
    t += 59_000;
    expect(idle.check()).toBe(false);
    t += 1_000;
    expect(idle.check()).toBe(true);
    expect(onIdle).toHaveBeenCalledWith(60_000);
  });

  it("checks on its own timer (a quarter of the idle time, at most 15 s)", () => {
    vi.useFakeTimers();
    const onIdle = vi.fn();
    const idle = new IdleExit({ idleMs: 300_000, busy: () => false, onIdle });
    expect(idle.checkEveryMs).toBe(15_000);
    expect(new IdleExit({ idleMs: 2_000, busy: () => false, onIdle }).checkEveryMs).toBe(1_000);
    idle.start();
    vi.advanceTimersByTime(299_000);
    expect(onIdle).not.toHaveBeenCalled();
    vi.advanceTimersByTime(16_000);
    expect(onIdle).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(600_000);
    expect(onIdle).toHaveBeenCalledTimes(1);
    idle.stop();
  });
});

describe("STUDIO_IDLE_EXIT_S", () => {
  it("is off unless set, and is read in seconds", () => {
    expect(loadConfig({ STUDIO_WORKER_PROFILE: "cloud" }).idleExitMs).toBeUndefined();
    expect(loadConfig({ STUDIO_IDLE_EXIT_S: "0" }).idleExitMs).toBeUndefined();
    expect(
      loadConfig({ STUDIO_WORKER_PROFILE: "cloud", STUDIO_IDLE_EXIT_S: "300" }).idleExitMs,
    ).toBe(300_000);
    expect(() => loadConfig({ STUDIO_IDLE_EXIT_S: "-1" })).toThrow();
  });

  it("the value the cloud host deploys (apps/cloud-worker/wrangler.jsonc) is 5 minutes here", () => {
    const wrangler = readFileSync(
      path.join(path.dirname(fileURLToPath(import.meta.url)), "../../cloud-worker/wrangler.jsonc"),
      "utf8",
    );
    const value = /"STUDIO_IDLE_EXIT_S"\s*:\s*"(\d+)"/.exec(wrangler)?.[1];
    expect(value).toBe("300");
    expect(
      loadConfig({ STUDIO_WORKER_PROFILE: "cloud", STUDIO_IDLE_EXIT_S: value }).idleExitMs,
    ).toBe(5 * 60_000);
  });
});

describe("RunningWorker.busy", () => {
  const config: WorkerConfig = {
    hubUrl: "wss://studio.example.com/api/hub",
    token: "swt_secret",
    workerId: "cloud-idle",
    profile: "cloud",
    preference: 0,
    concurrency: 1,
    lightConcurrency: 0,
    heartbeatIntervalMs: 0,
    shutdownTimeoutMs: 1000,
    stateDir: "/nonexistent",
    backoff: { baseMs: 100, maxMs: 1000, jitter: 0 },
    pingIntervalMs: 5000,
    logLevel: "error",
  };
  const job: Job = {
    id: "job_idle",
    type: "demo.echo",
    status: "running",
    payload: {},
    createdAt: "2026-11-26T10:00:00.000Z",
    updatedAt: "2026-11-26T10:00:00.000Z",
  };

  it("is true while a job runs and while its result waits for the hub's ack", async () => {
    let finish: () => void = () => undefined;
    const registry = new JobRegistry().register(
      "demo.echo",
      defineHandler({
        payload: z.object({}),
        run: () =>
          new Promise<{ ok: true }>((resolve) => {
            finish = () => resolve({ ok: true });
          }),
      }),
    );
    const fake = fakeSocketFactory();
    const worker = startWorker({
      config,
      logger: silentLogger,
      socketFactory: fake.factory,
      outbox: new MemoryOutbox(),
      registry,
    });
    const socket = fake.last();
    socket?.simulateOpen();
    expect(worker.busy).toBe(false);

    socket?.simulateMessage({ type: "job.dispatch", job, attempt: 1 });
    await vi.waitFor(() => expect(worker.busy).toBe(true));

    finish();
    await vi.waitFor(() =>
      expect(socket?.sent.some((m) => m.type === "job.result" && m.jobId === job.id)).toBe(true),
    );
    // Done, but the result is not acknowledged yet: exiting now would lose it.
    expect(worker.busy).toBe(true);
    socket?.simulateMessage({ type: "job.result.ack", jobId: job.id });
    await vi.waitFor(() => expect(worker.busy).toBe(false));
    worker.stop();
  });
});
