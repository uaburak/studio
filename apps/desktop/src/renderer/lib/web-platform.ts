// The web app's platform (apps/web, Aşama 6): the `StudioBridge` the renderer expects
// (shared/ipc.ts), built on the cloud API from the page itself — no Electron, no main process.
//
// - The session is an `HttpOnly; Secure; SameSite=Strict` cookie the API sets on this origin
//   (`/api/auth/web/*`, packages/contract auth.ts WEB_SESSION_COOKIE): no script here ever sees the
//   token, and nothing about the session is written to localStorage. The page keeps only the CSRF
//   token, in memory, and `csrfFetch` adds it as `X-Studio-CSRF` to the page's own unsafe `/api/`
//   requests (installed on `globalThis.fetch`, so every request of the renderer carries it); a
//   stale token (the account signed in again in another tab) is read again once and the request
//   repeated.
// - Cloud mode as the renderer knows it: `host.cloud` with this page's origin, the link's state
//   (connecting → connected / auth_required / unreachable) and the account's role; `cloud.*` signs
//   in, accepts an invite, signs out; "relaunch" reloads the page. The state is read once at start
//   and again only when a request says the session is gone (no polling).
// - Settings (sidebar, panel, route, appearance, the agent choice): this browser's localStorage;
//   nothing secret, and the session part (route, brand) is dropped on sign-out.
// - What only the Mac app has (lib/platform.ts `mac`) is absent: no system, fonts, drafts,
//   files, packaging bridges; the views hide those parts or say so. Connecting social accounts
//   runs on the cloud API's own flow instead (features/accounts/web-accounts.ts, back through
//   `/oauth-done`: lib/web-oauth-return.ts).
import {
  type ApiClient,
  createApiClient,
  WEB_CSRF_HEADER,
  type WebSession,
} from "@studio/contract";
import {
  type CloudBridge,
  type CloudInviteInspectResult,
  type CloudLinkState,
  type CloudResult,
  type CloudRole,
  type CloudView,
  inviteTokenFrom,
  loginBody,
} from "../../shared/cloud-ipc.ts";
import type {
  DesktopSettings,
  HostSnapshot,
  SettingsPatch,
  StudioBridge,
  WindowState,
} from "../../shared/ipc.ts";
import { describeError } from "./api.ts";
import { fallbackSettings, setBridge } from "./bridge.ts";
import { WEB_PLATFORM } from "./platform.ts";
import { readInviteFromLocation } from "./web-invite.ts";
import { readOAuthReturnFromLocation } from "./web-oauth-return.ts";

const UNSAFE_METHODS = new Set(["POST", "PUT", "PATCH", "DELETE"]);

function requestUrl(input: RequestInfo | URL): string {
  return typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
}

function requestMethod(input: RequestInfo | URL, init?: RequestInit): string {
  const method = init?.method ?? (input instanceof Request ? input.method : "GET");
  return method.toUpperCase();
}

/**
 * `fetch` that adds the CSRF token to this origin's unsafe `/api/` requests (never to another
 * origin), and on a `403` that says the token was stale (`X-Studio-CSRF: invalid`) asks
 * `refresh` for a fresh one and sends the request once more.
 */
export function csrfFetch(
  base: typeof fetch,
  options: {
    origin: string;
    token(): string | null;
    refresh?(): Promise<string | null>;
  },
): typeof fetch {
  return async (input, init) => {
    let url: URL;
    try {
      url = new URL(requestUrl(input), options.origin);
    } catch {
      return base(input, init);
    }
    const method = requestMethod(input, init);
    if (
      !UNSAFE_METHODS.has(method) ||
      url.origin !== options.origin ||
      !url.pathname.startsWith("/api/")
    ) {
      return base(input, init);
    }
    const send = (token: string | null) => {
      const headers = new Headers(
        init?.headers ?? (input instanceof Request ? input.headers : undefined),
      );
      if (token) headers.set(WEB_CSRF_HEADER, token);
      else headers.delete(WEB_CSRF_HEADER);
      return base(input, { ...init, headers });
    };
    const token = options.token();
    const res = await send(token);
    if (res.status !== 403 || res.headers.get(WEB_CSRF_HEADER) !== "invalid" || !options.refresh) {
      return res;
    }
    const fresh = await options.refresh();
    return fresh && fresh !== token ? send(fresh) : res;
  };
}

