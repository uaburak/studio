// Copies of the owner's data (G5, G6).
//
// - Before every start applies D1 migrations, the host copies the D1 database (sqlite + -wal +
//   -shm; nothing runs at that point, so the copy is consistent) to
//   `backups/auto/<time>/d1` and keeps the newest AUTO_SNAPSHOTS_KEPT.
// - Ayarlar → Gelişmiş → Yedekle writes one zip with the D1 database, the R2 objects (media),
//   the vault key, the worker token, the owner secret and the Mac's host id; "Yedekten geri
//   yükle" puts them back. Both run while the host's children are stopped (consistent files);
//   a restore first saves the current data as `backups/before-restore-<time>.zip`.
//   The zip holds the vault key in plain text (it has to work on another Mac, whose Keychain
//   cannot open this one's), so it is written 0600 and the UI says to keep it somewhere safe.
import { execFile } from "node:child_process";
import {
  chmodSync,
  copyFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, win32 } from "node:path";
import { system32 } from "./platform.ts";
import { type Cipher, writeSecretFile } from "./secrets.ts";

export const BACKUP_FORMAT_VERSION = 2;
export const BACKUP_FORMAT = BACKUP_FORMAT_VERSION;
export const AUTO_SNAPSHOTS_KEPT = 5;
/** Folder name inside the zip. */
const ROOT_NAME = "Studio-yedek";
/** The parts of wrangler's persist folder that hold the owner's data. */
const DATA_PARTS = ["d1", "r2"] as const;
const DESKTOP_PLAIN_FILES = ["desktop-accounts.json", "desktop-settings.json"] as const;
const WORKER_ENV_FILE = "worker-env.json";
const DESKTOP_SECRETS_FILE = "desktop-secrets.json";
const ALL_DESKTOP_FILES = [...DESKTOP_PLAIN_FILES, WORKER_ENV_FILE, DESKTOP_SECRETS_FILE] as const;
/**
 * Secrets that belong to this computer, never to its data: the Google directory's session and
 * install id (a copy restored on another computer would take this one's place in the directory).
 */
const COMPUTER_BOUND_SECRETS = ["directory-session", "directory-install-id"] as const;

export class BackupError extends Error {}

export interface BackupSecrets {
  workerToken: string;
  vaultKey: string;
  ownerSecret: string;
  instanceId: string;
}

export interface BackupManifest {
  format: number;
  app: "Studio";
  createdAt: string;
  version: string;
}

/** Zip in / out (macOS `ditto` / Windows `tar.exe` in the app; a folder copy in tests). */
export interface Archiver {
  pack(folder: string, zip: string): Promise<void>;
  unpack(zip: string, into: string): Promise<void>;
}

function ditto(args: string[]): Promise<void> {
  return new Promise((resolve, reject) => {
    execFile("/usr/bin/ditto", args, { timeout: 10 * 60_000 }, (error, _stdout, stderr) => {
      if (error) reject(new BackupError(`ditto: ${String(stderr || error.message).trim()}`));
      else resolve();
    });
  });
}

export const macDittoArchiver: Archiver = {
  pack: (folder, zip) => ditto(["-c", "-k", "--sequesterRsrc", "--keepParent", folder, zip]),
  unpack: (zip, into) => ditto(["-x", "-k", zip, into]),
};

/**
 * Windows' own `tar.exe` (bsdtar, in System32 since Windows 10 1803) arguments: `-a` picks the
 * zip format from the `.zip` name; the folder itself is the zip's root, like ditto's
 * `--keepParent`.
 */
export function windowsTarArgs(op: "pack" | "unpack", a: string, b: string): string[] {
  return op === "pack"
    ? ["-a", "-c", "-f", b, "-C", win32.dirname(a), win32.basename(a)]
    : ["-x", "-f", a, "-C", b];
}

