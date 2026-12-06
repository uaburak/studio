// The main window's frame per platform. macOS: the unified top bar with inset traffic lights and
// sidebar vibrancy (unchanged). Windows: a hidden title bar whose caption buttons (minimise,
// maximise, close) are drawn by Windows over the top-right corner of Studio's top bar
// (`titleBarOverlay`), in Studio's page colours; the renderer leaves that corner free
// (renderer/lib/platform.ts `windowChrome`).
import type { BrowserWindowConstructorOptions, TitleBarOverlayOptions } from "electron";

/** The Windows AppUserModelID (notifications, taskbar grouping): the installer's appId. */
export const WINDOWS_APP_USER_MODEL_ID = "net.burakkoc.studio";

/** Height of Studio's top bar (renderer/components/shell/top-bar.tsx `TOP_BAR_HEIGHT`). */
export const TOP_BAR_HEIGHT = 44;

/** Studio's colours (renderer/styles/tokens.css): `--bg-page` and `--text-primary`. */
const COLORS = {
  light: { page: "#fcfcfb", text: "#151515" },
  dark: { page: "#1e1e1d", text: "#f3f3f0" },
} as const;

/** The caption buttons' strip on Windows, in the light or dark theme. */
export function titleBarOverlay(dark: boolean): TitleBarOverlayOptions {
  const c = dark ? COLORS.dark : COLORS.light;
  return { color: c.page, symbolColor: c.text, height: TOP_BAR_HEIGHT };
}

/** The frame options of the main window on `platform`. */
export function windowChromeOptions(
  platform: string,
  dark: boolean,
): Pick<
  BrowserWindowConstructorOptions,
  | "titleBarStyle"
  | "trafficLightPosition"
  | "vibrancy"
  | "visualEffectState"
  | "backgroundColor"
  | "titleBarOverlay"
> {
  if (platform === "win32") {
    return {
      titleBarStyle: "hidden",
      titleBarOverlay: titleBarOverlay(dark),
      // No vibrancy on Windows: an opaque page colour (no white flash before the first paint).
      backgroundColor: dark ? COLORS.dark.page : COLORS.light.page,
    };
  }
  return {
    titleBarStyle: "hiddenInset",
    trafficLightPosition: { x: 18, y: 16 },
    vibrancy: "sidebar",
    visualEffectState: "followWindow",
    backgroundColor: "#00000000",
  };
}
