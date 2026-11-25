/**
 * Process-wide last resort for errors nothing caught.
 *
 * - `uncaughtException`: the process state is unknown (a synchronous throw escaped a callback),
 *   so the worker goes down — but through the same orderly path as SIGTERM (running jobs are
 *   handed back to the hub, the connection closes) and with a non-zero code, so the Mac app's
 *   supervisor starts it again. A second error while that runs exits at once.
 * - `unhandledRejection`: logged, the worker keeps running. A forgotten `.catch` on one promise
 *   leaves that chain broken but the rest of the process sound; Node's default (crash) would drop
 *   every other job running at the same time. The job whose promise it was still ends through
 *   its own lease / time limit.
 *
 * Every logged message passes through the secret redaction first.
 */
import { redact } from "../../../packages/publishers/src/redact.ts";
import type { Logger } from "./log.ts";

export interface CrashGuardTarget {
  on(event: "uncaughtException", listener: (error: unknown) => void): unknown;
  on(event: "unhandledRejection", listener: (reason: unknown) => void): unknown;
  off(event: "uncaughtException", listener: (error: unknown) => void): unknown;
  off(event: "unhandledRejection", listener: (reason: unknown) => void): unknown;
}

export interface CrashGuardOptions {
  logger: Logger;
  /** Known secrets (the worker token…) removed from logged text. */
  secrets?: () => Iterable<string | undefined>;
  /**
   * The orderly shutdown (as for SIGTERM) ending in an exit with `code`. It is expected to exit
   * the process itself; the guard's own timer exits if it does not within `hardExitMs`.
   */
  shutdown: (reason: string, code: number) => Promise<void> | void;
  exit?: (code: number) => void;
  /** Upper bound for the shutdown after a crash (default 30 s). */
  hardExitMs?: number;
  target?: CrashGuardTarget;
  setTimer?: (fn: () => void, ms: number) => void;
}

/** Exit code after an uncaught exception (the supervisor treats any non-zero code as a crash). */
export const CRASH_EXIT_CODE = 70;

export function describeError(error: unknown, secrets: Iterable<string | undefined> = []): string {
  let text: string;
  try {
    if (error instanceof Error) text = error.stack ?? `${error.name}: ${error.message}`;
    else if (typeof error === "string") text = error;
    else text = JSON.stringify(error) ?? String(error);
  } catch {
    text = "(unprintable error)";
  }
  try {
    return redact(text.slice(0, 8_000), secrets);
  } catch {
    return "(error text could not be redacted)";
  }
}

/** Installs the handlers; returns a function that removes them (tests). */
export function installCrashGuard(options: CrashGuardOptions): () => void {
  const target: CrashGuardTarget = options.target ?? process;
  const exit = options.exit ?? ((code: number) => process.exit(code));
  const setTimer =
    options.setTimer ??
    ((fn: () => void, ms: number) => {
      setTimeout(fn, ms).unref();
    });
  const hardExitMs = options.hardExitMs ?? 30_000;
  const secrets = () => {
    try {
      return [...(options.secrets?.() ?? [])];
    } catch {
      return [];
    }
  };
  const safeLog = (level: "error" | "warn", message: string) => {
    try {
      options.logger[level](message);
    } catch {
      // stdout / stderr gone (EPIPE): nothing more to do about the log
    }
  };

  let crashing = false;
  const onException = (error: unknown) => {
    if (crashing) {
      // Re-entry: the shutdown itself threw (or the log did). Leave now.
      safeLog(
        "error",
        `another uncaught exception while shutting down: ${describeError(error, secrets())}`,
      );
      exit(CRASH_EXIT_CODE);
      return;
    }
    crashing = true;
    safeLog(
      "error",
      `uncaught exception, handing back running jobs and exiting: ${describeError(error, secrets())}`,
    );
    setTimer(() => exit(CRASH_EXIT_CODE), hardExitMs);
    let pending: Promise<void> | void;
    try {
      pending = options.shutdown("uncaughtException", CRASH_EXIT_CODE);
    } catch (shutdownError) {
      safeLog("error", `shutdown after a crash failed: ${describeError(shutdownError, secrets())}`);
      exit(CRASH_EXIT_CODE);
      return;
    }
    void Promise.resolve(pending).catch((shutdownError: unknown) => {
      safeLog("error", `shutdown after a crash failed: ${describeError(shutdownError, secrets())}`);
      exit(CRASH_EXIT_CODE);
    });
  };
  const onRejection = (reason: unknown) => {
    safeLog(
      "error",
      `unhandled promise rejection (worker keeps running): ${describeError(reason, secrets())}`,
    );
  };

  target.on("uncaughtException", onException);
  target.on("unhandledRejection", onRejection);
  return () => {
    target.off("uncaughtException", onException);
    target.off("unhandledRejection", onRejection);
  };
}