function windowsTar(args: string[]): Promise<void> {
  return new Promise((resolve, reject) => {
    execFile(
      system32("tar.exe"),
      args,
      { timeout: 10 * 60_000, windowsHide: true },
      (error, _stdout, stderr) => {
        if (error) reject(new BackupError(`tar: ${String(stderr || error.message).trim()}`));
        else resolve();
      },
    );
  });
}

export const windowsTarArchiver: Archiver = {
  pack: (folder, zip) => windowsTar(windowsTarArgs("pack", folder, zip)),
  unpack: (zip, into) => windowsTar(windowsTarArgs("unpack", zip, into)),
};

/** The platform's zip tool: macOS `ditto` (as before), Windows `tar.exe`. */
export const dittoArchiver: Archiver =
  process.platform === "win32" ? windowsTarArchiver : macDittoArchiver;

/** wrangler's `--persist-to` folder (v3 layout). */
export function persistedState(stateDir: string): string {
  return join(stateDir, "api", "state", "v3");
}

/**
 * C-01: deletes the request traces wrangler dev's local tracing wrote under the persist folder in
 * older builds (1.2 GB in a week, never pruned). The host turns it off now
 * (`X_LOCAL_OBSERVABILITY=false`), so the folder only holds old traces. Runs before the children start; never throws (a
 * missing folder is fine, a failure is logged and the start goes on). True when it was removed.
 */
export function removeObservabilityTraces(
  stateDir: string,
  log: (message: string) => void = (message) => console.warn(message),
): boolean {
  const folder = join(persistedState(stateDir), "observability");
  try {
    if (!existsSync(folder)) return false;
    rmSync(folder, { recursive: true, force: true });
    log(`host: eski istek izleri silindi (${folder})`);
    return true;
  } catch (error) {
    log(`host: eski istek izleri silinemedi (${folder}): ${(error as Error).message}`);
    return false;
  }
}

export function backupsFolder(stateDir: string): string {
  return join(stateDir, "backups");
}

/** `2026-11-18T17-05-00-123Z`: sorts by time, safe in file names. */
export function stamp(now: Date): string {
  return now.toISOString().replace(/[:.]/g, "-");
}

const SNAPSHOT_NAME = /^\d{4}-\d{2}-\d{2}T[\d-]+Z(-\d+)?$/;

/** G5: a copy of the D1 database before migrations (null on a first run: nothing to copy). */
export function snapshotDatabase(
  stateDir: string,
  now: Date = new Date(),
  keep: number = AUTO_SNAPSHOTS_KEPT,
): string | null {
  const source = join(persistedState(stateDir), "d1");
  if (!existsSync(source)) return null;
  const root = join(backupsFolder(stateDir), "auto");
  mkdirSync(root, { recursive: true, mode: 0o700 });
  let target = join(root, stamp(now));
  for (let n = 1; existsSync(target); n++) target = join(root, `${stamp(now)}-${n}`);
  cpSync(source, join(target, "d1"), { recursive: true });
  pruneSnapshots(root, keep);
  return target;
}

/** Deletes all but the newest `keep` snapshots (other files in the folder are left alone). */
export function pruneSnapshots(root: string, keep: number): void {
  const names = readdirSync(root)
    .filter((name) => SNAPSHOT_NAME.test(name))
    .sort();
  for (const name of names.slice(0, Math.max(0, names.length - keep))) {
    rmSync(join(root, name), { recursive: true, force: true });
  }
}

