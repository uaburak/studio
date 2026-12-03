import { z } from "zod";
import { EntityId, nonEmptyUpdate, PageQuery, Platform, pageOf, Timestamp } from "./common.ts";

/**
 * Connection state of a social account.
 * - `pending`: registered, no credentials yet (the token vault is a later phase).
 * - `connected`: credentials stored and healthy.
 * - `needs_reauth`: credentials expired or revoked; the user must reconnect.
 * - `disabled`: kept for history, never used for publishing.
 *
 * No tokens or secrets live on this entity. The vault (Faz 3) will keep
 * encrypted credentials in a separate table keyed by the account id.
 */
export const SocialAccountStatus = z
  .enum(["pending", "connected", "needs_reauth", "disabled"])
  .meta({ id: "SocialAccountStatus" });
export type SocialAccountStatus = z.infer<typeof SocialAccountStatus>;

export const TokenHealthStatus = z
  .enum(["valid", "expiring_soon", "invalid", "missing_scopes", "unchecked"])
  .meta({ id: "TokenHealthStatus" });
export type TokenHealthStatus = z.infer<typeof TokenHealthStatus>;

const Handle = z.string().trim().min(1).max(100);
const ExternalId = z.string().trim().min(1).max(128);

export const SocialAccount = z
  .object({
    id: EntityId,
    brandId: EntityId,
    platform: Platform,
    /** Display handle, e.g. `@mtmagro` or a page/profile name. */
    handle: z.string(),
    /** Platform-side id (IG user id, FB page id, LinkedIn URN) once known. */
    externalId: z.string().nullable(),
    status: SocialAccountStatus,
    createdAt: Timestamp,
    updatedAt: Timestamp,
    hasToken: z.boolean().optional(),
    tokenExpiresAt: Timestamp.nullable().optional(),
    tokenScopes: z.array(z.string()).optional(),
    tokenHealth: TokenHealthStatus.optional(),
    tokenCheckedAt: Timestamp.nullable().optional(),
  })
  .meta({ id: "SocialAccount" });
export type SocialAccount = z.infer<typeof SocialAccount>;

export const SocialAccountCreate = z
  .object({
    brandId: EntityId,
    platform: Platform,
    handle: Handle,
    externalId: ExternalId.nullable().optional(),
    status: SocialAccountStatus.default("pending"),
  })
  .meta({ id: "SocialAccountCreate" });
export type SocialAccountCreate = z.input<typeof SocialAccountCreate>;

/**
 * Only the display handle changes here. `status` moves through connect / disconnect / check
 * (which keep their guards: pending schedules, token removal) and `externalId` only through
 * connecting, since it is where posts are published. Strict, so sending either is a 400
 * instead of being silently dropped.
 */
export const SocialAccountUpdate = z
  .object({
    handle: Handle.optional(),
  })
  .strict()
  .refine(nonEmptyUpdate, "at least one field is required")
  .meta({ id: "SocialAccountUpdate" });
export type SocialAccountUpdate = z.input<typeof SocialAccountUpdate>;

export const SocialAccountListQuery = PageQuery.extend({
  brandId: EntityId.optional(),
  platform: Platform.optional(),
  status: SocialAccountStatus.optional(),
});
export type SocialAccountListQuery = z.input<typeof SocialAccountListQuery>;

export const SocialAccountList = pageOf(SocialAccount, "SocialAccountList");
export type SocialAccountList = z.infer<typeof SocialAccountList>;

// --- Token vault & platform connect ------------------------------------------

export const SocialAccountTokenPut = z
  .object({
    accessToken: z.string().trim().min(8).max(4096),
    expiresAt: Timestamp.nullable().optional(),
    scopes: z.array(z.string().max(128)).max(64).optional(),
    externalId: ExternalId.optional(),
    handle: Handle.optional(),
  })
  .meta({ id: "SocialAccountTokenPut" });
export type SocialAccountTokenPut = z.input<typeof SocialAccountTokenPut>;

export const MetaDiscoveredPage = z
  .object({
    pageId: z.string(),
    pageName: z.string(),
    canPublish: z.boolean(),
    pageAccessToken: z.string().optional(),
    instagram: z
      .object({
        igUserId: z.string(),
        username: z.string(),
      })
      .nullable(),
  })
  .meta({ id: "MetaDiscoveredPage" });
