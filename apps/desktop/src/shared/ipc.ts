// Typed contract between the main process and the renderer (through the preload bridge).
// Only plain JSON values cross it.
import type { AccountsBridge, SystemBridge } from "./accounts-ipc.ts";
import type { CanvasRunnerBridge } from "./canvas-runner.ts";
import type { CloudBridge, CloudStatus } from "./cloud-ipc.ts";
import type { DirectoryBridge } from "./directory-ipc.ts";
import type { DraftsBridge, LifecycleBridge } from "./drafts.ts";
import type { FontsBridge } from "./fonts.ts";
import type { MediaBridge } from "./media-ipc.ts";
import type { OutputFolderBridge } from "./output-folder.ts";
import type { PostFilesBridge } from "./post-files.ts";
import type { PackagingBridge } from "./system-ipc.ts";
import type { UpdatesBridge } from "./updates.ts";
import type { WecraFilesBridge } from "./wecra-files.ts";
import type { WorkerAuthBridge } from "./worker-auth-ipc.ts";

export type ServiceName = "api" | "gateway" | "worker" | "tunnel";

export type ServicePhase =
  | { kind: "idle" }
  | { kind: "running"; pid: number }
  /** Exited with `exitStatus`; relaunching after `delayMs`. */
  | { kind: "restarting"; exitStatus: number; delayMs: number }
  | { kind: "failed"; message: string }
  | { kind: "stopped" };

export type HostStatus =
  | { kind: "stopped" }
  | { kind: "starting"; message: string }
  | { kind: "running" }
  /** Another copy of Studio already serves the API from this state folder; we use it. */
  | { kind: "attached" }
  | { kind: "error"; message: string; log: string };

export interface HostSnapshot {
  status: HostStatus;
  /** http://127.0.0.1:<apiPort> while up. */
  apiPort: number | null;
  lanPort: number | null;
  /** HealthResponse.instance of this Mac's host. */
  instance: string | null;
  lanUrls: string[];
  tunnelUrl: string | null;
  tunnelNote: string | null;
  services: Partial<Record<ServiceName, ServicePhase>>;
  /** This app runs the children (quitting stops them). */
  ownsChildren: boolean;
  /**
   * Cloud mode only (shared/cloud-ipc.ts): the app talks to this cloud API and runs only the
   * worker here; absent in local mode.
   */
  cloud?: CloudStatus;
}

export type Appearance = "system" | "light" | "dark";

export interface AgentChoiceValue {
  model: string;
  effort: string;
}

export interface SessionState {
  sidebarPresented: boolean;
  /** Left sidebar width in px (dragged by its edge). */
  sidebarWidth: number;
  panelPresented: boolean;
  panelPane: string;
  panelExpanded: boolean;
  /** Right panel width in px (dragged by its edge). */
  panelWidth: number;
  /** Last route: "new", "c:<conversationId>", "brands", "brand:<id>/<tab>" … */
  route: string;
  currentBrandId: string | null;
  /** The sidebar's Genel / Marka switch. */
  chatScope: "general" | "brand";
  collapsedGroups: string[];
}

export interface DesktopSettings {
  /** This app runs the API and worker itself (otherwise it only attaches). */
  hostEnabled: boolean;
  /**
   * "Aynı Wi-Fi" (right panel): the LAN gateway + Bonjour, so paired phones on this network reach
   * the Mac. Off by default.
   */
  lanEnabled: boolean;
  repoPath: string;
  /** "Uzaktan erişim" (right panel): the Cloudflare tunnel (with its own loopback gateway). Off by default. */
  remoteControlEnabled: boolean;
  remoteHostname: string;
  /** "Adın": the sidebar name ("" = the Claude account's name). */
  ownerName: string;
  appearance: Appearance;
  notificationsEnabled: boolean;
  /** "Mac'i uyanık tut": no idle sleep while jobs run or a schedule is due within the hour. */
  keepAwake: boolean;
  /**
   * "Mac uyumasın": no system sleep at all while Studio runs (the display may still sleep; closing
   * the lid still sleeps). Off: `keepAwake`'s rule above.
   */
  alwaysAwake: boolean;
  agent: {
    last: AgentChoiceValue | null;
    conversations: Record<string, AgentChoiceValue>;
  };
  session: SessionState;
  /** Ayarlar: the section ⌘, reopens ("" = the default one). */
  settingsSection: string;
  /** First-run guide: finished for good, skipped (resumable), and where it stopped. */
  onboarding: OnboardingState;
  /**
   * "Çıktı klasörü" (shared/output-folder.ts): the absolute path approved posts, reels, stories
   * and generated images are written to as files ("" = not chosen yet; the first-run guide asks
   * for it before anything else). Studio's own data folder is separate and never moves.
   */
  outputFolder: string;
}

/**
 * The first-run guide (renderer features/onboarding): where it stopped, which steps were
 * finished or passed with "Şimdilik geç", and whether the main screen's "Kurulumu tamamla" list
 * was closed. Step ids are the guide's own (`folder`, `ai`, `tools`, `brand`, `social`, `phone`).
 */
export interface OnboardingState {
  /** Finished with "Studio'yu kullanmaya başla" (it never opens by itself again). */
  completed: boolean;
  /** Closed before the end (resumable from Yardım → Kurulumu yeniden göster). */
  skipped: boolean;
  /** The step it was on. */
  step: string;
  /** Steps left with their condition met. */
  doneSteps: string[];
  /** Steps passed with "Şimdilik geç", or left open when the guide was closed early. */
  skippedSteps: string[];
  /** The main screen's "Kurulumu tamamla" list was closed with its ✕. */
  reminderDismissed: boolean;
}

