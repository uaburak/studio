// Studio's own updates: electron-updater over the GitHub releases of uaburak/studio
// (electron-builder.config.cjs `publish`; scripts/release.mjs uploads `latest-mac.yml` /
// `latest.yml`, the zip / installer and their blockmaps). Squirrel.Mac installs on a Mac (it only
// takes an update signed like the running app: Developer ID, team Q6GDNC3V8B), the NSIS installer
// on Windows (unsigned; latest.yml's sha512 is still checked).
//
// ~15 s after launch, then once a day (an hourly tick catches a day missed while the Mac slept,
// and so does waking it). A found update downloads by itself; once it is in, the top bar shows
// "Yeniden başlat ve güncelle" and the app menu's "Güncellemeleri denetle…" becomes "Yeniden
// başlat ve güncelle". Nothing is forced: quitting installs it too (`autoInstallOnAppQuit`).
// A background check never shows anything (failures are logged); a check the owner asked for
// (menu, Ayarlar → Hakkında) shows its progress and answer in the top bar's pill — never a
// dialog. The repository is private for now: GitHub answers 404 without a token, and that is
// shown as a calm "Güncelleme kaynağına şu an ulaşılamıyor", not an error box.
//
// "Yeniden başlat ve güncelle" is Studio's normal quit (the open post's draft written, the host's
// tunnel, worker, gateway and API stopped: app.ts `shutdown`), whose last step, instead of
// `app.exit`, hands over to the updater (`exitForUpdate`).
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { app, type IpcMain, powerMonitor } from "electron";
import { UPDATES_IPC, type UpdaterStatus, type UpdateState } from "../shared/updates.ts";

/** What we use of electron-updater's `autoUpdater` (a fake in tests). */
export interface AutoUpdaterLike {
  autoDownload: boolean;
  autoInstallOnAppQuit: boolean;
  on(event: string, listener: (...args: never[]) => void): unknown;
  checkForUpdates(): Promise<unknown> | null;
  quitAndInstall(isSilent?: boolean, isForceRunAfter?: boolean): void;
}

export const FIRST_CHECK_MS = 15_000;
export const CHECK_EVERY_MS = 24 * 60 * 60 * 1000;
export const TICK_MS = 60 * 60 * 1000;
/** A restart asked this long ago no longer turns a later quit (⌘Q) into "install and reopen". */
export const RESTART_INTENT_MS = 30_000;

export interface Gate {
  packaged: boolean;
  platform: NodeJS.Platform;
  /** Windows: installed by the NSIS installer (its uninstaller next to Studio.exe). */
  nsis: boolean;
  /** STUDIO_DISABLE_UPDATES=1 (tests, a copy that must stay on its version). */
  disabled: boolean;
}

/** Why the updater stays off (Turkish, shown in Ayarlar), or null when it runs. */
export function updaterBlocked(g: Gate): string | null {
  if (!g.packaged) return "Geliştirme kopyası: güncellemeler yalnızca kurulu Studio'da denetlenir.";
  if (g.disabled) return "Güncellemeler kapalı (STUDIO_DISABLE_UPDATES).";
  if (g.platform === "win32") {
    if (!g.nsis) return "Bu kopya kurucuyla kurulmamış: yeni sürümü kurucuyla kur.";
    return null;
  }
  if (g.platform !== "darwin") return "Bu sistemde otomatik güncelleme yok.";
  return null;
}

/**
 * A failed check in the owner's words. GitHub answers 404 for a private repository (no token in
 * the app) and for one without releases yet: both are "the source is not reachable now".
 */
export function describeUpdateError(error: unknown): string {
  // The message and the code only: a stack's frames ("listOnTimeout") would match anything.
  const code = (error as { code?: unknown } | null)?.code;
  const text =
    error instanceof Error
      ? `${error.message} ${typeof code === "string" ? code : ""}`
      : String(error);
  if (
    /\b404\b|HttpError: 404|Not Found|Cannot find (latest|channel)|No published versions/i.test(
      text,
    )
  ) {
    return "Güncelleme kaynağına şu an ulaşılamıyor.";
  }
  if (
    /ENOTFOUND|EAI_AGAIN|ECONNREFUSED|ECONNRESET|ETIMEDOUT|ENETUNREACH|net::ERR_|socket hang up|timeout/i.test(
      text,
    )
  ) {
    return "İnternete ulaşılamadı; bağlantıyı denetleyip yeniden dene.";
  }
  if (/code signature|signature|codesign/i.test(text)) {
    return "İndirilen güncellemenin imzası doğrulanamadı; kurulmadı.";
  }
  return "Güncelleme denetlenemedi; sonra yeniden denenecek.";
}

/** What happens outside the state machine: the window and the menu told, the quit. */
export interface UpdaterHost {
  changed(status: UpdaterStatus): void;
  /** Studio's normal quit (`app.quit()`: draft flush, host shutdown, app.ts). */
  quit(): void;
  /** The quit's work is done (host stopped): install and open again. */
  install(updater: AutoUpdaterLike): void;
  log(level: "info" | "warn", message: string): void;
  now(): number;
}

