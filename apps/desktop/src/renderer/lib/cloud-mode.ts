// Cloud mode (shared/cloud-ipc.ts) as the page sees it: the host snapshot carries `cloud`.
import type { HostSnapshot } from "../../shared/ipc.ts";

/** Cloud mode: local-only parts (pairing, LAN, tunnel, backups) are hidden. */
export function isCloudMode(host: HostSnapshot | null | undefined): boolean {
  return host?.cloud !== undefined;
}

/**
 * The CLI sign-ins (Claude Code, Codex, Antigravity) are started through the API on the Mac
 * itself; the cloud API has no such routes (404), so in cloud mode the owner runs the CLI here.
 */
export function cloudLoginNote(command: string, refresh = "Yenile"): string {
  return `Bulut kipinde bu giriş buradan başlatılamaz; yalnızca bu Mac'te Terminal'de \`${command}\` ile yapılır. Sonra “${refresh}” düğmesine bas.`;
}
