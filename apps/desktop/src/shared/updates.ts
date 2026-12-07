// Studio's own updates (main/updater.ts) between the main process and the window: the top bar's
// pill and Ayarlar → Hakkında's "Sürüm x.y.z · Güncellemeleri denetle". Only plain JSON crosses.

/**
 * Where the updater is. `upToDate` and `error` are what the last check found (a background check
 * that fails goes back to `idle`, quietly); `ready` is a downloaded update, installed when Studio
 * quits or at once with "Yeniden başlat ve güncelle".
 */
export type UpdateState =
  | { kind: "idle" }
  | { kind: "checking" }
  | { kind: "downloading"; percent: number; version: string | null }
  | { kind: "ready"; version: string }
  | { kind: "upToDate"; version: string }
  | { kind: "error"; message: string };

export interface UpdaterStatus {
  /** false: development copy, Windows without its installer, another platform. No checks. */
  enabled: boolean;
  /** Why it is off (Turkish, for Ayarlar); null while enabled. */
  disabledReason: string | null;
  state: UpdateState;
  /** The state comes from a check the owner asked for (shown), not the daily one (quiet). */
  manual: boolean;
  /** The running app's version. */
  current: string;
  /** When the last check finished (ISO), null: none yet. */
  checkedAt: string | null;
}

export const UPDATES_IPC = {
  get: "updates:get",
  check: "updates:check",
  restart: "updates:restart",
  changed: "updates:changed",
} as const;

/** `window.studio.updates` (absent outside Electron and in an older app). */
export interface UpdatesBridge {
  get(): Promise<UpdaterStatus>;
  /** "Güncellemeleri denetle": its progress and answer arrive through `onChange`. */
  check(): Promise<UpdaterStatus>;
  /** "Yeniden başlat ve güncelle": Studio's normal quit (host stopped), then the installer. */
  restart(): Promise<void>;
  onChange(listener: (status: UpdaterStatus) => void): () => void;
}