type Version = { version?: string } | undefined;

export class Updater {
  private state: UpdateState = { kind: "idle" };
  private manual = false;
  private lastCheck = Number.NEGATIVE_INFINITY;
  private checkedAt: string | null = null;
  private restartAskedAt = Number.NEGATIVE_INFINITY;
  private restartRequested = false;
  private timers: ReturnType<typeof setTimeout>[] = [];

  constructor(
    private readonly updater: AutoUpdaterLike | null,
    private readonly host: UpdaterHost,
    private readonly current: string,
    readonly blocked: string | null,
  ) {
    if (!updater || blocked) return;
    updater.autoDownload = true;
    updater.autoInstallOnAppQuit = true;
    updater.on("update-available", (info: Version) =>
      this.set({ kind: "downloading", percent: 0, version: info?.version ?? null }),
    );
    updater.on("download-progress", (p: { percent?: number } | undefined) => {
      const version = this.state.kind === "downloading" ? this.state.version : null;
      const percent = Math.max(0, Math.min(100, Math.round(p?.percent ?? 0)));
      this.set({ kind: "downloading", percent, version });
    });
    updater.on("update-not-available", () => {
      this.finished();
      this.set({ kind: "upToDate", version: this.current });
    });
    updater.on("update-downloaded", (info: Version) => {
      this.finished();
      const version =
        info?.version ?? (this.state.kind === "downloading" ? this.state.version : null) ?? "";
      this.set({ kind: "ready", version });
      this.host.log("info", `güncelleme indirildi: ${version}`);
    });
    updater.on("error", (error: unknown) => this.failed(error));
  }

  get enabled(): boolean {
    return !!this.updater && !this.blocked;
  }

  status(): UpdaterStatus {
    return {
      enabled: this.enabled,
      disabledReason: this.enabled ? null : (this.blocked ?? "Güncelleyici yüklenemedi."),
      state: this.state,
      manual: this.manual,
      current: this.current,
      checkedAt: this.checkedAt,
    };
  }

  /** The schedule: the first check soon after launch, then whenever a day has gone by. */
  start(): void {
    if (!this.enabled) return;
    const first = setTimeout(() => void this.check(false), FIRST_CHECK_MS);
    const tick = setInterval(() => this.checkIfDue(), TICK_MS);
    first.unref?.();
    tick.unref?.();
    this.timers.push(first, tick);
  }

  stop(): void {
    for (const t of this.timers) clearTimeout(t);
    this.timers = [];
  }

  /** The hourly tick, and the Mac waking up. */
  checkIfDue(): void {
    if (this.host.now() - this.lastCheck >= CHECK_EVERY_MS) void this.check(false);
  }

  /** "Güncellemeleri denetle" (manual) or the schedule. */
  async check(manual: boolean): Promise<void> {
    if (!this.updater || !this.enabled) return;
    const kind = this.state.kind;
    // Already downloaded: the answer is the same ("Yeniden başlat ve güncelle").
    if (kind === "ready") {
      if (manual) {
        this.manual = true;
        this.host.changed(this.status());
      }
      return;
    }
    // One at a time: a manual check while one runs only makes its progress shown.
    if (kind === "checking" || kind === "downloading") {
      if (manual && !this.manual) {
        this.manual = true;
        this.host.changed(this.status());
      }
      return;
    }
    this.manual = manual;
    this.lastCheck = this.host.now();
    this.set({ kind: "checking" });
    try {
      await this.updater.checkForUpdates();
    } catch (error) {
      this.failed(error);
    }
  }

  private finished(): void {
    this.checkedAt = new Date(this.host.now()).toISOString();
  }

  private failed(error: unknown): void {
    const message = describeUpdateError(error);
    const raw = error instanceof Error ? error.message : String(error);
    this.host.log("warn", `güncelleme: ${message} (${raw.split("\n")[0]?.slice(0, 300)})`);
    // An update already in stays ready; the same failure comes twice (the promise and the event).
    if (this.state.kind === "ready" || this.state.kind === "error" || this.state.kind === "idle")
      return;
    this.finished();
    // A background check stays quiet; the next one tries again.
    this.set(this.manual ? { kind: "error", message } : { kind: "idle" });
  }

  /** The pill or the menu: Studio's normal quit; its last step installs and reopens. */
  restart(): void {
    if (this.state.kind !== "ready") return;
    this.restartRequested = true;
    this.restartAskedAt = this.host.now();
    this.host.log("info", "güncelleme için yeniden başlatılıyor");
    this.host.quit();
  }

  /**
   * `before-quit`: a quit that is not ours (⌘Q much later, after a cancelled restart) installs
   * on quit as usual but does not reopen.
   */
  beforeQuit(): void {
    if (this.host.now() - this.restartAskedAt > RESTART_INTENT_MS) this.restartRequested = false;
  }

  /** Whether the quit under way is "Yeniden başlat ve güncelle". */
  get restarting(): boolean {
    return this.restartRequested && this.state.kind === "ready";
  }

