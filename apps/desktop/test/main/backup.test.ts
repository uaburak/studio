import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { AppIdsStore } from "../../src/main/accounts/apps-store.ts";
import { FileSecretStore } from "../../src/main/accounts/secrets.ts";
import { BackupService, type BackupServiceDeps } from "../../src/main/backup-service.ts";
import { DraftStore } from "../../src/main/drafts.ts";
import {
  type Archiver,
  BACKUP_FORMAT_VERSION,
  type BackupSecrets,
  installBackupData,
  openBackup,
  persistedState,
  removeObservabilityTraces,
  snapshotDatabase,
  writeBackup,
} from "../../src/main/host/backup.ts";
import type { Cipher } from "../../src/main/host/secrets.ts";
import { WorkerEnvStore } from "../../src/main/host/worker-env.ts";
import { defaultSettings, SettingsStore } from "../../src/main/settings.ts";

/** "Zips" a folder into one JSON file (the app uses macOS ditto). */
const asFolderZip: Archiver = {
  async pack(folder, zip) {
    const files: Record<string, string> = {};
    const walk = (dir: string, rel: string) => {
      for (const name of readdirSync(dir)) {
        const path = join(dir, name);
        const key = rel ? `${rel}/${name}` : name;
        if (statSync(path).isDirectory()) walk(path, key);
        else files[key] = readFileSync(path).toString("base64");
      }
    };
    walk(folder, basename(folder));
    writeFileSync(zip, JSON.stringify(files));
  },
  async unpack(zip, into) {
    const files = JSON.parse(readFileSync(zip, "utf8")) as Record<string, string>;
    for (const [key, data] of Object.entries(files)) {
      const path = join(into, key);
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, Buffer.from(data, "base64"));
    }
  },
};

function stateWithData(label: string): string {
  const stateDir = mkdtempSync(join(tmpdir(), "studio-state-"));
  const d1 = join(persistedState(stateDir), "d1", "miniflare-D1DatabaseObject");
  const blobs = join(persistedState(stateDir), "r2", "studio-media", "blobs");
  mkdirSync(d1, { recursive: true });
  mkdirSync(blobs, { recursive: true });
  writeFileSync(join(d1, "db.sqlite"), `db-${label}`);
  writeFileSync(join(d1, "db.sqlite-wal"), `wal-${label}`);
  writeFileSync(join(blobs, "blob-1"), `blob-${label}`);
  return stateDir;
}

const SECRETS: BackupSecrets = {
  workerToken: "w".repeat(64),
  vaultKey: "v".repeat(44),
  ownerSecret: "o".repeat(64),
  instanceId: "inst-1234-5678",
};

describe("automatic database copy before migrations (G5)", () => {
  it("copies sqlite, wal and shm, and keeps the newest five", () => {
    const stateDir = stateWithData("a");
    for (let i = 0; i < 7; i++) {
      snapshotDatabase(stateDir, new Date(Date.UTC(2026, 10, 18, 10, i)));
    }
    const root = join(stateDir, "backups", "auto");
    const kept = readdirSync(root).sort();
    expect(kept).toHaveLength(5);
    expect(kept[0]).toBe("2026-11-18T10-02-00-000Z");
    const copy = join(root, kept[4] ?? "", "d1", "miniflare-D1DatabaseObject");
    expect(readFileSync(join(copy, "db.sqlite"), "utf8")).toBe("db-a");
    expect(readFileSync(join(copy, "db.sqlite-wal"), "utf8")).toBe("wal-a");
    expect(statSync(join(stateDir, "backups", "auto")).mode & 0o777).toBe(0o700);
  });

  it("does nothing on a first run and never overwrites a copy made in the same millisecond", () => {
    const empty = mkdtempSync(join(tmpdir(), "studio-state-"));
    expect(snapshotDatabase(empty)).toBeNull();
    const stateDir = stateWithData("b");
    const at = new Date("2026-11-18T10:00:00.000Z");
    const first = snapshotDatabase(stateDir, at);
    const second = snapshotDatabase(stateDir, at);
    expect(second).not.toBe(first);
    expect(readdirSync(join(stateDir, "backups", "auto"))).toHaveLength(2);
  });
});

