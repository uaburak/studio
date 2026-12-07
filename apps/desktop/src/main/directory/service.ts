// "Google ile giriş yap" on this computer (local mode): the account directory in the cloud
// (apps/api src/routes/directory.ts) learns that this computer belongs to a Google account, so a
// phone signed in with the same account finds it and pairs without a code.
//
// Flow (RFC 8252, a native app's loopback redirect; the same on macOS and Windows, dev and
// packaged, with no OS protocol handler to register):
//   1. a one-shot listener on 127.0.0.1:<free port>/studio-auth (accounts/loopback.ts),
//   2. the system browser opens <directory>/auth/google/start with that redirect, the app's
//      `state` and a PKCE challenge; the directory runs its own state + PKCE + nonce with Google
//      and keeps the Google client secret,
//   3. the browser comes back with a one-time `sdx_` code, which only this app can trade (its
//      PKCE verifier): POST /auth/google/exchange → a directory session + this computer's record +
//      the public keys that check pairing tickets,
//   4. the app links its own API to the account (PUT /api/pairing/directory, owner secret),
//      then keeps the computer's routes fresh (PUT /directory/computers/self).
//
// The session token, the install id and a managed tunnel's token are sealed (safeStorage, the
// SecretStore); the account file holds only what the page shows (name, e-mail, picture) and the
// ids. No content ever goes to the directory.
import { createHash, randomBytes } from "node:crypto";
import { chmodSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import {
  ComputerHeartbeat,
  type ComputerInput,
  type ComputerPlatform,
  ComputerTunnel,
  DESKTOP_AUTH_PATH,
  DesktopSession,
  DIRECTORY_LOGIN_TTL_MS,
  TicketKey,
} from "@studio/contract";
import type { DirectoryResult, DirectoryState, DirectoryView } from "../../shared/directory-ipc.ts";
import type { LoopbackOptions } from "../accounts/loopback.ts";
import type { SecretStore } from "../accounts/secrets.ts";
import type { MacRoutesInput } from "../host/local-host.ts";

const OWNER_HEADER = "X-Studio-Owner";
/** How often the routes are compared (a change is sent at once). */
const TICK_MS = 60_000;
/** The directory hears from the computer at least this often (its "last seen"). */
const BEAT_MS = 6 * 3600_000;
/** The local link is written again this often (a restored database may have lost it). */
const RELINK_MS = 3600_000;
const PICTURE_MAX_BYTES = 256 * 1024;

export interface DirectoryDeps {
  /** The directory's origin (`https://studio-api.example.com`). */
  url: string;
  stateDir: string;
  secrets: SecretStore;
  fetch: typeof fetch;
  openExternal(url: string): Promise<void>;
  waitForCallback(path: string, options: LoopbackOptions): Promise<URL>;
  platform: ComputerPlatform;
  computerName(): Promise<string>;
  /** Where phones reach this computer now (null while the server is not running). */
  routes(): MacRoutesInput | null;
  /** This computer's own API as the owner (null while it is not running). */
  localApi(): { port: number; ownerSecret: string } | null;
  tunnelSettings(): { remoteControlEnabled: boolean; remoteHostname: string };
  setTunnelSettings(patch: { remoteControlEnabled?: boolean; remoteHostname?: string }): void;
  /** The tunnel token changed but the address did not: restart only the tunnel. */
  restartTunnel(): void;
  log(message: string): void;
  now?(): number;
  tickMs?: number;
}

interface Stored {
  v: 1;
  accountId: string;
  computerId: string;
  email: string;
  name: string;
  picture: string | null;
  computerName: string;
  ticketKeys: TicketKey[];
  /** The hostname the directory made for this computer and this app set (null: none). */
  managedTunnel: string | null;
  /** The directory refused the session (401 / the computer was removed): sign in again. */
  expired: boolean;
}

/** The account file as this module writes it (anything else counts as none). */
export function parseStored(value: unknown): Stored | null {
  if (!value || typeof value !== "object") return null;
  const r = value as Record<string, unknown>;
  const str = (k: string) => typeof r[k] === "string";
  const keys: TicketKey[] = [];
  for (const raw of Array.isArray(r.ticketKeys) ? r.ticketKeys : []) {
    const parsed = TicketKey.safeParse(raw);
    if (parsed.success) keys.push(parsed.data);
  }
  if (
    r.v !== 1 ||
    !str("accountId") ||
    !str("computerId") ||
    !str("email") ||
    !str("name") ||
    !str("computerName") ||
    keys.length === 0
  ) {
    return null;
  }
  return {
    v: 1,
    accountId: r.accountId as string,
    computerId: r.computerId as string,
    email: r.email as string,
    name: r.name as string,
    picture: str("picture") ? (r.picture as string) : null,
    computerName: r.computerName as string,
    ticketKeys: keys,
    managedTunnel: str("managedTunnel") ? (r.managedTunnel as string) : null,
    expired: r.expired === true,
  };
}

/** Signed out, but this computer's API still had the link (it was not running): drop it later. */
function isPending(value: unknown): boolean {
  return (
    !!value &&
    typeof value === "object" &&
    (value as Record<string, unknown>).unlinkPending === true
  );
}

export class DirectoryError extends Error {}

const ERRORS: Record<string, string> = {
  access_denied: "Google girişi iptal edildi.",
  not_allowed:
    "Bu Google hesabı Studio'yu kullanamaz. Sahibinden hesabının izin listesine eklenmesini iste.",
  invalid_token: "Google girişi doğrulanamadı. Yeniden dene.",
};

export function base64Url(bytes: Buffer): string {
  return bytes.toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export function pkcePair(): { verifier: string; challenge: string } {
  const verifier = base64Url(randomBytes(32));
  const challenge = base64Url(createHash("sha256").update(verifier).digest());
  return { verifier, challenge };
}

export function platformOf(nodePlatform: string): ComputerPlatform {
  return nodePlatform === "darwin" ? "macos" : nodePlatform === "win32" ? "windows" : "linux";
}

const IPV4 = /^(25[0-5]|2[0-4]\d|1?\d?\d)(\.(25[0-5]|2[0-4]\d|1?\d?\d)){3}$/;

export class DirectoryService {
  private stored: Stored | null;
  private state: DirectoryState;
  private detail: string | null = null;
  private abort: AbortController | null = null;
  private listeners = new Set<(view: DirectoryView) => void>();
  private timer: ReturnType<typeof setInterval> | null = null;
  /** `<port>|<keys>` the local API was last linked with, and when. */
  private linked: { key: string; at: number } | null = null;
  private lastInput: string | null = null;
  private lastBeat = 0;
  private ticking = false;

  constructor(private readonly deps: DirectoryDeps) {
    this.stored = this.readStored();
    this.state = this.stored ? (this.stored.expired ? "expired" : "signed_in") : "signed_out";
  }

  private get accountFile(): string {
    return join(this.deps.stateDir, "directory-account.json");
  }

  private now(): number {
    return this.deps.now?.() ?? Date.now();
  }

  // --- the page's view ---------------------------------------------------------------------------

  view(): DirectoryView {
    const s = this.stored;
    return {
      available: true,
      state: this.state,
      account: s ? { email: s.email, name: s.name, picture: s.picture } : null,
      computerName: s?.computerName ?? null,
      managedTunnel: s?.managedTunnel ?? null,
      detail: this.detail,
    };
  }

  onChange(listener: (view: DirectoryView) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private emit(): void {
    const view = this.view();
    for (const listener of this.listeners) listener(view);
  }

  // --- lifecycle ---------------------------------------------------------------------------------

  /** Keeps the link and the routes fresh while the app runs. */
  start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => void this.tick(), this.deps.tickMs ?? TICK_MS);
    this.timer.unref?.();
    void this.tick();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    this.abort?.abort();
  }

  /** One round: a pending unlink, the local link, the heartbeat (each only when needed). */
  async tick(): Promise<void> {
    if (this.ticking || this.state === "signing_in") return;
    this.ticking = true;
    try {
      if (!this.stored) {
        if (this.readPending() && (await this.localUnlink())) this.removeAccountFile();
        return;
      }
      if (this.stored.expired) return;
      await this.syncLink();
      await this.heartbeat();
    } catch (error) {
      this.deps.log(`directory: ${error instanceof Error ? error.message : String(error)}`);
    } finally {
      this.ticking = false;
    }
  }

  // --- sign-in -----------------------------------------------------------------------------------

  async signIn(): Promise<DirectoryResult> {
    if (this.state === "signing_in") {
      return { ok: false, message: "Google girişi zaten tarayıcıda açık." };
    }
    this.state = "signing_in";
    this.detail = null;
    this.emit();
    const abort = new AbortController();
    this.abort = abort;
    try {
      const { verifier, challenge } = pkcePair();
      const appState = base64Url(randomBytes(24));
      const callback = await this.deps.waitForCallback(DESKTOP_AUTH_PATH, {
        port: 0,
        hosts: ["127.0.0.1"],
        timeoutMs: DIRECTORY_LOGIN_TTL_MS,
        signal: abort.signal,
        onReady: (port) => {
          const start = new URL("/auth/google/start", this.deps.url);
          start.search = new URLSearchParams({
            redirect_uri: `http://127.0.0.1:${port}${DESKTOP_AUTH_PATH}`,
            state: appState,
            code_challenge: challenge,
            code_challenge_method: "S256",
          }).toString();
          void this.deps.openExternal(start.toString());
        },
      });
      const code = codeFromCallback(callback, appState);
      const installId = await this.installId();
      const input = await this.computerInput();
      const res = await this.call("POST", "/auth/google/exchange", null, {
        code,
        codeVerifier: verifier,
        installId,
        computer: input,
      });
      if (res.status !== 201) throw new DirectoryError(await problem(res));
      const session = DesktopSession.parse(await res.json());
      await this.deps.secrets.save("directory-session", session.token);
      const previous = this.stored;
      this.stored = {
        v: 1,
        accountId: session.account.id,
        computerId: session.computer.id,
        email: session.account.email,
        name: session.account.name,
        picture: await this.picture(session.account.pictureUrl),
        computerName: session.computer.name,
        ticketKeys: session.ticketKeys,
        // A tunnel the directory made earlier stays this app's to replace or remove.
        managedTunnel: previous?.managedTunnel ?? null,
        expired: false,
      };
      this.writeStored();
      this.state = "signed_in";
      this.linked = null;
      // The exchange carried these routes: the next heartbeat waits for a change.
      this.lastInput = JSON.stringify(input);
      this.lastBeat = this.now();
      this.detail = null;
      if (!(await this.syncLink())) {
        this.detail = "Giriş yapıldı; Studio sunucusu açılınca telefonlar bu bilgisayarı görecek.";
      }
      await this.provisionTunnel();
      this.emit();
      return { ok: true, view: this.view() };
    } catch (error) {
      this.state = this.stored ? (this.stored.expired ? "expired" : "signed_in") : "signed_out";
      const message = describe(error);
      this.detail = abort.signal.aborted ? null : message;
      this.emit();
      return { ok: false, message };
    } finally {
      if (this.abort === abort) this.abort = null;
    }
  }

  cancel(): void {
    this.abort?.abort();
  }

  // --- sign-out ----------------------------------------------------------------------------------

  async signOut(): Promise<DirectoryResult> {
    this.cancel();
    const stored = this.stored;
    const token = await this.deps.secrets.load("directory-session");
    if (token) {
      // The directory forgets this computer (and removes the tunnel it made); best effort.
      try {
        await this.call("POST", "/directory/sign-out", token);
      } catch (error) {
        this.deps.log(`directory: sign-out not delivered (${describe(error)})`);
      }
    }
    await this.deps.secrets.delete("directory-session");
    // Phones paired through this account lose their access here (the API revokes them).
    const unlinked = await this.localUnlink();
    if (stored?.managedTunnel) {
      const settings = this.deps.tunnelSettings();
      if (settings.remoteHostname === stored.managedTunnel) {
        await this.deps.secrets.delete("cloudflare-tunnel-token");
        this.deps.setTunnelSettings({ remoteHostname: "", remoteControlEnabled: false });
      }
    }
    this.stored = null;
    this.linked = null;
    this.lastInput = null;
    if (unlinked) this.removeAccountFile();
    else this.writeFile({ v: 1, unlinkPending: true });
    this.state = "signed_out";
    this.detail = null;
    this.emit();
    return { ok: true, view: this.view() };
  }

  // --- the local API's link ------------------------------------------------------------------------

  /** PUT /api/pairing/directory when the port, the keys or an hour changed. True: linked. */
  private async syncLink(): Promise<boolean> {
    const stored = this.stored;
    const api = this.deps.localApi();
    if (!stored || !api) return false;
    const key = `${api.port}|${stored.accountId}|${stored.computerId}|${JSON.stringify(stored.ticketKeys)}`;
    if (this.linked?.key === key && this.now() - this.linked.at < RELINK_MS) return true;
    const res = await this.deps.fetch(`http://127.0.0.1:${api.port}/api/pairing/directory`, {
      method: "PUT",
      headers: { [OWNER_HEADER]: api.ownerSecret, "content-type": "application/json" },
      body: JSON.stringify({
        computerId: stored.computerId,
        accountId: stored.accountId,
        email: stored.email,
        keys: stored.ticketKeys,
      }),
      signal: AbortSignal.timeout(5_000),
    });
    if (!res.ok) {
      this.deps.log(`directory: local link refused (HTTP ${res.status})`);
      return false;
    }
    this.linked = { key, at: this.now() };
    return true;
  }

  private async localUnlink(): Promise<boolean> {
    const api = this.deps.localApi();
    if (!api) return false;
    try {
      const res = await this.deps.fetch(`http://127.0.0.1:${api.port}/api/pairing/directory`, {
        method: "DELETE",
        headers: { [OWNER_HEADER]: api.ownerSecret },
        signal: AbortSignal.timeout(5_000),
      });
      return res.ok;
    } catch {
      return false;
    }
  }

  // --- heartbeat -----------------------------------------------------------------------------------

  private async heartbeat(): Promise<void> {
    const stored = this.stored;
    if (!stored) return;
    const input = await this.computerInput();
    const json = JSON.stringify(input);
    if (json === this.lastInput && this.now() - this.lastBeat < BEAT_MS) return;
    const token = await this.deps.secrets.load("directory-session");
    if (!token) {
      this.expire("Google oturumu bu bilgisayarda bulunamadı. Yeniden giriş yap.");
      return;
    }
    const res = await this.call("PUT", "/directory/computers/self", token, input);
    if (res.status === 401 || res.status === 404) {
      this.expire(
        "Google oturumu sona erdi ya da bu bilgisayar hesaptan kaldırıldı. Yeniden giriş yap.",
      );
      return;
    }
    if (!res.ok) {
      this.deps.log(`directory: heartbeat refused (HTTP ${res.status})`);
      return;
    }
    const beat = ComputerHeartbeat.parse(await res.json());
    this.lastInput = json;
    this.lastBeat = this.now();
    const keysChanged = JSON.stringify(beat.ticketKeys) !== JSON.stringify(stored.ticketKeys);
    if (keysChanged || beat.computer.name !== stored.computerName) {
      this.stored = { ...stored, ticketKeys: beat.ticketKeys, computerName: beat.computer.name };
      this.writeStored();
      if (keysChanged) await this.syncLink();
      this.emit();
    }
  }

  private expire(message: string): void {
    if (!this.stored) return;
    this.stored = { ...this.stored, expired: true };
    this.writeStored();
    this.state = "expired";
    this.detail = message;
    this.emit();
  }

  // --- managed tunnel ------------------------------------------------------------------------------

  /**
   * Asks the directory for this computer's own tunnel, unless the owner set one up by hand (an
   * address or a token already here that this app did not set). Never replaces a manual tunnel.
   */
  private async provisionTunnel(): Promise<void> {
    const stored = this.stored;
    if (!stored) return;
    const settings = this.deps.tunnelSettings();
    const address = settings.remoteHostname.trim();
    const ours = stored.managedTunnel !== null && address === stored.managedTunnel;
    if (!ours) {
      if (address !== "" || (await this.deps.secrets.has("cloudflare-tunnel-token"))) return;
    }
    const token = await this.deps.secrets.load("directory-session");
    if (!token) return;
    let res: Response;
    try {
      res = await this.call("POST", "/directory/computers/self/tunnel", token);
    } catch (error) {
      this.deps.log(`directory: tunnel not made (${describe(error)})`);
      return;
    }
    if (res.status === 409) {
      // The directory runs without managed tunnels: the same Wi-Fi still works.
      this.deps.log("directory: managed tunnels are off on this directory");
      return;
    }
    if (!res.ok) {
      this.deps.log(`directory: tunnel not made (HTTP ${res.status})`);
      this.detail =
        "Uzaktan erişim tüneli kurulamadı; aynı Wi-Fi'de eşleşme çalışır. Sonra yeniden giriş yapabilirsin.";
      return;
    }
    const tunnel = ComputerTunnel.parse(await res.json());
    await this.deps.secrets.save("cloudflare-tunnel-token", tunnel.token);
    this.stored = { ...stored, managedTunnel: tunnel.hostname };
    this.writeStored();
    const same = address === tunnel.hostname && settings.remoteControlEnabled;
    this.deps.setTunnelSettings({ remoteHostname: tunnel.hostname, remoteControlEnabled: true });
    // A new address restarts the tunnel through the settings; the same one needs a push.
    if (same) this.deps.restartTunnel();
  }

  // --- helpers -------------------------------------------------------------------------------------

  private async computerInput(): Promise<ComputerInput> {
    const routes = this.deps.routes();
    const name = (routes?.macName || (await this.deps.computerName()) || "Bilgisayar").slice(
      0,
      120,
    );
    const tunnelUrl = routes?.tunnelUrl?.startsWith("https://") ? routes.tunnelUrl : null;
    return {
      name,
      platform: this.deps.platform,
      macId: routes?.macId ?? null,
      routes: {
        lanAddresses: (routes?.lanAddresses ?? []).filter((a) => IPV4.test(a)).slice(0, 8),
        lanPort: routes?.lanPort ?? null,
        bonjourName: routes?.bonjourName?.slice(0, 63) || null,
        tunnelUrl,
      },
    };
  }

  /** A random id sealed on this computer: the directory knows it only as a hash. */
  private async installId(): Promise<string> {
    const existing = await this.deps.secrets.load("directory-install-id");
    if (existing && /^[A-Za-z0-9_-]{32,128}$/.test(existing)) return existing;
    const id = base64Url(randomBytes(32));
    await this.deps.secrets.save("directory-install-id", id);
    return id;
  }

  /** Google's picture, fetched once and kept as a data URL (the page loads nothing remote). */
  private async picture(url: string | null): Promise<string | null> {
    if (!url?.startsWith("https://")) return null;
    try {
      const res = await this.deps.fetch(url, { signal: AbortSignal.timeout(5_000) });
      const type = res.headers.get("content-type") ?? "";
      if (!res.ok || !/^image\/(png|jpeg|webp|gif)$/.test(type.split(";")[0]?.trim() ?? "")) {
        return null;
      }
      const bytes = Buffer.from(await res.arrayBuffer());
      if (bytes.length > PICTURE_MAX_BYTES) return null;
      return `data:${type.split(";")[0]?.trim()};base64,${bytes.toString("base64")}`;
    } catch {
      return null;
    }
  }

  private call(
    method: string,
    path: string,
    token: string | null,
    body?: unknown,
  ): Promise<Response> {
    return this.deps.fetch(new URL(path, this.deps.url).toString(), {
      method,
      headers: {
        accept: "application/json",
        ...(token ? { authorization: `Bearer ${token}` } : {}),
        ...(body !== undefined ? { "content-type": "application/json" } : {}),
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      signal: AbortSignal.timeout(15_000),
    });
  }

  private readStored(): Stored | null {
    try {
      return parseStored(JSON.parse(readFileSync(this.accountFile, "utf8")));
    } catch {
      return null;
    }
  }

  private readPending(): boolean {
    try {
      return isPending(JSON.parse(readFileSync(this.accountFile, "utf8")));
    } catch {
      return false;
    }
  }

  private writeStored(): void {
    if (this.stored) this.writeFile(this.stored);
  }

  private writeFile(value: unknown): void {
    mkdirSync(dirname(this.accountFile), { recursive: true, mode: 0o700 });
    const tmp = `${this.accountFile}.${process.pid}.tmp`;
    writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
    chmodSync(tmp, 0o600);
    renameSync(tmp, this.accountFile);
  }

  private removeAccountFile(): void {
    rmSync(this.accountFile, { force: true });
  }
}

/** The one-time code from the loopback callback; the app's `state` must come back unchanged. */
export function codeFromCallback(callback: URL, expectedState: string): string {
  const params = callback.searchParams;
  if (params.get("state") !== expectedState) {
    throw new DirectoryError("Google girişinin dönüşü bu oturuma ait değil. Yeniden dene.");
  }
  const error = params.get("error");
  if (error)
    throw new DirectoryError(ERRORS[error] ?? "Google girişi tamamlanamadı. Yeniden dene.");
  const code = params.get("code");
  if (!code?.startsWith("sdx_")) {
    throw new DirectoryError("Google girişi tamamlanamadı. Yeniden dene.");
  }
  return code;
}

async function problem(res: Response): Promise<string> {
  try {
    const body = (await res.json()) as { error?: { message?: string } };
    if (body.error?.message) return body.error.message;
  } catch {
    // not JSON
  }
  return `Google girişi tamamlanamadı (HTTP ${res.status}).`;
}

function describe(error: unknown): string {
  if (error instanceof DirectoryError) return error.message;
  if (error instanceof Error && error.name === "LoopbackError") return error.message;
  if (error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError")) {
    return "Studio sunucusuna ulaşılamadı. İnternet bağlantını kontrol edip yeniden dene.";
  }
  if (error instanceof TypeError) {
    return "Studio sunucusuna ulaşılamadı. İnternet bağlantını kontrol edip yeniden dene.";
  }
  return error instanceof Error ? error.message : String(error);
}
