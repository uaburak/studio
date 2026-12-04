// Cloud mode between the main process and the renderer. Local mode (the app runs its own API,
// gateway, worker and tunnel) is the default and stays exactly as it was; cloud mode is chosen at
// start-up only when the owner saved a cloud API address AND signed in (a session and the Mac's
// worker key are stored, sealed). The session token never crosses this bridge: the main process
// adds `Authorization: Bearer …` to the page's cloud-bound requests itself.
// Only plain JSON values cross it.

/** How this copy of the app runs (fixed for the life of the process). */
export type AppMode = "local" | "cloud";

/**
 * The cloud link as the main process sees it:
 * connecting (first check pending) · connected · unreachable (network / server down) ·
 * auth_required (the session expired or was revoked: sign in again).
 */
export type CloudLinkState = "connecting" | "connected" | "unreachable" | "auth_required";

/**
 * The signed-in account's role (packages/contract `UserRole`): `owner` "Süper admin" (this Mac
 * runs the worker), `member` "Admin" and `client` "Müşteri" (no worker on their Mac).
 */
export type CloudRole = "owner" | "member" | "client";

/** The cloud API's address when the owner types none (the Apple apps' `CloudServer.defaultURL`). */
export const DEFAULT_CLOUD_URL = "https://studio-api.burakkoc.net";

/** In `HostSnapshot.cloud` while the app runs in cloud mode (absent in local mode). */
export interface CloudStatus {
  /** `https://studio.example.com` (origin only). */
  url: string;
  state: CloudLinkState;
  /** The signed-in account's sign-in name: its username, else its e-mail ("" when unknown). */
  email: string;
  /** Last error, short and Turkish (shown under the state). */
  detail: string | null;
  /** The role this start runs with (absent from an older main process: the owner). */
  role?: CloudRole;
}

/** Ayarlar → Gelişmiş → Bulut (also in local mode: the saved address, nothing secret). */
export interface CloudView {
  mode: AppMode;
  /** The saved address ("" when none). */
  url: string;
  email: string;
  /** A session is stored (the next start runs in cloud mode). */
  signedIn: boolean;
  /** Cloud mode only. */
  state: CloudLinkState | null;
  detail: string | null;
  /** The stored account's role (null: none stored). */
  role?: CloudRole | null;
}

export interface CloudLoginInput {
  url: string;
  /** A username or, with `@`, an e-mail (the API's `identifier`). */
  identifier: string;
  password: string;
}

/**
 * The sign-in body for the API (contract `LoginRequest`): `identifier` always, and the older
 * `email` too when it is an e-mail, so a cloud from before usernames still signs e-mail accounts in.
 */
export function loginBody(identifier: string): { identifier: string; email?: string } {
  const value = identifier.trim();
  return value.includes("@") ? { identifier: value, email: value } : { identifier: value };
}

export type CloudResult =
  | {
      ok: true;
      message: string;
      /** The signed-in account's role (sign-in, accepted invite). */
      role?: CloudRole;
      /**
       * Cloud mode signed in again as an account that needs another start (the owner runs this
       * Mac's worker, an Admin or a customer does not): restart before going on.
       */
      relaunch?: boolean;
    }
  | { ok: false; message: string };

/** "Davet kodum var": the code (or a link with it) and the server to ask. */
export interface CloudInviteInput {
  url: string;
  code: string;
}

export interface CloudInviteAcceptInput extends CloudInviteInput {
  password: string;
}

/** Who an invite is for (`POST /api/auth/invites/inspect`), to check the name before accepting. */
export type CloudInviteInspectResult =
  | { ok: true; name: string; email: string; expiresAt: string | null }
  | { ok: false; message: string };

/** `relaunch()` under `electron-vite dev`: the app cannot restart its own dev server. */
export const DEV_RELAUNCH_MESSAGE =
  "Geliştirme kipinde (pnpm dev) Studio kendini yeniden başlatamaz. Terminalde Ctrl-C ile durdurup `pnpm dev`i yeniden çalıştır; Studio yeni kipte açılır.";

export const CLOUD_IPC = {
  view: "cloud:view",
  login: "cloud:login",
  logout: "cloud:logout",
  relaunch: "cloud:relaunch",
  check: "cloud:check",
  /** The page saw a 401 from the cloud: the main process checks the session itself. */
  sessionLost: "cloud:session-lost",
  /** Main → page: a main-process request needs the password again (`reauth_required`). */
  reauthRequest: "cloud:reauth-request",
  /** Page → main: that password dialog finished (true: `POST /api/auth/reauth` succeeded). */
  reauthDone: "cloud:reauth-done",
  inviteInspect: "cloud:invite-inspect",
  inviteAccept: "cloud:invite-accept",
} as const;

/** "sui_…" inside a pasted code or link (`https://…/davet#sui_…`, `studio://invite?token=…`). */
export function inviteTokenFrom(text: string): string | null {
  const match = /sui_[A-Za-z0-9_-]{43}(?![A-Za-z0-9_-])/.exec(text);
  return match ? match[0] : null;
}

/** `window.studio.cloud` (absent outside Electron and in an older app). */
export interface CloudBridge {
  view(): Promise<CloudView>;
  /**
   * Local mode: sign in, mint this Mac's worker keys, store everything sealed; cloud mode takes
   * effect after `relaunch()`. Cloud mode (session expired): sign in again, no restart.
   */
  login(input: CloudLoginInput): Promise<CloudResult>;
  /** Revoke this Mac's worker keys, end the session, forget it here; then local mode on relaunch. */
  logout(): Promise<CloudResult>;
  /**
   * Restart into the mode now stored. Packaged: quits and starts again (`ok`). Under
   * `electron-vite dev` nothing happens and `ok: false` says to rerun `pnpm dev`.
   */
  relaunch(): Promise<CloudResult>;
  /** Check the cloud now (the banner's "Yeniden dene"). */
  check(): Promise<void>;
  sessionLost(): void;
  onReauthRequest(listener: (id: number) => void): () => void;
  reauthDone(id: number, ok: boolean): void;
  /** "Davet kodum var": who the code is for (absent in an older app). */
  inspectInvite?(input: CloudInviteInput): Promise<CloudInviteInspectResult>;
  /** Set the password of an invited account and sign in with it (like `login`). */
  acceptInvite?(input: CloudInviteAcceptInput): Promise<CloudResult>;
}