describe("old request traces (C-01)", () => {
  it("deletes the observability folder and keeps the data next to it", () => {
    const stateDir = stateWithData("t");
    const traces = join(persistedState(stateDir), "observability");
    mkdirSync(join(traces, "2026-11-20"), { recursive: true });
    writeFileSync(join(traces, "2026-11-20", "batch.jsonl"), "{}\n");
    const log = vi.fn();
    expect(removeObservabilityTraces(stateDir, log)).toBe(true);
    expect(existsSync(traces)).toBe(false);
    expect(log).toHaveBeenCalledWith(expect.stringContaining("silindi"));
    const d1 = join(persistedState(stateDir), "d1", "miniflare-D1DatabaseObject", "db.sqlite");
    expect(readFileSync(d1, "utf8")).toBe("db-t");
    expect(existsSync(join(persistedState(stateDir), "r2", "studio-media", "blobs"))).toBe(true);
  });

  it("is quiet when there is nothing to delete", () => {
    const log = vi.fn();
    expect(removeObservabilityTraces(mkdtempSync(join(tmpdir(), "studio-state-")), log)).toBe(
      false,
    );
    expect(log).not.toHaveBeenCalled();
  });

  it("logs and goes on when the folder cannot be deleted", () => {
    const stateDir = stateWithData("u");
    const traces = join(persistedState(stateDir), "observability");
    mkdirSync(join(traces, "day"), { recursive: true });
    writeFileSync(join(traces, "day", "batch.jsonl"), "{}\n");
    chmodSync(join(traces, "day"), 0o500);
    const log = vi.fn();
    try {
      expect(() => removeObservabilityTraces(stateDir, log)).not.toThrow();
      expect(log).toHaveBeenCalledWith(expect.stringContaining("silinemedi"));
    } finally {
      chmodSync(join(traces, "day"), 0o700);
    }
  });
});

