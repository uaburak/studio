// The AI CLIs' sign-in and sign-out in cloud mode (shared/worker-auth-ipc.ts): the main process
// asks the worker it started over that worker's IPC channel (contract local-control.ts), and the
// worker runs its own sign-in code. The cloud API is never asked (it has no Mac-only routes, and
// `requireMacHost` stays as it is); a page in a browser or someone on the network cannot reach
// this: the IPC handler answers only this app's own window (`fromAppWindow`).
import {
  LOCAL_AUTH_REPLY,
  LOCAL_AUTH_REQUEST,
  LocalAuthAction,
  LocalAuthProvider,
  LocalAuthReply,
} from "@studio/contract";
import type { WorkerAuthResult } from "../shared/worker-auth-ipc.ts";
import type { RunningProcess } from "./host/process.ts";
import { originOf } from "./protocol-paths.ts";

export const WORKER_NOT_RUNNING = "Bu Mac'in worker'ı çalışmıyor; Studio hazır olunca tekrar dene.";
export const WORKER_NO_ANSWER = "Worker yanıt vermedi; biraz sonra tekrar dene.";
export const WORKER_GONE = "Worker durdu ya da yeniden başladı; tekrar dene.";
export const NOT_FROM_APP = "Bu istek yalnızca Studio penceresinden yapılabilir.";
export const LOCAL_MODE_ONLY_API =
  "Yerel kipte giriş Ayarlar → Yapay zekâ'daki düğmeyle bu Mac'in API'si üzerinden yapılır.";
export const NOT_OWNER =
  "Bu hesapla bu Mac'te worker çalışmıyor: yapay zekâ girişleri sahibin Mac'inden yapılır.";

/**
 * Whether an IPC call comes from this app's own window: its top frame (never a frame inside it)
 * showing the app's own pages (`appOrigins`).
 */
export function fromAppWindow(
  call: { sender: unknown; frame: unknown; frameUrl: string | null | undefined },
  window: { webContents: unknown; mainFrame: unknown } | null,
  appOrigins: readonly string[],
): boolean {
  if (!window || call.sender !== window.webContents) return false;
  if (!call.frame || call.frame !== window.mainFrame) return false;
  const origin = call.frameUrl ? originOf(call.frameUrl) : null;
  return origin !== null && appOrigins.includes(origin);
}

interface Pending {
  resolve: (result: WorkerAuthResult) => void;
  timer: ReturnType<typeof setTimeout>;
  process: RunningProcess;
}

export class WorkerAuthClient {
  private nextId = 1;
  private attached: { process: RunningProcess; off: () => void } | null = null;
  private readonly pending = new Map<number, Pending>();

  constructor(
    private readonly deps: {
      /** The worker this app runs now (`LocalHost.workerProcess`). */
      process: () => RunningProcess | null;
      /** How long one step may take (a sign-out re-checks the CLI; default 90 s). */
      timeoutMs?: number;
      log?: (message: string) => void;
    },
  ) {}

  /** Asks the worker for one step; never throws (a failure is `ok: false`, Turkish). */
  run(provider: unknown, action: unknown): Promise<WorkerAuthResult> {
    const p = LocalAuthProvider.safeParse(provider);
    const a = LocalAuthAction.safeParse(action);
    if (!p.success || !a.success) return Promise.resolve({ ok: false, message: "Geçersiz istek." });
    const process = this.deps.process();
    if (!process?.send || !process.onMessage) {
      return Promise.resolve({ ok: false, message: WORKER_NOT_RUNNING });
    }
    this.attach(process);
    const id = this.nextId++;
    return new Promise<WorkerAuthResult>((resolve) => {
      const timer = setTimeout(
        () => this.settle(id, { ok: false, message: WORKER_NO_ANSWER }),
        this.deps.timeoutMs ?? 90_000,
      );
      this.pending.set(id, { resolve, timer, process });
      const sent = process.send?.({
        type: LOCAL_AUTH_REQUEST,
        id,
        provider: p.data,
        action: a.data,
      });
      if (!sent) this.settle(id, { ok: false, message: WORKER_NOT_RUNNING });
    });
  }

  /** The app quits: nothing waits any more. */
  stop(): void {
    this.attached?.off();
    this.attached = null;
    for (const id of [...this.pending.keys()]) {
      this.settle(id, { ok: false, message: WORKER_NOT_RUNNING });
    }
  }

  private attach(process: RunningProcess): void {
    if (this.attached?.process === process) return;
    this.attached?.off();
    // Requests sent to an earlier worker get no answer any more.
    this.failPending((p) => p !== process);
    const off = process.onMessage?.((message) => this.receive(message)) ?? (() => undefined);
    this.attached = { process, off };
    void process.waitForExit().then(() => {
      this.failPending((p) => p === process);
      if (this.attached?.process === process) {
        this.attached.off();
        this.attached = null;
      }
    });
  }

  private failPending(match: (process: RunningProcess) => boolean): void {
    for (const [id, entry] of this.pending) {
      if (match(entry.process)) this.settle(id, { ok: false, message: WORKER_GONE });
    }
  }

  private receive(message: unknown): void {
    if (!message || typeof message !== "object") return;
    if ((message as { type?: unknown }).type !== LOCAL_AUTH_REPLY) return;
    const parsed = LocalAuthReply.safeParse(message);
    if (!parsed.success) {
      const id = (message as { id?: unknown }).id;
      this.deps.log?.("worker-auth: unreadable answer from the worker");
      if (typeof id === "number") {
        this.settle(id, { ok: false, message: "Worker'ın yanıtı okunamadı; tekrar dene." });
      }
      return;
    }
    const { type: _type, id, ...result } = parsed.data;
    this.settle(id, result);
  }

  private settle(id: number, result: WorkerAuthResult): void {
    const entry = this.pending.get(id);
    if (!entry) return;
    clearTimeout(entry.timer);
    this.pending.delete(id);
    entry.resolve(result);
  }
}
