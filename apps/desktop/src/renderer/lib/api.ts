// The typed API client of the renderer. HTTP goes to the page's own origin (`/api/…`): the
// Vite dev proxy or the `studio://` protocol forwards it to the local API. WebSockets connect
// straight to ws://127.0.0.1:<apiPort>. The main process adds the app's owner secret to both
// (the page never sees it), which is what makes the API count them as the Mac itself.
//
// Cloud mode (shared/cloud-ipc.ts): HTTP still goes to the page's own origin (forwarded to the
// cloud), WebSockets connect to the cloud's origin, and the main process adds the owner's session
// instead. A `403 reauth_required` asks for the password once (features/cloud) and retries; a 401
// tells the main process, which checks the session and asks for a sign-in.
import { type ApiClient, createApiClient } from "@studio/contract";
import { createContext, useContext } from "react";

/** ws(s)://<anything>/api/… → ws://127.0.0.1:<port>/api/… */
export function rewriteSocketUrl(url: string, port: number): string {
  const parsed = new URL(url, "http://placeholder");
  return `ws://127.0.0.1:${port}${parsed.pathname}${parsed.search}`;
}

/** ws(s)://<anything>/api/… → wss://<cloud host>/api/… (ws:// for a loopback test address). */
export function rewriteCloudSocketUrl(url: string, cloudUrl: string): string {
  const parsed = new URL(url, "http://placeholder");
  return `${cloudUrl.replace(/^http/i, "ws")}${parsed.pathname}${parsed.search}`;
}

export function socketClassFor(
  port: () => number | null,
  cloudUrl: () => string | null = () => null,
): typeof WebSocket {
  const Base = globalThis.WebSocket;
  return class ApiWebSocket extends Base {
    constructor(url: string | URL, protocols?: string | string[]) {
      const cloud = cloudUrl();
      if (cloud) {
        super(rewriteCloudSocketUrl(String(url), cloud), protocols);
        return;
      }
      const p = port() ?? 8790;
      super(rewriteSocketUrl(String(url), p), protocols);
    }
  } as typeof WebSocket;
}

export interface CloudFetchOptions {
  /** Cloud mode right now (local mode: responses pass through untouched). */
  active(): boolean;
  /** Ask for the password (`POST /api/auth/reauth`); true when it was checked. */
  reauth(): Promise<boolean>;
  /** The session is no longer accepted (the main process checks and asks for a sign-in). */
  unauthorized(): void;
  /**
   * A plain 403 (not a step-up): the account's role or brands may have changed; the page reads
   * `GET /api/auth/me` again (features/access).
   */
  forbidden?(): void;
}

/** Answers that are about the password itself, not about the session. */
const OWN_401 = new Set(["/api/auth/reauth", "/api/auth/login"]);

function pathOf(input: RequestInfo | URL): string {
  const raw = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
  try {
    return new URL(raw, "http://placeholder").pathname;
  } catch {
    return raw;
  }
}

/**
 * The one place cloud mode's step-up and lost sessions are handled for the page's requests: a
 * `403 reauth_required` shows the password dialog, then the same request is sent once more; a
 * 401 is reported. Request bodies the client sends (JSON text, FormData) can be sent again.
 */
export function cloudAwareFetch(
  options: CloudFetchOptions,
  base: typeof fetch = (input, init) => globalThis.fetch(input, init),
): typeof fetch {
  return async (input, init) => {
    const res = await base(input, init);
    if (!options.active()) return res;
    const path = pathOf(input);
    if (res.status === 401 && !OWN_401.has(path)) {
      options.unauthorized();
      return res;
    }
    if (res.status === 403 && path !== "/api/auth/reauth") {
      const body = (await res
        .clone()
        .json()
        .catch(() => null)) as { error?: { code?: unknown } } | null;
      if (body?.error?.code === "reauth_required") {
        if (await options.reauth()) return base(input, init);
      } else if (path !== "/api/auth/me") {
        options.forbidden?.();
      }
    }
    return res;
  };
}

export interface StudioClientOptions {
  /** Cloud mode: the cloud API's address (null: local mode). */
  cloudUrl?: () => string | null;
  reauth?: () => Promise<boolean>;
  unauthorized?: () => void;
  forbidden?: () => void;
}

export function createStudioClient(
  port: () => number | null,
  options: StudioClientOptions = {},
): ApiClient {
  const cloudUrl = options.cloudUrl ?? (() => null);
  return createApiClient({
    baseUrl: "",
    WebSocket: socketClassFor(port, cloudUrl),
    fetch: cloudAwareFetch({
      active: () => cloudUrl() !== null,
      reauth: options.reauth ?? (async () => false),
      unauthorized: options.unauthorized ?? (() => undefined),
      ...(options.forbidden ? { forbidden: options.forbidden } : {}),
    }),
  });
}

export const ApiContext = createContext<ApiClient | null>(null);

export function useApi(): ApiClient {
  const client = useContext(ApiContext);
  if (!client) throw new Error("ApiContext missing");
  return client;
}

/** Pictures that exist only on this page (the chat demo's generated tiles): id → URL. */
const localAssetUrls = new Map<string, string>();

/** Serve these assets from the given URLs (data: URLs) instead of the API; returns the undo. */
export function registerLocalAssetUrls(entries: Readonly<Record<string, string>>): () => void {
  for (const [id, url] of Object.entries(entries)) localAssetUrls.set(id, url);
  return () => {
    for (const [id, url] of Object.entries(entries)) {
      if (localAssetUrls.get(id) === url) localAssetUrls.delete(id);
    }
  };
}

