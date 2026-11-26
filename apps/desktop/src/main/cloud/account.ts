// Cloud mode's account on this Mac (main process only): the cloud API's address, the owner's
// session (`sus_…`) and this Mac's two worker keys (`swt_…`: one for the worker child, one for
// the hidden canvas runner, so each shows its own `connected` and can be revoked alone).
//
// Secrets are sealed with safeStorage in `desktop-secrets.json` (accounts/secrets.ts); the
// address, the e-mail and the keys' ids (nothing secret) are in `cloud-account.json`. The page
// never sees any token: the main process adds the bearer to its requests (app.ts, protocol.ts).
//
// The app runs in cloud mode only when all three are stored: an address, a session and the
// worker key (`active()`, read synchronously at start-up). Signing in from local mode stores
// them and the next start (a relaunch the owner confirms) is in cloud mode; signing out revokes
// the keys, ends the session and forgets it here, and the next start is local again.
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type {
  ReauthResult,
  SessionIssued,
  WorkerTokenIssued,
  WorkerTokenList,
} from "@studio/contract";
import type { CloudResult } from "../../shared/cloud-ipc.ts";
import type { SecretStore } from "../accounts/secrets.ts";
import { normalizeCloudUrl } from "./url.ts";

/** packages/contract auth.ts DEFAULT_TENANT_ID (types only are imported into the main bundle). */
const DEFAULT_TENANT_ID = "00000000-0000-7000-8000-000000000001";
const SESSION_RE = /^sus_[A-Za-z0-9_-]{43}$/;
const WORKER_RE = /^swt_[A-Za-z0-9_-]{43}$/;

export interface CloudAccountConfig {
  url: string;
  email: string;
  workerTokenId: string | null;
  canvasTokenId: string | null;
}

export type CloudProbe =
  | { kind: "connected"; workerConnected: boolean | null }
  | { kind: "unreachable"; detail: string }
  | { kind: "auth_required" };

export interface CloudAccountDeps {
  stateDir: string;
  secrets: SecretStore;
  fetch?: typeof fetch;
  /** "Burak's MacBook" (the session's device name, the worker keys' names). */
  computerName: () => string | Promise<string>;
  timeoutMs?: number;
  log?: (message: string) => void;
}

class HttpFailure extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly code?: string,
  ) {
    super(message);
  }
}

export const CLOUD_ACCOUNT_FILE = "cloud-account.json";

export class CloudAccount {
  private readonly file: string;
  private readonly doFetch: typeof fetch;
  private cache = new Map<string, Promise<string | null>>();

  constructor(private readonly deps: CloudAccountDeps) {
    this.file = join(deps.stateDir, CLOUD_ACCOUNT_FILE);
    this.doFetch = deps.fetch ?? fetch;
  }

  // --- stored state --------------------------------------------------------------------------

  config(): CloudAccountConfig | null {
    try {
      const raw = JSON.parse(readFileSync(this.file, "utf8")) as Partial<CloudAccountConfig>;
      const url = typeof raw.url === "string" ? normalizeCloudUrl(raw.url) : null;
      if (!url) return null;
      return {
        url,
        email: typeof raw.email === "string" ? raw.email : "",
        workerTokenId: typeof raw.workerTokenId === "string" ? raw.workerTokenId : null,
        canvasTokenId: typeof raw.canvasTokenId === "string" ? raw.canvasTokenId : null,
      };
    } catch {
      return null;
    }
  }

  private writeConfig(config: CloudAccountConfig): void {
    mkdirSync(dirname(this.file), { recursive: true, mode: 0o700 });
    const tmp = `${this.file}.${process.pid}.tmp`;
    writeFileSync(tmp, `${JSON.stringify(config, null, 2)}\n`, { mode: 0o600 });
    renameSync(tmp, this.file);
  }

  /** The saved address, or null. */
  url(): string | null {
    return this.config()?.url ?? null;
  }

  /** An address, a session and the worker key are stored: this start runs in cloud mode. */
  active(): boolean {
    return (
      this.config() !== null &&
      this.deps.secrets.hasSync("cloud-session") &&
      this.deps.secrets.hasSync("cloud-worker-token")
    );
  }

  private load(name: "cloud-session" | "cloud-worker-token" | "cloud-canvas-token") {
    let value = this.cache.get(name);
    if (!value) {
      value = this.deps.secrets.load(name).catch(() => null);
      this.cache.set(name, value);
    }
    return value;
  }

  session(): Promise<string | null> {
    return this.load("cloud-session");
  }

  workerToken(): Promise<string | null> {
    return this.load("cloud-worker-token");
  }

