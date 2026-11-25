// The hidden canvas runner page (shared/canvas-runner.ts): a window that is never shown, opened
// when the first canvas job comes and closed after a while without one. It loads the app's own
// `canvas-runner.html` with the app's preload (Studio's font list, the runner's channels) and the
// app's session (its API requests carry the owner secret like the app's pages). Only that window
// may answer a job; a page that crashes fails its job and the next job opens a new one.
//
// The page also holds the Wecra engine's design sessions (`canvas.session`, in the page's memory):
// - a call that takes too long is cancelled alone — the page stays, and with it every other
//   design open in it. Only a page that no longer answers a ping (wedged) is recreated, which
//   fails the calls waiting on it (their sessions are gone: the worker sees it and starts over);
// - the page is not closed as idle while it holds a session (the model may think for minutes
//   between two calls): it asks the page first.

import type { Job } from "@studio/contract";
import { BrowserWindow, type IpcMainEvent, ipcMain } from "electron";
import {
  CANVAS_RUNNER_ARG,
  CANVAS_RUNNER_IPC,
  type CanvasRunnerPong,
  type CanvasRunnerProgress,
  type CanvasRunnerResult,
} from "../../shared/canvas-runner.ts";
import type { CanvasJobContext, CanvasJobRunner } from "./executor.ts";

interface Pending {
  resolve(output: Record<string, unknown>): void;
  reject(error: Error): void;
  progress(value: number, message?: string): void;
}

export interface RunnerWindowOptions {
  /** The page's URL (the app's origin, or the dev server's). */
  url: () => string;
  preload: string;
  /** How long the page may take to come up. */
  readyTimeoutMs?: number;
  /** How long one job may take (then it alone is cancelled). */
  jobTimeoutMs?: number;
  /** The page closes after this long without a job and without an open design session. */
  idleMs?: number;
  /** How long the page may take to answer a ping (else it is wedged and recreated). */
  pingTimeoutMs?: number;
  log?: (message: string) => void;
}

export class CanvasRunnerWindow implements CanvasJobRunner {
  private window: BrowserWindow | null = null;
  private ready: Promise<void> | null = null;
  private markReady: (() => void) | null = null;
  private abortReady: ((why: string) => void) | null = null;
  /** Ends the current page (its calls fail with `why`). */
  private drop: ((why: string) => void) | null = null;
  private seq = 0;
  private readonly pending = new Map<number, Pending>();
  /** `run()` calls under way (also while the page opens). */
  private running = 0;
  private pingSeq = 0;
  private readonly pings = new Map<number, (reply: CanvasRunnerPong) => void>();
  /** A health check after a timeout is under way. */
  private checking: Promise<void> | null = null;
  private idleTimer: ReturnType<typeof setTimeout> | undefined;
  private readonly off: (() => void)[] = [];

  constructor(private readonly o: RunnerWindowOptions) {
    this.ensureListeners();
  }

  private ensureListeners(): void {
    if (this.off.length > 0) return;
    const own = (event: IpcMainEvent) =>
      !!this.window && !this.window.isDestroyed() && event.sender === this.window.webContents;
    const onReady = (event: IpcMainEvent) => {
      if (own(event)) this.markReady?.();
    };
    const onProgress = (event: IpcMainEvent, update: CanvasRunnerProgress) => {
      if (!own(event) || typeof update?.id !== "number") return;
      this.pending.get(update.id)?.progress(Number(update.value) || 0, update.message);
    };
    const onDone = (event: IpcMainEvent, result: CanvasRunnerResult) => {
      if (!own(event) || typeof result?.id !== "number") return;
      const p = this.pending.get(result.id);
      if (!p) return;
      this.pending.delete(result.id);
      if (result.ok) p.resolve(result.output ?? {});
      else p.reject(new Error(String(result.error || "Tuval işi başarısız oldu.")));
    };
    const onPong = (event: IpcMainEvent, reply: CanvasRunnerPong) => {
      if (!own(event) || typeof reply?.id !== "number") return;
      this.pings.get(reply.id)?.(reply);
    };
    ipcMain.on(CANVAS_RUNNER_IPC.ready, onReady);
    ipcMain.on(CANVAS_RUNNER_IPC.progress, onProgress);
    ipcMain.on(CANVAS_RUNNER_IPC.done, onDone);
    ipcMain.on(CANVAS_RUNNER_IPC.pong, onPong);
    this.off.push(
      () => ipcMain.removeListener(CANVAS_RUNNER_IPC.ready, onReady),
      () => ipcMain.removeListener(CANVAS_RUNNER_IPC.progress, onProgress),
      () => ipcMain.removeListener(CANVAS_RUNNER_IPC.done, onDone),
      () => ipcMain.removeListener(CANVAS_RUNNER_IPC.pong, onPong),
    );
  }

