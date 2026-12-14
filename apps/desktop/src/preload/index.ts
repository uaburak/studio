// The only bridge between the sandboxed renderer and the main process: a small, typed API
// (`window.studio`). No Node APIs reach the page.
import { contextBridge, type IpcRendererEvent, ipcRenderer } from "electron";
import { ACCOUNTS_IPC as A } from "../shared/accounts-ipc.ts";
import {
  CANVAS_RUNNER_ARG,
  CANVAS_RUNNER_IPC,
  type CanvasRunnerBridge,
} from "../shared/canvas-runner.ts";
import { CLOUD_IPC } from "../shared/cloud-ipc.ts";
import { DIRECTORY_IPC } from "../shared/directory-ipc.ts";
import { DRAFTS_IPC } from "../shared/drafts.ts";
import { DESIGNER_FONTS_IPC, type DesignerFontsBridge, FONTS_IPC } from "../shared/fonts.ts";
import { IPC, type StudioBridge } from "../shared/ipc.ts";
import { MEDIA_IPC } from "../shared/media-ipc.ts";
import { OUTPUT_FOLDER_IPC } from "../shared/output-folder.ts";
import { POST_FILES_IPC } from "../shared/post-files.ts";
import { SYSTEM_IPC as S } from "../shared/system-ipc.ts";
import { UPDATES_IPC } from "../shared/updates.ts";
import { WECRA_FILES_IPC } from "../shared/wecra-files.ts";
import { WORKER_AUTH_IPC } from "../shared/worker-auth-ipc.ts";

function subscribe<T>(channel: string, listener: (value: T) => void): () => void {
  const handler = (_event: IpcRendererEvent, value: T) => listener(value);
  ipcRenderer.on(channel, handler);
  return () => ipcRenderer.removeListener(channel, handler);
}

