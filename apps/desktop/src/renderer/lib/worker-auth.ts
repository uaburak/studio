// The AI CLIs' sign-in and sign-out (Claude Code, Codex, Antigravity) in the Mac app's cloud
// mode: through this Mac's own worker (`window.studio.workerAuth`, main/worker-auth.ts), not the
// cloud API, which has no Mac-only routes. Local mode keeps its API path; the web app (no Mac
// under it), an Admin's and a customer's start (no worker on their Mac) keep the note.
import type { AiProvidersControl, ClaudeControl } from "@studio/contract";
import type { HostSnapshot } from "../../shared/ipc.ts";
import type { WorkerAuthBridge, WorkerAuthResult } from "../../shared/worker-auth-ipc.ts";
import { bridge } from "./bridge.ts";
import { isCloudMode } from "./cloud-mode.ts";
import { isWeb } from "./platform.ts";

/** The bridge when the sign-ins run through this Mac's worker; null: not here. */
export function localWorkerAuth(host: HostSnapshot | null | undefined): WorkerAuthBridge | null {
  if (!isCloudMode(host) || isWeb()) return null;
  // Absent from an older main process: the owner (as the main process reads it).
  if ((host?.cloud?.role ?? "owner") !== "owner") return null;
  return bridge().workerAuth ?? null;
}

/** The worker's answer as the Claude row's state (presence `claude` follows through the hub). */
export function claudeControlFrom(result: WorkerAuthResult): ClaudeControl | null {
  return result.claude ? { account: result.claude, online: true, sent: 1 } : null;
}

/** The worker's answer as the Codex / Antigravity rows' state (presence `providers` follows). */
export function providersControlFrom(result: WorkerAuthResult): AiProvidersControl | null {
  return result.providers ? { providers: result.providers, online: true, sent: 1 } : null;
}

/** "Çıkış yap" confirmation texts (Ayarlar → Yapay zekâ). */
export const LOGOUT_CONFIRM = {
  claude: {
    title: "Claude Code'dan çıkılsın mı?",
    message:
      "Bu Mac'teki Claude Code oturumu kapanır. Yeniden giriş yapana kadar sohbet ve içerik üretimi Claude ile çalışmaz.",
  },
  codex: {
    title: "Codex'ten çıkılsın mı?",
    message:
      "Bu Mac'teki Codex CLI oturumu kapanır. Yeniden giriş yapana kadar Codex modeli kullanılamaz.",
  },
  antigravity: {
    title: "Antigravity'den çıkılsın mı?",
    message:
      "Antigravity CLI'da yalnızca kendi /logout komutu var: Studio bunu bir Terminal penceresinde açar. Onay sorulursa Enter'a bas; çıkış bitince durum burada kendiliğinden güncellenir.",
  },
} as const;