  private log(message: string): void {
    this.o.log?.(`canvas runner page: ${message}`);
  }

  private open(): Promise<void> {
    if (this.window && !this.window.isDestroyed() && this.ready) return this.ready;
    this.ensureListeners();
    const window = new BrowserWindow({
      show: false,
      width: 1080,
      height: 1350,
      paintWhenInitiallyHidden: true,
      webPreferences: {
        preload: this.o.preload,
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
        spellcheck: false,
        // Never shown: timers and frames must not be throttled while a job runs.
        backgroundThrottling: false,
        additionalArguments: [CANVAS_RUNNER_ARG],
      },
    });
    this.window = window;
    window.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
    window.webContents.on("will-navigate", (event) => event.preventDefault());
    let readyTimer: ReturnType<typeof setTimeout> | undefined;
    let rejectReady: ((error: Error) => void) | null = null;
    let markReady: (() => void) | null = null;
    const clearReady = () => {
      clearTimeout(readyTimer);
      readyTimer = undefined;
      if (this.markReady === markReady) this.markReady = null;
      if (this.abortReady === gone) this.abortReady = null;
      rejectReady = null;
    };
    const gone = (why: string, readyError?: Error) => {
      if (this.window !== window) return;
      this.log(why);
      this.window = null;
      this.ready = null;
      if (this.drop === gone) this.drop = null;
      const reject = rejectReady;
      clearReady();
      reject?.(readyError ?? new Error(`Tuval çalıştırıcısı kapandı (${why}).`));
      this.fail(new Error(`Tuval çalıştırıcısı kapandı (${why}).`));
      if (!window.isDestroyed()) window.destroy();
    };
    this.abortReady = gone;
    this.drop = gone;
    window.webContents.on("render-process-gone", (_e, details) => gone(details.reason));
    window.on("closed", () => gone("closed"));
    this.ready = new Promise<void>((resolve, reject) => {
      rejectReady = reject;
      readyTimer = setTimeout(() => {
        gone("not ready", new Error("Tuval çalıştırıcısı açılamadı (zaman aşımı)."));
      }, this.o.readyTimeoutMs ?? 30_000);
      markReady = () => {
        clearReady();
        resolve();
      };
      this.markReady = markReady;
    });
    window.loadURL(this.o.url()).catch((e: unknown) => {
      gone(`load failed: ${e instanceof Error ? e.message : String(e)}`);
    });
    return this.ready;
  }

  private fail(error: Error): void {
    for (const p of this.pending.values()) p.reject(error);
    this.pending.clear();
  }