async function backupWorkerEnv(
  sourceFile: string,
  destFile: string,
  cipher: Cipher | null,
): Promise<void> {
  const rawText = readFileSync(sourceFile, "utf8");
  if (!cipher || !(await cipher.available())) {
    writeFileSync(destFile, rawText, { mode: 0o600 });
    return;
  }
  const parsed = JSON.parse(rawText) as {
    version?: unknown;
    values?: Record<string, { value?: unknown; sealed?: unknown; source?: unknown }>;
    removed?: unknown;
    imported?: unknown;
  };
  const values: Record<string, { value: string; sealed: boolean; source: string }> = {};
  for (const [name, entry] of Object.entries(parsed.values ?? {})) {
    if (!entry || typeof entry.value !== "string" || typeof entry.sealed !== "boolean") continue;
    const plain = entry.sealed
      ? await cipher.decrypt(Buffer.from(entry.value, "base64"))
      : entry.value;
    values[name] = {
      value: plain,
      sealed: false,
      source: entry.source === "settings" ? "settings" : "env-file",
    };
  }
  const unsealed = {
    version: 1,
    values,
    ...(Array.isArray(parsed.removed) ? { removed: parsed.removed } : {}),
    ...(parsed.imported ? { imported: parsed.imported } : {}),
  };
  writeFileSync(destFile, `${JSON.stringify(unsealed, null, 2)}\n`, { mode: 0o600 });
}

async function restoreWorkerEnv(
  sourceFile: string,
  destFile: string,
  cipher: Cipher | null,
): Promise<void> {
  const rawText = readFileSync(sourceFile, "utf8");
  if (!cipher || !(await cipher.available())) {
    writeSecretFile(destFile, rawText);
    return;
  }
  const parsed = JSON.parse(rawText) as {
    version?: unknown;
    values?: Record<string, { value?: unknown; sealed?: unknown; source?: unknown }>;
    removed?: unknown;
    imported?: unknown;
  };
  const values: Record<string, { value: string; sealed: boolean; source: string }> = {};
  for (const [name, entry] of Object.entries(parsed.values ?? {})) {
    if (!entry || typeof entry.value !== "string" || typeof entry.sealed !== "boolean") continue;
    const sealedValue = entry.sealed
      ? entry.value
      : (await cipher.encrypt(entry.value)).toString("base64");
    values[name] = {
      value: sealedValue,
      sealed: true,
      source: entry.source === "settings" ? "settings" : "env-file",
    };
  }
  const resealed = {
    version: 1,
    values,
    ...(Array.isArray(parsed.removed) ? { removed: parsed.removed } : {}),
    ...(parsed.imported ? { imported: parsed.imported } : {}),
  };
  writeSecretFile(destFile, `${JSON.stringify(resealed, null, 2)}\n`);
}

async function backupDesktopSecrets(
  sourceFile: string,
  destFile: string,
  cipher: Cipher | null,
): Promise<void> {
  const rawText = readFileSync(sourceFile, "utf8");
  const parsed = JSON.parse(rawText) as Record<string, unknown>;
  for (const name of COMPUTER_BOUND_SECRETS) delete parsed?.[name];
  if (!cipher || !(await cipher.available())) {
    writeFileSync(destFile, `${JSON.stringify(parsed ?? {}, null, 2)}\n`, { mode: 0o600 });
    return;
  }
  const values: Record<string, string | null> = {};
  for (const [name, stored] of Object.entries(parsed ?? {})) {
    if (stored === null) {
      values[name] = null;
    } else if (typeof stored === "string") {
      values[name] = await cipher.decrypt(Buffer.from(stored, "base64"));
    }
  }
  writeFileSync(destFile, `${JSON.stringify({ __unsealed: 1, values }, null, 2)}\n`, {
    mode: 0o600,
  });
}