export type MetaDiscoveredPage = z.infer<typeof MetaDiscoveredPage>;

/** Which discovered Page (and its linked Instagram account) to connect to the brand. */
export const MetaPageSelection = z
  .object({
    pageId: z.string().trim().min(1).max(128),
    /** Connect the Facebook Page itself. */
    facebook: z.boolean().default(true),
    /** Connect the Page's linked Instagram professional account (when it has one). */
    instagram: z.boolean().default(true),
  })
  .meta({ id: "MetaPageSelection" });
export type MetaPageSelection = z.input<typeof MetaPageSelection>;

export const MetaDiscoverInput = z
  .object({
    brandId: EntityId,
    userAccessToken: z.string().trim().min(8).max(4096),
    appId: z.string().optional(),
    appSecret: z.string().optional(),
    autoConnect: z.boolean().default(true),
    /**
     * Connect only these Pages / Instagram accounts (when `autoConnect`). Omitted =
     * every Page the user can publish to (the old behaviour).
     */
    selections: z.array(MetaPageSelection).max(100).optional(),
    /**
     * Expiry of `userAccessToken` when the caller already exchanged it (see
     * `POST /api/social-accounts/meta/exchange`); recorded on Instagram accounts.
     */
    userTokenExpiresAt: Timestamp.nullable().optional(),
  })
  .meta({ id: "MetaDiscoverInput" });
export type MetaDiscoverInput = z.input<typeof MetaDiscoverInput>;

export const MetaDiscoverResult = z
  .object({
    pages: z.array(MetaDiscoveredPage),
    connectedAccounts: z.array(SocialAccount),
  })
  .meta({ id: "MetaDiscoverResult" });
export type MetaDiscoverResult = z.infer<typeof MetaDiscoverResult>;

export const LinkedInConnectInput = z
  .object({
    brandId: EntityId,
    handle: Handle,
    personUrn: ExternalId,
    accessToken: z.string().trim().min(8).max(4096),
    expiresInSeconds: z.number().int().positive().optional(),
  })
  .meta({ id: "LinkedInConnectInput" });
export type LinkedInConnectInput = z.input<typeof LinkedInConnectInput>;

// --- OAuth code exchange (Mac connect flow) -----------------------------------

/**
 * Facebook Login result handed over by the Mac (loopback redirect). Either the
 * authorization `code` (needs `appSecret`) or an implicit-flow `accessToken`.
 * The API exchanges it for a long-lived user token when `appSecret` is given.
 */
export const MetaExchangeInput = z
  .object({
    appId: z.string().trim().min(1).max(64),
    appSecret: z.string().trim().min(1).max(256).optional(),
    code: z.string().trim().min(1).max(4096).optional(),
    redirectUri: z.string().url().max(2000).optional(),
    accessToken: z.string().trim().min(8).max(4096).optional(),
  })
  .refine(
    (v) => v.code !== undefined || v.accessToken !== undefined,
    "code or accessToken is required",
  )
  .refine(
    (v) => v.code === undefined || (v.appSecret !== undefined && v.redirectUri !== undefined),
    {
      message: "exchanging a code needs appSecret and redirectUri",
      path: ["code"],
    },
  )
  .meta({ id: "MetaExchangeInput" });
export type MetaExchangeInput = z.input<typeof MetaExchangeInput>;

export const MetaExchangeResult = z
  .object({
    /** The user token to pass to `meta/discover` (kept in memory by the Mac only). */
    userAccessToken: z.string(),
    expiresAt: Timestamp.nullable(),
    /** True when exchanged for a ~60-day token (an App Secret was given). */
    longLived: z.boolean(),
    grantedScopes: z.array(z.string()),
    missingScopes: z.array(z.string()),
    pages: z.array(MetaDiscoveredPage),
  })
  .meta({ id: "MetaExchangeResult" });
export type MetaExchangeResult = z.infer<typeof MetaExchangeResult>;