const bridge: StudioBridge = {
  platform: process.platform,
  host: {
    get: () => ipcRenderer.invoke(IPC.hostGet),
    restart: () => ipcRenderer.invoke(IPC.hostRestart),
    onChange: (listener) => subscribe(IPC.hostChanged, listener),
  },
  settings: {
    get: () => ipcRenderer.invoke(IPC.settingsGet),
    update: (patch) => ipcRenderer.invoke(IPC.settingsUpdate, patch),
    onChange: (listener) => subscribe(IPC.settingsChanged, listener),
  },
  notify: (notice) => ipcRenderer.invoke(IPC.notify, notice),
  onNoticeClicked: (listener) => subscribe(IPC.noticeClicked, listener),
  rendererReady: () => ipcRenderer.send(IPC.rendererReady),
  onAppNotice: (listener) => subscribe(IPC.appNotice, listener),
  openExternal: (url) => ipcRenderer.invoke(IPC.openExternal, url),
  onMenuCommand: (listener) => subscribe(IPC.menuCommand, listener),
  onWindowState: (listener) => subscribe(IPC.windowState, listener),
  accounts: {
    state: () => ipcRenderer.invoke(A.state),
    onChange: (listener) => subscribe(A.changed, listener),
    apps: () => ipcRenderer.invoke(A.apps),
    saveMetaApp: (input) => ipcRenderer.invoke(A.saveMetaApp, input),
    saveLinkedInApp: (input) => ipcRenderer.invoke(A.saveLinkedInApp, input),
    forgetMetaSecret: () => ipcRenderer.invoke(A.forgetMetaSecret),
    connectMeta: (brandId) => ipcRenderer.invoke(A.connectMeta, brandId),
    connectLinkedIn: (brandId) => ipcRenderer.invoke(A.connectLinkedIn, brandId),
    confirmMeta: (selections) => ipcRenderer.invoke(A.confirmMeta, selections),
    cancel: () => ipcRenderer.invoke(A.cancel),
    dismiss: () => ipcRenderer.invoke(A.dismiss),
    check: (account) => ipcRenderer.invoke(A.check, account),
    disconnect: (id) => ipcRenderer.invoke(A.disconnect, id),
  },
  fonts: {
    list: (options) => ipcRenderer.invoke(FONTS_IPC.list, options),
    read: (postscriptName) => ipcRenderer.invoke(FONTS_IPC.read, postscriptName),
    brand: (files) => ipcRenderer.invoke(DESIGNER_FONTS_IPC.brand, files),
    woff2ToSfnt: (bytes) => ipcRenderer.invoke(DESIGNER_FONTS_IPC.woff2ToSfnt, bytes),
  },
  drafts: {
    save: (draft) => ipcRenderer.invoke(DRAFTS_IPC.save, draft),
    saveSync: (draft) => ipcRenderer.sendSync(DRAFTS_IPC.saveSync, draft) === true,
    load: (contentId) => ipcRenderer.invoke(DRAFTS_IPC.load, contentId),
    remove: (contentId) => ipcRenderer.invoke(DRAFTS_IPC.remove, contentId),
  },
  wecraFiles: {
    list: () => ipcRenderer.invoke(WECRA_FILES_IPC.list),
    open: (fileKey) => ipcRenderer.invoke(WECRA_FILES_IPC.open, String(fileKey)),
    read: (copyId, part) => ipcRenderer.invoke(WECRA_FILES_IPC.read, String(copyId), String(part)),
    close: (copyId) => ipcRenderer.invoke(WECRA_FILES_IPC.close, String(copyId)),
  },
  postFiles: {
    save: (request) => ipcRenderer.invoke(POST_FILES_IPC.save, request),
    share: (request) => ipcRenderer.invoke(POST_FILES_IPC.share, request),
    reveal: (paths) => ipcRenderer.invoke(POST_FILES_IPC.reveal, paths),
    copy: (request, text) => ipcRenderer.invoke(POST_FILES_IPC.copy, request, String(text)),
    whatsapp: (request, text) => ipcRenderer.invoke(POST_FILES_IPC.whatsapp, request, String(text)),
  },
  lifecycle: {
    onFlushRequest: (listener) => subscribe(DRAFTS_IPC.flushRequest, listener),
    flushDone: (id) => ipcRenderer.send(DRAFTS_IPC.flushDone, id),
  },
  system: {
    info: () => ipcRenderer.invoke(A.systemInfo),
    reveal: (target) => ipcRenderer.invoke(A.systemReveal, target),
    tunnelToken: {
      has: () => ipcRenderer.invoke(A.tunnelHas),
      save: (token) => ipcRenderer.invoke(A.tunnelSave, token),
      forget: () => ipcRenderer.invoke(A.tunnelForget),
    },
    backup: {
      create: () => ipcRenderer.invoke(A.backupCreate),
      restore: () => ipcRenderer.invoke(A.backupRestore),
    },
  },
  packaging: {
    health: () => ipcRenderer.invoke(S.health),
    tools: (refresh) => ipcRenderer.invoke(S.tools, refresh === true),
    onChange: (listener) => subscribe<void>(S.changed, () => listener()),
    workerEnv: {
      get: () => ipcRenderer.invoke(S.workerEnv),
      set: (name, value) => ipcRenderer.invoke(S.workerEnvSet, name, value),
      remove: (name) => ipcRenderer.invoke(S.workerEnvRemove, name),
    },
    loginItem: {
      get: () => ipcRenderer.invoke(S.loginItem),
      set: (enabled) => ipcRenderer.invoke(S.loginItemSet, enabled),
    },
    runtime: () => ipcRenderer.invoke(S.runtime),
  },
  // Studio's own updates (main/updater.ts): the top bar's pill, Ayarlar → Hakkında.
  updates: {
    get: () => ipcRenderer.invoke(UPDATES_IPC.get),
    check: () => ipcRenderer.invoke(UPDATES_IPC.check),
    restart: () => ipcRenderer.invoke(UPDATES_IPC.restart),
    onChange: (listener) => subscribe(UPDATES_IPC.changed, listener),
  },
  // Cloud mode: never a token, only the address, the state and the sign-in / out steps.
  cloud: {
    view: () => ipcRenderer.invoke(CLOUD_IPC.view),
    login: (input) => ipcRenderer.invoke(CLOUD_IPC.login, input),
    logout: () => ipcRenderer.invoke(CLOUD_IPC.logout),
    relaunch: () => ipcRenderer.invoke(CLOUD_IPC.relaunch),
    check: () => ipcRenderer.invoke(CLOUD_IPC.check),
    sessionLost: () => ipcRenderer.send(CLOUD_IPC.sessionLost),
    onReauthRequest: (listener) => subscribe<number>(CLOUD_IPC.reauthRequest, listener),
    reauthDone: (id, ok) => ipcRenderer.send(CLOUD_IPC.reauthDone, id, ok),
    inspectInvite: (input) => ipcRenderer.invoke(CLOUD_IPC.inviteInspect, input),
    acceptInvite: (input) => ipcRenderer.invoke(CLOUD_IPC.inviteAccept, input),
  },
  // "Google ile giriş yap" (local mode): never a token, only the account shown and the steps.
  directory: {
    view: () => ipcRenderer.invoke(DIRECTORY_IPC.view),
    signIn: () => ipcRenderer.invoke(DIRECTORY_IPC.signIn),
    cancel: () => ipcRenderer.invoke(DIRECTORY_IPC.cancel),
    signOut: () => ipcRenderer.invoke(DIRECTORY_IPC.signOut),
    onChange: (listener) => subscribe(DIRECTORY_IPC.changed, listener),
  },
  // Cloud mode: the AI CLIs' sign-in / sign-out through this Mac's worker (main/worker-auth.ts).
  workerAuth: {
    run: (provider, action) =>
      ipcRenderer.invoke(WORKER_AUTH_IPC.run, String(provider), String(action)),
  },
  // Cloud mode: the post shown, fetched into the media cache ahead of "Düzenle".
  media: {
    prefetch: (request) => ipcRenderer.invoke(MEDIA_IPC.prefetch, request),
    cancelPrefetch: (key) =>
      ipcRenderer.invoke(MEDIA_IPC.cancel, typeof key === "string" ? key : undefined),
  },
  // "Çıktı klasörü": the picker answers a path (or null); the main process checks and saves.
  chooseOutputFolder: () => ipcRenderer.invoke(OUTPUT_FOLDER_IPC.choose),
  outputFolder: {
    suggested: () => ipcRenderer.invoke(OUTPUT_FOLDER_IPC.suggested),
    createSuggested: () => ipcRenderer.invoke(OUTPUT_FOLDER_IPC.createSuggested),
    select: (path) => ipcRenderer.invoke(OUTPUT_FOLDER_IPC.select, String(path)),
    reveal: () => ipcRenderer.invoke(OUTPUT_FOLDER_IPC.reveal),
  },
};

