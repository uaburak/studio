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

  const readyOnLoad = () =>
    state.setLoadBehavior(async (win) => {
      queueMicrotask(() => {
        state.ipc.emit(CANVAS_RUNNER_IPC.ready, { sender: win.webContents });
      });
    });
  const ctx = () => ({ signal: new AbortController().signal, progress: () => undefined });
  const jobIds = (win: FakeWindowInstance | undefined) =>
    (win?.webContents.sent ?? [])
      .filter((m) => m.channel === CANVAS_RUNNER_IPC.job)
      .map((m) => (m.payload as { id: number }).id);
  const pingIds = (win: FakeWindowInstance | undefined) =>
    (win?.webContents.sent ?? [])
      .filter((m) => m.channel === CANVAS_RUNNER_IPC.ping)
      .map((m) => m.payload as number);
  const pong = (win: FakeWindowInstance | undefined, id: number, sessions: number) =>
    state.ipc.emit(CANVAS_RUNNER_IPC.pong, { sender: win?.webContents }, { id, sessions });
  const done = (win: FakeWindowInstance | undefined, id: number, output: unknown) =>
    state.ipc.emit(CANVAS_RUNNER_IPC.done, { sender: win?.webContents }, { id, ok: true, output });

  it("cancels only the call that took too long: the page and the other designs in it stay", async () => {
    vi.useFakeTimers();
    readyOnLoad();
    const runner = new CanvasRunnerWindow({
      url: () => "app://studio/canvas-runner.html",
      preload: "/preload.cjs",
      jobTimeoutMs: 2_000,
      pingTimeoutMs: 1_000,
    });
    const slow = runner.run(sampleJob("slow"), ctx()).catch((e: unknown) => e);
    await vi.advanceTimersByTimeAsync(1_000);
    const other = runner.run(sampleJob("other-session-call"), ctx());
    await vi.advanceTimersByTimeAsync(1_000);
    const err = await slow;
    expect((err as Error).message).toBe("Tuval işi zamanında bitmedi.");
    const win = state.windows[0];
    // The slow call alone was cancelled; the page is asked whether it still runs.
    expect(win?.webContents.sent.filter((m) => m.channel === CANVAS_RUNNER_IPC.cancel)).toEqual([
      { channel: CANVAS_RUNNER_IPC.cancel, payload: 1 },
    ]);
    const [ping] = pingIds(win);
    expect(ping).toBeDefined();
    pong(win, ping as number, 2);
    await vi.advanceTimersByTimeAsync(500);
    expect(win?.isDestroyed()).toBe(false);
    expect(state.windows).toHaveLength(1);
    // The other call (another design's) still gets its answer from the same page.
    done(win, jobIds(win)[1] as number, { ok: true });
    await expect(other).resolves.toEqual({ ok: true });
    runner.close();
  });

  it("a long job that keeps reporting progress runs on; the limit is on silence", async () => {
    vi.useFakeTimers();
    readyOnLoad();
    const runner = new CanvasRunnerWindow({
      url: () => "app://studio/canvas-runner.html",
      preload: "/preload.cjs",
      jobTimeoutMs: 2_000,
    });
    const seen: (string | undefined)[] = [];
    const long = runner.run(sampleJob("import"), {
      signal: new AbortController().signal,
      progress: (_v, message) => seen.push(message),
    });
    await vi.advanceTimersByTimeAsync(10);
    const win = state.windows[0];
    const id = jobIds(win)[0] as number;
    // Six progress reports 1.5 s apart: 9 s in all, well past the 2 s limit, never 2 s silent.
    for (let i = 1; i <= 6; i++) {
      await vi.advanceTimersByTimeAsync(1_500);
      state.ipc.emit(
        CANVAS_RUNNER_IPC.progress,
        { sender: win?.webContents },
        { id, value: i / 7, message: `post ${i}` },
      );
    }
    done(win, id, { imported: 6 });
    await expect(long).resolves.toEqual({ imported: 6 });
    expect(seen).toEqual(["post 1", "post 2", "post 3", "post 4", "post 5", "post 6"]);
    // A job that then goes quiet is still stopped.
    const quiet = runner.run(sampleJob("quiet"), ctx()).catch((e: unknown) => e);
    await vi.advanceTimersByTimeAsync(2_100);
    expect(((await quiet) as Error).message).toBe("Tuval işi zamanında bitmedi.");
    runner.close();
  });

  it("recreates a page that no longer answers after a timeout and fails the calls waiting on it", async () => {
    vi.useFakeTimers();
    readyOnLoad();
    const runner = new CanvasRunnerWindow({
      url: () => "app://studio/canvas-runner.html",
      preload: "/preload.cjs",
      jobTimeoutMs: 2_000,
      pingTimeoutMs: 1_000,
    });
    const hung = runner.run(sampleJob("hung"), ctx()).catch((e: unknown) => e);
    await vi.advanceTimersByTimeAsync(1_500);
    const waiting = runner.run(sampleJob("waiting"), ctx()).catch((e: unknown) => e);
    await vi.advanceTimersByTimeAsync(500);
    expect(((await hung) as Error).message).toBe("Tuval işi zamanında bitmedi.");
    // No answer to the ping: the page is wedged.
    await vi.advanceTimersByTimeAsync(1_000);
    expect(state.windows[0]?.isDestroyed()).toBe(true);
    expect(((await waiting) as Error).message).toMatch(
      /Tuval çalıştırıcısı kapandı \(sayfa yanıt vermiyor/,
    );

    // The next call opens a fresh page.
    const next = runner.run(sampleJob("clean-job"), ctx());
    await vi.advanceTimersByTimeAsync(0);
    expect(state.windows).toHaveLength(2);
    const fresh = state.windows[1];
    expect(fresh?.isDestroyed()).toBe(false);
    done(fresh, jobIds(fresh)[0] as number, { version: 7 });
    await expect(next).resolves.toEqual({ version: 7 });
    runner.close();
  });

  it("does not close the idle page while it holds a design session", async () => {
    vi.useFakeTimers();
    readyOnLoad();
    const runner = new CanvasRunnerWindow({
      url: () => "app://studio/canvas-runner.html",
      preload: "/preload.cjs",
      idleMs: 10_000,
      pingTimeoutMs: 1_000,
    });
    const open = runner.run(sampleJob("open"), ctx());
    await vi.advanceTimersByTimeAsync(0);
    const win = state.windows[0];
    done(win, jobIds(win)[0] as number, { sessionId: "s1" });
    await open;
    // Idle while the model thinks: the page says a session is open, so it stays.
    await vi.advanceTimersByTimeAsync(10_000);
    pong(win, pingIds(win)[0] as number, 1);
    await vi.advanceTimersByTimeAsync(0);
    expect(win?.isDestroyed()).toBe(false);
    await vi.advanceTimersByTimeAsync(10_000);
    pong(win, pingIds(win)[1] as number, 1);
    await vi.advanceTimersByTimeAsync(0);
    expect(win?.isDestroyed()).toBe(false);
    // The session ended: the next idle check closes the page.
    await vi.advanceTimersByTimeAsync(10_000);
    pong(win, pingIds(win)[2] as number, 0);
    await vi.advanceTimersByTimeAsync(0);
    expect(win?.isDestroyed()).toBe(true);
    runner.close();
  });
});
