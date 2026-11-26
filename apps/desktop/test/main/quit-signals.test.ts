// Ctrl-C / kill / closed terminal (quit-signals.ts), and the synchronous process-group kill the
// last resort uses (host/process.ts `signalGroup`).
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { SpawnLauncher } from "../../src/main/host/process.ts";
import {
  installQuitSignals,
  QUIT_SIGNALS,
  type QuitSignal,
  SIGNAL_ECHO_MS,
  type SignalTarget,
} from "../../src/main/quit-signals.ts";

class FakeTarget implements SignalTarget {
  listeners = new Map<QuitSignal, ((signal: QuitSignal) => void)[]>();
  removed: QuitSignal[] = [];
  on(signal: QuitSignal, listener: (signal: QuitSignal) => void) {
    this.listeners.set(signal, [...(this.listeners.get(signal) ?? []), listener]);
  }
  removeAllListeners(signal: QuitSignal) {
    this.removed.push(signal);
    this.listeners.delete(signal);
  }
  emit(signal: QuitSignal) {
    for (const listener of this.listeners.get(signal) ?? []) listener(signal);
  }
}

describe("installQuitSignals", () => {
  function setup() {
    const target = new FakeTarget();
    const clock = { t: 1_000 };
    const calls: string[] = [];
    const handlers = {
      graceful: (s: QuitSignal) => calls.push(`graceful:${s}`),
      immediate: (s: QuitSignal) => calls.push(`immediate:${s}`),
    };
    const state = installQuitSignals(handlers, { target, now: () => clock.t });
    return { target, clock, calls, handlers, state };
  }

  it("listens to SIGINT, SIGTERM and SIGHUP; the first starts the graceful shutdown", () => {
    const { target, calls } = setup();
    expect([...target.listeners.keys()].sort()).toEqual([...QUIT_SIGNALS].sort());
    target.emit("SIGHUP");
    expect(calls).toEqual(["graceful:SIGHUP"]);
  });

  it("one Ctrl-C delivered twice (terminal + electron-vite) is still one graceful shutdown", () => {
    const { target, clock, calls } = setup();
    target.emit("SIGINT");
    clock.t += 50;
    target.emit("SIGINT");
    clock.t += SIGNAL_ECHO_MS - 50;
    target.emit("SIGTERM");
    expect(calls).toEqual(["graceful:SIGINT"]);
  });

  it("a later signal (Ctrl-C again) ends it now", () => {
    const { target, clock, calls } = setup();
    target.emit("SIGINT");
    clock.t += SIGNAL_ECHO_MS + 1;
    target.emit("SIGINT");
    expect(calls).toEqual(["graceful:SIGINT", "immediate:SIGINT"]);
  });

  it("installing again replaces the listeners (over Electron's) and keeps the count", () => {
    const { target, clock, calls, handlers, state } = setup();
    target.emit("SIGTERM");
    installQuitSignals(handlers, { target, state, now: () => clock.t });
    expect(target.removed.filter((s) => s === "SIGINT")).toHaveLength(2);
    for (const signal of QUIT_SIGNALS) expect(target.listeners.get(signal)).toHaveLength(1);
    clock.t += SIGNAL_ECHO_MS + 1;
    target.emit("SIGINT");
    expect(calls).toEqual(["graceful:SIGTERM", "immediate:SIGINT"]);
  });
});

/** Is `pid` alive? (signal 0 only checks). */
function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function until(check: () => boolean, timeoutMs = 5_000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (check()) return true;
    await new Promise((r) => setTimeout(r, 20));
  }
  return check();
}

describe("signalGroup (a real child and its own child)", () => {
  it("kills the whole process group at once, grandchildren included", async () => {
    const dir = mkdtempSync(join(tmpdir(), "quit-group-"));
    const pidFile = join(dir, "grandchild.pid");
    const child = new SpawnLauncher().launch({
      name: "group-test",
      executable: "/bin/sh",
      // A grandchild that ignores nothing and would outlive a plain kill of its parent.
      args: ["-c", `sleep 60 & echo $! > "${pidFile}"; wait`],
      env: { PATH: "/usr/bin:/bin" },
      cwd: dir,
      logFile: join(dir, "group-test.log"),
    });
    let grandchild = 0;
    expect(
      await until(() => {
        try {
          grandchild = Number(readFileSync(pidFile, "utf8").trim());
        } catch {
          return false;
        }
        return grandchild > 0;
      }),
    ).toBe(true);
    // Its own group: the parent is the group leader, the grandchild in the same group.
    const pgid = execFileSync("/bin/ps", ["-o", "pgid=", "-p", String(grandchild)], {
      encoding: "utf8",
    }).trim();
    expect(Number(pgid)).toBe(child.pid);
    child.signalGroup?.("SIGKILL");
    expect(await child.waitForExit()).toBe(137);
    expect(await until(() => !alive(grandchild))).toBe(true);
    // After the exit, nothing is sent any more (the pid may be someone else's by then).
    expect(() => child.signalGroup?.("SIGKILL")).not.toThrow();
  });
});
