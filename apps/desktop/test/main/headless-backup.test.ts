// `Studio --backup-to=<yol>` (main/headless-backup.ts): the app's backup without a window, in
// temporary folders (never the owner's real state folder).
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  BACKUP_EXIT,
  backupToArg,
  CLOSE_STUDIO_MESSAGE,
  type HeadlessBackupDeps,
  isHeadlessBackup,
  reportLine,
  resolveDestination,
  runHeadlessBackup,
  studioRunningOutcome,
} from "../../src/main/headless-backup.ts";
import {
  type Archiver,
  type BackupSecrets,
  openBackup,
  persistedState,
} from "../../src/main/host/backup.ts";
import { HostLock, LOCK_FILE } from "../../src/main/host/lock.ts";

/** "Zips" a folder into one JSON file (the app uses macOS ditto), as backup.test.ts does. */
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

const SECRETS: BackupSecrets = {
  workerToken: "w".repeat(64),
  vaultKey: "v".repeat(44),
  ownerSecret: "o".repeat(64),
  instanceId: "inst-1234-5678",
};

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function temp(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  roots.push(dir);
  return dir;
}

function stateWithData(): string {
  const stateDir = temp("studio-headless-state-");
  const d1 = join(persistedState(stateDir), "d1", "miniflare-D1DatabaseObject");
  const blobs = join(persistedState(stateDir), "r2", "studio-media", "blobs");
  mkdirSync(d1, { recursive: true });
  mkdirSync(blobs, { recursive: true });
  writeFileSync(join(d1, "db.sqlite"), "db");
  writeFileSync(join(blobs, "blob-1"), "blob");
  return stateDir;
}

/** The real host lock, with a pid that is "alive" when the test says so. */
function lockFor(stateDir: string, alive: (pid: number) => boolean = () => false) {
  return new HostLock(
    stateDir,
    { pid: process.pid, mode: "packaged", version: "1.2.3" },
    { isAlive: alive, processStartedAt: () => null, now: Date.now },
  );
}

function setup(overrides: Partial<HeadlessBackupDeps> = {}) {
  const stateDir = overrides.stateDir ?? stateWithData();
  const out = temp("studio-headless-out-");
  const calls = { secrets: 0, leftovers: 0, logs: [] as string[] };
  const deps: HeadlessBackupDeps = {
    stateDir,
    version: "1.2.3",
    destination: join(out, "Studio-yedek.zip"),
    cwd: out,
    home: out,
    cloudMode: false,
    lock: lockFor(stateDir),
    hostFilePid: () => null,
    isAlive: () => false,
    ownPid: process.pid,
    stopLeftovers: async () => {
      calls.leftovers += 1;
    },
    readSecrets: async () => {
      calls.secrets += 1;
      return SECRETS;
    },
    cipher: null,
    archiver: asFolderZip,
    now: () => new Date("2026-12-07T21:00:00.000Z"),
    log: (message) => calls.logs.push(message),
    ...overrides,
  };
  return { deps, stateDir, out, calls };
}

