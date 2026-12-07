// Optional runtime settings that are not declared in wrangler.jsonc. Pass them with
// `wrangler dev --var NAME:value` (tests, private instances) or .dev.vars.
// TOKEN_ENCRYPTION_KEY is a declared secret (see wrangler.jsonc / worker-configuration.d.ts).
interface Env {
  META_APP_ID?: string;
  META_APP_SECRET?: string;
  /** The LinkedIn app's Client ID (not secret) and Client Secret (a secret) the cloud keeps. */
  LINKEDIN_CLIENT_ID?: string;
  LINKEDIN_CLIENT_SECRET?: string;
  /** Graph API origin override (FakeGraph in tests). Default https://graph.facebook.com. */
  META_GRAPH_BASE_URL?: string;
  /** LinkedIn OAuth origin override. Default https://www.linkedin.com. */
  LINKEDIN_OAUTH_BASE_URL?: string;
  /** LinkedIn API origin override. Default https://api.linkedin.com. */
  LINKEDIN_API_BASE_URL?: string;
  /**
   * "1" lets Instagram/Facebook image posts be scheduled without a cloud publisher
   * (Meta cannot fetch media from this Mac). Only for FakeGraph runs.
   */
  STUDIO_ALLOW_PRIVATE_MEDIA_URLS?: string;
  /** "cloud": the deployed API (src/lib/mode.ts, wrangler.cloud.jsonc). Unset: "local". */
  STUDIO_MODE?: string;
  /** Cloud mode: proves the one-time `POST /api/auth/bootstrap` (first owner). A secret. */
  STUDIO_BOOTSTRAP_TOKEN?: string;
  /** Cloud mode: browser origins allowed (comma-separated). Empty: no browser requests. */
  STUDIO_WEB_ORIGINS?: string;
  /** Cloud mode: requests per minute per session (workers get three times as many). */
  STUDIO_RATE_LIMIT_PER_MINUTE?: string;
  /** Cloud mode: "1" = the API publishes schedules itself (src/publisher, lib/mode.ts). */
  STUDIO_DIRECT_PUBLISH?: string;
  /** Cloud mode: the API's public https origin (signed media URLs Meta downloads from). */
  STUDIO_PUBLIC_URL?: string;
  // --- Account directory (routes/directory.ts; cloud mode) ---
  /** Google OAuth client ids (not secret; default: packages/contract directory.ts). */
  GOOGLE_WEB_CLIENT_ID?: string;
  GOOGLE_IOS_CLIENT_ID?: string;
  /** The web client's secret (a Worker secret): the desktop sign-in's code exchange. */
  GOOGLE_CLIENT_SECRET?: string;
  /** Pairing tickets' ES256 private key (a Worker secret, P-256 JWK with `kid`). */
  DIRECTORY_TICKET_KEY?: string;
  /** The previous ticket key during a rotation (its public half stays trusted). */
  DIRECTORY_TICKET_KEY_PREVIOUS?: string;
  /** Who may sign in (a Worker secret, comma-separated e-mails; empty: nobody). */
  DIRECTORY_ALLOWED_EMAILS?: string;
  /** Managed tunnels (lib/directory/tunnels.ts): the API token is a Worker secret. */
  CLOUDFLARE_API_TOKEN?: string;
  CLOUDFLARE_ACCOUNT_ID?: string;
  CLOUDFLARE_ZONE_ID?: string;
  DIRECTORY_TUNNEL_ZONE?: string;
  DIRECTORY_MAX_TUNNELS?: string;
  /** Tests only: the Cloudflare API origin. */
  CLOUDFLARE_API_BASE_URL?: string;
}
declare namespace Cloudflare {
  interface Env {
    META_APP_ID?: string;
    META_APP_SECRET?: string;
    LINKEDIN_CLIENT_ID?: string;
    LINKEDIN_CLIENT_SECRET?: string;
    META_GRAPH_BASE_URL?: string;
    LINKEDIN_OAUTH_BASE_URL?: string;
    LINKEDIN_API_BASE_URL?: string;
    STUDIO_ALLOW_PRIVATE_MEDIA_URLS?: string;
    STUDIO_MODE?: string;
    STUDIO_BOOTSTRAP_TOKEN?: string;
    STUDIO_WEB_ORIGINS?: string;
    STUDIO_RATE_LIMIT_PER_MINUTE?: string;
    STUDIO_DIRECT_PUBLISH?: string;
    STUDIO_PUBLIC_URL?: string;
    GOOGLE_WEB_CLIENT_ID?: string;
    GOOGLE_IOS_CLIENT_ID?: string;
    GOOGLE_CLIENT_SECRET?: string;
    DIRECTORY_TICKET_KEY?: string;
    DIRECTORY_TICKET_KEY_PREVIOUS?: string;
    DIRECTORY_ALLOWED_EMAILS?: string;
    CLOUDFLARE_API_TOKEN?: string;
    CLOUDFLARE_ACCOUNT_ID?: string;
    CLOUDFLARE_ZONE_ID?: string;
    DIRECTORY_TUNNEL_ZONE?: string;
    DIRECTORY_MAX_TUNNELS?: string;
    CLOUDFLARE_API_BASE_URL?: string;
  }
}
