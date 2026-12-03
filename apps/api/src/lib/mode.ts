/*
 * How this API runs — read in exactly one place (here).
 *
 * - `local` (default; `STUDIO_MODE` unset or anything but "cloud"): today's API on the owner's Mac
 *   (`wrangler dev`, started by the Mac app). Every rule of middleware/access.ts applies as before:
 *   the `local` principal (loopback + owner secret), paired devices, the shared `WORKER_TOKEN`.
 * - `cloud` (`STUDIO_MODE=cloud`, wrangler.cloud.jsonc): the same code deployed to Cloudflare as
 *   the single source of truth. There is no "Mac itself": no `local` principal (the owner secret is
 *   ignored), no pairing or device tokens, no Mac-host routes. Sensitive actions need an `owner`
 *   session with a recent password check (step-up), workers authenticate with their own revocable
 *   tokens (`swt_…`), and every authenticated request is rate-limited (see docs/MIMARI.md).
 *
 * Tests switch the mode per Vitest project (vitest.config.ts binds `STUDIO_MODE`).
 */

export type StudioMode = "local" | "cloud";

export interface ModeEnv {
  STUDIO_MODE?: string | undefined;
}

export function studioMode(env: ModeEnv): StudioMode {
  return env.STUDIO_MODE?.trim().toLowerCase() === "cloud" ? "cloud" : "local";
}

export function isCloud(env: ModeEnv): boolean {
  return studioMode(env) === "cloud";
}

/*
 * Cloud mode, the API publishes itself (src/publisher): `STUDIO_DIRECT_PUBLISH=1` in
 * wrangler.cloud.jsonc. Then the `Publisher` Durable Object publishes every schedule at its time
 * (its own alarm, the token vault, `studio-media`); the Mac worker and the separate cloud
 * publisher take no part. Off (or local mode): the earlier paths, unchanged.
 */

export interface PublishModeEnv extends ModeEnv {
  STUDIO_DIRECT_PUBLISH?: string | undefined;
}

export function apiPublishes(env: PublishModeEnv): boolean {
  if (!isCloud(env)) return false;
  const flag = env.STUDIO_DIRECT_PUBLISH?.trim().toLowerCase() ?? "";
  return flag === "1" || flag === "true" || flag === "on";
}

/**
 * The API's public origin (`STUDIO_PUBLIC_URL`, e.g. `https://studio-api.example.com`): where Meta
 * downloads a post's media from (signed `/media/…` URLs). Null when unset or not a public https
 * origin (a loopback or plain-http one would make every Instagram / Facebook publish fail).
 */
export function publicBaseUrl(env: { STUDIO_PUBLIC_URL?: string | undefined }): string | null {
  const raw = env.STUDIO_PUBLIC_URL?.trim();
  if (!raw) return null;
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }
  const host = url.hostname.toLowerCase();
  const loopback =
    host === "localhost" || host === "127.0.0.1" || host === "[::1]" || host.endsWith(".localhost");
  if (url.protocol !== "https:" || loopback) return null;
  return url.origin;
}
