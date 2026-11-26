// Ctrl-C on `pnpm dev`, `kill`, a closed terminal: SIGINT / SIGTERM / SIGHUP to the main process.
//
// The host's children run in their own process groups (host/process.ts), so the terminal's
// signal never reaches them: the main process has to stop them, or they outlive it as orphans.
//
// Electron installs its own handlers for these signals once its message loop exists (after the
// main script ran): the first signal starts a quit, and it puts the default action back, so the
// next one kills the process on the spot. Under `pnpm dev` a single Ctrl-C is two signals (the
// terminal's to the whole foreground group, and electron-vite forwarding its own), so the app died
// before it could stop anything. `installQuitSignals` (again once the app is ready) takes the
// signals back: the first one starts the graceful shutdown; echoes of it that arrive right after
// are ignored; a signal after that (Ctrl-C pressed again) ends it now.

export const QUIT_SIGNALS = ["SIGINT", "SIGTERM", "SIGHUP"] as const;
export type QuitSignal = (typeof QUIT_SIGNALS)[number];

/** Signals this soon after the first are the same Ctrl-C delivered twice, not a second one. */
export const SIGNAL_ECHO_MS = 1_000;

/** The part of `process` used here (a fake in tests). */
export interface SignalTarget {
  on(signal: QuitSignal, listener: (signal: QuitSignal) => void): unknown;
  removeAllListeners(signal: QuitSignal): unknown;
}

export interface QuitSignalHandlers {
  /** The first signal: shut down gracefully (children get their grace period). */
  graceful(signal: QuitSignal): void;
  /** A later signal while that runs: kill what is left and exit now. */
  immediate(signal: QuitSignal): void;
}

export interface QuitSignalState {
  /** When the first signal arrived; null: none yet. */
  firstAt: number | null;
}

/**
 * Replaces every listener of the quit signals with ours. Removing them all first makes Node close
 * its signal watcher, so adding ours installs libuv's handler again (over Electron's). Calling it
 * again keeps one listener per signal; pass the returned state so a signal before and after the
 * second call still counts as the first.
 */
export function installQuitSignals(
  handlers: QuitSignalHandlers,
  options: { target?: SignalTarget; state?: QuitSignalState; now?: () => number } = {},
): QuitSignalState {
  const target: SignalTarget = options.target ?? process;
  const state = options.state ?? { firstAt: null };
  const now = options.now ?? Date.now;
  for (const signal of QUIT_SIGNALS) {
    target.removeAllListeners(signal);
    target.on(signal, () => {
      const at = now();
      if (state.firstAt === null) {
        state.firstAt = at;
        handlers.graceful(signal);
      } else if (at - state.firstAt > SIGNAL_ECHO_MS) {
        handlers.immediate(signal);
      }
    });
  }
  return state;
}