async function restoreDesktopSecrets(
  sourceFile: string,
  destFile: string,
  cipher: Cipher | null,
  /** The secrets file this computer had before the restore (its own entries are kept). */
  currentFile: string = destFile,
): Promise<void> {
  const rawText = readFileSync(sourceFile, "utf8");
  const parsed = JSON.parse(rawText) as Record<string, unknown>;
  // This computer's own (still sealed with its key) survive the restore; a backup's never land.
  const kept: Record<string, string> = {};
  try {
    const current = JSON.parse(readFileSync(currentFile, "utf8")) as Record<string, unknown>;
    for (const name of COMPUTER_BOUND_SECRETS) {
      const value = current?.[name];
      if (typeof value === "string") kept[name] = value;
    }
  } catch {
    // no secrets file yet
  }
  if (parsed?.__unsealed === 1 && parsed.values && typeof parsed.values === "object") {
    const sealing = cipher ? await cipher.available() : false;
    const values = parsed.values as Record<string, unknown>;
    const out: Record<string, string | null> = {};
    for (const [name, plain] of Object.entries(values)) {
      if ((COMPUTER_BOUND_SECRETS as readonly string[]).includes(name)) continue;
      if (plain === null) {
        out[name] = null;
      } else if (typeof plain === "string") {
        out[name] = sealing && cipher ? (await cipher.encrypt(plain)).toString("base64") : plain;
      }
    }
    writeSecretFile(destFile, `${JSON.stringify({ ...out, ...kept }, null, 2)}\n`);
    return;
  }
  for (const name of COMPUTER_BOUND_SECRETS) delete parsed?.[name];
  writeSecretFile(destFile, `${JSON.stringify({ ...(parsed ?? {}), ...kept }, null, 2)}\n`);
}

/** Writes a backup zip of `stateDir`'s data and `secrets` to `destination` (0600). */
export async function writeBackup(input: {
  stateDir: string;
  secrets: BackupSecrets;
  destination: string;
  version: string;
  archiver?: Archiver;
  now?: Date;
  cipher?: Cipher | null;
}): Promise<void> {
  const archiver = input.archiver ?? dittoArchiver;
  const staging = mkdtempSync(join(tmpdir(), "studio-backup-"));
  try {
    const root = join(staging, ROOT_NAME);
    mkdirSync(root, { mode: 0o700 });
    const state = persistedState(input.stateDir);
    for (const part of DATA_PARTS) {
      const from = join(state, part);
      if (existsSync(from)) cpSync(from, join(root, "state", part), { recursive: true });
    }
    if (!existsSync(join(root, "state", "d1"))) {
      throw new BackupError("Yedeklenecek veritabanı bulunamadı (sunucu hiç çalışmamış olabilir).");
    }
    const draftsDir = join(input.stateDir, "drafts");
    if (existsSync(draftsDir)) {
      const draftEntries = readdirSync(draftsDir, { withFileTypes: true }).filter(
        (e) => e.isFile() && e.name.endsWith(".draft"),
      );
      if (draftEntries.length > 0) {
        const destDrafts = join(root, "drafts");
        mkdirSync(destDrafts, { recursive: true, mode: 0o700 });
        for (const entry of draftEntries) {
          const dst = join(destDrafts, entry.name);
          copyFileSync(join(draftsDir, entry.name), dst);
          chmodSync(dst, 0o600);
        }
      }
    }
    const desktopRoot = join(root, "desktop");
    for (const name of DESKTOP_PLAIN_FILES) {
      const from = join(input.stateDir, name);
      if (existsSync(from)) {
        mkdirSync(desktopRoot, { recursive: true, mode: 0o700 });
        copyFileSync(from, join(desktopRoot, name));
      }
    }
    const workerEnvFile = join(input.stateDir, WORKER_ENV_FILE);
    if (existsSync(workerEnvFile)) {
      mkdirSync(desktopRoot, { recursive: true, mode: 0o700 });
      await backupWorkerEnv(
        workerEnvFile,
        join(desktopRoot, WORKER_ENV_FILE),
        input.cipher ?? null,
      );
    }
    const desktopSecretsFile = join(input.stateDir, DESKTOP_SECRETS_FILE);
    if (existsSync(desktopSecretsFile)) {
      mkdirSync(desktopRoot, { recursive: true, mode: 0o700 });
      await backupDesktopSecrets(
        desktopSecretsFile,
        join(desktopRoot, DESKTOP_SECRETS_FILE),
        input.cipher ?? null,
      );
    }
    writeFileSync(join(root, "secrets.json"), `${JSON.stringify(input.secrets, null, 2)}\n`, {
      mode: 0o600,
    });
    const manifest: BackupManifest = {
      format: BACKUP_FORMAT_VERSION,
      app: "Studio",
      createdAt: (input.now ?? new Date()).toISOString(),
      version: input.version,
    };
    writeFileSync(join(root, "manifest.json"), `${JSON.stringify(manifest, null, 2)}\n`);
    const zip = join(staging, "backup.zip");
    await archiver.pack(root, zip);
    const tmp = `${input.destination}.${process.pid}.tmp`;
    copyFileSync(zip, tmp);
    chmodSync(tmp, 0o600);
    renameSync(tmp, input.destination);
  } finally {
    rmSync(staging, { recursive: true, force: true });
  }
}

