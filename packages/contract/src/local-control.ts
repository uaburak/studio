import { z } from "zod";
import { ClaudeAccount } from "./agent.ts";
import { AiProviderStatus } from "./ai.ts";

/*
 * The Mac app ↔ the worker it started, over the Node IPC channel the app opens when it launches
 * the worker (apps/desktop host/process.ts `ipc`): never the network, never the hub. Only the
 * app that started the worker holds the other end, so a page in a browser or someone on the
 * network cannot reach it.
 *
 * Cloud mode uses it for the AI CLIs' sign-in and sign-out (Claude Code, Codex, Antigravity): the
 * cloud API has no Mac-only routes (`requireMacHost`), but the Mac app still runs the worker here.
 * The worker answers with what it shows next (`claude` / `providers`, as in presence) and keeps
 * reporting through the hub as before (presence `claude` / `providers`).
 */

export const LocalAuthProvider = z.enum(["claude", "codex", "antigravity"]);
export type LocalAuthProvider = z.infer<typeof LocalAuthProvider>;

export const LocalAuthAction = z.enum(["login", "logout"]);
export type LocalAuthAction = z.infer<typeof LocalAuthAction>;

/** `type` of a request (app → worker) and of its answer (worker → app). */
export const LOCAL_AUTH_REQUEST = "studio.local.auth";
export const LOCAL_AUTH_REPLY = "studio.local.auth.reply";

export const LocalAuthRequest = z
  .object({
    type: z.literal(LOCAL_AUTH_REQUEST),
    /** Chosen by the app; the answer carries it back. */
    id: z.number().int().min(1).max(Number.MAX_SAFE_INTEGER),
    provider: LocalAuthProvider,
    action: LocalAuthAction,
  })
  .strict();
export type LocalAuthRequest = z.infer<typeof LocalAuthRequest>;

export const LocalAuthReply = z.object({
  type: z.literal(LOCAL_AUTH_REPLY),
  id: z.number().int(),
  /** false: nothing was started (the message says why). */
  ok: z.boolean(),
  /** Turkish one-liner: what happens now, or why not. */
  message: z.string().max(500),
  /** Claude's sign-in after the step (provider `claude`). */
  claude: ClaudeAccount.optional(),
  /** Codex / OpenAI / Antigravity rows after the step (provider `codex` / `antigravity`). */
  providers: z.array(AiProviderStatus).max(20).optional(),
});
export type LocalAuthReply = z.infer<typeof LocalAuthReply>;
