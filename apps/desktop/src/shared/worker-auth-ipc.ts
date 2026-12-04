// The AI CLIs' sign-in and sign-out (Claude Code, Codex, Antigravity) from the app's window in
// cloud mode: the main process asks the worker it started, over that worker's own IPC channel
// (main/worker-auth.ts, contract local-control.ts). The cloud API is never asked (it has no
// Mac-only routes). Only plain JSON values cross it.
import type { AiProviderStatus, ClaudeAccount } from "@studio/contract";

export type WorkerAuthProvider = "claude" | "codex" | "antigravity";
export type WorkerAuthAction = "login" | "logout";

export interface WorkerAuthResult {
  /** false: nothing was started (the message says why, in Turkish). */
  ok: boolean;
  message: string;
  /** Claude's sign-in after the step (as presence `claude` will say). */
  claude?: ClaudeAccount;
  /** Codex / OpenAI / Antigravity after the step (as presence `providers` will say). */
  providers?: AiProviderStatus[];
}

export const WORKER_AUTH_IPC = {
  run: "worker-auth:run",
} as const;

/** `window.studio.workerAuth` (absent outside Electron, in the web app and in an older app). */
export interface WorkerAuthBridge {
  run(provider: WorkerAuthProvider, action: WorkerAuthAction): Promise<WorkerAuthResult>;
}
