import { isAllowedCloudPublisherUrl, type MAC_REQUEST_KINDS } from "@studio/contract";
import type { MiddlewareHandler } from "hono";
import { createDb } from "../../db/client.ts";
import { announceChange } from "../changes.ts";
import { ApiProblem } from "../errors.ts";
import { newId } from "../ids.ts";
import { isCloud } from "../mode.ts";
import {
  loadPublishingSettings,
  mirrorEnabled,
  type PublishingSettingsRow,
} from "../publishing.ts";
import type { AppEnv } from "../router.ts";
import { decryptSetting, type VaultEnv } from "../token-vault.ts";

/** The vault name the mirror token is sealed under (local mode, `publishing_settings`). */
export const MIRROR_TOKEN_SETTING = "mirror_token";

/** The mark row holding the small tables' fingerprint (lib/mirror/outbox.ts). */
export const SMALL_HASH_MARK = { table: "__hash", id: "small" } as const;

/**
 * The cloud API's address and the mirror token, or null when mirroring is off. An address that is
 * not allowed any more or a token the vault cannot open throws (409): the loop must stop, never
 * fall back to publishing here.
 */
export async function mirrorCredentials(
  row: PublishingSettingsRow | null,
  env: VaultEnv,
): Promise<{ url: string; token: string } | null> {
  if (!mirrorEnabled(row) || !row?.mirrorUrl || !row.mirrorTokenCiphertext || !row.mirrorTokenIv) {
    return null;
  }
  if (!isAllowedCloudPublisherUrl(row.mirrorUrl)) {
    throw new ApiProblem(
      "conflict",
      "Aynalama adresi https:// değil; Ayarlar'da yeniden kaydedin.",
    );
  }
  try {
    const token = await decryptSetting(env, MIRROR_TOKEN_SETTING, {
      ciphertext: row.mirrorTokenCiphertext,
      iv: row.mirrorTokenIv,
      keyVersion: row.mirrorTokenKeyVersion,
    });
    return { url: row.mirrorUrl, token };
  } catch {
    throw new ApiProblem(
      "conflict",
      "Aynalama anahtarı çözülemedi (kasa anahtarı değişmiş olabilir); anahtarı yeniden kaydedin.",
    );
  }
}

/**
 * Local mode, mirroring on: after a successful write the worker's mirror loop is told at once
 * (`hub.notify` `mirror`), so the change reaches the cloud in seconds instead of at the next
 * safety-net round. The mirror's own endpoints and reads never nudge.
 */
export const nudgeMirror: MiddlewareHandler<AppEnv> = async (c, next) => {
  await next();
  if (isCloud(c.env)) return;
  const method = c.req.method;
  if (method === "GET" || method === "HEAD" || method === "OPTIONS") return;
  if (c.res.status < 200 || c.res.status >= 300) return;
  if (c.req.path.startsWith("/api/worker/mirror/")) return;
  if (!c.get("principal")) return;
  try {
    if (!mirrorEnabled(await loadPublishingSettings(createDb(c.env.DB)))) return;
    await announceChange(c.env, { workers: ["mirror"] });
  } catch (error) {
    console.warn("api: could not nudge the mirror", error);
  }
};

/**
 * Cloud mode: a production request for the Mac (a customer or an Admin asked; Aşama 8's chat tools
 * call this). The Mac picks it up from the change feed, makes it and mirrors its state back.
 */
export async function enqueueMacRequest(
  env: Env,
  input: {
    brandId: string;
    payload: {
      title?: string;
      brief: string;
      type?: string;
      targetPlatforms?: string[];
      instructions?: string;
    };
    requestedBy: string | null;
    requestedByKind: "client" | "member" | "owner";
    conversationId?: string | null;
    kind?: (typeof MAC_REQUEST_KINDS)[number];
  },
  now = Date.now(),
): Promise<string> {
  const id = newId();
  await env.DB.prepare(
    "INSERT INTO mac_requests (id, brand_id, kind, payload, requested_by, requested_by_kind, " +
      "conversation_id, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, 'queued', ?, ?)",
  )
    .bind(
      id,
      input.brandId,
      input.kind ?? "content.generate",
      JSON.stringify(input.payload),
      input.requestedBy,
      input.requestedByKind,
      input.conversationId ?? null,
      now,
      now,
    )
    .run();
  await announceChange(env, { mirror: true });
  return id;
}
