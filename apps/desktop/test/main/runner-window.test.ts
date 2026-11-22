import type { Job } from "@studio/contract";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CANVAS_RUNNER_IPC } from "../../src/shared/canvas-runner.ts";

interface EmitterLike {
  on(event: string, fn: (...args: unknown[]) => void): unknown;
  emit(event: string, ...args: unknown[]): boolean;
}

interface FakeWebContents extends EmitterLike {
  destroyed: boolean;
  sent: { channel: string; payload: unknown }[];
  isDestroyed(): boolean;
  setWindowOpenHandler(fn: unknown): void;
  send(channel: string, payload: unknown): void;
}

interface FakeWindowInstance extends EmitterLike {
  webContents: FakeWebContents;
  destroyed: boolean;
  isDestroyed(): boolean;
  destroy(): void;
  loadURL(url: string): Promise<void>;
}

const state = vi.hoisted(() => {
  type Listener = (...args: unknown[]) => void;
  class TinyEmitter {
    private readonly map = new Map<string, Set<Listener>>();
    on(event: string, fn: Listener): this {
      let set = this.map.get(event);
      if (!set) {
        set = new Set();
        this.map.set(event, set);
      }
      set.add(fn);
      return this;
    }
    removeListener(event: string, fn: Listener): this {
      this.map.get(event)?.delete(fn);
      return this;
    }
    removeAllListeners(): this {
      this.map.clear();
      return this;
    }
    emit(event: string, ...args: unknown[]): boolean {
      const set = this.map.get(event);
      if (!set || set.size === 0) return false;
      for (const fn of [...set]) fn(...args);
      return true;
    }
  }

  const ipc = new TinyEmitter();
  const windows: FakeWindowInstance[] = [];
  let loadBehavior: (win: FakeWindowInstance, url: string) => Promise<void> = async () => undefined;

  class MockBrowserWindow extends TinyEmitter implements FakeWindowInstance {
    destroyed = false;
    webContents: FakeWebContents;

    constructor(_options: unknown) {
      super();
      const wc = new TinyEmitter() as unknown as FakeWebContents;
      wc.destroyed = false;
      wc.sent = [];
      wc.isDestroyed = () => wc.destroyed;
      wc.setWindowOpenHandler = () => undefined;
      wc.send = (channel: string, payload: unknown) => {
        wc.sent.push({ channel, payload });
      };
      this.webContents = wc;
      windows.push(this as unknown as FakeWindowInstance);
    }

    isDestroyed(): boolean {
      return this.destroyed;
    }

    destroy(): void {
      if (this.destroyed) return;
      this.destroyed = true;
      this.webContents.destroyed = true;
      this.emit("closed");
    }

    loadURL(url: string): Promise<void> {
      return loadBehavior(this as unknown as FakeWindowInstance, url);
    }
  }

  return {
    ipc,
    windows,
    MockBrowserWindow,
    setLoadBehavior: (fn: (win: FakeWindowInstance, url: string) => Promise<void>) => {
      loadBehavior = fn;
    },
  };
});

vi.mock("electron", () => ({
  BrowserWindow: state.MockBrowserWindow,
  ipcMain: {
    on: (channel: string, listener: (...args: unknown[]) => void) =>
      state.ipc.on(channel, listener),
    removeListener: (channel: string, listener: (...args: unknown[]) => void) =>
      state.ipc.removeListener(channel, listener),
  },
}));

import { CanvasRunnerWindow } from "../../src/main/canvas/runner-window.ts";

const sampleJob = (id = "j1"): Job =>
  ({
    id,
    type: "canvas.apply",
    status: "running",
    payload: {},
    brandId: "b1",
    contentId: "p1",
    createdAt: "2026-11-21T00:00:00.000Z",
    updatedAt: "2026-11-21T00:00:00.000Z",
  }) as Job;

describe("CanvasRunnerWindow (F2.10)", () => {
  beforeEach(() => {
    state.windows.length = 0;
    state.ipc.removeAllListeners();
    state.setLoadBehavior(async () => undefined);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("rejects ready immediately and clears the 30s timer when loadURL fails or renderer crashes during open()", async () => {
    vi.useFakeTimers();
    state.setLoadBehavior(async () => {
      throw new Error("ERR_ABORTED");
    });
    const runner = new CanvasRunnerWindow({
      url: () => "app://studio/canvas-runner.html",
      preload: "/preload.cjs",
      readyTimeoutMs: 30_000,
    });
    await expect(runner.warmUp()).rejects.toThrow("load failed: ERR_ABORTED");
    expect(state.windows).toHaveLength(1);
    expect(state.windows[0]?.isDestroyed()).toBe(true);
    // No leaked 30s ready timer left pending.
    expect(vi.getTimerCount()).toBe(0);
    runner.close();

    // Renderer process gone before ready also rejects immediately without waiting 30s.
    state.setLoadBehavior(async (win) => {
      queueMicrotask(() => {
        win.webContents.emit("render-process-gone", {}, { reason: "crashed" });
      });
    });
    const runner2 = new CanvasRunnerWindow({
      url: () => "app://studio/canvas-runner.html",
      preload: "/preload.cjs",
      readyTimeoutMs: 30_000,
    });
    await expect(runner2.warmUp()).rejects.toThrow("crashed");
    expect(vi.getTimerCount()).toBe(0);
    runner2.close();
  });

  it("destroys the wedged hidden window on jobTimeoutMs and opens a fresh window for the next job", async () => {
    vi.useFakeTimers();
    state.setLoadBehavior(async (win) => {
      queueMicrotask(() => {
        state.ipc.emit(CANVAS_RUNNER_IPC.ready, { sender: win.webContents });
      });
    });
    const runner = new CanvasRunnerWindow({
      url: () => "app://studio/canvas-runner.html",
      preload: "/preload.cjs",
      jobTimeoutMs: 2_000,
    });
    const controller = new AbortController();
    const firstRun = runner.run(sampleJob("hung-job"), {
      signal: controller.signal,
      progress: () => undefined,
    });
    // Attach a rejection handler before advancing timers so Node never flags an unhandled rejection.
    const firstError = firstRun.catch((e: unknown) => e);
    await vi.advanceTimersByTimeAsync(2_000);
    const err = await firstError;
    expect(err).toBeInstanceOf(Error);
    expect((err as Error).message).toBe("Tuval işi zamanında bitmedi.");
    // The wedged hidden window was destroyed instead of staying open with corrupted state.
    expect(state.windows).toHaveLength(1);
    expect(state.windows[0]?.isDestroyed()).toBe(true);

    // Next job opens a brand-new window, re-attaches IPC listeners and finishes cleanly.
    const secondPromise = runner.run(sampleJob("clean-job"), {
      signal: new AbortController().signal,
      progress: () => undefined,
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(state.windows).toHaveLength(2);
    const secondWin = state.windows[1];
    expect(secondWin?.isDestroyed()).toBe(false);
    const dispatched = secondWin?.webContents.sent.find((m) => m.channel === CANVAS_RUNNER_IPC.job)
      ?.payload as { id: number };
    expect(dispatched?.id).toBe(2);
    state.ipc.emit(
      CANVAS_RUNNER_IPC.done,
      { sender: secondWin?.webContents },
      { id: dispatched.id, ok: true, output: { version: 7 } },
    );
    await expect(secondPromise).resolves.toEqual({ version: 7 });
    runner.close();
  });
});
