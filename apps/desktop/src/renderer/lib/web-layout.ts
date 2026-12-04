// Which layout the web app (apps/web) uses: the Mac app's (a desktop browser) or the iPhone's
// (a narrow screen, or a touch screen up to a tablet's width). Only the web app asks: the Mac app
// (Electron) and the plain browser stand-in are always "desktop", so nothing changes there.
// The root element carries the choice (`data-web-layout`) for the stylesheet (styles/app.css).
import { useEffect, useSyncExternalStore } from "react";
import { isWeb } from "./platform.ts";

export type WebLayout = "desktop" | "mobile";

/** A phone's width, or a touch screen up to a small tablet's. */
export const MOBILE_LAYOUT_QUERY = "(max-width: 767px), (pointer: coarse) and (max-width: 1024px)";

function mediaQuery(): MediaQueryList | null {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") return null;
  return window.matchMedia(MOBILE_LAYOUT_QUERY);
}

/** The layout for this page now ("desktop" outside the web app). */
export function currentWebLayout(): WebLayout {
  if (!isWeb()) return "desktop";
  return mediaQuery()?.matches ? "mobile" : "desktop";
}

function subscribe(onChange: () => void): () => void {
  const query = mediaQuery();
  if (!query) return () => {};
  query.addEventListener?.("change", onChange);
  return () => query.removeEventListener?.("change", onChange);
}

/** The layout, following the window (a rotated tablet, a narrowed browser window). */
export function useWebLayout(): WebLayout {
  const layout = useSyncExternalStore(subscribe, currentWebLayout, () => "desktop" as const);
  useEffect(() => {
    if (!isWeb()) return;
    document.documentElement.dataset.webLayout = layout;
  }, [layout]);
  return layout;
}
