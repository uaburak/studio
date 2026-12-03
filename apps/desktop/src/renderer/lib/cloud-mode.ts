// Cloud mode (shared/cloud-ipc.ts) as the page sees it: the host snapshot carries `cloud`.
// The web app (lib/platform.ts) is always in cloud mode.
import type { HostSnapshot } from "../../shared/ipc.ts";
import { isWeb, MAC_ONLY } from "./platform.ts";

/** Cloud mode: local-only parts (pairing, LAN, tunnel, backups) are hidden. */
export function isCloudMode(host: HostSnapshot | null | undefined): boolean {
  return host?.cloud !== undefined;
}

/**
 * The CLI sign-ins (Claude Code, Codex, Antigravity) are started through the API on the Mac
 * itself; the cloud API has no such routes (404), so in cloud mode the owner runs the CLI here.
 * The web app has no Mac under it: the sign-in belongs to the Mac that runs the worker.
 */
export function cloudLoginNote(command: string, refresh = "Yenile"): string {
  if (isWeb()) {
    return `${MAC_ONLY} Bu giriş, worker'ı çalıştıran Mac'te Terminal'de \`${command}\` ile yapılır; sonra burada “${refresh}” düğmesine bas.`;
  }
  return `Bulut kipinde bu giriş buradan başlatılamaz; yalnızca bu Mac'te Terminal'de \`${command}\` ile yapılır. Sonra “${refresh}” düğmesine bas.`;
}