  canvasToken(): Promise<string | null> {
    return this.load("cloud-canvas-token");
  }

  // --- HTTP ----------------------------------------------------------------------------------

  private async request<T>(
    url: string,
    method: "GET" | "POST" | "DELETE",
    path: string,
    options: { bearer?: string | null; body?: unknown } = {},
  ): Promise<T> {
    let res: Response;
    try {
      res = await this.doFetch(`${url}${path}`, {
        method,
        headers: {
          accept: "application/json",
          ...(options.bearer ? { authorization: `Bearer ${options.bearer}` } : {}),
          ...(options.body !== undefined ? { "content-type": "application/json" } : {}),
        },
        ...(options.body !== undefined ? { body: JSON.stringify(options.body) } : {}),
        signal: AbortSignal.timeout(this.deps.timeoutMs ?? 10_000),
      });
    } catch {
      throw new HttpFailure("Bulut sunucusuna ulaşılamadı.", 0);
    }
    const json = (await res.json().catch(() => null)) as unknown;
    if (!res.ok) {
      const error = (json as { error?: { code?: string; message?: string } } | null)?.error;
      throw new HttpFailure(error?.message ?? `HTTP ${res.status}`, res.status, error?.code);
    }
    return json as T;
  }

  // --- sign in / out -------------------------------------------------------------------------

  /**
   * Sign in as the owner and store what cloud mode needs. Minting the worker keys is a sensitive
   * action (step-up); the password was just checked at sign-in, so it normally passes at once,
   * and a `reauth_required` is answered with the same password once.
   */
  async login(input: { url: string; email: string; password: string }): Promise<CloudResult> {
    const url = normalizeCloudUrl(input.url);
    if (!url) {
      return {
        ok: false,
        message:
          "Adres geçersiz: https:// ile başlayan bir adres yaz (ör. https://studio.ornek.com).",
      };
    }
    const email = input.email.trim();
    if (!email || !input.password) return { ok: false, message: "E-posta ve parola gerekli." };

    // A Studio API in cloud mode answers its public health with `mode: "cloud"`.
    let health: { mode?: unknown } | null;
    try {
      health = await this.request<{ mode?: unknown }>(url, "GET", "/api/health");
    } catch (error) {
      return { ok: false, message: (error as Error).message };
    }
    if (health?.mode !== "cloud") {
      return {
        ok: false,
        message: "Bu adres bir Studio bulut sunucusu değil (sunucu bulut kipinde çalışmıyor).",
      };
    }

    const name = (await this.deps.computerName()) || "Mac";
    let issued: SessionIssued;
    try {
      issued = await this.request<SessionIssued>(url, "POST", "/api/auth/login", {
        body: { email, password: input.password, deviceName: name.slice(0, 80), platform: "macos" },
      });
    } catch (error) {
      const failure = error as HttpFailure;
      if (failure.status === 401) return { ok: false, message: "E-posta ya da parola hatalı." };
      if (failure.status === 429)
        return { ok: false, message: "Çok fazla deneme yapıldı; biraz bekleyip tekrar dene." };
      return { ok: false, message: failure.message };
    }
    const session = issued?.token;
    if (typeof session !== "string" || !SESSION_RE.test(session)) {
      return { ok: false, message: "Sunucunun yanıtı beklenen biçimde değil." };
    }
    const endSession = () =>
      this.request(url, "POST", "/api/auth/logout", { bearer: session }).catch(() => undefined);
    if (issued.user?.role !== "owner" || issued.user?.tenantId !== DEFAULT_TENANT_ID) {
      await endSession();
      return {
        ok: false,
        message:
          "Bu hesap Studio'nun sahibi değil: Mac uygulaması buluta yalnızca sahip hesabıyla bağlanır.",
      };
    }

    // Signing in again on the same server (the session expired) keeps this Mac's worker keys.
    const previous = this.config();
    const keep =
      previous?.url === url &&
      previous.workerTokenId !== null &&
      (await this.deps.secrets.has("cloud-worker-token"));
    let worker: { id: string; token: string } | null = null;
    let canvas: { id: string; token: string } | null = null;
    if (!keep) {
      const mint = async (label: string) => {
        const call = () =>
          this.request<WorkerTokenIssued>(url, "POST", "/api/workers/tokens", {
            bearer: session,
            body: { name: `${label}: ${name}`.slice(0, 80) },
          });
        let result: WorkerTokenIssued;
        try {
          result = await call();
        } catch (error) {
          if ((error as HttpFailure).code !== "reauth_required") throw error;
          await this.request<ReauthResult>(url, "POST", "/api/auth/reauth", {
            bearer: session,
            body: { password: input.password },
          });
          result = await call();
        }
        if (!WORKER_RE.test(result?.token ?? "") || typeof result?.worker?.id !== "string") {
          throw new HttpFailure("Worker anahtarı beklenen biçimde değil.", 500);
        }
        return { id: result.worker.id, token: result.token };
      };
      try {
        worker = await mint("Mac");
        canvas = await mint("Mac tuval");
      } catch (error) {
        await this.revoke(url, session, [worker?.id ?? null, canvas?.id ?? null]);
        await endSession();
        return {
          ok: false,
          message: `Bu Mac için worker anahtarı üretilemedi: ${(error as Error).message}`,
        };
      }
    }

    try {
      await this.deps.secrets.save("cloud-session", session);
      if (worker && canvas) {
        await this.deps.secrets.save("cloud-worker-token", worker.token);
        await this.deps.secrets.save("cloud-canvas-token", canvas.token);
      }
      this.writeConfig({
        url,
        email: issued.user.email ?? email,
        workerTokenId: worker?.id ?? previous?.workerTokenId ?? null,
        canvasTokenId: canvas?.id ?? previous?.canvasTokenId ?? null,
      });
    } catch (error) {
      if (worker && canvas) await this.revoke(url, session, [worker.id, canvas.id]);
      await endSession();
      await this.deps.secrets.delete("cloud-session").catch(() => undefined);
      return { ok: false, message: `Oturum bu Mac'te saklanamadı: ${(error as Error).message}` };
    } finally {
      this.cache.clear();
    }
    return { ok: true, message: "Giriş yapıldı." };
  }

