import { EventEmitter } from "node:events";
import { describe, expect, it } from "vitest";
import { CRASH_EXIT_CODE, type CrashGuardTarget, installCrashGuard } from "../src/crash-guard.ts";
import type { Logger } from "../src/log.ts";

function setup(
  options: { shutdown?: (reason: string, code: number) => Promise<void> | void } = {},
) {
  const target = new EventEmitter();
  const lines: string[] = [];
  const logger: Logger = {
    debug: () => undefined,
    info: () => undefined,
    warn: (m) => lines.push(`warn ${m}`),
    error: (m) => lines.push(`error ${m}`),
  };
  const exits: number[] = [];
  const timers: { fn: () => void; ms: number }[] = [];
  const shutdowns: { reason: string; code: number }[] = [];
  const remove = installCrashGuard({
    logger,
    secrets: () => ["sekret-worker-token"],
    shutdown:
      options.shutdown ??
      ((reason, code) => {
        shutdowns.push({ reason, code });
      }),
    exit: (code) => exits.push(code),
    hardExitMs: 1234,
    target: target as unknown as CrashGuardTarget,
    setTimer: (fn, ms) => timers.push({ fn, ms }),
  });
  return { target, lines, exits, timers, shutdowns, remove };
}

describe("crash guard", () => {
  it("runs the orderly shutdown with a non-zero code on an uncaught exception, secrets redacted", () => {
    const t = setup();
    t.target.emit("uncaughtException", new Error("boom with sekret-worker-token inside"));
    expect(t.shutdowns).toEqual([{ reason: "uncaughtException", code: CRASH_EXIT_CODE }]);
    expect(CRASH_EXIT_CODE).not.toBe(0);
    expect(t.lines.join("\n")).toContain("boom with [REDACTED] inside");
    expect(t.lines.join("\n")).not.toContain("sekret-worker-token");
    // A hard cap in case the shutdown hangs.
    expect(t.timers).toHaveLength(1);
    expect(t.timers[0]?.ms).toBe(1234);
    expect(t.exits).toEqual([]);
    t.timers[0]?.fn();
    expect(t.exits).toEqual([CRASH_EXIT_CODE]);
  });

  it("exits at once when another error arrives while shutting down (no second shutdown)", () => {
    const t = setup();
    t.target.emit("uncaughtException", new Error("first"));
    t.target.emit("uncaughtException", new Error("second"));
    expect(t.shutdowns).toHaveLength(1);
    expect(t.exits).toEqual([CRASH_EXIT_CODE]);
  });

  it("exits when the shutdown throws or rejects", async () => {
    const sync = setup({
      shutdown: () => {
        throw new Error("shutdown broke");
      },
    });
    sync.target.emit("uncaughtException", new Error("x"));
    expect(sync.exits).toEqual([CRASH_EXIT_CODE]);

    const rejected = setup({ shutdown: () => Promise.reject(new Error("async broke")) });
    rejected.target.emit("uncaughtException", new Error("x"));
    await new Promise((r) => setImmediate(r));
    expect(rejected.exits).toEqual([CRASH_EXIT_CODE]);
    expect(rejected.lines.join("\n")).toContain("async broke");
  });

  it("survives a logger that throws (EPIPE)", () => {
    const target = new EventEmitter();
    const exits: number[] = [];
    let shut = 0;
    const throwing = () => {
      throw new Error("EPIPE");
    };
    installCrashGuard({
      logger: { debug: throwing, info: throwing, warn: throwing, error: throwing },
      shutdown: () => {
        shut++;
      },
      exit: (c) => exits.push(c),
      target: target as unknown as CrashGuardTarget,
      setTimer: () => undefined,
    });
    expect(() => target.emit("uncaughtException", new Error("x"))).not.toThrow();
    expect(shut).toBe(1);
    expect(() => target.emit("unhandledRejection", new Error("y"))).not.toThrow();
  });

  it("logs an unhandled rejection and keeps running", () => {
    const t = setup();
    t.target.emit("unhandledRejection", new Error("forgotten catch: sekret-worker-token"));
    t.target.emit("unhandledRejection", "plain reason");
    expect(t.shutdowns).toEqual([]);
    expect(t.exits).toEqual([]);
    expect(t.lines).toHaveLength(2);
    expect(t.lines[0]).toContain("forgotten catch: [REDACTED]");
    expect(t.lines[1]).toContain("plain reason");
  });

  it("removes its handlers", () => {
    const t = setup();
    t.remove();
    expect(t.target.listenerCount("uncaughtException")).toBe(0);
    expect(t.target.listenerCount("unhandledRejection")).toBe(0);
  });
});
