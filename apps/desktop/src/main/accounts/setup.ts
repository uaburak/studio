// Real wiring of the accounts / system IPC (Electron's safeStorage, shell, the loopback
// listener). Kept apart so the logic above stays testable without Electron.
import { join } from "node:path";
import { app, ipcMain, safeStorage, shell } from "electron";
import { type AccountsCloud, createAccountsApi } from "./api.ts";
import { AppIdsStore } from "./apps-store.ts";
import { registerAccountsIpc } from "./ipc.ts";
import { waitForCallback } from "./loopback.ts";
import { type Cipher, FileSecretStore, type SecretStore } from "./secrets.ts";
import { AccountsService } from "./service.ts";

/**
 * Electron's safeStorage (its key lives in the macOS Keychain), through its async API: the sync
 * one (`isEncryptionAvailable` / `encryptString` / `decryptString`) is deprecated and warned on
 * every start. `decryptStringAsync` also opens values sealed by the old `encryptString`, so
 * secrets saved before keep working; `shouldReEncrypt` is not acted on (an old value stays
 * readable as it is, and is sealed anew the next time it is saved).
 */
export const safeStorageCipher: Cipher = {
  available: () => safeStorage.isAsyncEncryptionAvailable(),
  encrypt: (text) => safeStorage.encryptStringAsync(text),
  decrypt: async (data) => (await safeStorage.decryptStringAsync(data)).result,
};

/** The secret store of this app (also the host's tunnel token source). */
export function createSecretStore(stateDir: string): SecretStore {
  return new FileSecretStore(join(stateDir, "desktop-secrets.json"), safeStorageCipher);
}

export function setupAccounts(input: {
  stateDir: string;
  logsDir: string;
  secrets: SecretStore;
  apiPort: () => number | null;
  /** The app's owner secret (the API's `local` principal). */
  ownerSecret: () => string;
  /** The Mac user's full name ("" until read). */
  userName?: () => string;
  /** A tunnel token was saved or removed: restart the tunnel only. */
  onTunnelTokenChange: () => void;
  send: (channel: string, value: unknown) => void;
  /** Cloud mode: the flows' API calls go to the cloud API (null / absent: this Mac's API). */
  cloud?: AccountsCloud | null;
}): AccountsService {
  const service = new AccountsService({
    api: createAccountsApi(input.apiPort, input.ownerSecret, fetch, input.cloud ?? null),
    secrets: input.secrets,
    ids: new AppIdsStore(join(input.stateDir, "desktop-accounts.json")),
    openExternal: (url) => shell.openExternal(url),
    waitForCallback: (path, options) => waitForCallback(path, options),
    // Cloud mode: the login redirect returns to the cloud API (no loopback listener on :8793).
    cloudFlow: Boolean(input.cloud),
  });
  registerAccountsIpc(
    ipcMain,
    service,
    {
      info: () => ({
        version: app.getVersion(),
        electron: process.versions.electron ?? "",
        chrome: process.versions.chrome ?? "",
        node: process.versions.node ?? "",
        stateDir: input.stateDir,
        logsDir: input.logsDir,
        userName: input.userName?.() ?? "",
      }),
      openPath: (path) => shell.openPath(path),
      secrets: input.secrets,
      onTunnelTokenChange: input.onTunnelTokenChange,
    },
    input.send,
  );
  return service;
}
