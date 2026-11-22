/**
 * Cloudflare Turnstile server-side check (login, invite accept).
 * Fails closed: without TURNSTILE_SECRET_KEY only a loopback host (wrangler dev) passes.
 */

import { isLoopbackHost } from "./http.ts";

const SITEVERIFY = "https://challenges.cloudflare.com/turnstile/v0/siteverify";

export type TurnstileResult = "ok" | "failed" | "misconfigured";

export async function verifyTurnstile(
  env: Pick<Env, "TURNSTILE_SECRET_KEY">,
  requestUrl: string,
  token: string | undefined,
  ip: string,
): Promise<TurnstileResult> {
  const secret = env.TURNSTILE_SECRET_KEY;
  if (!secret) return isLoopbackHost(requestUrl) ? "ok" : "misconfigured";
  if (!token || token.length > 2048) return "failed";
  const form = new FormData();
  form.set("secret", secret);
  form.set("response", token);
  if (ip !== "unknown") form.set("remoteip", ip);
  try {
    const res = await fetch(SITEVERIFY, { method: "POST", body: form });
    if (!res.ok) return "failed";
    const body = (await res.json()) as { success?: unknown };
    return body.success === true ? "ok" : "failed";
  } catch {
    return "failed";
  }
}
