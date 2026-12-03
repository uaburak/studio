/**
 * Signed, short-lived media URLs for the API publisher (cloud mode).
 *
 * Instagram and Facebook download a post's pictures and videos from a public URL. The API serves
 * them at `/media/{scheduleId}/{exp}/{sig}/{mediaId}` (no session: Meta has none), guarded the way
 * the cloud publisher guards its own: an HMAC-SHA256 signature over the schedule, the file and the
 * expiry, checked in constant time, and an expiry of `MEDIA_URL_TTL_MS`. The URLs in a publish
 * state are signed again before every step (`refreshMediaUrls`), so a publish that waits (video
 * processing, a retry) never hands Meta an expired one, while a leaked URL stops working within
 * the hour. The file name stays last so Meta sees the extension.
 *
 * The key is derived (HKDF) from `TOKEN_ENCRYPTION_KEY` with its own salt and purpose: no new
 * secret to provision, and it never equals the token vault's key.
 */

import { MIN_VAULT_KEY_LENGTH, type VaultEnv } from "../lib/token-vault.ts";

/** A signed URL stays valid this long; publish states are re-signed before every step. */
export const MEDIA_URL_TTL_MS = 60 * 60_000;

const encoder = new TextEncoder();
const SALT = new Uint8Array(encoder.encode("studio-media-url-v1"));
const INFO = new Uint8Array(encoder.encode("signed-publish-media"));

const keys = new Map<string, Promise<CryptoKey>>();

function signingKey(env: VaultEnv): Promise<CryptoKey> {
  const secret = env.TOKEN_ENCRYPTION_KEY?.trim();
  if (!secret || secret.length < MIN_VAULT_KEY_LENGTH) {
    return Promise.reject(new Error("TOKEN_ENCRYPTION_KEY is not configured"));
  }
  let key = keys.get(secret);
  if (!key) {
    key = (async () => {
      const base = await crypto.subtle.importKey("raw", encoder.encode(secret), "HKDF", false, [
        "deriveKey",
      ]);
      return crypto.subtle.deriveKey(
        { name: "HKDF", hash: "SHA-256", salt: SALT, info: INFO },
        base,
        { name: "HMAC", hash: "SHA-256", length: 256 },
        false,
        ["sign", "verify"],
      );
    })();
    keys.set(secret, key);
  }
  return key;
}

const payload = (scheduleId: string, mediaId: string, exp: number) =>
  encoder.encode(`studio-media\n${scheduleId}\n${mediaId}\n${exp}`);

function toBase64Url(bytes: Uint8Array): string {
  let s = "";
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function fromBase64Url(value: string): Uint8Array<ArrayBuffer> | null {
  if (!/^[A-Za-z0-9_-]+$/.test(value)) return null;
  const b64 = value.replace(/-/g, "+").replace(/_/g, "/");
  try {
    const bin = atob(b64 + "=".repeat((4 - (b64.length % 4)) % 4));
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  } catch {
    return null;
  }
}

/** `{base}/media/{scheduleId}/` — every signed URL of a schedule starts with it. */
export function mediaUrlPrefix(base: string, scheduleId: string): string {
  return `${base.replace(/\/+$/, "")}/media/${encodeURIComponent(scheduleId)}/`;
}

/** A signed URL for one prepared file of a schedule, valid until `nowMs + MEDIA_URL_TTL_MS`. */
export async function signMediaUrl(
  env: VaultEnv,
  base: string,
  scheduleId: string,
  mediaId: string,
  nowMs: number,
): Promise<string> {
  const exp = Math.floor((nowMs + MEDIA_URL_TTL_MS) / 1000);
  const sig = await crypto.subtle.sign(
    "HMAC",
    await signingKey(env),
    payload(scheduleId, mediaId, exp),
  );
  return `${mediaUrlPrefix(base, scheduleId)}${exp}/${toBase64Url(new Uint8Array(sig))}/${encodeURIComponent(mediaId)}`;
}

export type MediaSignatureCheck = "ok" | "invalid" | "expired";

/** Checks a signed URL's parts (constant-time compare); the expiry is checked after the HMAC. */
export async function verifyMediaSignature(
  env: VaultEnv,
  scheduleId: string,
  mediaId: string,
  expRaw: string,
  sigRaw: string,
  nowMs: number,
): Promise<MediaSignatureCheck> {
  if (!/^\d{1,12}$/.test(expRaw)) return "invalid";
  const sig = fromBase64Url(sigRaw);
  if (sig?.byteLength !== 32) return "invalid";
  let key: CryptoKey;
  try {
    key = await signingKey(env);
  } catch {
    return "invalid";
  }
  const exp = Number(expRaw);
  const valid = await crypto.subtle.verify("HMAC", key, sig, payload(scheduleId, mediaId, exp));
  if (!valid) return "invalid";
  return exp * 1000 <= nowMs ? "expired" : "ok";
}

/**
 * The value with every signed URL of `scheduleId` (under `base`) replaced by a fresh one; anything
 * else is left as it is. Used on publish states before each step (they carry the URLs Meta pulls).
 */
export async function refreshMediaUrls<T>(
  env: VaultEnv,
  base: string,
  scheduleId: string,
  value: T,
  nowMs: number,
): Promise<T> {
  const prefix = mediaUrlPrefix(base, scheduleId);
  const fresh = new Map<string, string>();
  const ids = new Set<string>();
  const collect = (v: unknown) => {
    if (typeof v === "string") {
      if (v.startsWith(prefix)) {
        const last = v.slice(v.lastIndexOf("/") + 1);
        try {
          ids.add(decodeURIComponent(last));
        } catch {
          // not one of ours
        }
      }
    } else if (Array.isArray(v)) v.forEach(collect);
    else if (v && typeof v === "object") Object.values(v).forEach(collect);
  };
  collect(value);
  if (ids.size === 0) return value;
  for (const id of ids) fresh.set(id, await signMediaUrl(env, base, scheduleId, id, nowMs));
  const replace = (v: unknown): unknown => {
    if (typeof v === "string") {
      if (!v.startsWith(prefix)) return v;
      try {
        return fresh.get(decodeURIComponent(v.slice(v.lastIndexOf("/") + 1))) ?? v;
      } catch {
        return v;
      }
    }
    if (Array.isArray(v)) return v.map(replace);
    if (v && typeof v === "object") {
      return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, replace(x)]));
    }
    return v;
  };
  return replace(value) as T;
}
