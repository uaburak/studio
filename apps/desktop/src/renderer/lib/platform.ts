// The platform the renderer runs on, behind one small interface (Aşama 6). The same views run in
// three places:
// - `electron`: the Mac app (`window.studio` from the preload, shared/ipc.ts `StudioBridge`);
// - `web`: the web app (apps/web), the same renderer in a browser against the cloud API, with the
//   bridge of lib/web-platform.ts (cookie session, no main process);
// - `browser`: the plain stand-in of lib/bridge.ts (the component gallery, headless checks, tests),
//   which keeps today's views as they are.
// Views ask here what exists instead of asking which bridge they got. Only `web` changes anything:
// the Mac app's behaviour does not depend on this module.
import { bridge } from "./bridge.ts";

export type PlatformKind = "electron" | "web" | "browser";

/** `StudioBridge.platform` of the web app's bridge (lib/web-platform.ts). */
export const WEB_PLATFORM = "web";

export interface PlatformCapabilities {
  kind: PlatformKind;
  /**
   * The Mac's own parts exist: this Mac's server and worker, the CLI sign-ins (Claude Code,
   * Codex, Antigravity), installed fonts, files and Finder, drafts on disk, the tunnel and pairing,
   * starting with the Mac, macOS notifications. False only in the web app, which hides them or
   * says they are in the Mac app (`MAC_ONLY`).
   */
  mac: boolean;
  /** Wecra's canvas editor is part of this build (the web build leaves it out: apps/web). */
  canvasEditor: boolean;
}

/** Which platform this page runs on. */
export function platformKind(): PlatformKind {
  if (bridge().platform === WEB_PLATFORM) return "web";
  return typeof window !== "undefined" && window.studio !== undefined ? "electron" : "browser";
}

export function platform(): PlatformCapabilities {
  const kind = platformKind();
  const web = kind === "web";
  return { kind, mac: !web, canvasEditor: !web };
}

/** Width Windows' caption buttons take at the top right (`titleBarOverlay`, main/window-chrome.ts). */
export const WINDOWS_CAPTION_WIDTH = 138;

/**
 * Room the window's own controls need in the top bar: macOS' traffic lights on the left (94 px,
 * as before; also the web app and the gallery), Windows' caption buttons on the right.
 */
export function windowChrome(os: string = bridge().platform): {
  leftInset: number;
  rightInset: number;
} {
  if (os === "win32") return { leftInset: 12, rightInset: WINDOWS_CAPTION_WIDTH };
  return { leftInset: 94, rightInset: 0 };
}

/** The web app (apps/web). */
export function isWeb(): boolean {
  return platformKind() === "web";
}

/** What the web app says where a Mac-only part would be. */
export const MAC_ONLY = "Bu özellik Mac uygulamasında.";