  private async revoke(url: string, session: string, ids: (string | null)[]): Promise<boolean> {
    let all = true;
    for (const id of ids) {
      if (!id) continue;
      try {
        await this.request(url, "DELETE", `/api/workers/tokens/${encodeURIComponent(id)}`, {
          bearer: session,
        });
      } catch (error) {
        // Already revoked counts as done.
        if ((error as HttpFailure).status !== 404) all = false;
      }
    }
    return all;
  }

  /**
   * Revoke this Mac's worker keys, end the session, and forget both here (also when the cloud is
   * unreachable: the message then says the keys must be revoked from another device).
   */
  async logout(): Promise<CloudResult> {
    const config = this.config();
    const session = await this.session();
    let remote = false;
    if (config && session) {
      const revoked = await this.revoke(config.url, session, [
        config.workerTokenId,
        config.canvasTokenId,
      ]);
      let ended = true;
      try {
        await this.request(config.url, "POST", "/api/auth/logout", { bearer: session });
      } catch {
        ended = false;
      }
      remote = revoked && ended;
    }
    for (const name of ["cloud-session", "cloud-worker-token", "cloud-canvas-token"] as const) {
      await this.deps.secrets.delete(name).catch(() => undefined);
    }
    this.cache.clear();
    if (config) {
      this.writeConfig({ ...config, workerTokenId: null, canvasTokenId: null });
    }
    return remote
      ? { ok: true, message: "Çıkış yapıldı; bu Mac'in worker anahtarları iptal edildi." }
      : {
          ok: true,
          message:
            "Bu Mac'ten çıkış yapıldı, ancak buluta ulaşılamadığı için worker anahtarları iptal edilemedi: başka bir cihazdan Ayarlar → Worker'lar'dan iptal et.",
        };
  }

  // --- the link ------------------------------------------------------------------------------

  /**
   * One cheap look at the cloud as the owner: `GET /api/workers/tokens` answers whether the
   * session still works and whether this Mac's worker key has a hub socket open.
   */
  async probe(): Promise<CloudProbe> {
    const config = this.config();
    const session = await this.session();
    if (!config) return { kind: "unreachable", detail: "Bulut adresi kayıtlı değil." };
    if (!session) return { kind: "auth_required" };
    try {
      const list = await this.request<WorkerTokenList>(config.url, "GET", "/api/workers/tokens", {
        bearer: session,
      });
      const own = list?.items?.find((t) => t.id === config.workerTokenId);
      return { kind: "connected", workerConnected: own ? own.connected : null };
    } catch (error) {
      const failure = error as HttpFailure;
      if (failure.status === 401) return { kind: "auth_required" };
      return {
        kind: "unreachable",
        detail:
          failure.status === 0
            ? "Bulut sunucusuna ulaşılamadı."
            : `Bulut sunucusu yanıt vermedi (HTTP ${failure.status}).`,
      };
    }
  }
}