export type SettingsPatch = Partial<Omit<DesktopSettings, "agent" | "session" | "onboarding">> & {
  agent?: Partial<DesktopSettings["agent"]>;
  session?: Partial<SessionState>;
  /** Merged into the saved state (the fields not sent are kept). */
  onboarding?: Partial<OnboardingState>;
};

/** Menu and global shortcuts the main process forwards to the renderer. */
export type MenuCommand =
  | "new-chat"
  | "search"
  | "settings"
  | "toggle-sidebar"
  | "toggle-panel"
  | "back"
  | "forward"
  | "rename"
  | "gallery"
  /** Git: Profil, Takvim (⇧⌘K), Medya (⇧⌘M), Yeni marka (⇧⌘N), Marka ayarları (⇧⌘B). */
  | "go-posts"
  | "go-calendar"
  | "go-media"
  | "new-brand"
  | "brand-settings"
  /**
   * Yardım: keyboard shortcuts, the first-run guide ("Kurulumu yeniden göster"), the coach-mark
   * tour of the window ("Uygulama turu"), the logs folder in Finder.
   */
  | "help-shortcuts"
  | "help-onboarding"
  | "help-tour"
  | "help-logs"
  /** Trackpad swipe (BrowserWindow "swipe") or mouse back / forward ("app-command"). */
  | "swipe-back"
  | "swipe-forward";

export interface NoticeInput {
  /** Stable id: the same id is never shown twice. */
  id: string;
  title: string;
  body: string;
  /** Renderer route opened when the notice is clicked (e.g. "c:<conversationId>"). */
  route?: string;
}

export const IPC = {
  hostGet: "host:get",
  hostRestart: "host:restart",
  hostChanged: "host:changed",
  settingsGet: "settings:get",
  settingsUpdate: "settings:update",
  settingsChanged: "settings:changed",
  notify: "notify",
  noticeClicked: "notice:clicked",
  /** The page listens (notice clicks, app notices): what waited for it is delivered now. */
  rendererReady: "renderer:ready",
  /** A short message for the page to show (e.g. the window was reloaded after a crash). */
  appNotice: "app:notice",
  openExternal: "open-external",
  menuCommand: "menu:command",
  windowState: "window:state",
} as const;

export interface WindowState {
  fullScreen: boolean;
  focused: boolean;
}

/** What the preload exposes as `window.studio`. */
export interface StudioBridge {
  platform: string;
  host: {
    get(): Promise<HostSnapshot>;
    restart(): Promise<void>;
    onChange(listener: (snapshot: HostSnapshot) => void): () => void;
  };
  settings: {
    get(): Promise<DesktopSettings>;
    update(patch: SettingsPatch): Promise<DesktopSettings>;
    onChange(listener: (settings: DesktopSettings) => void): () => void;
  };
  notify(notice: NoticeInput): Promise<void>;
  onNoticeClicked(listener: (route: string) => void): () => void;
  /**
   * The page's listeners are in place: a notification click that opened the window, or a notice
   * about a reload, is delivered after this (absent outside Electron).
   */
  rendererReady?(): void;
  /** Short app messages from the main process (shown as a toast). */
  onAppNotice?(listener: (message: string) => void): () => void;
  openExternal(url: string): Promise<void>;
  onMenuCommand(listener: (command: MenuCommand) => void): () => void;
  onWindowState(listener: (state: WindowState) => void): () => void;
  /** Ayarlar → Hesaplar: connect flows and app credentials (absent outside Electron). */
  accounts?: AccountsBridge;
  /** Version, folders, tunnel token (absent outside Electron). */
  system?: SystemBridge;
  /** Fonts installed on this Mac (absent outside Electron and in an app started before it). */
  fonts?: FontsBridge;
  /** The post editor's working drafts on this Mac (absent outside Electron). */
  drafts?: DraftsBridge;
  /** Close / quit: the main process asks the page to write its drafts first. */
  lifecycle?: LifecycleBridge;
  /** Export a post's files: save dialog, share menu, Finder (absent outside Electron). */
  postFiles?: PostFilesBridge;
  /** Only in the hidden canvas runner's page (shared/canvas-runner.ts). */
  canvasRunner?: CanvasRunnerBridge;
  /** The Wecra files on this Mac, copied before read (absent outside Electron, older app). */
  wecraFiles?: WecraFilesBridge;
  /** Health, tools, worker keys, login item (absent outside Electron and in an older app). */
  packaging?: PackagingBridge;
  /** Studio's own updates (absent outside Electron and in an older app). */
  updates?: UpdatesBridge;
  /** Cloud mode: sign in / out, the link's state (absent outside Electron and in an older app). */
  cloud?: CloudBridge;
  /**
   * Cloud mode: the AI CLIs' sign-in / sign-out through this Mac's own worker (absent outside
   * Electron, in the web app and in an older app).
   */
  workerAuth?: WorkerAuthBridge;
  /** Cloud mode's media prefetch (absent outside Electron and in an older app). */
  media?: MediaBridge;
  /** "Google ile giriş yap" of this computer (absent outside Electron and in an older app). */
  directory?: DirectoryBridge;
  /**
   * "Çıktı klasörü": the folder picker (the chosen path, or null when cancelled; nothing is
   * saved). The browser stand-in and the web app answer null (they have no files of this Mac).
   */
  chooseOutputFolder(): Promise<string | null>;
  /** Check, create the suggested one, save, show in Finder (absent outside Electron). */
  outputFolder?: OutputFolderBridge;
}