describe("backup files (G6)", () => {
  it("round-trips data and keys and refuses anything else", async () => {
    const stateDir = stateWithData("a");
    const out = mkdtempSync(join(tmpdir(), "studio-out-"));
    const zip = join(out, "yedek.zip");
    await writeBackup({
      stateDir,
      secrets: SECRETS,
      destination: zip,
      version: "0.1.0",
      archiver: asFolderZip,
    });
    const opened = await openBackup(zip, asFolderZip);
    expect(opened.secrets).toEqual(SECRETS);
    expect(opened.manifest).toMatchObject({
      app: "Studio",
      format: BACKUP_FORMAT_VERSION,
      version: "0.1.0",
    });
    expect(BACKUP_FORMAT_VERSION).toBe(2);
    expect(readFileSync(join(opened.state, "r2", "studio-media", "blobs", "blob-1"), "utf8")).toBe(
      "blob-a",
    );
    opened.close();

    const notBackup = join(out, "other.zip");
    writeFileSync(notBackup, "hello");
    await expect(openBackup(notBackup, asFolderZip)).rejects.toThrow("Studio yedeği değil");
  });

  it("backs up and restores v2 desktop settings, accounts, worker-env, desktop-secrets (across Keychains) and drafts", async () => {
    const cipherA: Cipher = {
      available: async () => true,
      encrypt: async (t) => Buffer.from(`macA:${t}`, "utf8"),
      decrypt: async (b) => {
        const s = b.toString("utf8");
        if (!s.startsWith("macA:")) throw new Error("wrong keychain A");
        return s.slice(5);
      },
    };
    const cipherB: Cipher = {
      available: async () => true,
      encrypt: async (t) => Buffer.from(`macB:${t}`, "utf8"),
      decrypt: async (b) => {
        const s = b.toString("utf8");
        if (!s.startsWith("macB:")) throw new Error("wrong keychain B");
        return s.slice(5);
      },
    };

    const source = stateWithData("mac-a");
    // 1. Settings
    const sourceSettings = new SettingsStore(
      join(source, "desktop-settings.json"),
      defaultSettings("/repo"),
    );
    sourceSettings.update({
      ownerName: "Burak",
      remoteHostname: "studio.burak.dev",
      appearance: "dark",
    });
    // 2. App IDs
    await new AppIdsStore(join(source, "desktop-accounts.json")).set({
      metaAppId: "123456",
      linkedInClientId: "li-client",
    });
    // 3. Desktop secrets (sealed with Keychain A)
    const sourceSecrets = new FileSecretStore(join(source, "desktop-secrets.json"), cipherA);
    await sourceSecrets.save("meta-app-secret", "META-S3CRET");
    await sourceSecrets.save("linkedin-client-secret", "LI-S3CRET");
    await sourceSecrets.save("cloudflare-tunnel-token", "t".repeat(48));
    // This computer's Google directory session and install id never go into a backup.
    await sourceSecrets.save("directory-session", "sds_SOURCE");
    await sourceSecrets.save("directory-install-id", "install-of-mac-a");
    // 4. Worker env (sealed with Keychain A, plus a removed key)
    const sourceWorkerEnv = new WorkerEnvStore(source, cipherA);
    await sourceWorkerEnv.set("ELEVENLABS_API_KEY", "el-secret-key");
    sourceWorkerEnv.remove("GEMINI_API_KEY");
    // 5. Drafts
    const sourceDrafts = new DraftStore(join(source, "drafts"));
    sourceDrafts.save({
      contentId: "post-42",
      baseVersion: 2,
      baseVersionId: "v2",
      savedAt: 1_700_000_000_000,
      baseHash: "a".repeat(64),
      docHash: "b".repeat(64),
      bundle: new Uint8Array([9, 8, 7, 6]),
    });

    const zip = join(mkdtempSync(join(tmpdir(), "studio-out-")), "v2.zip");
    await writeBackup({
      stateDir: source,
      secrets: SECRETS,
      destination: zip,
      version: "0.2.0",
      archiver: asFolderZip,
      cipher: cipherA,
    });

    // Restore onto Mac B (different Keychain B, with stale draft & settings that must be replaced).
    const target = stateWithData("mac-b");
    const targetSettings = new SettingsStore(
      join(target, "desktop-settings.json"),
      defaultSettings("/repo"),
    );
    targetSettings.update({ ownerName: "Eski" });
    // Mac B's own directory install id survives the restore.
    await new FileSecretStore(join(target, "desktop-secrets.json"), cipherB).save(
      "directory-install-id",
      "install-of-mac-b",
    );
    const targetDrafts = new DraftStore(join(target, "drafts"));
    targetDrafts.save({
      contentId: "stale-post",
      baseVersion: 1,
      baseVersionId: "v1",
      savedAt: 1_700_000_000_000,
      baseHash: null,
      docHash: null,
      bundle: new Uint8Array([1, 2]),
    });

    let reloaded = false;
    const { svc } = service(target, {
      chooseBackup: async () => zip,
      cipher: cipherB,
      onAfterRestore: () => {
        targetSettings.reload();
        reloaded = true;
      },
    });
    const res = await svc.restore();
    expect(res.status, res.message).toBe("done");
    expect(reloaded).toBe(true);

    // Settings reloaded in memory
    expect(targetSettings.get()).toMatchObject({
      ownerName: "Burak",
      remoteHostname: "studio.burak.dev",
      appearance: "dark",
    });
    // Accounts restored
    expect(await new AppIdsStore(join(target, "desktop-accounts.json")).get()).toEqual({
      metaAppId: "123456",
      linkedInClientId: "li-client",
    });
    // Desktop secrets re-sealed with Keychain B
    const restoredSecrets = new FileSecretStore(join(target, "desktop-secrets.json"), cipherB);
    expect(await restoredSecrets.load("meta-app-secret")).toBe("META-S3CRET");
    expect(await restoredSecrets.load("linkedin-client-secret")).toBe("LI-S3CRET");
    expect(await restoredSecrets.load("cloudflare-tunnel-token")).toBe("t".repeat(48));
    expect(await restoredSecrets.load("directory-session")).toBeNull();
    expect(await restoredSecrets.load("directory-install-id")).toBe("install-of-mac-b");
    // Worker env re-sealed with Keychain B, keeping `removed`
    const restoredWorkerEnv = new WorkerEnvStore(target, cipherB);
    expect(await restoredWorkerEnv.env()).toEqual({ ELEVENLABS_API_KEY: "el-secret-key" });
    expect(await restoredWorkerEnv.toEnv()).toEqual({
      ELEVENLABS_API_KEY: "el-secret-key",
      GEMINI_API_KEY: "",
    });
    // Drafts atomically replaced: `stale-post` gone, `post-42` present
    expect(targetDrafts.load("stale-post")).toBeNull();
    expect(targetDrafts.load("post-42")).toMatchObject({
      contentId: "post-42",
      baseVersion: 2,
      bundle: new Uint8Array([9, 8, 7, 6]),
    });
  });

  it("accepts format v1 backups on restore and clears stale drafts", async () => {
    const out = mkdtempSync(join(tmpdir(), "studio-v1-"));
    const v1Root = join(out, "Studio-yedek");
    mkdirSync(join(v1Root, "state", "d1"), { recursive: true });
    writeFileSync(join(v1Root, "state", "d1", "db.sqlite"), "v1-db");
    writeFileSync(join(v1Root, "secrets.json"), JSON.stringify(SECRETS));
    writeFileSync(
      join(v1Root, "manifest.json"),
      JSON.stringify({
        format: 1,
        app: "Studio",
        createdAt: "2026-11-10T00:00:00.000Z",
        version: "0.1.0",
      }),
    );
    const v1Zip = join(out, "legacy-v1.zip");
    await asFolderZip.pack(v1Root, v1Zip);

    const target = stateWithData("current");
    const drafts = new DraftStore(join(target, "drafts"));
    drafts.save({
      contentId: "stale-from-v2",
      baseVersion: 1,
      baseVersionId: null,
      savedAt: 1_700_000_000_000,
      baseHash: null,
      docHash: null,
      bundle: new Uint8Array([5, 5]),
    });
    const opened = await openBackup(v1Zip, asFolderZip);
    expect(opened.manifest.format).toBe(1);
    await installBackupData(target, opened);
    opened.close();
    expect(readFileSync(join(persistedState(target), "d1", "db.sqlite"), "utf8")).toBe("v1-db");
    expect(drafts.load("stale-from-v2")).toBeNull();
    expect(existsSync(join(target, "drafts"))).toBe(false);
  });

  it("refuses to write a backup of a Mac without data", async () => {
    const empty = mkdtempSync(join(tmpdir(), "studio-state-"));
    await expect(
      writeBackup({
        stateDir: empty,
        secrets: SECRETS,
        destination: join(empty, "x.zip"),
        version: "1",
        archiver: asFolderZip,
      }),
    ).rejects.toThrow("bulunamadı");
  });
});

