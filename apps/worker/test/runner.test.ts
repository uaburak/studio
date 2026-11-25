import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { Job, JobResultMessage, WorkerToHubMessage } from "@studio/contract";
import { DemoEchoPayload } from "@studio/contract";
import { afterEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import type { WorkerConfig } from "../src/config.ts";
import { demoEcho } from "../src/jobs/demo-echo.ts";
import { silentLogger } from "../src/log.ts";
import { FileOutbox, MemoryOutbox } from "../src/outbox.ts";
import {
  defineHandler,
  InvalidPayloadError,
  JobRegistry,
  RetryableError,
  UnknownJobTypeError,
} from "../src/registry.ts";
import { JobRunner } from "../src/runner.ts";
import { startWorker } from "../src/worker.ts";
import { fakeSocketFactory } from "./fake-socket.ts";

const now = "2026-11-16T10:00:00.000Z";
const job = (
  payload: Record<string, unknown>,
  id = "job_1",
  type: Job["type"] = "demo.echo",
): Job => ({
  id,
  type,
  status: "running",
  payload,
  createdAt: now,
  updatedAt: now,
});

function setup(
  opts: {
    registry?: JobRegistry;
    concurrency?: number;
    lightConcurrency?: number;
    heartbeatIntervalMs?: number;
  } = {},
) {
  const sent: WorkerToHubMessage[] = [];
  let connected = true;
  const outbox = new MemoryOutbox();
  const runner = new JobRunner({
    workerId: "mac-test",
    registry: opts.registry ?? new JobRegistry().register("demo.echo", demoEcho),
    outbox,
    concurrency: opts.concurrency ?? 1,
    ...(opts.lightConcurrency !== undefined ? { lightConcurrency: opts.lightConcurrency } : {}),
    heartbeatIntervalMs: opts.heartbeatIntervalMs ?? 0,
    resendAfterMs: 1000,
    send: (m) => {
      if (!connected) return false;
      sent.push(m);
      return true;
    },
  });
  return {
    sent,
    outbox,
    runner,
    setConnected: (value: boolean) => {
      connected = value;
    },
  };
}

/** A handler that runs until cancelled (or released on shutdown). */
function waitingRegistry(onStart?: () => void) {
  return new JobRegistry().register(
    "demo.echo",
    defineHandler({
      payload: DemoEchoPayload,
      run: (_payload, ctx) =>
        new Promise<Record<string, unknown>>((_resolve, reject) => {
          onStart?.();
          ctx.signal.addEventListener("abort", () => reject(ctx.signal.reason));
        }),
    }),
  );
}

/** A heavy (`brand.analyze`) and a light (`demo.echo`) type that run until cancelled. */
function laneRegistry() {
  const handler = defineHandler({
    payload: z.object({}).loose(),
    run: (_payload, ctx) =>
      new Promise<Record<string, unknown>>((_resolve, reject) => {
        ctx.signal.addEventListener("abort", () => reject(ctx.signal.reason));
      }),
  });
  return new JobRegistry().register("demo.echo", handler).register("brand.analyze", handler);
}

afterEach(() => vi.useRealTimers());

describe("JobRegistry", () => {
  it("lists types and validates payloads before running", async () => {
    const registry = new JobRegistry().register("demo.echo", demoEcho);
    expect(registry.types()).toEqual(["demo.echo"]);
    const ctx = {
      jobId: "j",
      job: job({}, "j"),
      attempt: 1,
      workerId: "w",
      signal: new AbortController().signal,
      progress: () => {},
      log: () => {},
    };
    await expect(registry.run({ type: "brand.analyze", payload: {} }, ctx)).rejects.toBeInstanceOf(
      UnknownJobTypeError,
    );
    await expect(
      registry.run({ type: "demo.echo", payload: { nope: 1 } }, ctx),
    ).rejects.toBeInstanceOf(InvalidPayloadError);
    await expect(
      registry.run({ type: "demo.echo", payload: { text: "ab" } }, ctx),
    ).resolves.toEqual({
      text: "ab",
      reversed: "ba",
      workerId: "w",
    });
    expect(() => registry.register("demo.echo", demoEcho)).toThrow(/twice/);
  });
});

describe("JobRunner", () => {
  it("answers ping with pong", () => {
    const { sent, runner } = setup();
    runner.handle({ type: "ping", ts: 123 });
    expect(sent).toEqual([{ type: "pong", ts: 123 }]);
  });

  it("runs demo.echo: ack -> progress -> result, kept until the hub acknowledges", async () => {
    const { sent, runner, outbox } = setup();
    runner.handle({ type: "job.dispatch", job: job({ text: "abc" }), attempt: 2 });
    await runner.idle();
    expect(sent).toEqual([
      { type: "job.ack", jobId: "job_1", attempt: 2 },
      {
        type: "job.progress",
        jobId: "job_1",
        progress: 0.5,
        message: "metin işleniyor",
        attempt: 2,
      },
      {
        type: "job.result",
        jobId: "job_1",
        status: "succeeded",
        output: { text: "abc", reversed: "cba", workerId: "mac-test" },
        attempt: 2,
      },
    ]);
    expect(runner.helloFields().activeJobIds).toEqual(["job_1"]);
    runner.handle({ type: "job.result.ack", jobId: "job_1" });
    await vi.waitFor(() => expect(outbox.size).toBe(0));
    expect(runner.helloFields()).toEqual({ concurrency: 1, activeJobIds: [] });
  });

  it("fails cleanly on an invalid payload or an unknown job type", async () => {
    const { sent, runner } = setup();
    runner.handle({ type: "job.dispatch", job: job({ nope: true }) });
    runner.handle({ type: "job.result.ack", jobId: "job_1" });
    await runner.idle();
    runner.handle({ type: "job.dispatch", job: job({}, "job_2", "content.render") });
    await runner.idle();
    const results = sent.filter((m): m is JobResultMessage => m.type === "job.result");
    expect(results[0]).toMatchObject({ jobId: "job_1", status: "failed" });
    expect(results[0]?.error).toMatch(/invalid payload/);
    expect(results[1]).toEqual({
      type: "job.result",
      jobId: "job_2",
      status: "failed",
      error: "unsupported job type: content.render",
    });
  });

  it("marks RetryableError failures as retryable", async () => {
    const registry = new JobRegistry().register(
      "demo.echo",
      defineHandler({
        payload: DemoEchoPayload,
        run: async () => {
          throw new RetryableError("rate limited");
        },
      }),
    );
    const { sent, runner } = setup({ registry });
    runner.handle({ type: "job.dispatch", job: job({ text: "x" }) });
    await runner.idle();
    expect(sent.at(-1)).toEqual({
      type: "job.result",
      jobId: "job_1",
      status: "failed",
      error: "rate limited",
      retryable: true,
    });
  });

  it("aborts a running handler on job.cancel and reports cancelled", async () => {
    const { sent, runner } = setup();
    runner.handle({
      type: "job.dispatch",
      job: job({ text: "slow", delayMs: 60_000, steps: 2 }),
      attempt: 1,
    });
    runner.handle({ type: "job.cancel", jobId: "job_1", reason: "cancelled by user" });
    await runner.idle();
    expect(sent.at(-1)).toEqual({
      type: "job.result",
      jobId: "job_1",
      status: "cancelled",
      error: "cancelled",
      attempt: 1,
    });
  });

  it("confirms a cancel for a job it does not run", () => {
    const { sent, runner } = setup();
    runner.handle({ type: "job.cancel", jobId: "ghost" });
    expect(sent).toEqual([
      {
        type: "job.result",
        jobId: "ghost",
        status: "cancelled",
        error: "not running on this worker",
      },
    ]);
  });

  it("does not run a duplicate dispatch twice and resends a finished result instead", async () => {
    let starts = 0;
    const { sent, runner } = setup({ registry: waitingRegistry(() => starts++) });
    runner.handle({ type: "job.dispatch", job: job({ text: "x" }), attempt: 1 });
    runner.handle({ type: "job.dispatch", job: job({ text: "x" }), attempt: 1 });
    expect(starts).toBe(1);
    expect(sent).toEqual([
      { type: "job.ack", jobId: "job_1", attempt: 1 },
      { type: "job.ack", jobId: "job_1", attempt: 1, resumed: true },
    ]);
    runner.handle({ type: "job.cancel", jobId: "job_1" });
    await runner.idle();
    sent.length = 0;
    runner.handle({ type: "job.dispatch", job: job({ text: "x" }), attempt: 2 });
    expect(starts).toBe(1);
    expect(sent).toEqual([
      { type: "job.result", jobId: "job_1", status: "cancelled", error: "cancelled", attempt: 1 },
    ]);
  });

  it("adopts the attempt of a re-dispatch of a job it still runs (C-10)", async () => {
    let progress!: (value: number) => void;
    let finish!: () => void;
    const registry = new JobRegistry().register(
      "demo.echo",
      defineHandler({
        payload: DemoEchoPayload,
        run: (_payload, ctx) =>
          new Promise<Record<string, unknown>>((resolve) => {
            progress = (v) => ctx.progress(v);
            finish = () => resolve({ done: true });
          }),
      }),
    );
    const { sent, runner } = setup({ registry });
    runner.handle({ type: "job.dispatch", job: job({ text: "x" }), attempt: 1 });
    // The Mac slept, the hub requeued the job and gave it back as attempt 2.
    runner.handle({ type: "job.dispatch", job: job({ text: "x" }), attempt: 2 });
    progress(0.5);
    finish();
    await runner.idle();
    expect(sent).toEqual([
      { type: "job.ack", jobId: "job_1", attempt: 1 },
      { type: "job.ack", jobId: "job_1", attempt: 2, resumed: true },
      { type: "job.progress", jobId: "job_1", progress: 0.5, attempt: 2 },
      {
        type: "job.result",
        jobId: "job_1",
        status: "succeeded",
        output: { done: true },
        attempt: 2,
      },
    ]);
  });

  it("hands a dispatch back when at capacity", () => {
    const { sent, runner } = setup({ registry: waitingRegistry() });
    runner.handle({ type: "job.dispatch", job: job({ text: "a" }, "a"), attempt: 1 });
    runner.handle({ type: "job.dispatch", job: job({ text: "b" }, "b"), attempt: 1 });
    expect(sent.at(-1)).toEqual({ type: "job.release", jobId: "b", attempt: 1, reason: "busy" });
    runner.handle({ type: "job.cancel", jobId: "a" });
  });

  it("announces its light slots in hello", () => {
    expect(setup({ concurrency: 3, lightConcurrency: 2 }).runner.helloFields()).toEqual({
      concurrency: 3,
      lightConcurrency: 2,
      activeJobIds: [],
    });
    // 0: no lanes, the field is left out (one shared pool, as older workers).
    expect(setup({ concurrency: 3, lightConcurrency: 0 }).runner.helloFields()).toEqual({
      concurrency: 3,
      activeJobIds: [],
    });
  });

  it("runs light jobs while every heavy slot is busy, never a heavy job in a light slot", async () => {
    const { sent, runner } = setup({
      registry: laneRegistry(),
      concurrency: 3,
      lightConcurrency: 2,
    });
    const dispatch = (id: string, type: Job["type"]) =>
      runner.handle({ type: "job.dispatch", job: job({}, id, type), attempt: 1 });
    for (const id of ["h1", "h2", "h3", "h4"]) dispatch(id, "brand.analyze");
    for (const id of ["l1", "l2", "l3"]) dispatch(id, "demo.echo");
    expect(runner.activeJobIds).toEqual(["h1", "h2", "h3", "l1", "l2"]);
    expect(sent.filter((m) => m.type === "job.release")).toEqual([
      { type: "job.release", jobId: "h4", attempt: 1, reason: "busy" },
      { type: "job.release", jobId: "l3", attempt: 1, reason: "busy" },
    ]);
    // A light job finishing frees a light slot only: a heavy job still does not fit.
    runner.handle({ type: "job.cancel", jobId: "l1" });
    await vi.waitFor(() => expect(runner.activeJobIds).not.toContain("l1"));
    dispatch("h5", "brand.analyze");
    expect(sent.at(-1)).toEqual({ type: "job.release", jobId: "h5", attempt: 1, reason: "busy" });
    dispatch("l4", "demo.echo");
    expect(runner.activeJobIds).toContain("l4");
    await runner.shutdown(100);
  });

  it("keeps the last free slot from a chat turn, as the hub counts (C-08)", async () => {
    const registry = laneRegistry();
    registry.register(
      "chat.turn",
      defineHandler({
        payload: z.object({}).loose(),
        run: (_payload, ctx) =>
          new Promise<Record<string, unknown>>((_resolve, reject) => {
            ctx.signal.addEventListener("abort", () => reject(ctx.signal.reason));
          }),
      }),
    );
    const { sent, runner } = setup({ registry, concurrency: 3, lightConcurrency: 2 });
    const dispatch = (id: string, type: Job["type"]) =>
      runner.handle({ type: "job.dispatch", job: job({}, id, type), attempt: 1 });
    for (const id of ["h1", "h2", "h3"]) dispatch(id, "brand.analyze");
    dispatch("c1", "chat.turn");
    dispatch("c2", "chat.turn");
    expect(runner.activeJobIds).toEqual(["h1", "h2", "h3", "c1"]);
    expect(sent.at(-1)).toEqual({ type: "job.release", jobId: "c2", attempt: 1, reason: "busy" });
    dispatch("publish", "demo.echo");
    expect(runner.activeJobIds).toContain("publish");
    await runner.shutdown(100);
  });

  it("lets light jobs use an idle heavy slot", async () => {
    const { sent, runner } = setup({
      registry: laneRegistry(),
      concurrency: 1,
      lightConcurrency: 1,
    });
    runner.handle({ type: "job.dispatch", job: job({}, "l1"), attempt: 1 });
    runner.handle({ type: "job.dispatch", job: job({}, "l2"), attempt: 1 });
    runner.handle({ type: "job.dispatch", job: job({}, "h1", "brand.analyze"), attempt: 1 });
    expect(runner.activeJobIds).toEqual(["l1", "l2"]);
    expect(sent.at(-1)).toEqual({ type: "job.release", jobId: "h1", attempt: 1, reason: "busy" });
    await runner.shutdown(100);
  });

  describe("maximum run time (C-16)", () => {
    function timed(opts: { paused?: () => boolean; now?: () => number } = {}) {
      const sent: WorkerToHubMessage[] = [];
      const runner = new JobRunner({
        workerId: "mac-test",
        registry: waitingRegistry(),
        outbox: new MemoryOutbox(),
        concurrency: 1,
        heartbeatIntervalMs: 15_000,
        maxRuntime: { defaultMs: 60_000 },
        ...opts,
        send: (m) => {
          sent.push(m);
          return true;
        },
      });
      const results = () => sent.filter((m) => m.type === "job.result");
      return { runner, results };
    }

    it("uses generous defaults above every per-call limit, overridable per type", () => {
      const base = { workerId: "w", registry: new JobRegistry(), outbox: new MemoryOutbox() };
      const send = () => true;
      const plain = new JobRunner({ ...base, send, concurrency: 1, heartbeatIntervalMs: 0 });
      expect(plain.maxRuntimeMs("chat.turn")).toBe(2 * 60 * 60_000);
      expect(plain.maxRuntimeMs("content.generate")).toBe(2 * 60 * 60_000);
      expect(plain.maxRuntimeMs("instagram.import_history")).toBe(6 * 60 * 60_000);
      const tuned = new JobRunner({
        ...base,
        send,
        concurrency: 1,
        heartbeatIntervalMs: 0,
        maxRuntime: { defaultMs: 30 * 60_000, byType: { "chat.turn": 0 } },
      });
      expect(tuned.maxRuntimeMs("content.generate")).toBe(30 * 60_000);
      expect(tuned.maxRuntimeMs("chat.turn")).toBe(0); // no limit
      expect(tuned.maxRuntimeMs("instagram.import_history")).toBe(6 * 60 * 60_000);
      const off = new JobRunner({
        ...base,
        send,
        concurrency: 1,
        heartbeatIntervalMs: 0,
        maxRuntime: { defaultMs: 0 },
      });
      expect(off.maxRuntimeMs("instagram.import_history")).toBe(0);
    });

    it("stops a job past its maximum and reports a retryable failure", async () => {
      vi.useFakeTimers();
      const t = timed();
      t.runner.start();
      t.runner.handle({ type: "job.dispatch", job: job({ text: "x" }), attempt: 1 });
      await vi.advanceTimersByTimeAsync(45_000);
      expect(t.results()).toEqual([]);
      await vi.advanceTimersByTimeAsync(15_000);
      await t.runner.idle();
      expect(t.results()).toEqual([
        {
          type: "job.result",
          jobId: "job_1",
          status: "failed",
          error: "job ran longer than its maximum run time (1 min); stopped",
          retryable: true,
          attempt: 1,
        },
      ]);
      t.runner.stop();
    });

    it("does not count time parked at a Claude usage limit, nor the Mac's sleep", async () => {
      vi.useFakeTimers();
      let parked = true;
      let clock = Date.now();
      const t = timed({ paused: () => parked, now: () => clock });
      t.runner.start();
      t.runner.handle({ type: "job.dispatch", job: job({ text: "x" }), attempt: 1 });
      for (let i = 0; i < 20; i++) {
        clock += 15_000;
        await vi.advanceTimersByTimeAsync(15_000); // five minutes parked
      }
      expect(t.results()).toEqual([]);
      parked = false;
      clock += 15_000;
      await vi.advanceTimersByTimeAsync(15_000); // 15 s counted
      // The Mac sleeps an hour: only two heartbeats (30 s) of it count.
      clock += 60 * 60_000;
      await vi.advanceTimersByTimeAsync(15_000);
      expect(t.results()).toEqual([]);
      clock += 15_000;
      await vi.advanceTimersByTimeAsync(15_000); // 60 s in all
      await t.runner.idle();
      expect(t.results()).toMatchObject([{ status: "failed", retryable: true }]);
      t.runner.stop();
    });
  });

  it("graceful shutdown drains, aborts and releases running jobs", async () => {
    const { sent, runner, outbox } = setup({ registry: waitingRegistry(), concurrency: 2 });
    runner.handle({ type: "job.dispatch", job: job({ text: "a" }, "a"), attempt: 1 });
    runner.handle({ type: "job.dispatch", job: job({ text: "b" }, "b"), attempt: 3 });
    await runner.shutdown(1000);
    expect(sent.slice(2)).toEqual([
      { type: "worker.drain" },
      { type: "job.release", jobId: "a", attempt: 1, reason: "shutdown" },
      { type: "job.release", jobId: "b", attempt: 3, reason: "shutdown" },
    ]);
    expect(outbox.size).toBe(0);
    expect(runner.activeJobIds).toEqual([]);
    // After draining, new dispatches are refused.
    runner.handle({ type: "job.dispatch", job: job({ text: "c" }, "c"), attempt: 1 });
    expect(sent.at(-1)).toEqual({
      type: "job.release",
      jobId: "c",
      attempt: 1,
      reason: "shutdown",
    });
  });

  it("heartbeats running jobs and resends unacknowledged results", async () => {
    vi.useFakeTimers();
    const registry = new JobRegistry().register(
      "demo.echo",
      defineHandler({
        payload: DemoEchoPayload,
        run: async (_p, ctx) => {
          ctx.log("working");
          await new Promise((r) => setTimeout(r, 25_000));
          return {};
        },
      }),
    );
    const { sent, runner } = setup({ registry, heartbeatIntervalMs: 10_000 });
    runner.start();
    runner.handle({ type: "job.dispatch", job: job({ text: "x" }), attempt: 1 });
    await vi.advanceTimersByTimeAsync(10_000);
    expect(sent.at(-1)).toEqual({ type: "job.heartbeat", jobIds: ["job_1"] });
    await vi.advanceTimersByTimeAsync(15_000); // handler done at 25 s, result sent
    expect(sent.at(-1)).toMatchObject({ type: "job.result", status: "succeeded" });
    const count = () => sent.filter((m) => m.type === "job.result").length;
    expect(count()).toBe(1);
    await vi.advanceTimersByTimeAsync(10_000); // no ack yet -> resent on the next tick
    expect(count()).toBe(2);
    runner.handle({ type: "job.result.ack", jobId: "job_1" });
    await vi.advanceTimersByTimeAsync(20_000);
    expect(count()).toBe(2);
    runner.stop();
  });
});

describe("resend after reconnect", () => {
  const config: WorkerConfig = {
    hubUrl: "ws://hub.test/api/hub",
    token: "t",
    workerId: "mac-test",
    concurrency: 1,
    lightConcurrency: 0,
    heartbeatIntervalMs: 0,
    shutdownTimeoutMs: 1000,
    stateDir: "/nonexistent",
    backoff: { baseMs: 10, maxMs: 10, jitter: 0 },
    pingIntervalMs: 0,
    logLevel: "error",
  };

  it("keeps a result produced while offline and delivers it after hello", async () => {
    let finish: (() => void) | undefined;
    const registry = new JobRegistry().register(
      "demo.echo",
      defineHandler({
        payload: DemoEchoPayload,
        run: () =>
          new Promise<Record<string, unknown>>((resolve) => {
            finish = () => resolve({ done: true });
          }),
      }),
    );
    const fake = fakeSocketFactory();
    const worker = startWorker({
      config,
      logger: silentLogger,
      socketFactory: fake.factory,
      registry,
      outbox: new MemoryOutbox(),
    });
    const first = fake.last();
    first?.simulateOpen();
    first?.simulateMessage({ type: "job.dispatch", job: job({ text: "x" }), attempt: 1 });
    first?.simulateClose();

    finish?.(); // completes while disconnected
    await worker.runner.idle();

    await vi.waitFor(() => expect(fake.sockets).toHaveLength(2));
    const second = fake.last();
    second?.simulateOpen();
    expect(second?.sent[0]).toMatchObject({ type: "hello", activeJobIds: ["job_1"] });
    expect(second?.sent[1]).toEqual({
      type: "job.result",
      jobId: "job_1",
      status: "succeeded",
      output: { done: true },
      attempt: 1,
    });
    second?.simulateMessage({ type: "job.result.ack", jobId: "job_1" });
    await vi.waitFor(() => expect(worker.runner.helloFields().activeJobIds).toEqual([]));
    worker.stop();
  });

  it("advertises its lanes in hello and runs a light job while the heavy slot is busy", async () => {
    const fake = fakeSocketFactory();
    const worker = startWorker({
      config: { ...config, concurrency: 1, lightConcurrency: 2 },
      logger: silentLogger,
      socketFactory: fake.factory,
      registry: laneRegistry(),
      outbox: new MemoryOutbox(),
    });
    const socket = fake.last();
    socket?.simulateOpen();
    expect(socket?.sent[0]).toMatchObject({ type: "hello", concurrency: 1, lightConcurrency: 2 });
    socket?.simulateMessage({
      type: "job.dispatch",
      job: job({}, "heavy", "brand.analyze"),
      attempt: 1,
    });
    socket?.simulateMessage({ type: "job.dispatch", job: job({}, "light"), attempt: 1 });
    expect(worker.runner.activeJobIds).toEqual(["heavy", "light"]);
    expect(socket?.sent.filter((m) => m.type === "job.ack")).toEqual([
      { type: "job.ack", jobId: "heavy", attempt: 1 },
      { type: "job.ack", jobId: "light", attempt: 1 },
    ]);
    await worker.runner.shutdown(100);
    worker.stop();
  });

  it("FileOutbox keeps results across restarts", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "studio-outbox-"));
    try {
      const file = path.join(dir, "state", "outbox.json");
      const a = new FileOutbox(file);
      await a.put({ type: "job.result", jobId: "j1", status: "succeeded", output: { x: 1 } });
      await a.put({ type: "job.result", jobId: "j2", status: "failed", error: "boom" });
      await a.delete("j2");
      const b = new FileOutbox(file);
      expect(b.list()).toEqual([
        { type: "job.result", jobId: "j1", status: "succeeded", output: { x: 1 } },
      ]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  /** Logger that keeps warn/debug lines for assertions. */
  const recordingLogger = () => {
    const warns: string[] = [];
    const debugs: string[] = [];
    return {
      warns,
      debugs,
      logger: {
        ...silentLogger,
        warn: (m: string) => warns.push(m),
        debug: (m: string) => debugs.push(m),
      },
    };
  };

  it("FileOutbox: a failed write does not block later ones (latest snapshot wins)", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "studio-outbox-"));
    try {
      const file = path.join(dir, "outbox.json");
      const { warns, logger } = recordingLogger();
      const outbox = new FileOutbox(file, { logger, writeAttempts: 2, retryDelayMs: 1 });
      // A directory where the temp file goes: every write fails.
      mkdirSync(`${file}.tmp`);
      await outbox.put({ type: "job.result", jobId: "j1", status: "succeeded", output: { x: 1 } });
      expect(warns.some((w) => w.includes("could not write the outbox file"))).toBe(true);
      expect(existsSync(file)).toBe(false);
      expect(outbox.size).toBe(1); // still in memory

      rmSync(`${file}.tmp`, { recursive: true });
      await outbox.put({ type: "job.result", jobId: "j2", status: "failed", error: "boom" });
      const saved = JSON.parse(readFileSync(file, "utf8")) as { results: { jobId: string }[] };
      expect(saved.results.map((r) => r.jobId)).toEqual(["j1", "j2"]);
      expect(new FileOutbox(file).size).toBe(2);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("FileOutbox: a write that fails once is retried", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "studio-outbox-"));
    try {
      const file = path.join(dir, "outbox.json");
      const { warns, debugs, logger } = recordingLogger();
      const outbox = new FileOutbox(file, { logger, writeAttempts: 3, retryDelayMs: 50 });
      mkdirSync(`${file}.tmp`);
      const put = outbox.put({ type: "job.result", jobId: "j1", status: "succeeded" });
      await vi.waitFor(() => expect(debugs.length).toBeGreaterThan(0)); // 1st try failed
      rmSync(`${file}.tmp`, { recursive: true });
      await put;
      expect(warns).toEqual([]);
      expect(new FileOutbox(file).list().map((r) => r.jobId)).toEqual(["j1"]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("FileOutbox: a corrupt file is moved aside and the worker still starts", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "studio-outbox-"));
    try {
      const file = path.join(dir, "outbox.json");
      writeFileSync(file, "{not json");
      const { warns, logger } = recordingLogger();
      const outbox = new FileOutbox(file, { logger });
      expect(outbox.size).toBe(0);
      const aside = readdirSync(dir).filter((f) => f.startsWith("outbox.json.corrupt-"));
      expect(aside).toHaveLength(1);
      expect(readFileSync(path.join(dir, aside[0] ?? ""), "utf8")).toBe("{not json");
      expect(warns.some((w) => w.includes("is corrupt"))).toBe(true);
      await outbox.put({ type: "job.result", jobId: "j1", status: "succeeded" });
      expect(new FileOutbox(file).list().map((r) => r.jobId)).toEqual(["j1"]);

      // startWorker builds its FileOutbox from the state dir: a corrupt file does not stop it.
      const stateDir = path.join(dir, "state");
      mkdirSync(stateDir);
      writeFileSync(path.join(stateDir, "outbox.json"), JSON.stringify({ version: 7 }));
      const fake = fakeSocketFactory();
      const worker = startWorker({
        config: {
          hubUrl: "ws://hub.test/api/hub",
          token: "t",
          workerId: "mac-test",
          concurrency: 1,
          lightConcurrency: 0,
          heartbeatIntervalMs: 0,
          shutdownTimeoutMs: 1000,
          stateDir,
          backoff: { baseMs: 10, maxMs: 10, jitter: 0 },
          pingIntervalMs: 0,
          logLevel: "error",
        },
        logger,
        socketFactory: fake.factory,
        registry: new JobRegistry().register("demo.echo", demoEcho),
      });
      fake.last()?.simulateOpen();
      expect(fake.last()?.sent[0]).toMatchObject({ type: "hello", activeJobIds: [] });
      expect(readdirSync(stateDir).some((f) => f.startsWith("outbox.json.corrupt-"))).toBe(true);
      worker.stop();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("FileOutbox: unreadable entries are dropped, readable ones kept", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "studio-outbox-"));
    try {
      const file = path.join(dir, "outbox.json");
      writeFileSync(
        file,
        JSON.stringify({
          version: 1,
          results: [{ type: "job.result", jobId: "ok", status: "succeeded" }, { nope: true }],
        }),
      );
      const { warns, logger } = recordingLogger();
      const outbox = new FileOutbox(file, { logger });
      expect(outbox.list().map((r) => r.jobId)).toEqual(["ok"]);
      expect(warns.some((w) => w.includes("1 unreadable result(s) dropped"))).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
