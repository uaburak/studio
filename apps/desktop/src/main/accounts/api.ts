// The few API calls of the connect flows, made from the main process straight to the local API
// (127.0.0.1 with the app's owner secret counts as the Mac itself, which these "Mac only" routes
// require; see apps/api/src/middleware/access.ts), or in cloud mode to the cloud API with the
// owner's session (there the login redirect returns to the API: `/api/social-accounts/oauth/*`).
// Paths and bodies
// follow packages/contract (social-account.ts); only types are imported, so the main bundle does
// not pull in the contract package at runtime.
import type {
  LinkedInOAuthInput,
  MetaDiscoverInput,
  MetaDiscoverResult,
  MetaExchangeInput,
  MetaExchangeResult,
  OAuthFlow,
  OAuthFlowConfirm,
  OAuthFlowStart,
  OAuthFlowStarted,
  SocialAccount,
  SocialAccountCheckInput,
  SocialAccountList,
} from "@studio/contract";
import { withReauth } from "../cloud/reauth.ts";
import {
  type ApiTarget,
  apiAuthHeaders,
  apiHttpUrl,
  type CloudApiTarget,
} from "../cloud/target.ts";

export class ApiFailure extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly code?: string,
  ) {
    super(message);
    this.name = "ApiFailure";
  }
}

export interface AccountsApi {
  listAccounts(brandId: string): Promise<SocialAccount[]>;
  exchangeMeta(input: MetaExchangeInput): Promise<MetaExchangeResult>;
  discoverMeta(input: MetaDiscoverInput): Promise<MetaDiscoverResult>;
  linkedInOAuth(input: LinkedInOAuthInput): Promise<SocialAccount>;
  checkAccount(id: string, input: SocialAccountCheckInput): Promise<SocialAccount>;
  disconnectAccount(id: string): Promise<SocialAccount>;
  /**
   * Cloud mode's connect flow (contract social-account.ts): the login redirect comes back to the
   * cloud API, not to this Mac. Absent on the local API (404 there).
   */
  startOAuth?(input: OAuthFlowStart): Promise<OAuthFlowStarted>;
  oauthFlow?(id: string): Promise<OAuthFlow>;
  confirmOAuth?(id: string, input: OAuthFlowConfirm): Promise<OAuthFlow>;
  cancelOAuth?(id: string): Promise<OAuthFlow>;
}

type Fetch = typeof fetch;

/**
 * Cloud mode: the same calls go to the cloud API with the owner's session; there they are
 * sensitive (step-up), so a `403 reauth_required` asks for the password once (the page's dialog,
 * cloud/reauth.ts) and retries.
 */
export interface AccountsCloud {
  target(): CloudApiTarget | null;
  reauth(): Promise<boolean>;
}

export function createAccountsApi(
  port: () => number | null,
  ownerSecret: () => string,
  doFetch: Fetch = fetch,
  cloud: AccountsCloud | null = null,
): AccountsApi {
  async function once<T>(method: "GET" | "POST", path: string, body?: unknown): Promise<T> {
    let target: ApiTarget;
    if (cloud) {
      const t = cloud.target();
      if (!t) throw new ApiFailure("Bulut oturumu yok; yeniden giriş yap.", 401);
      target = t;
    } else {
      const p = port();
      if (p === null) throw new ApiFailure("Studio sunucusu hazır değil.", 503);
      target = { port: p, ownerSecret: ownerSecret() };
    }
    let res: Response;
    try {
      res = await doFetch(apiHttpUrl(target, path), {
        method,
        headers: {
          accept: "application/json",
          ...apiAuthHeaders(target),
          ...(body !== undefined ? { "content-type": "application/json" } : {}),
        },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      });
    } catch {
      throw new ApiFailure("Studio sunucusuna ulaşılamadı.", 0);
    }
    const json = (await res.json().catch(() => null)) as unknown;
    if (!res.ok) {
      const error = (json as { error?: { code?: string; message?: string } } | null)?.error;
      throw new ApiFailure(error?.message ?? `HTTP ${res.status}`, res.status, error?.code);
    }
    return json as T;
  }
  const call = <T>(method: "GET" | "POST", path: string, body?: unknown): Promise<T> =>
    withReauth(() => once<T>(method, path, body), cloud ? () => cloud.reauth() : null);
  const enc = encodeURIComponent;
  return {
    listAccounts: async (brandId) =>
      (
        await call<SocialAccountList>(
          "GET",
          `/api/social-accounts?brandId=${enc(brandId)}&limit=100`,
        )
      ).items,
    exchangeMeta: (input) => call("POST", "/api/social-accounts/meta/exchange", input),
    discoverMeta: (input) => call("POST", "/api/social-accounts/meta/discover", input),
    linkedInOAuth: (input) => call("POST", "/api/social-accounts/linkedin/oauth", input),
    checkAccount: (id, input) => call("POST", `/api/social-accounts/${enc(id)}/check`, input),
    disconnectAccount: (id) => call("POST", `/api/social-accounts/${enc(id)}/disconnect`),
    startOAuth: (input) => call("POST", "/api/social-accounts/oauth/start", input),
    oauthFlow: (id) => call("GET", `/api/social-accounts/oauth/${enc(id)}`),
    confirmOAuth: (id, input) =>
      call("POST", `/api/social-accounts/oauth/${enc(id)}/confirm`, input),
    cancelOAuth: (id) => call("POST", `/api/social-accounts/oauth/${enc(id)}/cancel`),
  };
}