function service(stateDir: string, overrides: Partial<BackupServiceDeps> = {}) {
  const applied: BackupSecrets[] = [];
  const stops: string[] = [];
  const deps: BackupServiceDeps = {
    stateDir,
    version: "0.1.0",
    withStoppedHost: async (message, task) => {
      stops.push(message);
      return task();
    },
    readSecrets: async () => SECRETS,
    applySecrets: async (s) => {
      applied.push(s);
    },
    chooseDestination: vi.fn(async () => null),
    chooseBackup: vi.fn(async () => null),
    archiver: asFolderZip,
    now: () => new Date("2026-11-18T12:00:00.000Z"),
    ...overrides,
  };
  return { svc: new BackupService(deps), applied, stops, deps };
}

describe("Yedekle / Yedekten geri yükle", () => {
  it("does nothing when the dialog is cancelled", async () => {
    const { svc, stops } = service(stateWithData("a"));
    expect(await svc.backup()).toEqual({ status: "cancelled", message: "" });
    expect(await svc.restore()).toEqual({ status: "cancelled", message: "" });
    expect(stops).toEqual([]);
  });

  it("backs up while the host is paused", async () => {
    const stateDir = stateWithData("a");
    const zip = join(mkdtempSync(join(tmpdir(), "studio-out-")), "y.zip");
    const { svc, stops, deps } = service(stateDir, { chooseDestination: async () => zip });
    const result = await svc.backup();
    expect(result.status).toBe("done");
    expect(result.message).toContain(zip);
    expect(stops).toEqual(["Yedekleniyor"]);
    expect((await openBackup(zip, deps.archiver)).secrets).toEqual(SECRETS);
  });

  it("restores: keeps the current data aside, puts the backup in place, applies its keys", async () => {
    const source = stateWithData("old-mac");
    const zip = join(mkdtempSync(join(tmpdir(), "studio-out-")), "y.zip");
    await writeBackup({
      stateDir: source,
      secrets: { ...SECRETS, instanceId: "old-mac-instance" },
      destination: zip,
      version: "0.1.0",
      archiver: asFolderZip,
    });

    const stateDir = stateWithData("current");
    const { svc, applied, stops } = service(stateDir, { chooseBackup: async () => zip });
    const result = await svc.restore();
    expect(result.status, result.message).toBe("done");
    expect(stops).toEqual(["Yedek geri yükleniyor"]);
    expect(applied).toEqual([{ ...SECRETS, instanceId: "old-mac-instance" }]);
    const d1 = join(persistedState(stateDir), "d1", "miniflare-D1DatabaseObject");
    expect(readFileSync(join(d1, "db.sqlite"), "utf8")).toBe("db-old-mac");
    const blobs = join(persistedState(stateDir), "r2", "studio-media", "blobs");
    expect(readFileSync(join(blobs, "blob-1"), "utf8")).toBe("blob-old-mac");
    // The data it replaced was saved as a backup first.
    const previous = join(stateDir, "backups", "before-restore-2026-11-18T12-00-00-000Z.zip");
    expect(existsSync(previous)).toBe(true);
    expect(result.message).toContain(previous);
    const kept = await openBackup(previous, asFolderZip);
    expect(
      readFileSync(join(kept.state, "d1", "miniflare-D1DatabaseObject", "db.sqlite"), "utf8"),
    ).toBe("db-current");
    kept.close();
    // No leftovers of the swap.
    expect(readdirSync(persistedState(stateDir)).sort()).toEqual(["d1", "r2"]);
  });

  it("restores even when the current keys cannot be opened, keeping the current data", async () => {
    const source = stateWithData("old-mac");
    const zip = join(mkdtempSync(join(tmpdir(), "studio-out-")), "y.zip");
    await writeBackup({
      stateDir: source,
      secrets: SECRETS,
      destination: zip,
      version: "0.1.0",
      archiver: asFolderZip,
    });
    const stateDir = stateWithData("current");
    const { svc, applied } = service(stateDir, {
      chooseBackup: async () => zip,
      readSecrets: () => {
        throw new Error("Şifreli anahtar (vault-key) çözülemedi.");
      },
    });
    const result = await svc.restore();
    expect(result.status, result.message).toBe("done");
    expect(applied).toHaveLength(1);
    const kept = join(stateDir, "backups", "before-restore-2026-11-18T12-00-00-000Z");
    expect(result.message).toContain(kept);
    expect(readFileSync(join(kept, "d1", "miniflare-D1DatabaseObject", "db.sqlite"), "utf8")).toBe(
      "db-current",
    );
    const d1 = join(persistedState(stateDir), "d1", "miniflare-D1DatabaseObject");
    expect(readFileSync(join(d1, "db.sqlite"), "utf8")).toBe("db-old-mac");
  });

  it("says so when the file is not a backup, and touches nothing", async () => {
    const stateDir = stateWithData("current");
    const bad = join(mkdtempSync(join(tmpdir(), "studio-out-")), "bad.zip");
    writeFileSync(bad, "x");
    const { svc, applied, stops } = service(stateDir, { chooseBackup: async () => bad });
    const result = await svc.restore();
    expect(result.status).toBe("failed");
    expect(result.message).toContain("Studio yedeği değil");
    expect(stops).toEqual([]);
    expect(applied).toEqual([]);
  });

  it("reports a host that cannot be paused", async () => {
    const stateDir = stateWithData("a");
    const zip = join(mkdtempSync(join(tmpdir(), "studio-out-")), "y.zip");
    const { svc } = service(stateDir, {
      chooseDestination: async () => zip,
      withStoppedHost: async () => {
        throw new Error("Sunucu başka bir Studio uygulamasında çalışıyor.");
      },
    });
    const result = await svc.backup();
    expect(result).toEqual({
      status: "failed",
      message: "Yedek alınamadı: Sunucu başka bir Studio uygulamasında çalışıyor.",
    });
  });
});
