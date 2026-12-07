// Google sign-in of this computer (the account directory, packages/contract `directory.ts`)
// between the main process and the renderer. Local mode only: the computer registers in the
// directory so that an iPhone signed in with the same Google account finds and pairs with it
// without a code. Nothing secret crosses this bridge: the directory session token, the install id
// and a managed tunnel's token stay in the main process (sealed with safeStorage).

export const DIRECTORY_IPC = {
  view: "directory:view",
  signIn: "directory:sign-in",
  cancel: "directory:cancel",
  signOut: "directory:sign-out",
  changed: "directory:changed",
} as const;

export interface DirectoryAccountView {
  email: string;
  name: string;
  /** Google's profile picture as a `data:` URL (fetched once by the main process), or null. */
  picture: string | null;
}

/**
 * signed_out · signing_in (the browser is open) · signed_in · expired (the directory refused the
 * session: sign in again).
 */
export type DirectoryState = "signed_out" | "signing_in" | "signed_in" | "expired";

export interface DirectoryView {
  /** False in cloud mode and in the web app: the directory is a local Studio's. */
  available: boolean;
  state: DirectoryState;
  account: DirectoryAccountView | null;
  /** This computer's name in the directory (what the phone lists). */
  computerName: string | null;
  /** The tunnel the directory made for this computer (`studio-xxxx.example.com`), if any. */
  managedTunnel: string | null;
  /** Short Turkish line under the account (the last problem, or what happened). */
  detail: string | null;
}

export type DirectoryResult = { ok: true; view: DirectoryView } | { ok: false; message: string };

export interface DirectoryBridge {
  view(): Promise<DirectoryView>;
  signIn(): Promise<DirectoryResult>;
  cancel(): Promise<void>;
  signOut(): Promise<DirectoryResult>;
  onChange(listener: (view: DirectoryView) => void): () => void;
}