export interface OpenedBackup {
  manifest: BackupManifest;
  secrets: BackupSecrets;
  /** The backup's `state` folder (d1, r2). */
  state: string;
  /** The backup's `desktop` folder (v2+: settings, accounts, worker-env, desktop-secrets). */
  desktop: string | null;
  /** The backup's `drafts` folder (v2+: `*.draft`). */
  drafts: string | null;
  /** Removes the unpacked copy. */
  close(): void;
}

function isText(value: unknown): value is string {
  return typeof value === "string" && value.length > 0;
}

/** Unpacks and checks a backup zip (nothing in the state folder changes). */
export async function openBackup(
  zip: string,
  archiver: Archiver = dittoArchiver,
): Promise<OpenedBackup> {
  const staging = mkdtempSync(join(tmpdir(), "studio-restore-"));
  const close = () => rmSync(staging, { recursive: true, force: true });
  try {
    await archiver.unpack(zip, staging);
    const root = join(staging, ROOT_NAME);
    const manifest = JSON.parse(
      readFileSync(join(root, "manifest.json"), "utf8"),
    ) as BackupManifest;
    if (
      manifest?.app !== "Studio" ||
      (manifest.format !== 1 && manifest.format !== BACKUP_FORMAT_VERSION)
    ) {
      throw new Error("manifest");
    }
    const raw = JSON.parse(
      readFileSync(join(root, "secrets.json"), "utf8"),
    ) as Partial<BackupSecrets>;
    if (
      !isText(raw.workerToken) ||
      !isText(raw.vaultKey) ||
      !isText(raw.ownerSecret) ||
      !isText(raw.instanceId)
    ) {
      throw new Error("secrets");
    }
    const state = join(root, "state");
    if (!existsSync(join(state, "d1"))) throw new Error("d1");
    const desktop = existsSync(join(root, "desktop")) ? join(root, "desktop") : null;
    const drafts = existsSync(join(root, "drafts")) ? join(root, "drafts") : null;
    return {
      manifest,
      secrets: {
        workerToken: raw.workerToken,
        vaultKey: raw.vaultKey,
        ownerSecret: raw.ownerSecret,
        instanceId: raw.instanceId,
      },
      state,
      desktop,
      drafts,
      close,
    };
  } catch {
    close();
    throw new BackupError("Bu dosya bir Studio yedeği değil ya da bozuk.");
  }
}

function writePlainFileAtomic(file: string, content: Buffer): void {
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, content);
  renameSync(tmp, file);
}

/**
 * Puts the backup's D1, R2, working drafts and (for v2+) desktop settings/secrets in place of the
 * current ones (the host must be stopped). The current folders and files are moved aside first and
 * moved back if copying fails; with `keepIn` they stay there afterwards (when they could not be
 * saved as a backup zip).
 */
