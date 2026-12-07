// `Studio --backup-to=/tam/yol/Studio-yedek.zip`: the backup of Ayarlar → Gelişmiş → Yedekle
// (host/backup.ts `writeBackup`: the database, the media, the drafts, the settings and the keys,
// vault key included) without a window or a dialog — for a script or a scheduled task:
//
//   /Applications/Studio.app/Contents/MacOS/Studio --backup-to=/Volumes/Yedek/Studio-yedek.zip
//
// It prints one JSON line to stdout and exits 0 (written), 1 (not written) or 2 (Studio is open).
//
// It never stops a running Studio. An open app (the single-instance lock, index.ts) or another
// app running the host on the same state folder (`host.lock`, host/lock.ts) makes it refuse with
// "önce Studio'yu kapat": the running app has no channel to answer a command line, and a script
// should not stop the owner's live session (a chat turn, a render, a publish) to copy files.
// Children an app left behind after a crash are stopped first, exactly as the app's own start
// does (guards.stopLeftovers), so the database is copied while nothing writes to it.
//
// Electron-free (the lock, the keys and the archiver are injected), so it is tested on its own;
// headless-backup-app.ts wires it to Electron.
import { existsSync, statSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import {
  type Archiver,
  BackupError,
  type BackupSecrets,
  dittoArchiver,
  persistedState,
  writeBackup,
} from "./host/backup.ts";
import { expandTilde } from "./host/environment.ts";
import type { LockInfo, LockOutcome } from "./host/lock.ts";
import type { Cipher } from "./host/secrets.ts";

export const BACKUP_TO_ARG = "--backup-to";

/** The process's exit code. */
export const BACKUP_EXIT = { done: 0, failed: 1, running: 2 } as const;

export const CLOSE_STUDIO_MESSAGE =
  "Studio şu an açık. Önce Studio'yu kapat (⌘Q), sonra komutu yeniden çalıştır.";
export const CLOUD_MESSAGE =
  "Bulut kipinde veriler bulutta durur; bu Mac'ten yedeklenmez ve geri yüklenmez.";
export const NO_DATA_MESSAGE =
  "Yedeklenecek veritabanı bulunamadı (sunucu hiç çalışmamış olabilir).";

/**
 * The destination asked for on the command line (`--backup-to=<yol>` or `--backup-to <yol>`):
 * undefined when not asked, "" when the path is missing.
 */
export function backupToArg(argv: readonly string[] = process.argv): string | undefined {
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i] ?? "";
    if (arg === BACKUP_TO_ARG) {
      const next = argv[i + 1];
      return next !== undefined && !next.startsWith("-") ? next : "";
    }
    if (arg.startsWith(`${BACKUP_TO_ARG}=`)) return arg.slice(BACKUP_TO_ARG.length + 1);
  }
  return undefined;
}

export function isHeadlessBackup(argv: readonly string[] = process.argv): boolean {
  return backupToArg(argv) !== undefined;
}

/** What the command prints (one JSON line). */
export type HeadlessBackupReport =
  | {
      ok: true;
      path: string;
      bytes: number;
      createdAt: string;
      version: string;
      message: string;
    }
  | {
      ok: false;
      error: "usage" | "running" | "cloud" | "no-data" | "failed";
      message: string;
    };

export interface HeadlessBackupOutcome {
  code: number;
  report: HeadlessBackupReport;
}

/** The answer when another copy of the app holds the single-instance lock (index.ts). */
export function studioRunningOutcome(): HeadlessBackupOutcome {
  return {
    code: BACKUP_EXIT.running,
    report: { ok: false, error: "running", message: CLOSE_STUDIO_MESSAGE },
  };
}

/** The answer when the state folder's host lock is held. */
export function lockHeldOutcome(holder: LockInfo): HeadlessBackupOutcome {
  const who =
    holder.pid > 0
      ? `Bu veri klasörünü şu an bir Studio sunucusu kullanıyor (${holder.mode === "dev" ? "geliştirme kopyası" : "Studio uygulaması"}, işlem ${holder.pid}).`
      : "Bu veri klasöründe bir Studio sunucusu açılıyor.";
  return {
    code: BACKUP_EXIT.running,
    report: {
      ok: false,
      error: "running",
      message: `${who} Önce Studio'yu kapat, sonra komutu yeniden çalıştır.`,
    },
  };
}

/**
 * The zip's absolute path (`~/` and a relative path work from the shell's folder), or why it
 * cannot be written there: a `.zip` in a folder that exists, never inside Studio's own data
 * folder (a restore replaces it).
 */