  /**
   * The quit's last step (app.ts `shutdown`, after the host stopped): true when the updater takes
   * over the exit (the caller then must not `app.exit`).
   */
  exitForUpdate(): boolean {
    if (!this.updater || !this.restarting) return false;
    this.restartRequested = false;
    this.stop();
    this.host.install(this.updater);
    return true;
  }

  private set(state: UpdateState): void {
    this.state = state;
    this.host.changed(this.status());
  }
}

// --- the app's one updater ------------------------------------------------------------------------

export interface UpdaterControl {
  status(): UpdaterStatus;
  onChange(listener: (status: UpdaterStatus) => void): () => void;
  check(): void;
  restart(): void;
  /** app.ts: whether this quit is a restart for an update (so the host's stop is not skipped). */
  readonly restarting: boolean;
  /** app.ts `shutdown`'s last step: `if (!updates.exitForUpdate()) app.exit(0)`. */
  exitForUpdate(): boolean;
  stop(): void;
}

function gate(): Gate {
  const win = process.platform === "win32";
  return {
    packaged: app.isPackaged,
    platform: process.platform,
    nsis: win && existsSync(join(dirname(process.execPath), `Uninstall ${app.getName()}.exe`)),
    disabled: process.env.STUDIO_DISABLE_UPDATES === "1",
  };
}

/**
 * Started once the app is ready (app.ts). The IPC for the window is registered at once (its
 * answers wait for electron-updater, loaded only when the updater runs); `send` reaches the main
 * window.
 */
export function startUpdater(input: {
  ipcMain: IpcMain;
  send: (channel: string, ...args: unknown[]) => boolean;
  log: (level: "info" | "warn" | "error", message: string) => void;
}): UpdaterControl {
  const listeners = new Set<(status: UpdaterStatus) => void>();
  const blocked = updaterBlocked(gate());
  const host: UpdaterHost = {
    changed: (status) => {
      input.send(UPDATES_IPC.changed, status);
      for (const fn of listeners) fn(status);
    },
    quit: () => app.quit(),
    install: (u) => {
      input.log("info", "güncelleme kuruluyor, Studio yeniden açılacak");
      u.quitAndInstall(true, true);
      // Squirrel.Mac relaunches once it has the update; should it never answer, Studio still
      // ends (the update then installs at the next quit).
      setTimeout(() => app.exit(0), 30_000).unref();
    },
    log: (level, message) => input.log(level, message),
    now: () => Date.now(),
  };
  // Until electron-updater is loaded (for good when the updater is off): idle, no checks.
  let instance = new Updater(null, host, app.getVersion(), blocked);

  const ready = (async () => {
    if (blocked) return;
    try {
      const { autoUpdater } = await import("electron-updater");
      autoUpdater.logger = {
        info: (m: unknown) => input.log("info", `güncelleyici: ${String(m)}`),
        warn: (m: unknown) => input.log("warn", `güncelleyici: ${String(m)}`),
        error: (m: unknown) => input.log("warn", `güncelleyici: ${String(m).split("\n")[0]}`),
        debug: () => {},
      };
      if (process.platform === "win32") {
        // The NSIS installer is unsigned (electron-builder.config.cjs `verifyUpdateCodeSignature:
        // false`): no publisher to match. The download's sha512 from latest.yml is still checked.
        (
          autoUpdater as unknown as { verifyUpdateCodeSignature: () => Promise<null> }
        ).verifyUpdateCodeSignature = async () => null;
      }
      instance = new Updater(
        autoUpdater as unknown as AutoUpdaterLike,
        host,
        app.getVersion(),
        null,
      );
      app.on("before-quit", () => instance.beforeQuit());
      powerMonitor.on("resume", () => instance.checkIfDue());
      instance.start();
      host.changed(instance.status());
    } catch (error) {
      input.log("warn", `güncelleyici yüklenemedi: ${(error as Error).message}`);
    }
  })();

  input.ipcMain.handle(UPDATES_IPC.get, async () => {
    await ready;
    return instance.status();
  });
  input.ipcMain.handle(UPDATES_IPC.check, async () => {
    await ready;
    await instance.check(true);
    return instance.status();
  });
  input.ipcMain.handle(UPDATES_IPC.restart, async () => {
    await ready;
    instance.restart();
  });

  return {
    status: () => instance.status(),
    onChange: (fn) => {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
    check: () => void ready.then(() => instance.check(true)),
    restart: () => instance.restart(),
    get restarting() {
      return instance.restarting;
    },
    exitForUpdate: () => instance.exitForUpdate(),
    stop: () => instance.stop(),
  };
}

/** The one-line summary Ayarlar and the phone show ("Güncellemeler otomatik denetlenir."). */
export function updatesNote(status: UpdaterStatus): string {
  if (!status.enabled) return status.disabledReason ?? "Otomatik güncelleme kapalı.";
  switch (status.state.kind) {
    case "ready":
      return `Studio ${status.state.version} indirildi: yeniden başlatınca kurulur.`;
    case "downloading":
      return `Yeni sürüm indiriliyor (%${status.state.percent}).`;
    case "checking":
      return "Güncellemeler denetleniyor…";
    case "error":
      return status.state.message;
    default:
      return "Güncellemeler otomatik denetlenir.";
  }
}
