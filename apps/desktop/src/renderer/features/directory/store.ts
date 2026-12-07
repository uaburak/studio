// This computer's Google sign-in (shared/directory-ipc.ts) as one store for the whole page: the
// sign-in screen in front of the app (app-root.tsx), the owner's name and picture, Ayarlar →
// Hesap and the setup guide all read the same answer, from one subscription to the main process.
//
// The sign-in gate (local mode of the desktop app, where this computer keeps the data):
// - no account on this computer (never signed in, or signed out) → the sign-in screen, full
//   window, nothing of the app behind it;
// - an account is saved → the app, whether its session could be refreshed or not (offline, the
//   cloud unreachable, `expired`): the data is this computer's, nobody is locked out of it;
// - until the main process answered → a blank page (the screen does not flash up and go);
// - cloud mode, the web app, the browser stand-in, a main process without the directory, or one
//   that never answers → no gate (`none`).
import { useEffect } from "react";
import { create } from "zustand";
import type { DirectoryBridge, DirectoryView } from "../../../shared/directory-ipc.ts";
import { bridge } from "../../lib/bridge.ts";
import { isWeb } from "../../lib/platform.ts";

/** How long the first answer may take before the app opens without it (never locked out). */
export const DIRECTORY_LOAD_TIMEOUT_MS = 8_000;

export type DirectoryStatus = "loading" | "ready" | "failed";

interface DirectoryStoreState {
  /** The bridge this state belongs to (a test or a reload may bring another). */
  source: DirectoryBridge | null;
  status: DirectoryStatus;
  view: DirectoryView | null;
}

export const useDirectoryStore = create<DirectoryStoreState>(() => ({
  source: null,
  status: "loading",
  view: null,
}));

let detach: (() => void) | null = null;
let loadTimer: ReturnType<typeof setTimeout> | null = null;

function isCurrent(source: DirectoryBridge): boolean {
  return useDirectoryStore.getState().source === source;
}

/** Subscribes to `source` once (a new bridge replaces the old subscription). */
export function attachDirectory(source: DirectoryBridge | null): void {
  const state = useDirectoryStore.getState();
  if (state.source === source && (source === null || detach !== null)) return;
  detach?.();
  detach = null;
  if (loadTimer) clearTimeout(loadTimer);
  loadTimer = null;
  useDirectoryStore.setState({ source, status: source ? "loading" : "ready", view: null });
  if (!source) return;
  let changed = false;
  detach = source.onChange((view) => {
    changed = true;
    if (isCurrent(source)) useDirectoryStore.setState({ status: "ready", view });
  });
  source.view().then(
    (view) => {
      // A change that came first is newer than this answer.
      if (!changed && isCurrent(source)) useDirectoryStore.setState({ status: "ready", view });
    },
    () => {
      if (isCurrent(source) && useDirectoryStore.getState().status === "loading") {
        useDirectoryStore.setState({ status: "failed" });
      }
    },
  );
  loadTimer = setTimeout(() => {
    loadTimer = null;
    if (isCurrent(source) && useDirectoryStore.getState().status === "loading") {
      useDirectoryStore.setState({ status: "failed" });
    }
  }, DIRECTORY_LOAD_TIMEOUT_MS);
}

/** A sign-in or sign-out answered with the new view (the change event may come later). */
export function setDirectoryView(source: DirectoryBridge, view: DirectoryView): void {
  if (isCurrent(source)) useDirectoryStore.setState({ status: "ready", view });
}

/** Tests: forget the subscription (the next reader subscribes again). */
export function resetDirectoryStore(): void {
  detach?.();
  detach = null;
  if (loadTimer) clearTimeout(loadTimer);
  loadTimer = null;
  useDirectoryStore.setState({ source: null, status: "loading", view: null });
}

export interface DirectorySnapshot {
  /** This page has the directory bridge at all (the desktop app; not the web or the stand-in). */
  present: boolean;
  status: DirectoryStatus;
  view: DirectoryView | null;
}

const ABSENT: DirectorySnapshot = { present: false, status: "ready", view: null };
const LOADING: DirectorySnapshot = { present: true, status: "loading", view: null };

function snapshotOf(source: DirectoryBridge | null, state: DirectoryStoreState): DirectorySnapshot {
  if (!source) return ABSENT;
  if (state.source !== source) return LOADING;
  return { present: true, status: state.status, view: state.view };
}

/** The current answer, outside React (the menu commands). */
export function directorySnapshot(): DirectorySnapshot {
  return snapshotOf(bridge().directory ?? null, useDirectoryStore.getState());
}

/** The current answer; subscribes to the main process the first time it is read. */
export function useDirectoryState(): DirectorySnapshot {
  const source = bridge().directory ?? null;
  useEffect(() => attachDirectory(source), [source]);
  const status = useDirectoryStore((s) => (s.source === source ? s.status : null));
  const view = useDirectoryStore((s) => (s.source === source ? s.view : null));
  if (!source) return ABSENT;
  if (status === null) return LOADING;
  return { present: true, status, view };
}

// --- the gate --------------------------------------------------------------------------------------

/**
 * none: no sign-in here (cloud mode, the web app, no directory); loading: not known yet;
 * required: the sign-in screen; open: signed in (or signed in before), the app.
 */
export type SignInGate = "none" | "loading" | "required" | "open";

export function signInGate(
  directory: DirectorySnapshot,
  context: { web: boolean; cloud: boolean },
): SignInGate {
  if (context.web || context.cloud || !directory.present) return "none";
  if (directory.status === "loading") return "loading";
  // The main process did not answer: the data is this computer's, the app opens.
  if (directory.status === "failed" || !directory.view) return "none";
  if (!directory.view.available) return "none";
  // Signed in, even if the session could not be refreshed (offline, `expired`): the app.
  return directory.view.account ? "open" : "required";
}

/** The app's own commands (menu, shortcuts) wait while the sign-in screen is up. */
export function signInBlocksApp(gate: SignInGate): boolean {
  return gate === "loading" || gate === "required";
}

/** The gate right now, outside React (cloud mode answers `available: false` there). */
export function currentSignInGate(): SignInGate {
  return signInGate(directorySnapshot(), { web: isWeb(), cloud: false });
}

/**
 * Whether this mode has a Google account at all (the local desktop app): then no other name, also
 * while the answer is not in (or never comes).
 */
export function hasGoogleAccountMode(
  directory: DirectorySnapshot,
  context: { web: boolean; cloud: boolean },
): boolean {
  if (context.web || context.cloud || !directory.present) return false;
  return directory.view?.available !== false;
}
