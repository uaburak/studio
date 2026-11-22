/**
 * Mirrored portal images: stored in the publisher's R2 bucket under `portal/{brandId}/{sha256}`,
 * shown to customers through short-lived signed URLs
 * `/portal/media/{brandId}/{sha256}/{exp}/{sig}`.
 *
 * The signature is HMAC-SHA256 with MEDIA_URL_SECRET over a payload that starts with
 * `portal-media`, so it can never be swapped with a publisher `/media/*` signature (whose
 * payload starts with `media`). URLs are only minted by routes that passed requireBrandAccess.
 */

import { Hono } from "hono";

const encoder = new TextEncoder();

/** How long a signed portal image URL works. */
export const PORTAL_MEDIA_TTL_SECONDS = 15 * 60;

export const portalMediaKey = (brandId: string, sha256: string) => `portal/${brandId}/${sha256}`;

const SHA_RE = /^[0-9a-f]{64}$/;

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

async function hmacKey(secret: string | undefined): Promise<CryptoKey> {
  if (!secret) throw new Error("MEDIA_URL_SECRET is not configured");
  return crypto.subtle.importKey(
    "raw",
    encoder.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign", "verify"],
  );
}

const payload = (brandId: string, sha256: string, exp: number) =>
  encoder.encode(`portal-media\n${brandId}\n${sha256}\n${exp}`);

export async function signPortalMediaPath(
  secret: string | undefined,
  brandId: string,
  sha256: string,
  nowMs = Date.now(),
): Promise<string> {
  const exp = Math.floor(nowMs / 1000) + PORTAL_MEDIA_TTL_SECONDS;
  const key = await hmacKey(secret);
  const sig = await crypto.subtle.sign("HMAC", key, payload(brandId, sha256, exp));
  return `/portal/media/${encodeURIComponent(brandId)}/${sha256}/${exp}/${toBase64Url(new Uint8Array(sig))}`;
}

export type PortalMediaCheck = "ok" | "invalid" | "expired";

export async function verifyPortalMedia(
  secret: string | undefined,
  brandId: string,
  sha256: string,
  expRaw: string,
  sigRaw: string,
  nowMs = Date.now(),
): Promise<PortalMediaCheck> {
  if (!SHA_RE.test(sha256) || !/^\d{1,12}$/.test(expRaw)) return "invalid";
  const exp = Number(expRaw);
  const sig = fromBase64Url(sigRaw);
  if (sig?.byteLength !== 32) return "invalid";
  const key = await hmacKey(secret);
  const valid = await crypto.subtle.verify("HMAC", key, sig, payload(brandId, sha256, exp));
  if (!valid) return "invalid";
  return exp * 1000 <= nowMs ? "expired" : "ok";
}

/** `GET /portal/media/...`: public, guarded only by the signature (works in <img src>). */
export const portalMedia = new Hono<{ Bindings: Env }>();

portalMedia.get("/:brandId/:sha256/:exp/:sig", async (c) => {
  const { brandId, sha256, exp, sig } = c.req.param();
  const plain = { "content-type": "text/plain", "cache-control": "no-store" };
  const check = await verifyPortalMedia(c.env.MEDIA_URL_SECRET, brandId, sha256, exp, sig);
  if (check === "invalid") return new Response("forbidden", { status: 403, headers: plain });
  if (check === "expired") return new Response("expired", { status: 410, headers: plain });
  // Still mirrored? (unlinking the last customer purges the brand's media.)
  const row = await c.env.PORTAL_DB.prepare(
    "SELECT mime_type FROM portal_media WHERE brand_id = ? AND sha256 = ?",
  )
    .bind(brandId, sha256)
    .first<{ mime_type: string }>();
  if (!row) return new Response("not found", { status: 404, headers: plain });
  const object = await c.env.MEDIA.get(portalMediaKey(brandId, sha256));
  if (!object) return new Response("not found", { status: 404, headers: plain });
  const maxAge = Math.max(0, Number(exp) - Math.floor(Date.now() / 1000));
  return new Response(object.body, {
    headers: {
      "content-type": row.mime_type,
      "content-length": String(object.size),
      etag: object.httpEtag,
      "cache-control": `private, max-age=${maxAge}`,
      "x-content-type-options": "nosniff",
      "content-security-policy": "default-src 'none'; sandbox",
    },
  });
});