export function resolveDestination(
  raw: string,
  input: { cwd: string; home: string; stateDir: string },
): { path: string } | { error: string } {
  const text = raw.trim();
  if (!text) {
    return {
      error: `Yedeğin yolu eksik. Örnek: ${BACKUP_TO_ARG}=/Users/ad/Belgeler/Studio-yedek.zip`,
    };
  }
  const path = resolve(input.cwd, expandTilde(text, input.home));
  if (!/\.zip$/i.test(path)) return { error: `Yedek dosyasının adı .zip ile bitmeli: ${path}` };
  const folder = dirname(path);
  let isFolder = false;
  try {
    isFolder = statSync(folder).isDirectory();
  } catch {
    isFolder = false;
  }
  if (!isFolder) return { error: `Klasör bulunamadı: ${folder}` };
  if (existsSync(path) && statSync(path).isDirectory()) {
    return { error: `Bu yol bir klasör, yedek dosyası değil: ${path}` };
  }
  // The Mac's disk ignores case: compare the way it does.
  const inside = relative(input.stateDir.toLowerCase(), path.toLowerCase());
  if (inside === "" || (!inside.startsWith("..") && !isAbsolute(inside))) {
    return { error: `Yedek, Studio'nun kendi veri klasörünün içine yazılamaz: ${path}` };
  }
  return { path };
}

export interface HeadlessBackupDeps {
  stateDir: string;
  version: string;
  /** The value of `--backup-to`. */
  destination: string;
  /** The shell's folder (a relative path starts here) and the home folder (`~/`). */
  cwd: string;
  home: string;
  /** Cloud mode: the data is in the cloud (refused, as the app's Yedekle refuses it). */
  cloudMode: boolean;
  /** The state folder's `host.lock` (host/lock.ts), held while the files are copied. */
  lock: { acquire(): LockOutcome; release(): void };
  /** The pid `host.json` names (the app that started the children), null when none. */
  hostFilePid(): number | null;
  isAlive(pid: number): boolean;
  ownPid: number;
  /** Stops children a crashed app left running on this state folder (guards.stopLeftovers). */
  stopLeftovers(): Promise<void>;
  /** The keys that belong with the data (as the app's Yedekle reads them). */
  readSecrets(): Promise<BackupSecrets>;
  cipher: Cipher | null;
  archiver?: Archiver;
  now?: () => Date;
  log?: (message: string) => void;
}

function message(error: unknown): string {
  if (error instanceof BackupError) return error.message;
  return error instanceof Error ? error.message : String(error);
}

/** Checks, takes the state folder's lock, stops leftovers, writes the zip, lets the lock go. */
export async function runHeadlessBackup(deps: HeadlessBackupDeps): Promise<HeadlessBackupOutcome> {
  const fail = (
    error: Exclude<HeadlessBackupReport, { ok: true }>["error"],
    text: string,
  ): HeadlessBackupOutcome => {
    deps.log?.(`komut satırından yedek alınamadı: ${text}`);
    return { code: BACKUP_EXIT.failed, report: { ok: false, error, message: text } };
  };
  const where = resolveDestination(deps.destination, deps);
  if ("error" in where) return fail("usage", where.error);
  if (deps.cloudMode) return fail("cloud", CLOUD_MESSAGE);

  const outcome = deps.lock.acquire();
  if (outcome.kind === "held") {
    const refused = lockHeldOutcome(outcome.holder);
    deps.log?.(`komut satırından yedek alınmadı: ${refused.report.message}`);
    return refused;
  }
  try {
    // Children of an app that is gone (a crash, a force quit) may still write to the database.
    const previous = deps.hostFilePid();
    if (previous !== null && previous !== deps.ownPid && !deps.isAlive(previous)) {
      await deps.stopLeftovers();
    }
    // Checked before the keys are read: reading them creates missing ones.
    if (!existsSync(join(persistedState(deps.stateDir), "d1"))) {
      return fail("no-data", NO_DATA_MESSAGE);
    }
    const now = deps.now?.() ?? new Date();
    await writeBackup({
      stateDir: deps.stateDir,
      secrets: await deps.readSecrets(),
      destination: where.path,
      version: deps.version,
      archiver: deps.archiver ?? dittoArchiver,
      now,
      cipher: deps.cipher,
    });
    const bytes = statSync(where.path).size;
    deps.log?.(`komut satırından yedek alındı: ${where.path} (${bytes} bayt)`);
    return {
      code: BACKUP_EXIT.done,
      report: {
        ok: true,
        path: where.path,
        bytes,
        createdAt: now.toISOString(),
        version: deps.version,
        message: `Yedek kaydedildi: ${where.path}. Dosya hesap anahtarlarını da içerir; güvenli bir yerde sakla.`,
      },
    };
  } catch (error) {
    return fail("failed", `Yedek alınamadı: ${message(error)}`);
  } finally {
    deps.lock.release();
  }
}

/** The report as the one line the command prints. */
export function reportLine(report: HeadlessBackupReport): string {
  return `${JSON.stringify(report)}\n`;
}