/** LinkedIn authorization-code exchange: the API swaps the code, reads the member and vaults the token. */
export const LinkedInOAuthInput = z
  .object({
    brandId: EntityId,
    clientId: z.string().trim().min(1).max(128),
    clientSecret: z.string().trim().min(1).max(256),
    code: z.string().trim().min(1).max(4096),
    redirectUri: z.string().url().max(2000),
  })
  .meta({ id: "LinkedInOAuthInput" });
export type LinkedInOAuthInput = z.input<typeof LinkedInOAuthInput>;

/**
 * Body of `POST /api/social-accounts/{id}/check`. With `live` the API asks the
 * platform (Meta `debug_token`, LinkedIn `userinfo`); the App ID/secret come
 * from the Mac's Keychain and are never stored by the API.
 */
export const SocialAccountCheckInput = z
  .object({
    live: z.boolean().default(false),
    appId: z.string().trim().min(1).max(64).optional(),
    appSecret: z.string().trim().min(1).max(256).optional(),
  })
  .meta({ id: "SocialAccountCheckInput" });
export type SocialAccountCheckInput = z.input<typeof SocialAccountCheckInput>;

/** Token health in words the owner can act on (shown per account). */
export const TOKEN_HEALTH_HINTS: Record<TokenHealthStatus, string> = {
  valid: "Bağlantı sağlıklı.",
  expiring_soon: "Erişim anahtarı yakında doluyor; hesabı yeniden bağlayın.",
  invalid: "Erişim anahtarı geçersiz ya da süresi doldu; hesabı yeniden bağlayın.",
  missing_scopes:
    "Yayın için gereken izinlerden bazıları verilmemiş; yeniden bağlarken tüm izinleri onaylayın.",
  unchecked: "Henüz denetlenmedi.",
};

// --- Cloud connect flow (the login redirect comes back to the cloud API) -----------------------

/*
 * In cloud mode (`STUDIO_MODE=cloud`) Facebook Login and LinkedIn OAuth send the browser back to
 * the cloud API itself, not to the Mac's loopback port (http://localhost:8793/…, local mode,
 * unchanged):
 *
 * 1. the owner starts a flow (`POST /api/social-accounts/oauth/start`, step-up): the API keeps the
 *    brand, the App / Client ID and its secret (sealed) under a random `state`, and answers with the
 *    login URL to open;
 * 2. Meta / LinkedIn redirect to `<API>/api/oauth/{platform}/callback?code=…&state=…` (public; the
 *    state is the credential, used once): the API exchanges the code there; LinkedIn is connected
 *    at once, Meta lists the Pages and keeps the user token (sealed) for the pick;
 * 3. the app follows the flow (`GET /api/social-accounts/oauth/{id}`) and, for Meta, sends the
 *    owner's pick (`POST /api/social-accounts/oauth/{id}/confirm`). No token ever reaches an app.
 *
 * The redirect URIs to register in the Meta and LinkedIn apps are the API's origin plus
 * `OAUTH_CALLBACK_PATHS`.
 */

export const OAUTH_CALLBACK_PATHS = {
  meta: "/api/oauth/meta/callback",
  linkedin: "/api/oauth/linkedin/callback",
} as const;

/** A started flow lives this long: the login, the redirect and (Meta) the Page pick. */
export const OAUTH_FLOW_TTL_MS = 30 * 60_000;

export const OAuthPlatform = z.enum(["meta", "linkedin"]).meta({ id: "OAuthPlatform" });
export type OAuthPlatform = z.infer<typeof OAuthPlatform>;

/**
 * - `pending`: the login page is (to be) open; waiting for the redirect;
 * - `exchanging`: the redirect came, the code is being exchanged;
 * - `ready` (Meta): the Pages are listed; waiting for the owner's pick (`confirm`);
 * - `connected`: done (`connectedAccounts`);
 * - `failed` (`error`), `cancelled`, `expired` (not finished within `OAUTH_FLOW_TTL_MS`).
 */
export const OAuthFlowStatus = z
  .enum(["pending", "exchanging", "ready", "connected", "failed", "cancelled", "expired"])
  .meta({ id: "OAuthFlowStatus" });
export type OAuthFlowStatus = z.infer<typeof OAuthFlowStatus>;

