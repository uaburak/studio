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
