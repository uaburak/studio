// The app's safeStorage cipher uses only Electron's async API (G3): the sync one is deprecated
// and warned on every start. Values sealed by the old `encryptString` still open, because
// `decryptStringAsync` reads them; here a fake safeStorage stands in for the Keychain.
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";

const legacy = (text: string) => Buffer.from(`v10:${text}`, "utf8");
const open = (data: Buffer) => {
  const text = data.toString("utf8");
  if (!text.startsWith("v10:")) throw new Error("Error while decrypting the ciphertext");
  return text.slice(4);
};

const safeStorage = {
  isEncryptionAvailable: vi.fn(() => true),
  encryptString: vi.fn((text: string) => legacy(text)),
  decryptString: vi.fn((data: Buffer) => open(data)),
  isAsyncEncryptionAvailable: vi.fn(async () => true),
  encryptStringAsync: vi.fn(async (text: string) => legacy(text)),
  decryptStringAsync: vi.fn(async (data: Buffer) => ({
    shouldReEncrypt: true,
    result: open(data),
  })),
};

vi.mock("electron", () => ({
  app: { isPackaged: false, getVersion: () => "0.0.0" },
  ipcMain: { handle: vi.fn() },
  shell: { openExternal: vi.fn(), openPath: vi.fn() },
  safeStorage,
}));

const { safeStorageCipher, createSecretStore } = await import("../../src/main/accounts/setup.ts");
const { loadOrCreateHostSecrets } = await import("../../src/main/host/secrets.ts");
const { WorkerEnvStore } = await import("../../src/main/host/worker-env.ts");

const syncApi = [
  safeStorage.isEncryptionAvailable,
  safeStorage.encryptString,
  safeStorage.decryptString,
];

beforeEach(() => {
  for (const fn of Object.values(safeStorage)) fn.mockClear();
});

describe("safeStorage cipher (async API, G3)", () => {
  it("seals and opens with the async calls only", async () => {
    expect(await safeStorageCipher.available()).toBe(true);
    const sealed = await safeStorageCipher.encrypt("secret-value");
    expect(sealed.toString("utf8")).not.toBe("secret-value");
    expect(await safeStorageCipher.decrypt(sealed)).toBe("secret-value");
    expect(safeStorage.isAsyncEncryptionAvailable).toHaveBeenCalled();
    expect(safeStorage.encryptStringAsync).toHaveBeenCalledWith("secret-value");
    expect(safeStorage.decryptStringAsync).toHaveBeenCalledWith(sealed);
    for (const fn of syncApi) expect(fn).not.toHaveBeenCalled();
  });

  it("reports no Keychain when the async encryptor is unavailable", async () => {
    safeStorage.isAsyncEncryptionAvailable.mockResolvedValueOnce(false);
    expect(await safeStorageCipher.available()).toBe(false);
  });

  it("opens secrets saved by the old sync API (desktop, host and worker files)", async () => {
    const dir = mkdtempSync(join(tmpdir(), "safe-storage-"));
    const b64 = (text: string) => legacy(text).toString("base64");
    // Files as the previous version (encryptString) wrote them.
    writeFileSync(
      join(dir, "desktop-secrets.json"),
      JSON.stringify({ "meta-app-secret": b64("META-OLD"), "linkedin-client-secret": null }),
    );
    const workerToken = "a".repeat(64);
    const vaultKey = "b".repeat(44);
    writeFileSync(
      join(dir, "host-secrets.json"),
      JSON.stringify({ "worker-token": b64(workerToken), "vault-key": b64(vaultKey) }),
    );
    writeFileSync(
      join(dir, "worker-env.json"),
      JSON.stringify({
        version: 1,
        values: {
          ELEVENLABS_API_KEY: { value: b64("el-old"), sealed: true, source: "settings" },
        },
      }),
    );

    const secrets = createSecretStore(dir);
    expect(await secrets.load("meta-app-secret")).toBe("META-OLD");
    expect(await secrets.load("linkedin-client-secret")).toBeNull();
    // The vault key is never regenerated: the old sealed value is what comes back.
    expect(await loadOrCreateHostSecrets(dir, safeStorageCipher)).toEqual({
      workerToken,
      vaultKey,
    });
    const env = new WorkerEnvStore(dir, safeStorageCipher);
    expect(await env.env()).toEqual({ ELEVENLABS_API_KEY: "el-old" });
    expect((await env.summary()).sealed).toBe(true);

    // A new save goes through the async API and still reads back.
    await secrets.save("cloudflare-tunnel-token", "t".repeat(48));
    expect(await secrets.load("cloudflare-tunnel-token")).toBe("t".repeat(48));
    for (const fn of syncApi) expect(fn).not.toHaveBeenCalled();
  });

  it("a Keychain refusal reads as a missing value, never a crash", async () => {
    const dir = mkdtempSync(join(tmpdir(), "safe-storage-"));
    writeFileSync(
      join(dir, "desktop-secrets.json"),
      JSON.stringify({ "meta-app-secret": legacy("X").toString("base64") }),
    );
    safeStorage.decryptStringAsync.mockRejectedValueOnce(new Error("user denied"));
    expect(await createSecretStore(dir).load("meta-app-secret")).toBeNull();
  });
});
