// Electron main process: the window (Claude Code style: hidden inset title bar, traffic lights
// in the unified top bar, sidebar vibrancy), the local host supervisor, settings, the menu,
// notifications, backups and the typed IPC the preload exposes. Started by index.ts only in the
// copy of the app that holds the single-instance lock.
import { hostname } from "node:os";
import { join } from "node:path";
import {
  app,
  BrowserWindow,
  dialog,
  ipcMain,
  Menu,
  Notification,
  nativeTheme,
  net,
  session,
  shell,
} from "electron";
import { ACCOUNTS_IPC } from "../shared/accounts-ipc.ts";
import { CANVAS_RUNNER_PAGE } from "../shared/canvas-runner.ts";
import {
  CLOUD_IPC,
  type CloudInviteAcceptInput,
  type CloudInviteInput,
  type CloudLoginInput,
  type CloudResult,
  type CloudRole,
  type CloudView,
  DEFAULT_CLOUD_URL,
  DEV_RELAUNCH_MESSAGE,
} from "../shared/cloud-ipc.ts";
import { DRAFTS_IPC } from "../shared/drafts.ts";
import { DESIGNER_FONTS_IPC, FONTS_IPC, WOFF2_MAX_BYTES } from "../shared/fonts.ts";
import {
  type DesktopSettings,
  IPC,
  type MenuCommand,
  type NoticeInput,
  type SettingsPatch,
} from "../shared/ipc.ts";
import { MEDIA_IPC } from "../shared/media-ipc.ts";
import { SYSTEM_IPC } from "../shared/system-ipc.ts";
import { WORKER_AUTH_IPC, type WorkerAuthResult } from "../shared/worker-auth-ipc.ts";
import { validateTunnelToken } from "./accounts/ipc.ts";
import { waitForCallback } from "./accounts/loopback.ts";
import type { AccountsService } from "./accounts/service.ts";
import { createSecretStore, safeStorageCipher, setupAccounts } from "./accounts/setup.ts";
import { ActivityNotices, getOwnerJson, nodeActivitySocket } from "./activity-notices.ts";
import { BackupService } from "./backup-service.ts";
import { CanvasExecutor, nodeHubSocket } from "./canvas/executor.ts";
import { CanvasRunnerWindow } from "./canvas/runner-window.ts";
import { CanvasSessionServer, withCanvasSessions } from "./canvas/session-server.ts";
import { CloudAccount } from "./cloud/account.ts";
import { CloudLink } from "./cloud/link.ts";
import { writeCloudMarker } from "./cloud/marker.ts";
import { CloudMedia, prefetchRequestArg } from "./cloud/media.ts";
import { ReauthBroker } from "./cloud/reauth.ts";
import type { ApiTarget, CloudApiTarget } from "./cloud/target.ts";
import { cloudSocketOrigin, needsCloudAuth } from "./cloud/url.ts";
import { brandFilesArg, DesignerFonts, loadWecraFonts, textArg } from "./designer-fonts.ts";
import { directoryUrl, registerDirectoryIpc } from "./directory/ipc.ts";
import { DirectoryService, platformOf } from "./directory/service.ts";
import { DraftStore } from "./drafts.ts";
import { RendererFlush } from "./flush.ts";
import { FontFiles, FontLister } from "./fonts.ts";
import { isHeadlessBackup } from "./headless-backup.ts";
import { createHost } from "./host/create-host.ts";
import { computerName, defaultRepoPath, macUserName, stateDirectory } from "./host/environment.ts";
import type { HostConfiguration } from "./host/local-host.ts";
import {
  loadOrCreateHostSecrets,
  loadOrCreateInstanceId,
  loadOrCreateOwnerSecret,
  writeHostSecrets,
  writeInstanceId,
  writeOwnerSecret,
} from "./host/secrets.ts";
import { EDITABLE_WORKER_ENV } from "./host/worker-env.ts";
import { HostSettingsBridge, settingsChangeRestart } from "./host-settings-bridge.ts";
import { installMainLog, MainLog } from "./main-log.ts";
import { buildMenu, updateMenuKey } from "./menu.ts";
import { NoticeLog, Notifier } from "./notifications.ts";
import { OutputFolder } from "./output-folder/service.ts";
import { setupOutputFolder } from "./output-folder.ts";
import { permissionAllowed } from "./permissions.ts";
import { setupPostFiles } from "./post-files-ipc.ts";
import { APP_ORIGIN, handleAppProtocol, OWNER_HEADER, type ProtocolCloud } from "./protocol.ts";
import { deviceFramesDir, needsOwnerHeader, originOf } from "./protocol-paths.ts";
import { PublishingSync } from "./publishing-sync.ts";
import { installQuitSignals } from "./quit-signals.ts";
import { RendererLink, watchRenderer } from "./renderer-link.ts";
import { defaultSettings, SettingsStore } from "./settings.ts";
import {
  loginItemState,
  type SystemServices,
  setLoginItem,
  setupSystemServices,
} from "./system-services.ts";
import { startUpdater, type UpdaterControl, updatesNote } from "./updater.ts";
import { setupWecraFiles } from "./wecra-files-ipc.ts";
import {
  titleBarOverlay,
  WINDOWS_APP_USER_MODEL_ID,
  windowChromeOptions,
} from "./window-chrome.ts";
import { woff2ToSfnt } from "./woff2.ts";
import {
  fromAppWindow,
  LOCAL_MODE_ONLY_API,
  NOT_FROM_APP,
  NOT_OWNER,
  WorkerAuthClient,
} from "./worker-auth.ts";