describe("komut satırı", () => {
  it("reads --backup-to=<yol> and --backup-to <yol>", () => {
    const exe = "/Applications/Studio.app/Contents/MacOS/Studio";
    expect(backupToArg([exe, "--backup-to=/Volumes/Yedek/Studio.zip"])).toBe(
      "/Volumes/Yedek/Studio.zip",
    );
    expect(backupToArg([exe, "--backup-to", "/Volumes/Yedek/a b.zip"])).toBe(
      "/Volumes/Yedek/a b.zip",
    );
    expect(backupToArg([exe, "--backup-to"])).toBe("");
    expect(backupToArg([exe, "--backup-to="])).toBe("");
    expect(backupToArg([exe, "--backup-to", "--use-mock-keychain"])).toBe("");
    expect(backupToArg([exe])).toBeUndefined();
    expect(backupToArg([exe, "--self-test"])).toBeUndefined();
    expect(isHeadlessBackup([exe, "--backup-to="])).toBe(true);
    expect(isHeadlessBackup([exe, "--backup-tox=/a.zip"])).toBe(false);
  });

  it("checks the destination before anything else", () => {
    const out = temp("studio-headless-dest-");
    const stateDir = join(out, "Library", "Application Support", "Studio");
    mkdirSync(stateDir, { recursive: true });
    mkdirSync(join(out, "klasör.zip"));
    const at = { cwd: out, home: out, stateDir };
    expect(resolveDestination("Studio-yedek.zip", at)).toEqual({
      path: join(out, "Studio-yedek.zip"),
    });
    expect(resolveDestination("~/Studio-yedek.ZIP", at)).toEqual({
      path: join(out, "Studio-yedek.ZIP"),
    });
    expect(resolveDestination("  ", at)).toMatchObject({ error: expect.stringContaining("eksik") });
    expect(resolveDestination("/tmp/yedek.tar", at)).toMatchObject({
      error: expect.stringContaining(".zip ile bitmeli"),
    });
    expect(resolveDestination(join(out, "yok", "a.zip"), at)).toMatchObject({
      error: `Klasör bulunamadı: ${join(out, "yok")}`,
    });
    expect(resolveDestination(join(out, "klasör.zip"), at)).toMatchObject({
      error: expect.stringContaining("bir klasör"),
    });
    // Never inside Studio's own data folder (a restore replaces it); the disk ignores case.
    expect(resolveDestination(join(stateDir, "a.zip"), at)).toMatchObject({
      error: expect.stringContaining("veri klasörünün içine"),
    });
    expect(
      resolveDestination(join(out, "library", "application support", "studio", "a.zip"), at),
    ).toMatchObject({ error: expect.stringContaining("veri klasörünün içine") });
    // A folder next to it with a similar name is fine.
    mkdirSync(join(out, "Library", "Application Support", "Studio Yedekler"));
    expect(
      resolveDestination(
        join(out, "Library", "Application Support", "Studio Yedekler", "a.zip"),
        at,
      ),
    ).toHaveProperty("path");
  });

  it("prints one JSON line", () => {
    const line = reportLine(studioRunningOutcome().report);
    expect(line.endsWith("\n")).toBe(true);
    expect(line.trim().split("\n")).toHaveLength(1);
    expect(JSON.parse(line)).toEqual({
      ok: false,
      error: "running",
      message: CLOSE_STUDIO_MESSAGE,
    });
    expect(studioRunningOutcome().code).toBe(BACKUP_EXIT.running);
  });
});

