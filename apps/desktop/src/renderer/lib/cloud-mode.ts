// Cloud mode (shared/cloud-ipc.ts) as the page sees it: the host snapshot carries `cloud`.
import type { HostSnapshot } from "../../shared/ipc.ts";

/** Cloud mode: local-only parts (pairing, LAN, tunnel, backups) are hidden. */
export function isCloudMode(host: HostSnapshot | null | undefined): boolean {
  return host?.cloud !== undefined;
}