/**
 * Where the browser goes when the redirect is done (`returnTo` of `OAuthFlowStart`): never a free
 * URL (an open redirect), only one of these fixed places, and only with the flow's id and status
 * in the query (`?flow=…&status=…`), never a token or a code.
 * - `app`: the iPhone / Mac app's own scheme, so `ASWebAuthenticationSession` (callback scheme
 *   `studio`) closes by itself;
 * - `web`: the web app's fixed page on the API's own origin (`OAUTH_WEB_RETURN_PATH`).
 */
export const OAuthReturnTo = z.enum(["app", "web"]).meta({ id: "OAuthReturnTo" });
export type OAuthReturnTo = z.infer<typeof OAuthReturnTo>;

/** `returnTo: "app"`: the URL the redirect page sends the browser to (plus `?flow=…&status=…`). */
export const OAUTH_APP_RETURN_URL = "studio://oauth-done";
/** `returnTo: "web"`: the path on the API's own origin (the web app's page). */
export const OAUTH_WEB_RETURN_PATH = "/oauth-done";

export const OAuthFlowStart = z
  .object({
    platform: OAuthPlatform,
    brandId: EntityId,
    /** Meta App ID or LinkedIn Client ID. */
    clientId: z.string().trim().min(1).max(128),
    /**
     * Meta App Secret / LinkedIn Client Secret. Sealed on the flow, used once when the redirect
     * comes, then wiped; never stored beyond the flow. May be left out when the API itself has the
     * secret for the same ID (`META_APP_SECRET` / `LINKEDIN_CLIENT_SECRET`; see
     * `GET /api/social-accounts/oauth/config`).
     */
    clientSecret: z.string().trim().min(1).max(256).optional(),
    /** After the redirect, send the browser back (see `OAuthReturnTo`); absent: a result page. */
    returnTo: OAuthReturnTo.optional(),
  })
  .meta({ id: "OAuthFlowStart" });
export type OAuthFlowStart = z.input<typeof OAuthFlowStart>;

export const OAuthFlow = z
  .object({
    id: EntityId,
    platform: OAuthPlatform,
    brandId: EntityId,
    status: OAuthFlowStatus,
    expiresAt: Timestamp,
    /** Meta, `ready`: the Pages to pick from (never their tokens). */
    pages: z.array(MetaDiscoveredPage),
    /** Meta: requested permissions the user did not grant. */
    missingScopes: z.array(z.string()),
    /** Meta: the user token was exchanged for a ~60-day one. */
    longLived: z.boolean(),
    /** `connected`: the accounts that were connected. */
    connectedAccounts: z.array(SocialAccount),
    /** `failed`: why, for the owner (Turkish). */
    error: z.string().nullable(),
  })
  .meta({ id: "OAuthFlow" });
export type OAuthFlow = z.infer<typeof OAuthFlow>;

export const OAuthFlowStarted = z
  .object({
    flow: OAuthFlow,
    /** Open this in the browser. */
    authorizeUrl: z.string().url(),
    /** The redirect URI the Meta / LinkedIn app must list (exactly). */
    redirectUri: z.string().url(),
  })
  .meta({ id: "OAuthFlowStarted" });
export type OAuthFlowStarted = z.infer<typeof OAuthFlowStarted>;

/**
 * `GET /api/social-accounts/oauth/config` (cloud mode, the owner only): the app IDs the cloud
 * keeps, so a phone can start a connection without typing them. The IDs are not secret; a secret
 * is only ever reported as there or not, its value never leaves the server. `secretConfigured`:
 * the cloud holds the secret for this very ID (the start may then leave `clientSecret` out).
 */
export const OAuthAppConfig = z
  .object({
    meta: z.object({ appId: z.string().nullable(), secretConfigured: z.boolean() }),
    linkedin: z.object({ clientId: z.string().nullable(), secretConfigured: z.boolean() }),
  })
  .meta({ id: "OAuthAppConfig" });
export type OAuthAppConfig = z.infer<typeof OAuthAppConfig>;

/** Meta: which of the listed Pages (and their Instagram accounts) to connect. */
export const OAuthFlowConfirm = z
  .object({
    selections: z.array(MetaPageSelection).min(1).max(100),
  })
  .meta({ id: "OAuthFlowConfirm" });
export type OAuthFlowConfirm = z.input<typeof OAuthFlowConfirm>;
