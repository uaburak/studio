// Cloud mode: the AI CLIs' sign-in and sign-out from the app's own window, through the worker
// this app started, over that worker's IPC channel (main/worker-auth.ts, contract
// local-control.ts). Never the cloud API; only the app's own top frame may ask.
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LOCAL_AUTH_REPLY, LOCAL_AUTH_REQUEST } from "@studio/contract";
import { afterEach, describe, expect, it } from "vitest";
import { type RunningProcess, SpawnLauncher } from "../../src/main/host/process.ts";
import {
  fromAppWindow,
  WORKER_GONE,
  WORKER_NO_ANSWER,
  WORKER_NOT_RUNNING,
  WorkerAuthClient,
} from "../../src/main/worker-auth.ts";

const APP = "studio://app";
const DEV = "http://localhost:5173";

describe("fromAppWindow: only the app's own window may ask", () => {
  const webContents = { id: 1 };
  const mainFrame = { id: "top" };
  const window = { webContents, mainFrame };
  const call = (
    over: Partial<{ sender: unknown; frame: unknown; frameUrl: string | null }> = {},
  ) => ({
    sender: webContents,
    frame: mainFrame,
    frameUrl: `${APP}/index.html`,
    ...over,
  });

  it("accepts the window's top frame on the app's own pages (and the dev server)", () => {
    expect(fromAppWindow(call(), window, [APP])).toBe(true);
    expect(fromAppWindow(call({ frameUrl: `${DEV}/#/settings` }), window, [APP, DEV])).toBe(true);
  });

  it("refuses another window (the canvas runner), a frame inside the page, a foreign page", () => {
    expect(fromAppWindow(call({ sender: { id: 2 } }), window, [APP])).toBe(false);
    expect(fromAppWindow(call({ frame: { id: "iframe" } }), window, [APP])).toBe(false);
    expect(fromAppWindow(call({ frame: null }), window, [APP])).toBe(false);
    expect(fromAppWindow(call({ frameUrl: "https://evil.example/" }), window, [APP])).toBe(false);
    expect(fromAppWindow(call({ frameUrl: `${DEV}/` }), window, [APP])).toBe(false);
    expect(fromAppWindow(call({ frameUrl: null }), window, [APP])).toBe(false);
    expect(fromAppWindow(call(), null, [APP])).toBe(false);
  });
});

/** A worker process with an IPC channel, answered by the test. */
class FakeWorker implements RunningProcess {
  readonly pid = 4321;
  readonly sent: unknown[] = [];
  private listeners = new Set<(message: unknown) => void>();
  private done!: (code: number) => void;
  private readonly exited = new Promise<number>((r) => {
    this.done = r;
  });
  connected = true;
  waitForExit() {
    return this.exited;
  }
  async terminate() {
    this.exit();
  }
  exit(code = 0) {
    this.connected = false;
    this.done(code);
  }
  send(message: unknown) {
    if (!this.connected) return false;
    this.sent.push(message);
    return true;
  }
  onMessage(listener: (message: unknown) => void) {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }
  reply(message: unknown) {
    for (const l of this.listeners) l(message);
  }
  get listenerCount() {
    return this.listeners.size;
  }
}

const tick = () => new Promise((r) => setTimeout(r, 0));