// The hidden canvas runner's page (its window's extra argument) also gets the runner's channels.
const canvasRunner: CanvasRunnerBridge | undefined = process.argv.includes(CANVAS_RUNNER_ARG)
  ? {
      onJob: (listener) => subscribe(CANVAS_RUNNER_IPC.job, listener),
      onCancel: (listener) => subscribe(CANVAS_RUNNER_IPC.cancel, listener),
      onPing: (listener) => subscribe(CANVAS_RUNNER_IPC.ping, listener),
      ready: () => ipcRenderer.send(CANVAS_RUNNER_IPC.ready),
      progress: (update) => ipcRenderer.send(CANVAS_RUNNER_IPC.progress, update),
      done: (result) => ipcRenderer.send(CANVAS_RUNNER_IPC.done, result),
      pong: (reply) => ipcRenderer.send(CANVAS_RUNNER_IPC.pong, reply),
    }
  : undefined;

contextBridge.exposeInMainWorld("studio", canvasRunner ? { ...bridge, canvasRunner } : bridge);

// Wecra's renderer (the post editor, the canvas runner) reads its desktop app's font service as
// `window.designer.fonts` (its engine/fonts.ts): Studio's main process runs it (designer-fonts.ts).
// Fonts only — Wecra's other desktop services (tabs, roles, theme …) are not Studio's.
const designerFonts: DesignerFontsBridge = {
  list: () => ipcRenderer.invoke(DESIGNER_FONTS_IPC.list),
  read: (id) => ipcRenderer.invoke(DESIGNER_FONTS_IPC.read, String(id)),
  preview: (family, text) =>
    ipcRenderer.invoke(DESIGNER_FONTS_IPC.preview, String(family), String(text)),
  onChanged: (listener) => subscribe(DESIGNER_FONTS_IPC.changed, () => listener()),
};
contextBridge.exposeInMainWorld("designer", { fonts: designerFonts });
