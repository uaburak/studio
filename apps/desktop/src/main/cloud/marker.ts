// Development only reads this: the Vite dev server (electron.vite.config.ts) forwards the dev
// renderer's `/api/` and widens its CSP the way the packaged protocol handler does, so it must
// know whether this start runs in cloud mode and where the cloud is. The file holds the address
// alone (nothing secret); it is removed in local mode.
import { rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export const CLOUD_MARKER_FILE = "cloud-mode.json";

export function writeCloudMarker(stateDir: string, cloudUrl: string | null): void {
  const file = join(stateDir, CLOUD_MARKER_FILE);
  try {
    if (cloudUrl) writeFileSync(file, `${JSON.stringify({ url: cloudUrl })}\n`, { mode: 0o600 });
    else rmSync(file, { force: true });
  } catch {
    // best effort: only the dev server reads it
  }
}