  /** The page's answer (the sessions it holds), or null when it does not answer in time. */
  private ping(window: BrowserWindow): Promise<CanvasRunnerPong | null> {
    if (window.isDestroyed()) return Promise.resolve(null);
    const id = ++this.pingSeq;
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.pings.delete(id);
        resolve(null);
      }, this.o.pingTimeoutMs ?? 30_000);
      this.pings.set(id, (reply) => {
        clearTimeout(timer);
        this.pings.delete(id);
        resolve({ id, sessions: Math.max(0, Number(reply.sessions) || 0) });
      });
      window.webContents.send(CANVAS_RUNNER_IPC.ping, id);
    });
  }

  /** After a call timed out: a page that no longer answers is recreated (its sessions are lost). */
  private checkHealth(window: BrowserWindow): void {
    if (this.checking) return;
    this.checking = (async () => {
      const reply = await this.ping(window);
      if (reply || this.window !== window) return;
      this.drop?.("sayfa yanıt vermiyor; yeniden açılacak, açık tasarım oturumları bitti");
    })().finally(() => {
      this.checking = null;
      this.scheduleIdle();
    });
  }

  private scheduleIdle(): void {
    clearTimeout(this.idleTimer);
    if (this.running || !this.window) return;
    this.idleTimer = setTimeout(() => void this.closeIfIdle(), this.o.idleMs ?? 10 * 60_000);
  }

  /** Closes the page when nothing runs and it holds no design session (it asks the page). */
  private async closeIfIdle(): Promise<void> {
    const window = this.window;
    if (!window || window.isDestroyed() || this.running) return;
    const reply = await this.ping(window);
    if (this.window !== window || this.running) return;
    if (reply && reply.sessions > 0) {
      // A design is open (its model is thinking): the page stays.
      this.scheduleIdle();
      return;
    }
    this.log(reply ? "idle: closed" : "idle and not answering: closed");
    this.window = null;
    this.ready = null;
    this.drop = null;
    if (!window.isDestroyed()) window.destroy();
  }

  /** Opens the (hidden) page and waits until it is ready (the self-test's check). */
  async warmUp(): Promise<void> {
    clearTimeout(this.idleTimer);
    this.running++;
    try {
      await this.open();
    } finally {
      this.running--;
      this.scheduleIdle();
    }
  }

  async run(job: Job, ctx: CanvasJobContext): Promise<Record<string, unknown>> {
    clearTimeout(this.idleTimer);
    this.running++;
    try {
      await this.open();
      const window = this.window;
      if (!window || window.isDestroyed()) throw new Error("Tuval çalıştırıcısı açık değil.");
      return await this.dispatch(window, job, ctx);
    } finally {
      this.running--;
      this.scheduleIdle();
    }
  }

  private dispatch(
    window: BrowserWindow,
    job: Job,
    ctx: CanvasJobContext,
  ): Promise<Record<string, unknown>> {
    const id = ++this.seq;
    return new Promise<Record<string, unknown>>((resolve, reject) => {
      // The limit is on silence, not on the whole job: a long job that keeps reporting progress
      // (a brand's Wecra file imported post by post, `canvas.import`) runs on; one that goes quiet
      // for this long is stopped.
      let timer: ReturnType<typeof setTimeout> | undefined;
      const arm = () => {
        clearTimeout(timer);
        timer = setTimeout(
          () => {
            if (!this.pending.has(id)) return;
            this.pending.delete(id);
            // This call alone stops: the page and the other designs in it stay.
            if (!window.isDestroyed()) window.webContents.send(CANVAS_RUNNER_IPC.cancel, id);
            reject(new Error("Tuval işi zamanında bitmedi."));
            this.checkHealth(window);
          },
          this.o.jobTimeoutMs ?? 5 * 60_000,
        );
      };
      arm();
      const settle = () => clearTimeout(timer);
      this.pending.set(id, {
        resolve: (output) => {
          settle();
          resolve(output);
        },
        reject: (error) => {
          settle();
          reject(error);
        },
        progress: (value, message) => {
          arm();
          ctx.progress(value, message);
        },
      });
      ctx.signal.addEventListener(
        "abort",
        () => {
          if (!this.pending.has(id)) return;
          if (!window.isDestroyed()) window.webContents.send(CANVAS_RUNNER_IPC.cancel, id);
        },
        { once: true },
      );
      window.webContents.send(CANVAS_RUNNER_IPC.job, { id, job });
    });
  }

  close(): void {
    clearTimeout(this.idleTimer);
    for (const off of this.off.splice(0)) off();
    this.abortReady?.("Uygulama kapanıyor.");
    this.fail(new Error("Uygulama kapanıyor."));
    for (const answer of [...this.pings.values()]) answer({ id: -1, sessions: 0 });
    const window = this.window;
    this.window = null;
    this.ready = null;
    this.markReady = null;
    this.abortReady = null;
    this.drop = null;
    if (window && !window.isDestroyed()) window.destroy();
  }
}