export async function installBackupData(
  stateDir: string,
  backup: OpenedBackup,
  now: Date = new Date(),
  keepIn?: string,
  cipher: Cipher | null = null,
): Promise<void> {
  const state = persistedState(stateDir);
  mkdirSync(state, { recursive: true });
  const aside = keepIn ?? join(state, `.before-restore-${stamp(now)}`);
  mkdirSync(aside, { recursive: true, mode: 0o700 });
  const moved: string[] = [];
  let movedDrafts = false;
  const movedDesktop: string[] = [];
  const draftsPath = join(stateDir, "drafts");
  const tmpDrafts = join(stateDir, `.drafts-restore-${process.pid}-${stamp(now)}`);
  const isV2 = backup.manifest.format >= 2;
  try {
    for (const part of DATA_PARTS) {
      if (existsSync(join(state, part))) {
        renameSync(join(state, part), join(aside, part));
        moved.push(part);
      }
    }
    if (existsSync(draftsPath)) {
      renameSync(draftsPath, join(aside, "drafts"));
      movedDrafts = true;
    }
    if (isV2) {
      const asideDesktop = join(aside, "desktop");
      mkdirSync(asideDesktop, { recursive: true, mode: 0o700 });
      for (const name of ALL_DESKTOP_FILES) {
        if (existsSync(join(stateDir, name))) {
          renameSync(join(stateDir, name), join(asideDesktop, name));
          movedDesktop.push(name);
        }
      }
    }
    for (const part of DATA_PARTS) {
      const from = join(backup.state, part);
      if (existsSync(from)) cpSync(from, join(state, part), { recursive: true });
    }
    if (backup.drafts && existsSync(backup.drafts)) {
      const draftEntries = readdirSync(backup.drafts, { withFileTypes: true }).filter(
        (e) => e.isFile() && e.name.endsWith(".draft"),
      );
      if (draftEntries.length > 0) {
        mkdirSync(tmpDrafts, { recursive: true, mode: 0o700 });
        for (const entry of draftEntries) {
          const dst = join(tmpDrafts, entry.name);
          copyFileSync(join(backup.drafts, entry.name), dst);
          chmodSync(dst, 0o600);
        }
        renameSync(tmpDrafts, draftsPath);
      }
    }
    if (isV2 && backup.desktop && existsSync(backup.desktop)) {
      for (const name of DESKTOP_PLAIN_FILES) {
        const from = join(backup.desktop, name);
        if (existsSync(from)) writePlainFileAtomic(join(stateDir, name), readFileSync(from));
      }
      const fromWorkerEnv = join(backup.desktop, WORKER_ENV_FILE);
      if (existsSync(fromWorkerEnv)) {
        await restoreWorkerEnv(fromWorkerEnv, join(stateDir, WORKER_ENV_FILE), cipher);
      }
      const fromSecrets = join(backup.desktop, DESKTOP_SECRETS_FILE);
      if (existsSync(fromSecrets)) {
        // This computer's own secrets were set aside with the rest; they come back.
        await restoreDesktopSecrets(
          fromSecrets,
          join(stateDir, DESKTOP_SECRETS_FILE),
          cipher,
          join(aside, "desktop", DESKTOP_SECRETS_FILE),
        );
      }
    }
  } catch (error) {
    rmSync(tmpDrafts, { recursive: true, force: true });
    for (const part of DATA_PARTS) rmSync(join(state, part), { recursive: true, force: true });
    for (const part of moved) renameSync(join(aside, part), join(state, part));
    rmSync(draftsPath, { recursive: true, force: true });
    if (movedDrafts && existsSync(join(aside, "drafts"))) {
      renameSync(join(aside, "drafts"), draftsPath);
    }
    if (isV2) {
      for (const name of ALL_DESKTOP_FILES) rmSync(join(stateDir, name), { force: true });
      for (const name of movedDesktop) {
        renameSync(join(aside, "desktop", name), join(stateDir, name));
      }
    }
    rmSync(aside, { recursive: true, force: true });
    throw new BackupError(`Yedek yerine konamadı: ${(error as Error).message}`);
  }
  if (!keepIn) rmSync(aside, { recursive: true, force: true });
}
