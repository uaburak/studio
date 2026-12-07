// The directory service's IPC (shared/directory-ipc.ts). In cloud mode there is no service: the
// page gets `available: false` and hides "Google ile giriş yap".
import { DEFAULT_DIRECTORY_URL } from "@studio/contract";
import type { IpcMain } from "electron";
import { DIRECTORY_IPC, type DirectoryView } from "../../shared/directory-ipc.ts";
import type { DirectoryService } from "./service.ts";

export const UNAVAILABLE: DirectoryView = {
  available: false,
  state: "signed_out",
  account: null,
  computerName: null,
  managedTunnel: null,
  detail: null,
};

/** `STUDIO_DIRECTORY_URL` (a staging directory) or the owner's cloud API. */
export function directoryUrl(env: NodeJS.ProcessEnv = process.env): string {
  const raw = env.STUDIO_DIRECTORY_URL?.trim();
  if (!raw) return DEFAULT_DIRECTORY_URL;
  try {
    const url = new URL(raw);
    // https only, except a local directory under development.
    if (url.protocol === "https:" || url.hostname === "127.0.0.1" || url.hostname === "localhost") {
      return url.origin;
    }
  } catch {
    // fall through
  }
  return DEFAULT_DIRECTORY_URL;
}

export function registerDirectoryIpc(
  ipc: Pick<IpcMain, "handle">,
  service: DirectoryService | null,
  send: (channel: string, value: unknown) => void,
): void {
  service?.onChange((view) => send(DIRECTORY_IPC.changed, view));
  ipc.handle(DIRECTORY_IPC.view, () => service?.view() ?? UNAVAILABLE);
  ipc.handle(DIRECTORY_IPC.signIn, () =>
    service
      ? service.signIn()
      : { ok: false, message: "Google ile giriş bulut kipinde kullanılmaz." },
  );
  ipc.handle(DIRECTORY_IPC.cancel, () => service?.cancel());
  ipc.handle(DIRECTORY_IPC.signOut, () =>
    service ? service.signOut() : { ok: true, view: UNAVAILABLE },
  );
}