describe("pencere olmadan yedek", () => {
  it("writes the same backup as Ayarlar → Yedekle, then lets the lock go", async () => {
    const t = setup();
    const outcome = await runHeadlessBackup(t.deps);
    const path = join(t.out, "Studio-yedek.zip");
    expect(outcome.code).toBe(BACKUP_EXIT.done);
    expect(outcome.report).toEqual({
      ok: true,
      path,
      bytes: statSync(path).size,
      createdAt: "2026-12-07T21:00:00.000Z",
      version: "1.2.3",
      message: `Yedek kaydedildi: ${path}. Dosya hesap anahtarlarını da içerir; güvenli bir yerde sakla.`,
    });
    expect(statSync(path).mode & 0o777).toBe(0o600);
    // It opens like any backup: the data, the keys (vault key included), the manifest.
    const opened = await openBackup(path, asFolderZip);
    try {
      expect(opened.secrets).toEqual(SECRETS);
      expect(opened.manifest).toMatchObject({ app: "Studio", version: "1.2.3" });
    } finally {
      opened.close();
    }
    expect(existsSync(join(t.stateDir, LOCK_FILE))).toBe(false);
    expect(t.calls.leftovers).toBe(0);
    expect(t.calls.logs).toEqual([
      `komut satırından yedek alındı: ${path} (${statSync(path).size} bayt)`,
    ]);
  });

  it("refuses while Studio runs the server on this state folder (exit 2)", async () => {
    const stateDir = stateWithData();
    writeFileSync(
      join(stateDir, LOCK_FILE),
      JSON.stringify({ pid: 4242, startedAt: null, mode: "packaged", version: "1.0.0" }),
    );
    const t = setup({ stateDir, lock: lockFor(stateDir, (pid) => pid === 4242) });
    const outcome = await runHeadlessBackup(t.deps);
    expect(outcome.code).toBe(BACKUP_EXIT.running);
    expect(outcome.report).toMatchObject({ ok: false, error: "running" });
    expect(outcome.report.message).toContain("işlem 4242");
    expect(outcome.report.message).toContain("Önce Studio'yu kapat");
    expect(existsSync(join(t.out, "Studio-yedek.zip"))).toBe(false);
    expect(t.calls.secrets).toBe(0);
    // The other app's lock is left as it was.
    expect(JSON.parse(readFileSync(join(stateDir, LOCK_FILE), "utf8")).pid).toBe(4242);
  });

  it("a lock left by a Studio that is gone is taken over", async () => {
    const stateDir = stateWithData();
    writeFileSync(join(stateDir, LOCK_FILE), JSON.stringify({ pid: 4242, startedAt: null }));
    const t = setup({ stateDir });
    expect((await runHeadlessBackup(t.deps)).code).toBe(BACKUP_EXIT.done);
    expect(existsSync(join(stateDir, LOCK_FILE))).toBe(false);
  });

  it("stops the server children a crashed Studio left running, before copying", async () => {
    let stopped = false;
    const t = setup({
      hostFilePid: () => 777,
      isAlive: () => false,
      stopLeftovers: async () => {
        stopped = true;
      },
      readSecrets: async () => {
        expect(stopped).toBe(true);
        return SECRETS;
      },
    });
    expect((await runHeadlessBackup(t.deps)).code).toBe(BACKUP_EXIT.done);
    expect(stopped).toBe(true);
    // host.json naming a live app (or this process): nothing is stopped.
    const alive = setup({ hostFilePid: () => 777, isAlive: () => true });
    await runHeadlessBackup(alive.deps);
    expect(alive.calls.leftovers).toBe(0);
    const own = setup({ hostFilePid: () => process.pid });
    await runHeadlessBackup(own.deps);
    expect(own.calls.leftovers).toBe(0);
  });

  it("cloud mode, no data, a bad path: exit 1, nothing written, no keys made", async () => {
    const cloud = setup({ cloudMode: true });
    expect(await runHeadlessBackup(cloud.deps)).toMatchObject({
      code: BACKUP_EXIT.failed,
      report: { ok: false, error: "cloud" },
    });
    expect(existsSync(join(cloud.stateDir, LOCK_FILE))).toBe(false);

    const empty = setup({ stateDir: temp("studio-headless-empty-") });
    expect(await runHeadlessBackup(empty.deps)).toMatchObject({
      code: BACKUP_EXIT.failed,
      report: { ok: false, error: "no-data", message: expect.stringContaining("bulunamadı") },
    });
    expect(empty.calls.secrets).toBe(0);
    expect(existsSync(join(empty.stateDir, LOCK_FILE))).toBe(false);

    const bad = setup({ destination: "/yok/olan/klasör/yedek.zip" });
    expect(await runHeadlessBackup(bad.deps)).toMatchObject({
      code: BACKUP_EXIT.failed,
      report: { ok: false, error: "usage" },
    });
    expect(bad.calls.secrets).toBe(0);
  });

  it("a failed write keeps the earlier backup at that path and lets the lock go", async () => {
    const t = setup({
      archiver: {
        ...asFolderZip,
        pack: async () => {
          throw new Error("disk dolu");
        },
      },
    });
    const path = join(t.out, "Studio-yedek.zip");
    writeFileSync(path, "dünkü yedek");
    const outcome = await runHeadlessBackup(t.deps);
    expect(outcome).toMatchObject({
      code: BACKUP_EXIT.failed,
      report: { ok: false, error: "failed", message: "Yedek alınamadı: disk dolu" },
    });
    expect(readFileSync(path, "utf8")).toBe("dünkü yedek");
    expect(existsSync(join(t.stateDir, LOCK_FILE))).toBe(false);
    // The next night's run replaces it.
    const next = setup({ stateDir: t.stateDir, destination: path });
    expect((await runHeadlessBackup(next.deps)).code).toBe(BACKUP_EXIT.done);
    expect(readFileSync(path, "utf8")).not.toBe("dünkü yedek");
  });
});