/** The page-local URL of an asset, when it has one (see registerLocalAssetUrls). */
export function localAssetUrl(assetId: string): string | undefined {
  return localAssetUrls.get(assetId);
}

/**
 * Where pictures are read from: the owner's media routes (`/api/assets/*`) or, in the customer
 * app (features/client), the customer's own (`/api/client/media/*`: only what was sent to them).
 * The same views (the Profil's tiles, the image viewer) then show either.
 */
export type AssetSource = "owner" | "client";
let assetSource: AssetSource = "owner";

export function setAssetSource(source: AssetSource): void {
  assetSource = source;
}

export function currentAssetSource(): AssetSource {
  return assetSource;
}

/** `<img src>` of an asset's bytes (same origin). */
export function assetUrl(assetId: string): string {
  const local = localAssetUrls.get(assetId);
  if (local) return local;
  return assetSource === "client"
    ? `/api/client/media/${encodeURIComponent(assetId)}`
    : `/api/assets/${encodeURIComponent(assetId)}/content`;
}

export function imageUrl(image: { assetId: string; url?: string | undefined }): string {
  return image.url ?? assetUrl(image.assetId);
}

// --- errors in plain Turkish (U12) ---------------------------------------------------------------

/** What each API error code means for the user, and what to do. */
const CODE_MESSAGES: Record<string, string> = {
  validation_error: "Gönderilen bilgilerde bir sorun var; alanları kontrol edip tekrar dene.",
  not_found: "Aranan kayıt bulunamadı; silinmiş olabilir. Sayfayı yenileyip tekrar dene.",
  conflict: "Bu işlem şu anki durumla çakışıyor; sayfayı yenileyip tekrar dene.",
  invalid_transition:
    "Bu adım şu an yapılamaz; durum değişmiş olabilir. Sayfayı yenileyip tekrar dene.",
  hash_mismatch: "Dosya yüklenirken bozuldu; tekrar dene.",
  payload_too_large: "Dosya çok büyük; daha küçük bir dosya dene.",
  unsupported_media_type: "Bu dosya türü desteklenmiyor.",
  unauthorized: "Bu işlem için izin yok; Studio'yu yeniden başlatmayı dene.",
  forbidden: "Bu işlem bu cihazdan yapılamaz.",
  rate_limited: "Çok sık istek gönderildi; biraz bekleyip tekrar dene.",
  internal_error: "Sunucuda beklenmeyen bir hata oldu; biraz sonra tekrar dene.",
  brand_budget_exhausted:
    "Bu markanın aylık yapay zekâ tavanı doldu; yeni ücretli üretim ay sonuna kadar yapılamaz. Tavanı Süper admin yükseltebilir.",
  ai_budget_exhausted:
    "Aylık yapay zekâ bütçesi doldu ve “Bütçe dolunca dur” açık; yeni ücretli üretim ay sonuna kadar yapılamaz. Süper admin bütçeyi Ayarlar → Kullanım'dan yükseltebilir ya da durdurmayı kapatabilir.",
  reauth_required: "Bu işlem için parolanı yeniden girmen gerekiyor.",
  unavailable: "Studio sunucusu hazır değil; biraz bekleyip tekrar dene.",
};

const UNREACHABLE = "Studio sunucusuna ulaşılamadı.";
const GENERIC = "Bir şeyler ters gitti; tekrar dene.";

/** Turkish letters that English server text never has: such a message is already for people. */
const TURKISH = /[çğıöşüÇĞİÖŞÜ]/;

export interface ErrorDescription {
  /** Short, Turkish, says what to do. */
  message: string;
  /** The original text (server or system), for "Ayrıntı"; null when it adds nothing. */
  detail: string | null;
}

function rawMessage(error: unknown): string {
  const text = error instanceof Error ? error.message : String(error ?? "");
  return text.replace(/^\/api\/[^:]*: /, "").trim();
}

function codeOf(error: unknown): string | undefined {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === "string" ? code : undefined;
}

function statusOf(error: unknown): number | undefined {
  const status = (error as { status?: unknown } | null)?.status;
  return typeof status === "number" ? status : undefined;
}

/** The user's message for an error, and the original text for the details. */
export function explainError(error: unknown): ErrorDescription {
  const raw = rawMessage(error);
  const detail = raw && raw !== "undefined" ? raw : null;
  if (/Failed to fetch|NetworkError|Load failed|ECONNREFUSED|fetch failed/i.test(raw)) {
    return { message: UNREACHABLE, detail: null };
  }
  const code = codeOf(error);
  // The brand's monthly AI cap and the overall budget with "Bütçe dolunca dur": always the same
  // plain sentence (work start, plan, chat); the server's figures stay in the details.
  if (code === "brand_budget_exhausted" || code === "ai_budget_exhausted") {
    return { message: CODE_MESSAGES[code] as string, detail };
  }
  // A message written in Turkish (ours, or the API's own) is shown as it is.
  if (detail && TURKISH.test(detail)) return { message: detail, detail: null };
  if (code && CODE_MESSAGES[code]) return { message: CODE_MESSAGES[code], detail };
  const status = statusOf(error);
  if (status === 503 || status === 502)
    return { message: CODE_MESSAGES.unavailable as string, detail };
  if (status !== undefined && status >= 500) {
    return { message: CODE_MESSAGES.internal_error as string, detail };
  }
  if (/does not match the contract/i.test(raw)) {
    return {
      message: "Sunucunun yanıtı beklenen biçimde değil; Studio'yu güncelleyip tekrar dene.",
      detail,
    };
  }
  return { message: GENERIC, detail };
}

/** A short Turkish message for an error (details: `explainError`). */
export function describeError(error: unknown): string {
  return explainError(error).message;
}