export function startApp(): void {
  const isDev = !app.isPackaged && Boolean(process.env.ELECTRON_RENDERER_URL);
  const devOrigin =
    isDev && process.env.ELECTRON_RENDERER_URL ? originOf(process.env.ELECTRON_RENDERER_URL) : null;
  /** Pages that are this app (permissions, owner secret). */
  const appOrigins = [APP_ORIGIN, ...(devOrigin ? [devOrigin] : [])];
  const stateDir = stateDirectory();
  // The app's own log (A11): warnings, errors, unhandled rejections, renderer crashes.
  const mainLog = new MainLog(join(stateDir, "logs", "desktop.log"));
  installMainLog(mainLog);
  mainLog.write("info", `Studio ${app.getVersion()} açılıyor`);
  // The Mac user's full name (the greeting's fallback), read in the background.
  let macUser = "";
  void macUserName().then((name) => {
    macUser = name;
  });

  const settings = new SettingsStore(
    join(stateDir, "desktop-settings.json"),
    defaultSettings(defaultRepoPath(app.getAppPath())),
  );

  // Meta / LinkedIn app secrets, the tunnel token and cloud mode's tokens (safeStorage).
  const secrets = createSecretStore(stateDir);

  // Cloud mode (shared/cloud-ipc.ts) is chosen here, once: a saved cloud address AND a stored
  // session + worker key. Anything else is local mode, exactly as before. Changing it takes a
  // restart (Ayarlar → Gelişmiş → Bulut says so and offers it).
  const cloudAccount = new CloudAccount({
    stateDir,
    secrets,
    computerName,
    log: (message) => mainLog.write("info", message),
  });
  const cloudUrl: string | null = cloudAccount.active() ? cloudAccount.url() : null;
  /**
   * The role this start runs with: the owner's Mac runs the worker, the canvas runner and the
   * activity notices; an Admin's or a customer's Mac only shows the cloud (fixed until restart).
   */
  const cloudRole: CloudRole = cloudUrl ? (cloudAccount.role() ?? "owner") : "owner";
  const cloudOwner = cloudRole === "owner";
  writeCloudMarker(stateDir, cloudUrl);
  if (cloudUrl) mainLog.write("info", `bulut kipi: ${cloudUrl}`);
  /** The owner's session, read (async safeStorage) before anything uses it; null: none. */
  let cloudSession: string | null = null;
  let cloudCanvasToken: string | null = null;
  const cloudLink = cloudUrl
    ? new CloudLink({
        url: cloudUrl,
        email: () => cloudAccount.config()?.email ?? "",
        probe: () => cloudAccount.probe(),
        log: (message) => mainLog.write("info", message),
      })
    : null;
  /** The cloud API as the owner, while a session is stored and not known to be dead. */
  const cloudTarget = (): CloudApiTarget | null =>
    cloudUrl && cloudSession && cloudLink?.state !== "auth_required"
      ? { cloud: cloudUrl, token: cloudSession }
      : null;
  /** The page's cloud-bound requests (protocol.ts): the session's bearer, the link's state. */
  const protocolCloud: ProtocolCloud | null =
    cloudUrl && cloudLink
      ? {
          url: cloudUrl,
          token: () => cloudSession,
          note: (outcome) => cloudLink.note(outcome),
          media: () => cloudMedia?.cache ?? null,
        }
      : null;
  /** The signed-in account's media on disk and the prefetch of the post shown (cloud/media.ts). */
  const cloudMedia: CloudMedia | null =
    cloudUrl && protocolCloud
      ? new CloudMedia({
          root: join(app.getPath("userData"), "media-cache"),
          origin: APP_ORIGIN,
          cloud: protocolCloud,
          account: () => {
            const config = cloudAccount.config();
            return config ? { userId: config.userId, email: config.email } : null;
          },
          fetch: (url, init) => net.fetch(url, init),
          clearHttpCache: () => session.defaultSession.clearCache(),
          log: (message) => mainLog.write("warn", message),
        })
      : null;

  function hostConfiguration(): HostConfiguration {
    const s = settings.get();
    return {
      hostEnabled: s.hostEnabled,
      repoPath: s.repoPath,
      lanEnabled: s.lanEnabled,
      remoteControlEnabled: s.remoteControlEnabled,
      remoteHostname: s.remoteHostname,
      preferredAPIPort: 8790,
      preferredLANPort: 8791,
      cloud: cloudUrl ? { apiUrl: cloudUrl, worker: cloudOwner } : null,
    };
  }

  // Proves to the API that a request is this app's own (G1). Replaced by a restore.
  let ownerSecret = loadOrCreateOwnerSecret(stateDir);
  const currentOwnerSecret = () => ownerSecret;

  // Dev: the repo this build runs from; packaged: Contents/Resources/host (host/layout.ts).
  const created = createHost({
    stateDir,
    configuration: hostConfiguration,
    cipher: safeStorageCipher,
    ownerSecret: currentOwnerSecret,
    executable: process.execPath,
    isPackaged: app.isPackaged,
    resourcesPath: process.resourcesPath,
    appPath: app.getAppPath(),
    version: app.getVersion(),
    hostDirOverride: process.env.STUDIO_HOST_DIR,
    readTunnelToken: () => secrets.load("cloudflare-tunnel-token"),
    log: (message) => mainLog.write("info", message),
    cloud: cloudLink
      ? {
          workerToken: () => cloudAccount.workerToken(),
          // The watchdog's one look every 5 minutes is also the link's own check.
          probe: async () => {
            const result = await cloudLink.check();
            if (result.kind !== "connected") return { apiOk: false, worker: "unknown" };
            return {
              apiOk: true,
              worker:
                result.workerConnected === null
                  ? "unknown"
                  : result.workerConnected
                    ? "ok"
                    : "down",
            };
          },
        }
      : null,
  });
  const host = created.host;
  /** What the page sees: the host, and in cloud mode the cloud link. */
  const hostSnapshot = () =>
    cloudLink
      ? { ...host.snapshot(), cloud: { ...cloudLink.status(), role: cloudRole } }
      : host.snapshot();

  let mainWindow: BrowserWindow | null = null;

  function send(channel: string, ...args: unknown[]): boolean {
    if (!mainWindow || mainWindow.isDestroyed() || mainWindow.webContents.isDestroyed())
      return false;
    mainWindow.webContents.send(channel, ...args);
    return true;
  }

  /** Notice clicks and app notices reach the page only once it listens (A8 handshake). */
  const rendererLink = new RendererLink(send);

  // Close / quit: the page writes the open post's draft first (E14), within a short wait.
  const rendererFlush = new RendererFlush({
    send: (id) => {
      const w = mainWindow;
      if (!w || w.isDestroyed() || w.webContents.isDestroyed() || w.webContents.isCrashed())
        return false;
      w.webContents.send(DRAFTS_IPC.flushRequest, id);
      return true;
    },
    onDone: (listener) => {
      const handler = (_event: unknown, id: unknown) => {
        if (typeof id === "number") listener(id);
      };
      ipcMain.on(DRAFTS_IPC.flushDone, handler);
      return () => ipcMain.removeListener(DRAFTS_IPC.flushDone, handler);
    },
    timeoutMs: 2000,
  });
  /** The page was asked to flush for this quit (the windows then close without asking again). */
  let flushedForQuit = false;

  // Shown notifications are kept until clicked or closed: an object the garbage collector took
  // would no longer deliver its click.
  const shownNotices = new Set<Notification>();
  const notifier = new Notifier(
    {
      isSupported: () => Notification.isSupported(),
      show(notice, onClick) {
        const n = new Notification({ title: notice.title, body: notice.body, silent: false });
        shownNotices.add(n);
        const forget = () => shownNotices.delete(n);
        n.on("click", () => {
          forget();
          onClick();
        });
        n.on("close", forget);
        n.on("failed", forget);
        n.show();
        // Never more than a screenful kept.
        if (shownNotices.size > 50) {
          const oldest = shownNotices.values().next().value;
          if (oldest) shownNotices.delete(oldest);
        }
      },
    },
    new NoticeLog(join(stateDir, "desktop-notices.json")),
    () => settings.get().notificationsEnabled,
    (route) => {
      if (!mainWindow) createWindow();
      if (mainWindow?.isMinimized()) mainWindow.restore();
      mainWindow?.show();
      mainWindow?.focus();
      // A window that was just made gets the route once its page listens.
      if (route) rendererLink.openRoute(route);
    },
  );

  /** The API as the owner, while it is up (an Admin's or a customer's Mac: none). */
  const ownerTarget = (): ApiTarget | null => {
    if (cloudUrl) return cloudOwner ? cloudTarget() : null;
    const snapshot = host.snapshot();
    const up = snapshot.status.kind === "running" || snapshot.status.kind === "attached";
    return up && snapshot.apiPort !== null
      ? { port: snapshot.apiPort, ownerSecret: currentOwnerSecret() }
      : null;
  };

  // Job, publish and consent notices come from here, also while the window is closed (A8).
  // An Admin's or a customer's Mac gets no job / publish notices (the owner's Mac does).
  const activity = new ActivityNotices({
    target: ownerTarget,
    socket: nodeActivitySocket,
    getJson: getOwnerJson,
    post: (notice) => void notifier.post(notice),
    windowFocused: () =>
      mainWindow !== null &&
      !mainWindow.isDestroyed() &&
      mainWindow.isVisible() &&
      mainWindow.isFocused(),
    currentRoute: () => settings.get().session.route,
    log: (message) => mainLog.write("warn", message),
  });

  // Çıktı klasörü: approved posts and generated pictures copied as files to the folder the owner
  // chose, from whichever device they were approved (output-folder/service.ts). The job stream's
  // nudges start a look; the poll is the safety net (rarer against the cloud: every request is
  // billed there).
  const outputFolder = new OutputFolder({
    stateDir,
    folder: () => settings.get().outputFolder,
    target: ownerTarget,
    post: (notice) => void notifier.post(notice),
    log: (message) => mainLog.write("info", message),
    pollMs: cloudUrl ? 10 * 60_000 : 60_000,
  });

  function applyAppearance(value: DesktopSettings["appearance"]): void {
    nativeTheme.themeSource = value;
  }

  // Windows: the caption buttons follow the light / dark theme (Studio's own colours).
  if (process.platform === "win32") {
    nativeTheme.on("updated", () => {
      if (mainWindow && !mainWindow.isDestroyed())
        mainWindow.setTitleBarOverlay(titleBarOverlay(nativeTheme.shouldUseDarkColors));
    });
  }

  /**
   * The session of the app's pages: the owner secret on their own API requests and WebSockets
   * (G1), and web permissions denied except the few the app uses (G7).
   */
  function secureSession(): void {
    const ses = session.defaultSession;
    ses.webRequest.onBeforeSendHeaders((details, callback) => {
      if (cloudUrl) {
        // Cloud mode: the session's bearer on the page's cloud-bound requests and streams (the
        // page never holds it), without `Origin`; the owner secret goes nowhere.
        if (cloudSession && needsCloudAuth(details.url, cloudUrl, devOrigin)) {
          const headers: Record<string, string> = {};
          for (const [name, value] of Object.entries(details.requestHeaders)) {
            const lower = name.toLowerCase();
            if (lower === "origin" || lower === "authorization" || lower === "x-studio-owner")
              continue;
            headers[name] = value;
          }
          headers.Authorization = `Bearer ${cloudSession}`;
          callback({ requestHeaders: headers });
        } else {
          callback({});
        }
        return;
      }
      if (needsOwnerHeader(details.url, host.apiPort, devOrigin)) {
        callback({ requestHeaders: { ...details.requestHeaders, [OWNER_HEADER]: ownerSecret } });
      } else {
        callback({});
      }
    });
    ses.setPermissionRequestHandler((_contents, permission, callback, details) => {
      callback(permissionAllowed(permission, details.requestingUrl, appOrigins));
    });
    ses.setPermissionCheckHandler((_contents, permission, requestingOrigin) =>
      permissionAllowed(permission, requestingOrigin, appOrigins),
    );
  }

  function createWindow(): void {
    const window = new BrowserWindow({
      width: 1424,
      height: 949,
      minWidth: 880,
      minHeight: 560,
      title: "Studio",
      // macOS: inset traffic lights + vibrancy; Windows: caption buttons over the top bar.
      ...windowChromeOptions(process.platform, nativeTheme.shouldUseDarkColors),
      show: false,
      webPreferences: {
        preload: join(import.meta.dirname, "../preload/index.cjs"),
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
        spellcheck: false,
      },
    });
    mainWindow = window;
    rendererLink.reset();
    window.once("ready-to-show", () => window.show());
    // Each load (a reload too) must say it is ready before notice routes are delivered.
    window.webContents.on("did-start-loading", () => rendererLink.reset());
    // A crashed or hung page is reloaded, with a short notice once it is back (A11).
    watchRenderer(window.webContents, {
      link: rendererLink,
      log: (message) => mainLog.write("error", message),
    });
    const pushState = () =>
      send(IPC.windowState, { fullScreen: window.isFullScreen(), focused: window.isFocused() });
    for (const event of ["enter-full-screen", "leave-full-screen", "focus", "blur"] as const) {
      window.on(event as "focus", pushState);
    }
    window.webContents.on("did-finish-load", pushState);
    // Back / forward from the trackpad ("swipe": macOS, when "Swipe between pages" uses three
    // fingers) and from mouse buttons on other platforms ("app-command"). The renderer also
    // reads two-finger swipes from wheel events and keeps one step per gesture.
    window.on("swipe", (_event, direction) => {
      if (direction === "left") send(IPC.menuCommand, "swipe-back" satisfies MenuCommand);
      else if (direction === "right") send(IPC.menuCommand, "swipe-forward" satisfies MenuCommand);
    });
    window.on("app-command", (_event, command) => {
      if (command === "browser-backward") send(IPC.menuCommand, "swipe-back" satisfies MenuCommand);
      else if (command === "browser-forward")
        send(IPC.menuCommand, "swipe-forward" satisfies MenuCommand);
    });
    // Links open in the browser, never inside the app.
    window.webContents.setWindowOpenHandler(({ url }) => {
      if (/^https?:/i.test(url)) void shell.openExternal(url);
      return { action: "deny" };
    });
    window.webContents.on("will-navigate", (event, url) => {
      const allowed = isDev ? (process.env.ELECTRON_RENDERER_URL ?? "") : APP_ORIGIN;
      if (!url.startsWith(allowed)) {
        event.preventDefault();
        if (/^https?:/i.test(url)) void shell.openExternal(url);
      }
    });
    // The red button / ⌘W: the open post's draft is written before the page goes.
    let closeFlushed = false;
    window.on("close", (event) => {
      if (closeFlushed || flushedForQuit) return;
      event.preventDefault();
      void rendererFlush.run().finally(() => {
        closeFlushed = true;
        if (!window.isDestroyed()) window.close();
      });
    });
    window.on("closed", () => {
      if (mainWindow === window) mainWindow = null;
    });
    if (isDev && process.env.ELECTRON_RENDERER_URL) {
      void window.loadURL(process.env.ELECTRON_RENDERER_URL);
    } else {
      void window.loadURL(`${APP_ORIGIN}/index.html`);
    }
  }

  let systemServices: SystemServices | null = null;
  /** Studio's own updates (updater.ts), started once the app is ready. */
  let updates: UpdaterControl | null = null;
  let hostSettingsBridge: HostSettingsBridge | null = null;
  let accountsRef: AccountsService | null = null;
  let directory: DirectoryService | null = null;
  let canvasRunner: CanvasRunnerWindow | null = null;
  let canvasExecutor: CanvasExecutor | null = null;
  // The Wecra engine's design sessions: their calls come straight here (canvas/session-server.ts).
  let canvasSessions: CanvasSessionServer | null = null;
  let quitting = false;
  let suppressSettingsHostRestart = false;

  const backups = new BackupService({
    stateDir,
    version: app.getVersion(),
    cipher: safeStorageCipher,
    withStoppedHost: async (message, task) => {
      canvasExecutor?.stop();
      try {
        return await host.withStopped(message, task);
      } finally {
        if (!quitting) canvasExecutor?.start();
      }
    },
    readSecrets: async () => {
      const sealed = await loadOrCreateHostSecrets(stateDir, safeStorageCipher);
      return {
        workerToken: sealed.workerToken,
        vaultKey: sealed.vaultKey,
        ownerSecret,
        instanceId: loadOrCreateInstanceId(stateDir),
      };
    },
    applySecrets: async (restored) => {
      await writeHostSecrets(
        stateDir,
        { workerToken: restored.workerToken, vaultKey: restored.vaultKey },
        safeStorageCipher,
      );
      writeOwnerSecret(stateDir, restored.ownerSecret);
      writeInstanceId(stateDir, restored.instanceId);
      ownerSecret = restored.ownerSecret;
    },
    onAfterRestore: () => {
      suppressSettingsHostRestart = true;
      try {
        settings.reload();
      } finally {
        suppressSettingsHostRestart = false;
      }
      accountsRef?.reload();
      send(SYSTEM_IPC.changed, undefined);
    },
    chooseDestination: async (defaultName) => {
      const options = {
        title: "Yedeği kaydet",
        buttonLabel: "Kaydet",
        defaultPath: join(app.getPath("documents"), defaultName),
        filters: [{ name: "Studio yedeği", extensions: ["zip"] }],
      };
      const result = mainWindow
        ? await dialog.showSaveDialog(mainWindow, options)
        : await dialog.showSaveDialog(options);
      return result.canceled || !result.filePath ? null : result.filePath;
    },
    chooseBackup: async () => {
      const options = {
        title: "Geri yüklenecek yedeği seç",
        buttonLabel: "Geri yükle",
        properties: ["openFile" as const],
        filters: [{ name: "Studio yedeği", extensions: ["zip"] }],
      };
      const result = mainWindow
        ? await dialog.showOpenDialog(mainWindow, options)
        : await dialog.showOpenDialog(options);
      return result.canceled ? null : (result.filePaths[0] ?? null);
    },
  });

  function registerIpc(): void {
    ipcMain.handle(IPC.hostGet, () => hostSnapshot());
    ipcMain.handle(IPC.hostRestart, () => host.restart());
    ipcMain.handle(IPC.settingsGet, () => settings.get());
    ipcMain.handle(IPC.settingsUpdate, (_event, patch: SettingsPatch) => settings.update(patch));
    ipcMain.handle(IPC.notify, (_event, notice: NoticeInput) => {
      notifier.post(notice);
    });
    ipcMain.on(IPC.rendererReady, (event) => {
      if (mainWindow && event.sender === mainWindow.webContents) rendererLink.markReady();
    });
    ipcMain.handle(IPC.openExternal, (_event, url: string) => {
      if (/^https?:/i.test(url)) return shell.openExternal(url);
    });
    // Fonts installed on this Mac (Marka Kiti, the post editor), cached until a font folder changes.
    const fonts = new FontLister();
    ipcMain.handle(FONTS_IPC.list, (_event, options?: { refresh?: boolean }) =>
      fonts.list({ refresh: options?.refresh === true }),
    );
    const fontFiles = new FontFiles();
    ipcMain.handle(FONTS_IPC.read, (_event, postscriptName: unknown) =>
      typeof postscriptName === "string" ? fontFiles.read(postscriptName) : null,
    );
    // Wecra's font service for the post editor's and the canvas runner's text engine
    // (`window.designer.fonts`; designer-fonts.ts): installed fonts by file, Google Fonts, the
    // brand's files.
    const designerFonts = new DesignerFonts({
      wecra: loadWecraFonts().catch((error: unknown) => {
        mainLog.write("warn", `fonts: Wecra's font service did not load: ${String(error)}`);
        return null;
      }),
      brandDir: join(app.getPath("userData"), "fonts", "brand"),
      appkit: { list: () => fonts.list(), read: (ps) => fontFiles.read(ps) },
      log: (message) => mainLog.write("warn", message),
    });
    ipcMain.handle(DESIGNER_FONTS_IPC.list, () => designerFonts.list());
    ipcMain.handle(DESIGNER_FONTS_IPC.read, (_event, id: unknown) => {
      const face = textArg(id, 300);
      if (!face) throw new Error("fonts: no face id");
      return designerFonts.read(face);
    });
    ipcMain.handle(DESIGNER_FONTS_IPC.preview, (_event, family: unknown, text: unknown) => {
      const f = textArg(family, 200);
      const t = textArg(text, 200);
      if (!f || !t) throw new Error("fonts: a family and a text");
      return designerFonts.preview(f, t);
    });
    ipcMain.handle(DESIGNER_FONTS_IPC.brand, (_event, files: unknown) =>
      designerFonts.brand(brandFilesArg(files)),
    );
    // WOFF2 is decoded here: the decoder's glue needs `new Function`, refused by the pages' CSP.
    ipcMain.handle(DESIGNER_FONTS_IPC.woff2ToSfnt, (_event, bytes: unknown) => {
      if (!(bytes instanceof Uint8Array) || bytes.byteLength > WOFF2_MAX_BYTES)
        throw new Error("fonts: WOFF2 bytes expected");
      return woff2ToSfnt(bytes);
    });
    void designerFonts
      .service()
      .then((service) => mainLog.write("info", `fonts: ${service} font service`));
    void designerFonts.warm();
    void designerFonts.watch(() => {
      for (const window of BrowserWindow.getAllWindows())
        if (!window.isDestroyed()) window.webContents.send(DESIGNER_FONTS_IPC.changed);
    });
    // The post editor's working drafts (S5): local, one per post, never the API's.
    const drafts = new DraftStore(join(stateDir, "drafts"));
    ipcMain.handle(DRAFTS_IPC.save, (_event, draft: unknown) => {
      drafts.save(draft);
    });
    ipcMain.on(DRAFTS_IPC.saveSync, (event, draft: unknown) => {
      try {
        drafts.save(draft);
        event.returnValue = true;
      } catch {
        event.returnValue = false;
      }
    });
    ipcMain.handle(DRAFTS_IPC.load, (_event, contentId: unknown) =>
      typeof contentId === "string" ? drafts.load(contentId) : null,
    );
    ipcMain.handle(DRAFTS_IPC.remove, (_event, contentId: unknown) => {
      if (typeof contentId === "string") drafts.remove(contentId);
    });
    // Cloud mode: the post being looked at, fetched into the media cache ahead of "Düzenle"
    // (shared/media-ipc.ts). Only the app's own window asks; local mode has no such cache.
    const fromWindow = (event: Electron.IpcMainInvokeEvent) => {
      const window = mainWindow && !mainWindow.isDestroyed() ? mainWindow : null;
      return fromAppWindow(
        { sender: event.sender, frame: event.senderFrame, frameUrl: event.senderFrame?.url },
        window
          ? { webContents: window.webContents, mainFrame: window.webContents.mainFrame }
          : null,
        appOrigins,
      );
    };
    ipcMain.handle(MEDIA_IPC.prefetch, (event, raw: unknown) => {
      const request = prefetchRequestArg(raw);
      if (!cloudMedia || !request || !fromWindow(event)) return null;
      return cloudMedia.prefetch(request).catch(() => null);
    });
    ipcMain.handle(MEDIA_IPC.cancel, (event, key: unknown) => {
      if (fromWindow(event))
        cloudMedia?.cancelPrefetch(typeof key === "string" ? key.slice(0, 128) : undefined);
    });
    // Post export (save dialog, share menu, Finder) and the cloud sync when Studio comes forward.
    const apiTarget = () =>
      host.apiPort === null ? null : { port: host.apiPort, ownerSecret: currentOwnerSecret() };
    setupPostFiles({
      window: () => mainWindow,
      target: (): ApiTarget | null => (cloudUrl ? cloudTarget() : apiTarget()),
    });
    // "Wecra dosyasından aktar": Wecra's files copied into Studio's folder, then read.
    setupWecraFiles(stateDir);
    // "Çıktı klasörü": the picker, ~/Documents/Studio, the write check and saving the path.
    setupOutputFolder({
      ipc: ipcMain,
      stateDir,
      documentsDir: () => app.getPath("documents"),
      settings,
      pickFolder: async (defaultPath) => {
        const options: Electron.OpenDialogOptions = {
          title: "Çıktı klasörünü seç",
          message: "Onaylanan içerikler ve üretilen görseller bu klasöre kaydedilir.",
          buttonLabel: "Seç",
          defaultPath,
          properties: ["openDirectory", "createDirectory"],
        };
        const result = mainWindow
          ? await dialog.showOpenDialog(mainWindow, options)
          : await dialog.showOpenDialog(options);
        return result.canceled ? null : (result.filePaths[0] ?? null);
      },
      openPath: (path) => shell.openPath(path),
      log: (message) => mainLog.write("info", message),
    });
    // "Öne gelince bulut eşitleme" is this Mac's own API's (the cloud API has no such step).
    if (!cloudUrl) {
      const publishingSync = new PublishingSync({
        target: apiTarget,
        log: (message) => mainLog.write("warn", message),
      });
      app.on("browser-window-focus", (_event, window) => {
        if (window === mainWindow) void publishingSync.focused();
      });
    }
    const cloudBackup = {
      status: "failed" as const,
      message: "Bulut kipinde veriler bulutta durur; bu Mac'ten yedeklenmez ve geri yüklenmez.",
    };
    ipcMain.handle(ACCOUNTS_IPC.backupCreate, () => (cloudUrl ? cloudBackup : backups.backup()));
    ipcMain.handle(ACCOUNTS_IPC.backupRestore, () => (cloudUrl ? cloudBackup : backups.restore()));
    host.onChange(() => send(IPC.hostChanged, hostSnapshot()));
    cloudLink?.onChange(() => {
      send(IPC.hostChanged, hostSnapshot());
      activity.refresh();
      canvasExecutor?.refresh();
      outputFolder.nudge();
    });
    registerCloudIpc();
    registerWorkerAuthIpc();
    // "Google ile giriş yap" (local mode only): this computer in the account directory, so the
    // owner's iPhone finds and pairs with it without a code (directory/service.ts).
    directory = cloudUrl
      ? null
      : new DirectoryService({
          url: directoryUrl(),
          stateDir,
          secrets,
          fetch: (input, init) => fetch(input, init),
          openExternal: (url) => shell.openExternal(url),
          waitForCallback,
          platform: platformOf(process.platform),
          computerName,
          routes: () => host.routes(),
          localApi: () =>
            host.apiPort === null
              ? null
              : { port: host.apiPort, ownerSecret: currentOwnerSecret() },
          tunnelSettings: () => {
            const s = settings.get();
            return {
              remoteControlEnabled: s.remoteControlEnabled,
              remoteHostname: s.remoteHostname,
            };
          },
          setTunnelSettings: (patch) => {
            settings.update(patch);
            send(SYSTEM_IPC.changed, undefined);
          },
          restartTunnel: () => void host.restartTunnel(),
          log: (message) => mainLog.write("info", message),
        });
    registerDirectoryIpc(ipcMain, directory, send);
    const accounts = setupAccounts({
      stateDir,
      logsDir: host.logsDir,
      secrets,
      apiPort: () => host.apiPort,
      ownerSecret: currentOwnerSecret,
      userName: () => macUser,
      // A new or removed tunnel token restarts only the tunnel, not the jobs (A9).
      onTunnelTokenChange: () => {
        send(SYSTEM_IPC.changed, undefined);
        void host.restartTunnel();
      },
      send,
      // Cloud mode: the connect flows run on the cloud API (step-up through the page's password
      // dialog); the browser returns to the cloud API's /api/oauth/*/callback, not to :8793.
      cloud: cloudUrl ? { target: cloudTarget, reauth: () => reauthBroker.request() } : null,
    });
    accountsRef = accounts;
    // Health, tools, worker keys, login item, keeping the Mac awake (P1, P2, P9).
    systemServices = setupSystemServices({
      ipcMain,
      created,
      stateDir,
      ownerSecret: currentOwnerSecret,
      settings: () => settings.get(),
      onSettingsChange: (listener) => settings.onChange(listener),
      send,
      log: (level, message) => mainLog.write(level, message),
      stream: activity,
      updates: () => updates?.status() ?? null,
      // Keep-awake reads the queue and the next schedule: the owner's (an Admin's or a
      // customer's Mac runs no worker; presence / schedules would be refused or meaningless).
      ...(cloudUrl
        ? { apiJson: cloudOwner ? cloudJson : async <T>(): Promise<T | null> => null }
        : {}),
    });
    // iOS Ayarlar: the phone sees and changes this app's own settings through the local API.
    // Cloud mode has no such bridge (the cloud API has no `/api/host/settings*`).
    if (!cloudUrl) startHostSettingsBridge(accounts);
    let prevLanEnabled = settings.get().lanEnabled;
    let prevRemoteControlEnabled = settings.get().remoteControlEnabled;
    let prevRemoteHostname = settings.get().remoteHostname;
    let prevOutputFolder = settings.get().outputFolder;
    settings.onChange((value) => {
      applyAppearance(value.appearance);
      send(IPC.settingsChanged, value);
      // Another output folder (or the first one): what waits is written there now.
      if (value.outputFolder !== prevOutputFolder) {
        prevOutputFolder = value.outputFolder;
        outputFolder.nudge(0);
      }
      const prev = {
        lanEnabled: prevLanEnabled,
        remoteControlEnabled: prevRemoteControlEnabled,
        remoteHostname: prevRemoteHostname,
      };
      prevLanEnabled = value.lanEnabled;
      prevRemoteControlEnabled = value.remoteControlEnabled;
      prevRemoteHostname = value.remoteHostname;
      // Cloud mode runs no gateway or tunnel: those switches change nothing here.
      if (suppressSettingsHostRestart || cloudUrl) return;
      // "Aynı Wi-Fi" / "Uzaktan erişim": only the gateway, Bonjour and the tunnel follow.
      if (settingsChangeRestart(prev, value) === "network") void host.applyNetwork();
    });
  }

  function startHostSettingsBridge(accounts: AccountsService): void {
    if (!systemServices) return;
    const keepAwake = systemServices.keepAwake;
    hostSettingsBridge = new HostSettingsBridge({
      ports: {
        settings: {
          get: () => settings.get(),
          update: (patch) => {
            suppressSettingsHostRestart = true;
            try {
              settings.update(patch);
            } finally {
              suppressSettingsHostRestart = false;
            }
          },
        },
        host: {
          snapshot: () => host.snapshot(),
          macName: () => host.routes()?.macName ?? hostname(),
          tunnel: () => host.tunnelState(),
        },
        loginItem: {
          get: () => loginItemState(),
          set: (on) => {
            const state = setLoginItem(on);
            send(SYSTEM_IPC.changed, undefined);
            return state;
          },
        },
        keepAwake: () => ({ active: keepAwake.active, reason: keepAwake.reason }),
        workerEnv: {
          summary: () => created.workerEnv.summary(),
          set: async (name, value) => {
            await created.workerEnv.set(name, value);
            send(SYSTEM_IPC.changed, undefined);
          },
          remove: (name) => {
            created.workerEnv.remove(name);
            send(SYSTEM_IPC.changed, undefined);
          },
          editable: EDITABLE_WORKER_ENV,
        },
        accounts: {
          apps: () => accounts.apps(),
          saveMetaApp: (input) => accounts.saveMetaApp(input),
          saveLinkedInApp: (input) => accounts.saveLinkedInApp(input),
          forgetMetaSecret: () => accounts.forgetMetaSecret(),
          forgetLinkedInSecret: () => accounts.forgetLinkedInSecret(),
        },
        tunnelToken: {
          has: () => secrets.has("cloudflare-tunnel-token"),
          save: async (value) => {
            await secrets.save("cloudflare-tunnel-token", validateTunnelToken(value));
            send(SYSTEM_IPC.changed, undefined);
          },
          remove: async () => {
            await secrets.delete("cloudflare-tunnel-token");
            send(SYSTEM_IPC.changed, undefined);
          },
        },
        appVersion: app.getVersion(),
        mode: created.mode,
        updatesNote: updates
          ? updatesNote(updates.status())
          : "Otomatik güncelleme kapalı: yeni sürümü Mac'te elle kur.",
      },
      target: () => {
        const snapshot = host.snapshot();
        const up = snapshot.status.kind === "running";
        return up && snapshot.apiPort !== null
          ? { port: snapshot.apiPort, ownerSecret: currentOwnerSecret() }
          : null;
      },
      restartHost: () => void host.restart(),
      restartTunnel: () => void host.restartTunnel(),
      applyNetwork: () => void host.applyNetwork(),
      log: (message) => mainLog.write("warn", message),
    });
    hostSettingsBridge.start();
    // A phone queued a change: sync now (the bridge otherwise looks every 30 s); after a
    // reconnect too, when the nudge may have been missed.
    const bridge = hostSettingsBridge;
    activity.listen({
      changed: (topics) => {
        if (topics.includes("host-settings")) void bridge.sync();
      },
      connected: () => void bridge.sync(),
    });
  }

  /** Cloud mode's JSON reads as the owner (health, presence, schedules); null on failure. */
  async function cloudJson<T>(path: string): Promise<T | null> {
    const target = cloudTarget();
    if (!target) return null;
    try {
      const res = await fetch(`${target.cloud}${path}`, {
        headers: { accept: "application/json", Authorization: `Bearer ${target.token}` },
        signal: AbortSignal.timeout(10_000),
      });
      if (res.status === 401) cloudLink?.note("unauthorized");
      if (!res.ok) return null;
      return (await res.json()) as T;
    } catch {
      cloudLink?.note("network");
      return null;
    }
  }

  // A main-process request that needs the password again asks the page's dialog (cloud/reauth.ts).
  const reauthBroker = new ReauthBroker((id) => {
    if (!mainWindow) createWindow();
    mainWindow?.show();
    mainWindow?.focus();
    return rendererLink.isReady ? send(CLOUD_IPC.reauthRequest, id) : false;
  });

  function cloudView(): CloudView {
    const config = cloudAccount.config();
    return {
      mode: cloudUrl ? "cloud" : "local",
      url: config?.url ?? "",
      email: config?.email ?? "",
      signedIn: secrets.hasSync("cloud-session"),
      state: cloudLink?.state ?? null,
      detail: cloudLink?.status().detail ?? null,
      role: config ? config.role : null,
    };
  }

  /**
   * After a sign-in or an accepted invite. Cloud mode: the new session is used at once, unless
   * the account needs another start (the owner's Mac runs the worker, an Admin's or a
   * customer's does not): then the page restarts the app. Local mode: cloud mode on the next start.
   */
  async function afterSignIn(result: CloudResult): Promise<CloudResult> {
    if (!result.ok) return result;
    if (cloudUrl) {
      const role = result.role ?? cloudAccount.role() ?? "owner";
      if ((role === "owner") !== cloudOwner) {
        cloudSession = null;
        cloudCanvasToken = null;
        await cloudMedia?.signedOut().catch(() => {});
        activity.refresh();
        canvasExecutor?.refresh();
        return {
          ok: true,
          role,
          relaunch: true,
          message: "Giriş yapıldı. Bu hesap için Studio yeniden başlamalı.",
        };
      }
      cloudSession = await cloudAccount.session();
      cloudCanvasToken = await cloudAccount.canvasToken();
      // Another account signed in: the previous one's media go.
      await cloudMedia?.signedIn().catch(() => {});
      cloudLink?.reset();
      activity.refresh();
      canvasExecutor?.refresh();
      return { ok: true, role, message: "Yeniden giriş yapıldı." };
    }
    return {
      ok: true,
      ...(result.role ? { role: result.role } : {}),
      message: "Giriş yapıldı. Studio yeniden başlayınca bulut kipinde açılır.",
    };
  }

  /** The server a sign-in goes to: the running cloud, else the typed address (or the default). */
  const signInUrl = (typed: string) => cloudUrl ?? (typed.trim() || DEFAULT_CLOUD_URL);

  /** Ayarlar → Gelişmiş → Bulut and the status band (shared/cloud-ipc.ts). */
  function registerCloudIpc(): void {
    ipcMain.handle(CLOUD_IPC.view, () => cloudView());
    ipcMain.handle(CLOUD_IPC.login, async (_event, raw: unknown) => {
      const input = (raw ?? {}) as Partial<CloudLoginInput>;
      if (
        typeof input.url !== "string" ||
        typeof input.identifier !== "string" ||
        typeof input.password !== "string" ||
        input.url.length > 512 ||
        input.identifier.length > 254 ||
        input.password.length > 128
      ) {
        return { ok: false, message: "Kullanıcı adı, parola ve adres gerekli." };
      }
      // Cloud mode signs in again only to the cloud it runs against.
      const url = signInUrl(input.url);
      return afterSignIn(
        await cloudAccount.login({ url, identifier: input.identifier, password: input.password }),
      );
    });
    ipcMain.handle(CLOUD_IPC.inviteInspect, async (_event, raw: unknown) => {
      const input = (raw ?? {}) as Partial<CloudInviteInput>;
      if (typeof input.url !== "string" || typeof input.code !== "string") {
        return { ok: false, message: "Davet kodu gerekli." };
      }
      if (input.url.length > 512 || input.code.length > 2048) {
        return { ok: false, message: "Davet kodu tanınmadı." };
      }
      return cloudAccount.inspectInvite({ url: signInUrl(input.url), code: input.code });
    });
    ipcMain.handle(CLOUD_IPC.inviteAccept, async (_event, raw: unknown) => {
      const input = (raw ?? {}) as Partial<CloudInviteAcceptInput>;
      if (
        typeof input.url !== "string" ||
        typeof input.code !== "string" ||
        typeof input.password !== "string" ||
        input.url.length > 512 ||
        input.code.length > 2048 ||
        input.password.length > 128
      ) {
        return { ok: false, message: "Davet kodu ve şifre gerekli." };
      }
      return afterSignIn(
        await cloudAccount.acceptInvite({
          url: signInUrl(input.url),
          code: input.code,
          password: input.password,
        }),
      );
    });
    ipcMain.handle(CLOUD_IPC.logout, async () => {
      const result = await cloudAccount.logout();
      if (cloudUrl) {
        cloudSession = null;
        cloudCanvasToken = null;
        // No account's media stay on this Mac.
        await cloudMedia?.signedOut().catch(() => {});
        activity.refresh();
        canvasExecutor?.refresh();
      }
      return result;
    });
    ipcMain.handle(CLOUD_IPC.relaunch, (): CloudResult => {
      // `electron-vite dev`: app.relaunch() starts Electron without the Vite dev server, so the
      // app would quit and never come back. The mode is chosen once at start-up (above), so the
      // owner restarts `pnpm dev` instead; the packaged app relaunches itself as before.
      if (isDev) return { ok: false, message: DEV_RELAUNCH_MESSAGE };
      app.relaunch();
      app.quit();
      return { ok: true, message: "Yeniden başlatılıyor…" };
    });
    ipcMain.handle(CLOUD_IPC.check, async () => {
      await cloudLink?.check();
    });
    ipcMain.on(CLOUD_IPC.sessionLost, () => cloudLink?.note("unauthorized"));
    ipcMain.on(CLOUD_IPC.reauthDone, (_event, id: unknown, ok: unknown) => {
      if (typeof id === "number") reauthBroker.done(id, ok === true);
    });
  }

  /**
   * Cloud mode: the AI CLIs' sign-in and sign-out (Claude Code, Codex, Antigravity) from this
   * app's own window, through the worker this app started (worker-auth.ts). Never the cloud API.
   */
  const workerAuth = new WorkerAuthClient({
    process: () => host.workerProcess(),
    log: (message) => mainLog.write("warn", message),
  });

  function registerWorkerAuthIpc(): void {
    ipcMain.handle(
      WORKER_AUTH_IPC.run,
      async (event, provider: unknown, action: unknown): Promise<WorkerAuthResult> => {
        const window = mainWindow && !mainWindow.isDestroyed() ? mainWindow : null;
        const allowed = fromAppWindow(
          { sender: event.sender, frame: event.senderFrame, frameUrl: event.senderFrame?.url },
          window
            ? { webContents: window.webContents, mainFrame: window.webContents.mainFrame }
            : null,
          appOrigins,
        );
        if (!allowed) {
          mainLog.write("warn", "worker-auth: refused a call that is not from the app's window");
          return { ok: false, message: NOT_FROM_APP };
        }
        // Local mode keeps its own path (this Mac's API, `requireMacHost`); an Admin's or a
        // customer's Mac runs no worker.
        if (!cloudUrl) return { ok: false, message: LOCAL_MODE_ONLY_API };
        if (!cloudOwner) return { ok: false, message: NOT_OWNER };
        return workerAuth.run(provider, action);
      },
    );
  }

  // The canvas runner (S1): the chat agent's canvas jobs run in a hidden page with Wecra's engine,
  // also while no window has the post open (canvas/executor.ts, canvas/runner-window.ts).
  function startCanvasRunner(): void {
    const log = (message: string) => console.warn(message);
    canvasRunner = new CanvasRunnerWindow({
      url: () =>
        isDev && process.env.ELECTRON_RENDERER_URL
          ? `${process.env.ELECTRON_RENDERER_URL.replace(/\/$/, "")}/${CANVAS_RUNNER_PAGE}`
          : `${APP_ORIGIN}/${CANVAS_RUNNER_PAGE}`,
      preload: join(import.meta.dirname, "../preload/index.cjs"),
      log,
    });
    canvasSessions = new CanvasSessionServer({ runner: canvasRunner, log });
    const hostUp = () => {
      const snapshot = host.snapshot();
      const up = snapshot.status.kind === "running" || snapshot.status.kind === "attached";
      return up && snapshot.apiPort !== null ? snapshot.apiPort : null;
    };
    // The worker token is opened with safeStorage's async API, so it is read here whenever the
    // host comes up (a restore may have replaced it) and handed to the executor from memory.
    let hubToken: string | null = null;
    const readHubToken = async () => {
      if (cloudUrl || hostUp() === null) return;
      try {
        hubToken = (await loadOrCreateHostSecrets(stateDir, safeStorageCipher)).workerToken;
      } catch (error) {
        hubToken = null;
        log(`canvas runner: worker token unreadable: ${(error as Error).message}`);
      }
    };
    canvasExecutor = new CanvasExecutor({
      workerId: "studio-canvas",
      version: app.getVersion(),
      target: () => {
        // Cloud mode: the cloud's hub with this Mac's own canvas key (cloud/account.ts).
        if (cloudUrl) {
          return cloudCanvasToken && cloudLink?.state !== "auth_required"
            ? { url: `${cloudSocketOrigin(cloudUrl)}/api/hub`, token: cloudCanvasToken }
            : null;
        }
        const apiPort = hostUp();
        if (apiPort === null || hubToken === null) return null;
        return { url: `ws://127.0.0.1:${apiPort}/api/hub`, token: hubToken };
      },
      socket: nodeHubSocket,
      runner: withCanvasSessions(canvasRunner, canvasSessions, log),
      log,
    });
    canvasExecutor.start();
    void readHubToken().then(() => canvasExecutor?.refresh());
    host.onChange(() => void readHubToken().then(() => canvasExecutor?.refresh()));
  }

  function stopCanvasRunner(): void {
    canvasExecutor?.stop();
    void canvasSessions?.stop();
    canvasRunner?.close();
    canvasExecutor = null;
    canvasSessions = null;
    canvasRunner = null;
  }

  async function shutdown(): Promise<void> {
    if (quitting) return;
    quitting = true;
    systemServices?.stop();
    directory?.stop();
    hostSettingsBridge?.stop();
    cloudLink?.stop();
    workerAuth.stop();
    stopCanvasRunner();
    activity.stop();
    outputFolder.stop();
    try {
      // Two-stage shutdown: tunnel + worker (releasing active jobs) first, then gateway + API.
      // SIGKILL after 5 s per stage; the app exits at 12 s whatever is left.
      if (host.ownsChildren) {
        await Promise.race([
          host.stop({ graceMs: 5_000, message: "Kapatılıyor…" }),
          new Promise((resolve) => setTimeout(resolve, 12_000)),
        ]);
      } else {
        host.releaseHostFile();
      }
    } catch (error) {
      mainLog.write("error", `shutdown: ${(error as Error).message}`);
    } finally {
      // The 12 s ran out (or stop failed): what is left goes with its process group.
      host.killChildrenNow("SIGKILL");
      // "Yeniden başlat ve güncelle": the host is down, the updater installs and reopens Studio.
      if (!updates?.exitForUpdate()) app.exit(0);
    }
  }

  app.on("second-instance", (_event, argv, _cwd, data) => {
    // `Studio --backup-to=…` only checks whether Studio is open (index.ts): no window raised.
    const backupProbe =
      isHeadlessBackup(argv) || (typeof data === "object" && data !== null && "backupTo" in data);
    if (backupProbe) return;
    if (mainWindow) {
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.focus();
    }
  });

  app.on("before-quit", (event) => {
    if (quitting) return;
    // ⌘Q: the open post's draft is written first (a short wait at most), then the quit goes on.
    if (!flushedForQuit) {
      event.preventDefault();
      void rendererFlush.run().finally(() => {
        flushedForQuit = true;
        app.quit();
      });
      return;
    }
    if (host.ownsChildren) {
      event.preventDefault();
      void shutdown();
    } else {
      stopCanvasRunner();
      activity.stop();
      outputFolder.stop();
      host.releaseHostFile();
      // No children of ours to stop: an update restart hands over right here.
      if (updates?.restarting) {
        quitting = true;
        event.preventDefault();
        if (!updates.exitForUpdate()) app.exit(0);
      }
    }
  });

  // Ctrl-C (`pnpm dev`), `kill`, a closed terminal (quit-signals.ts): the children are stopped
  // gracefully; a second Ctrl-C kills their process groups and exits at once. Installed again
  // once the app is ready, because Electron puts its own handlers in place meanwhile.
  const quitSignalHandlers = {
    graceful: (signal: string) => {
      mainLog.write("info", `${signal}: kapatılıyor`);
      void shutdown();
    },
    immediate: (signal: string) => {
      mainLog.write("warn", `${signal}: hemen kapatılıyor`);
      host.killChildrenNow("SIGKILL");
      host.releaseHostFile();
      app.exit(130);
    },
  };
  const quitSignals = installQuitSignals(quitSignalHandlers);
  // The last moment of any exit (app.exit included): whatever child is still there is killed
  // with its whole group, so nothing outlives the app.
  process.once("exit", () => host.killChildrenNow("SIGKILL"));

  app.on("window-all-closed", () => {
    // macOS: the app (and the host) keeps running until quit.
  });

  app.on("activate", () => {
    if (!mainWindow) createWindow();
  });

  void app.whenReady().then(async () => {
    // Windows: notifications and the taskbar group under the installer's app id.
    if (process.platform === "win32") app.setAppUserModelId(WINDOWS_APP_USER_MODEL_ID);
    installQuitSignals(quitSignalHandlers, { state: quitSignals });
    applyAppearance(settings.get().appearance);
    if (cloudUrl) {
      // safeStorage's async API: read once, before the first page request needs them.
      cloudSession = await cloudAccount.session();
      cloudCanvasToken = await cloudAccount.canvasToken();
      // The media cache is this account's (another account's files go first).
      await cloudMedia?.signedIn().catch(() => {});
    }
    secureSession();
    handleAppProtocol(
      join(import.meta.dirname, "../renderer"),
      () => host.apiPort,
      currentOwnerSecret,
      () =>
        deviceFramesDir({
          isPackaged: app.isPackaged,
          resourcesPath: process.resourcesPath,
          appPath: app.getAppPath(),
          env: process.env,
        }),
      protocolCloud,
    );
    registerIpc();
    updates = startUpdater({
      ipcMain,
      send,
      log: (level, message) => mainLog.write(level, message),
    });
    const installMenu = () =>
      Menu.setApplicationMenu(
        buildMenu((command: MenuCommand) => send(IPC.menuCommand, command), {
          isDev,
          getWindow: () => mainWindow,
          updates: updates ?? undefined,
        }),
      );
    installMenu();
    // The update item follows the updater: rebuilt when it turns on or an update is in.
    let menuKey = updateMenuKey(updates.status());
    updates.onChange((status) => {
      const key = updateMenuKey(status);
      if (key === menuKey) return;
      menuKey = key;
      installMenu();
    });
    createWindow();
    void host.start();
    directory?.start();
    startCanvasRunner();
    activity.start();
    host.onChange(() => activity.refresh());
    // The output folder follows the job stream; the host coming up starts a look too.
    activity.listen(outputFolder.listener);
    outputFolder.start();
    host.onChange(() => outputFolder.nudge());
    void cloudLink?.check();
  });
}