describe("WorkerAuthClient", () => {
  it("sends one request per step and resolves with the worker's answer", async () => {
    const worker = new FakeWorker();
    const client = new WorkerAuthClient({ process: () => worker });
    const pending = client.run("claude", "login");
    expect(worker.sent).toEqual([
      { type: LOCAL_AUTH_REQUEST, id: 1, provider: "claude", action: "login" },
    ]);
    worker.reply({ type: "something.else", id: 1 });
    worker.reply({
      type: LOCAL_AUTH_REPLY,
      id: 1,
      ok: true,
      message: "Tarayıcıda Claude girişi açılıyor…",
      claude: {
        status: "signing_in",
        email: null,
        plan: null,
        cliVersion: "2.1.292",
        loginUrl: null,
        detail: "Tarayıcıda Claude girişi başlatılıyor…",
        checkedAt: "2026-12-04T10:00:00.000Z",
      },
    });
    const result = await pending;
    expect(result).toMatchObject({ ok: true, claude: { status: "signing_in" } });
    expect(result).not.toHaveProperty("type");
    expect(result).not.toHaveProperty("id");
    // One listener on the worker, however many steps.
    const next = client.run("codex", "logout");
    worker.reply({
      type: LOCAL_AUTH_REPLY,
      id: 2,
      ok: false,
      message: "Codex oturumu kapatılamadı.",
    });
    expect(await next).toEqual({ ok: false, message: "Codex oturumu kapatılamadı." });
    expect(worker.listenerCount).toBe(1);
  });

  it("refuses anything but the three providers and two actions, without asking the worker", async () => {
    const worker = new FakeWorker();
    const client = new WorkerAuthClient({ process: () => worker });
    for (const [provider, action] of [
      ["gemini", "login"],
      ["claude", "status"],
      ["claude; rm -rf ~", "login"],
      [{ toString: () => "claude" }, "login"],
    ]) {
      expect(await client.run(provider, action)).toEqual({ ok: false, message: "Geçersiz istek." });
    }
    expect(worker.sent).toEqual([]);
  });

  it("no worker (none running, or no channel): says so at once", async () => {
    expect(await new WorkerAuthClient({ process: () => null }).run("claude", "login")).toEqual({
      ok: false,
      message: WORKER_NOT_RUNNING,
    });
    const noChannel: RunningProcess = {
      pid: 1,
      waitForExit: () => new Promise(() => undefined),
      terminate: async () => undefined,
    };
    expect(await new WorkerAuthClient({ process: () => noChannel }).run("codex", "login")).toEqual({
      ok: false,
      message: WORKER_NOT_RUNNING,
    });
  });

  it("no answer in time, a worker that exits, a new worker: the waiting step ends", async () => {
    const slow = new FakeWorker();
    expect(
      await new WorkerAuthClient({ process: () => slow, timeoutMs: 20 }).run("claude", "logout"),
    ).toEqual({ ok: false, message: WORKER_NO_ANSWER });

    const exiting = new FakeWorker();
    const client = new WorkerAuthClient({ process: () => exiting });
    const pending = client.run("antigravity", "logout");
    exiting.exit(1);
    expect(await pending).toEqual({ ok: false, message: WORKER_GONE });

    let current = new FakeWorker();
    const switching = new WorkerAuthClient({ process: () => current });
    const first = switching.run("codex", "login");
    const old = current;
    current = new FakeWorker();
    const second = switching.run("codex", "login");
    expect(await first).toEqual({ ok: false, message: WORKER_GONE });
    expect(old.listenerCount).toBe(0);
    current.reply({ type: LOCAL_AUTH_REPLY, id: 2, ok: true, message: "Tamam." });
    expect(await second).toEqual({ ok: true, message: "Tamam." });
  });

  it("an unreadable answer ends the step; stop() ends every waiting one", async () => {
    const worker = new FakeWorker();
    const client = new WorkerAuthClient({ process: () => worker });
    const bad = client.run("claude", "login");
    worker.reply({ type: LOCAL_AUTH_REPLY, id: 1, ok: "yes" });
    expect(await bad).toEqual({ ok: false, message: "Worker'ın yanıtı okunamadı; tekrar dene." });
    const waiting = client.run("claude", "login");
    await tick();
    client.stop();
    expect(await waiting).toEqual({ ok: false, message: WORKER_NOT_RUNNING });
  });
});

describe("the IPC channel of a real child (SpawnLauncher, `ipc: true`)", () => {
  const running: RunningProcess[] = [];
  afterEach(async () => {
    for (const p of running.splice(0)) await p.terminate(1_000);
  });

  it("carries the request and the answer; a child without the channel has none", async () => {
    const dir = mkdtempSync(join(tmpdir(), "studio-ipc-"));
    // A stand-in worker: answers every request over its channel, like local-control.ts does.
    const script = [
      "process.on('message', (m) => {",
      "  if (!m || m.type !== 'studio.local.auth') return;",
      "  process.send({ type: 'studio.local.auth.reply', id: m.id, ok: true,",
      "    message: [m.provider, m.action, typeof process.env.NODE_CHANNEL_FD].join(' ') });",
      "});",
      "process.channel?.unref?.();",
      "setInterval(() => {}, 1000);",
    ].join("\n");
    const launcher = new SpawnLauncher();
    const child = launcher.launch({
      name: "worker",
      executable: process.execPath,
      args: ["-e", script],
      env: { PATH: process.env.PATH ?? "" },
      cwd: dir,
      logFile: join(dir, "worker.log"),
      ipc: true,
    });
    running.push(child);
    const client = new WorkerAuthClient({ process: () => child, timeoutMs: 10_000 });
    expect(await client.run("antigravity", "login")).toEqual({
      ok: true,
      // The channel's descriptor is not left in the child's environment for its own children.
      message: "antigravity login undefined",
    });

    const plain = launcher.launch({
      name: "worker",
      executable: process.execPath,
      args: ["-e", "setInterval(() => {}, 1000)"],
      env: { PATH: process.env.PATH ?? "" },
      cwd: dir,
      logFile: join(dir, "plain.log"),
    });
    running.push(plain);
    expect(plain.send?.({ type: LOCAL_AUTH_REQUEST })).toBe(false);
    expect(await new WorkerAuthClient({ process: () => plain }).run("claude", "login")).toEqual({
      ok: false,
      message: WORKER_NOT_RUNNING,
    });
  });
});
