// `Studio --backup-to=<yol>` inside Electron (index.ts): no window, no Dock icon, the app's own
// state folder, Keychain key and host lock, then headless-backup.ts does the work.
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { app } from "electron";
import { createSecretStore, safeStorageCipher } from "./accounts/setup.ts";
import { CloudAccount } from "./cloud/account.ts";
import {
  BACKUP_EXIT,
  type HeadlessBackupOutcome,
  isHeadlessBackup,
  reportLine,
  runHeadlessBackup,
  studioRunningOutcome,
} from "./headless-backup.ts";
import { stateDirectory } from "./host/environment.ts";
import * as guards from "./host/guards.ts";
import { chooseLayout } from "./host/layout.ts";
import { HostLock, realLockDeps } from "./host/lock.ts";
import {
  loadOrCreateHostSecrets,
  loadOrCreateInstanceId,
  loadOrCreateOwnerSecret,
  readHostFile,
} from "./host/secrets.ts";
import { MainLog } from "./main-log.ts";

/** Ayarlar → Gelişmiş → Depo klasörü (dev builds only; "" = the checkout the build runs from). */
function repoSetting(stateDir: string): string {
  try {
    const raw = JSON.parse(readFileSync(join(stateDir, "desktop-settings.json"), "utf8")) as {
      repoPath?: unknown;
    };
    return typeof raw.repoPath === "string" ? raw.repoPath : "";
  } catch {
    return "";
  }
}

/**
 * `--backup-to`: Studio open (the single-instance lock is held) → refused at once; else the
 * backup, then exit. A Studio opened while the backup runs hands over to this copy (the lock is
 * held) and is opened again, as it was asked for, once the backup is written.
 */
export function startHeadlessBackup(destination: string): void {
  // The open app's "second-instance" ignores this copy (app.ts): its window is not raised.
  if (!app.requestSingleInstanceLock({ backupTo: true })) {
    finish(studioRunningOutcome());
    return;
  }
  let reopen: string[] | null = null;
  app.on("second-instance", (_event, argv) => {
    if (!isHeadlessBackup(argv)) reopen = argv;
  });
  void runHeadlessBackupApp(destination)
    .catch(
      (error: unknown): HeadlessBackupOutcome => ({
        code: BACKUP_EXIT.failed,
        report: {
          ok: false,
          error: "failed",
          message: `Yedek alınamadı: ${error instanceof Error ? error.message : String(error)}`,
        },
      }),
    )
    .then((outcome) => {
      const argv: string[] | null = reopen;
      if (argv?.[0]) app.relaunch({ execPath: argv[0], args: argv.slice(1) });
      finish(outcome);
    });
}

/** Prints the one JSON line, then exits with the outcome's code (stdout to a pipe is async). */
function finish(outcome: HeadlessBackupOutcome): void {
  process.stdout.write(reportLine(outcome.report), () => app.exit(outcome.code));
}

/** Runs the backup once the app is ready (the Keychain key needs it); never opens a window. */
async function runHeadlessBackupApp(destination: string): Promise<HeadlessBackupOutcome> {
  // No window is ever made: nothing to quit on.
  app.on("window-all-closed", () => undefined);
  await app.whenReady();
  app.dock?.hide();
  const stateDir = stateDirectory();
  const mainLog = new MainLog(join(stateDir, "logs", "desktop.log"));
  const cloud = new CloudAccount({
    stateDir,
    secrets: createSecretStore(stateDir),
    computerName: () => "",
  });
  const hostDirOverride = process.env.STUDIO_HOST_DIR;
  const mode = app.isPackaged || hostDirOverride ? "packaged" : "dev";
  const lock = new HostLock(
    stateDir,
    { pid: process.pid, mode, version: app.getVersion() },
    realLockDeps(guards.isAlive),
  );
  return runHeadlessBackup({
    stateDir,
    version: app.getVersion(),
    destination,
    cwd: process.cwd(),
    home: homedir(),
    cloudMode: cloud.active(),
    lock,
    hostFilePid: () => readHostFile(stateDir)?.pid ?? null,
    isAlive: guards.isAlive,
    ownPid: process.pid,
    stopLeftovers: async () => {
      const layout = chooseLayout({
        isPackaged: app.isPackaged,
        resourcesPath: process.resourcesPath,
        appPath: app.getAppPath(),
        stateDir,
        repoSetting: repoSetting(stateDir),
        hostDirOverride,
      });
      if (layout) await guards.stopLeftovers(layout, stateDir);
    },
    readSecrets: async () => {
      const sealed = await loadOrCreateHostSecrets(stateDir, safeStorageCipher);
      return {
        workerToken: sealed.workerToken,
        vaultKey: sealed.vaultKey,
        ownerSecret: loadOrCreateOwnerSecret(stateDir),
        instanceId: loadOrCreateInstanceId(stateDir),
      };
    },
    cipher: safeStorageCipher,
    log: (message) => mainLog.write("info", message),
  });
}