/** "Safari", "Chrome" …: the session's name in the account's session list. */
export function browserName(userAgent: string): string {
  if (/Edg\//.test(userAgent)) return "Edge";
  if (/Firefox\//.test(userAgent)) return "Firefox";
  if (/Chrome\//.test(userAgent)) return "Chrome";
  if (/Safari\//.test(userAgent)) return "Safari";
  return "Tarayıcı";
}

/** The settings key in this browser's localStorage (nothing secret is stored there). */
export const WEB_SETTINGS_KEY = "studio.web.settings.v1";

function mergeSettings(settings: DesktopSettings, patch: SettingsPatch): DesktopSettings {
  return {
    ...settings,
    ...patch,
    agent: {
      last: patch.agent?.last !== undefined ? patch.agent.last : settings.agent.last,
      conversations: { ...settings.agent.conversations, ...patch.agent?.conversations },
    },
    session: { ...settings.session, ...patch.session },
    onboarding: { ...settings.onboarding, ...patch.onboarding },
  } as DesktopSettings;
}

function loadSettings(storage: Storage | null): DesktopSettings {
  const base = fallbackSettings();
  // The Mac's first-run guide (its local server, worker, CLI sign-ins, the output folder) is not
  // the web app's.
  base.onboarding = { ...base.onboarding, completed: true };
  if (!storage) return base;
  try {
    const raw = storage.getItem(WEB_SETTINGS_KEY);
    if (!raw) return base;
    const saved = JSON.parse(raw) as Partial<DesktopSettings>;
    return mergeSettings(base, saved as SettingsPatch);
  } catch {
    return base;
  }
}

function saveSettings(storage: Storage | null, settings: DesktopSettings): void {
  if (!storage) return;
  try {
    storage.setItem(WEB_SETTINGS_KEY, JSON.stringify(settings));
  } catch {
    // Private mode, quota: the settings live for this page only.
  }
}

/**
 * Görünüm: the Mac app sets the window's theme in the main process (nativeTheme); here the page
 * does it itself with the tokens' `data-theme` (styles/tokens.css). "system" follows the browser.
 */
function applyAppearance(settings: DesktopSettings): void {
  if (typeof document === "undefined") return;
  const root = document.documentElement;
  if (settings.appearance === "light" || settings.appearance === "dark") {
    root.dataset.theme = settings.appearance;
  } else {
    delete root.dataset.theme;
  }
}

function defaultStorage(): Storage | null {
  try {
    return typeof window !== "undefined" ? window.localStorage : null;
  } catch {
    return null;
  }
}

const SIGNED_IN = "Giriş yapıldı.";
const TOO_MANY = "Çok fazla deneme yapıldı; biraz bekleyip tekrar dene.";
const INVITE_INVALID =
  "Bu davet geçersiz, kullanılmış ya da süresi dolmuş. Ajansından yeni bir davet iste.";
const INVITE_UNREADABLE =
  "Davet kodu tanınmadı: ajansından gelen kodu ya da bağlantıyı olduğu gibi yapıştır.";

function statusOf(error: unknown): number | undefined {
  const status = (error as { status?: unknown } | null)?.status;
  return typeof status === "number" ? status : undefined;
}

function failure(error: unknown, unauthorized?: string): CloudResult {
  const status = statusOf(error);
  if (status === 429) return { ok: false, message: TOO_MANY };
  if (status === 401 && unauthorized) return { ok: false, message: unauthorized };
  return { ok: false, message: describeError(error) };
}

export interface WebPlatformOptions {
  /** This page's origin (`https://app.burakkoc.net`); default `location.origin`. */
  origin?: string;
  /** The network `fetch` (the CSRF wrapper goes around it); default the page's own. */
  fetch?: typeof fetch;
  /** Where the settings are kept; default localStorage (null: memory only). */
  storage?: Storage | null;
  /** "Relaunch": reload the page. */
  reload?: () => void;
  /** Opens a link in a new tab. */
  openWindow?: (url: string) => void;
  userAgent?: string;
}

export interface WebPlatform {
  bridge: StudioBridge;
  /** The CSRF-aware `fetch` (lib/web-platform.ts `csrfFetch` over the network fetch). */
  fetch: typeof fetch;
  /** Reads the cookie's session (once at start; again when a request lost it). */
  start(): Promise<void>;
  /** The CSRF token now (memory only), null while signed out. */
  csrfToken(): string | null;
}

export function createWebPlatform(options: WebPlatformOptions = {}): WebPlatform {
  const origin = options.origin ?? window.location.origin;
  const network = options.fetch ?? globalThis.fetch.bind(globalThis);
  const storage = options.storage === undefined ? defaultStorage() : options.storage;
  const reload = options.reload ?? (() => window.location.reload());
  const openWindow =
    options.openWindow ?? ((url: string) => void window.open(url, "_blank", "noopener,noreferrer"));
  const deviceName = browserName(
    options.userAgent ?? (typeof navigator !== "undefined" ? navigator.userAgent : ""),
  );

  let csrf: string | null = null;
  let state: CloudLinkState = "connecting";
  let email = "";
  let role: CloudRole | undefined;
  let detail: string | null = null;
  const hostListeners = new Set<(snapshot: HostSnapshot) => void>();

  const snapshot = (): HostSnapshot => ({
    status: { kind: "attached" },
    apiPort: null,
    lanPort: null,
    instance: null,
    lanUrls: [],
    tunnelUrl: null,
    tunnelNote: null,
    services: {},
    ownsChildren: false,
    cloud: { url: origin, state, email, detail, ...(role ? { role } : {}) },
  });
  const emit = () => {
    const next = snapshot();
    for (const listener of hostListeners) listener(next);
  };

  let reading: Promise<void> | null = null;
  const refresh = async (): Promise<string | null> => {
    await readSession();
    return csrf;
  };
  const wrapped = csrfFetch(network, { origin, token: () => csrf, refresh });
  const api: ApiClient = createApiClient({ baseUrl: "", fetch: wrapped });

  const adopt = (session: WebSession) => {
    csrf = session.csrfToken;
    // The account's sign-in name: its username, else its e-mail.
    email = session.user.username ?? session.user.email ?? "";
    role = session.user.role;
    state = "connected";
    detail = null;
  };

  const signedOut = () => {
    csrf = null;
    state = "auth_required";
    detail = null;
  };

  function readSession(): Promise<void> {
    reading ??= (async () => {
      try {
        adopt(await api.auth.web.session());
      } catch (error) {
        const status = statusOf(error);
        if (status === 401 || status === 403) signedOut();
        else {
          state = "unreachable";
          detail = describeError(error);
        }
      } finally {
        reading = null;
      }
      emit();
    })();
    return reading;
  }

  let settings = loadSettings(storage);
  applyAppearance(settings);
  const settingsListeners = new Set<(s: DesktopSettings) => void>();
  const updateSettings = (patch: SettingsPatch) => {
    settings = mergeSettings(settings, patch);
    saveSettings(storage, settings);
    applyAppearance(settings);
    for (const listener of settingsListeners) listener(settings);
    return settings;
  };

  const view = (): CloudView => ({
    mode: "cloud",
    url: origin,
    email,
    signedIn: state === "connected",
    state,
    detail,
    role: role ?? null,
  });

  const cloud: CloudBridge = {
    view: async () => view(),
    login: async (input) => {
      try {
        const session = await api.auth.web.login({
          ...loginBody(input.identifier),
          password: input.password,
          deviceName,
          platform: "web",
        });
        adopt(session);
        emit();
        return { ok: true, message: SIGNED_IN, role: session.user.role };
      } catch (error) {
        return failure(error);
      }
    },
    logout: async () => {
      try {
        await api.auth.web.logout();
      } catch {
        // The session may be gone already; the cookie is cleared by the next 401 anyway.
      }
      signedOut();
      // Where this account was (route, brand) is not the next account's business.
      updateSettings({ session: { route: "new", currentBrandId: null } });
      emit();
      return { ok: true, message: "Çıkış yapıldı." };
    },
    relaunch: async () => {
      reload();
      return { ok: true, message: "Sayfa yenileniyor…" };
    },
    check: () => readSession(),
    sessionLost: () => {
      void readSession();
    },
    // No main process asks for the password: the page's own requests use the dialog directly.
    onReauthRequest: () => () => undefined,
    reauthDone: () => undefined,
    inspectInvite: async (input): Promise<CloudInviteInspectResult> => {
      const token = inviteTokenFrom(input.code);
      if (!token) return { ok: false, message: INVITE_UNREADABLE };
      try {
        const result = await api.auth.inspectInvite({ token });
        if (!result.valid) return { ok: false, message: INVITE_INVALID };
        return {
          ok: true,
          name: result.name ?? "",
          email: result.email ?? "",
          expiresAt: result.expiresAt ?? null,
        };
      } catch (error) {
        const result = failure(error);
        return { ok: false, message: result.message };
      }
    },
    acceptInvite: async (input) => {
      const token = inviteTokenFrom(input.code);
      if (!token) return { ok: false, message: INVITE_UNREADABLE };
      try {
        const session = await api.auth.web.acceptInvite({
          token,
          password: input.password,
          deviceName,
          platform: "web",
        });
        adopt(session);
        emit();
        return { ok: true, message: SIGNED_IN, role: session.user.role };
      } catch (error) {
        return failure(error, INVITE_INVALID);
      }
    },
  };

  const windowListeners = new Set<(s: WindowState) => void>();
  // A browser tab has no traffic lights: the title bar's controls sit at the edge, as in full
  // screen (`fullScreen` only moves them, components/shell/sidebar.tsx WindowControls).
  const windowState = (): WindowState => ({
    fullScreen: true,
    focused: typeof document === "undefined" ? true : document.hasFocus(),
  });

  const bridge: StudioBridge = {
    platform: WEB_PLATFORM,
    host: {
      get: async () => snapshot(),
      // "Yeniden başlat" of the Mac's server has nothing to restart here: check the link again.
      restart: () => readSession(),
      onChange: (listener) => {
        hostListeners.add(listener);
        return () => hostListeners.delete(listener);
      },
    },
    settings: {
      get: async () => settings,
      update: async (patch) => updateSettings(patch),
      onChange: (listener) => {
        settingsListeners.add(listener);
        return () => settingsListeners.delete(listener);
      },
    },
    // Notifications come from the Mac app's main process; the web app shows its own toasts.
    notify: async () => undefined,
    onNoticeClicked: () => () => undefined,
    openExternal: async (url) => {
      if (/^https?:\/\//i.test(url)) openWindow(url);
    },
    onMenuCommand: () => () => undefined,
    // The output folder holds files of the Mac that keeps the data; a browser has none.
    chooseOutputFolder: async () => null,
    onWindowState: (listener) => {
      windowListeners.add(listener);
      const changed = () => listener(windowState());
      changed();
      if (typeof window !== "undefined") {
        window.addEventListener("focus", changed);
        window.addEventListener("blur", changed);
      }
      return () => {
        windowListeners.delete(listener);
        if (typeof window !== "undefined") {
          window.removeEventListener("focus", changed);
          window.removeEventListener("blur", changed);
        }
      };
    },
    cloud,
  };

  return { bridge, fetch: wrapped, start: readSession, csrfToken: () => csrf };
}

/**
 * Makes this page the web app: the bridge above, the CSRF-aware `fetch` for every request of the
 * renderer, and the session read. Called once, before the renderer's main.tsx (apps/web).
 */
export function installWebPlatform(options: WebPlatformOptions = {}): WebPlatform {
  // An invite link's token leaves the address bar before anything else runs; so does the
  // connect flow's way back (`/oauth-done?flow=…`).
  readInviteFromLocation();
  readOAuthReturnFromLocation();
  const web = createWebPlatform(options);
  globalThis.fetch = web.fetch;
  setBridge(web.bridge);
  document.documentElement.dataset.web = "";
  void web.start();
  return web;
}
