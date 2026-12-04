import {
  DEFAULT_MAX_LATENESS_MINUTES,
  isAllowedCloudPublisherUrl,
  type PublishingMode,
  type PublishingStatus,
} from "@studio/contract";
import { and, asc, eq, isNull } from "drizzle-orm";
import type { Db } from "../db/client.ts";
import { publishingSettings, schedules } from "../db/schema.ts";
import { ApiProblem } from "./errors.ts";
import { apiPublishes, isCloud, type PublishModeEnv } from "./mode.ts";
import { decryptSetting, type VaultEnv, vaultReady } from "./token-vault.ts";

export const SETTINGS_ID = "main";
export const CLOUD_TOKEN_SETTING = "cloud_publisher_token";

/** A worker that synced with a cloud publisher this recently counts as cloud mode. */
const RECENT_SYNC_MS = 10 * 60_000;

export type PublishingSettingsRow = typeof publishingSettings.$inferSelect;

export async function loadPublishingSettings(db: Db): Promise<PublishingSettingsRow | null> {
  return (
    (await db.query.publishingSettings.findFirst({
      where: eq(publishingSettings.id, SETTINGS_ID),
    })) ?? null
  );
}

/** Maximum lateness (S6) in minutes: the saved setting or the 2-hour default. */
export function maxLatenessMinutes(row: PublishingSettingsRow | null): number {
  return row?.maxLatenessMinutes ?? DEFAULT_MAX_LATENESS_MINUTES;
}

/**
 * Statement (for a batch) asking the worker for an immediate cloud sync: a cancelled or
 * approval-revoked schedule must be cancelled at the cloud publisher now, not in 30 s (or
 * hours, if the Mac sleeps right after).
 */
export function requestSyncStatement(db: Db, now: Date) {
  return db
    .insert(publishingSettings)
    .values({ id: SETTINGS_ID, syncRequestedAt: now, updatedAt: now })
    .onConflictDoUpdate({
      target: publishingSettings.id,
      set: { syncRequestedAt: now, updatedAt: now },
    });
}

/** Upsert part of the single settings row. */
export async function savePublishingSettings(
  db: Db,
  patch: Partial<Omit<PublishingSettingsRow, "id">>,
): Promise<void> {
  await publishingSettingsStatement(db, patch);
}

/** The settings upsert as a statement (to run in a batch with other writes, e.g. the audit). */
export function publishingSettingsStatement(
  db: Db,
  patch: Partial<Omit<PublishingSettingsRow, "id">>,
) {
  const now = new Date();
  return db
    .insert(publishingSettings)
    .values({ id: SETTINGS_ID, ...patch, updatedAt: now })
    .onConflictDoUpdate({ target: publishingSettings.id, set: { ...patch, updatedAt: now } });
}

/**
 * Local mode: the Mac mirrors to the cloud API (Aşama 5, lib/mirror): its address and mirror
 * token are saved. Then the cloud publishes every schedule and this Mac publishes nothing (no local
 * publish, no push to the separate cloud publisher), so no post goes out twice.
 */
export function mirrorEnabled(row: PublishingSettingsRow | null): boolean {
  return Boolean(row?.mirrorUrl && row.mirrorTokenCiphertext && row.mirrorTokenIv);
}

/**
 * Someone other than this API's worker publishes every schedule: the cloud API itself (cloud mode,
 * direct publishing) or, in local mode with mirroring on, the cloud API the Mac mirrors to.
 */
export function cloudPublishes(env: PublishModeEnv, row: PublishingSettingsRow | null): boolean {
  if (apiPublishes(env)) return true;
  return !isCloud(env) && mirrorEnabled(row);
}

export function publishingMode(
  row: PublishingSettingsRow | null,
  nowMs = Date.now(),
  env?: PublishModeEnv,
): PublishingMode {
  // The cloud API publishes itself: media goes out from its public signed URLs.
  if (env && apiPublishes(env)) return "cloud";
  if (env && !isCloud(env) && mirrorEnabled(row)) return "cloud";
  if (row?.cloudUrl && row.cloudTokenCiphertext) return "cloud";
  // A worker configured with STUDIO_CLOUD_PUBLISHER_URL (old way) reports its syncs.
  if (row?.lastSyncAt && nowMs - row.lastSyncAt.getTime() < RECENT_SYNC_MS) return "cloud";
  return "local";
}

export function toPublishingStatus(
  row: PublishingSettingsRow | null,
  env: VaultEnv & PublishModeEnv,
): PublishingStatus {
  const iso = (d: Date | null | undefined) => (d ? d.toISOString() : null);
  const direct = apiPublishes(env);
  return {
    mode: publishingMode(row, Date.now(), env),
    ...(direct ? { apiPublishes: true } : {}),
    cloud: {
      configured: Boolean(row?.cloudUrl && row.cloudTokenCiphertext),
      url: row?.cloudUrl ?? null,
      lastSyncAt: iso(row?.lastSyncAt),
      lastSyncOk: row?.lastSyncOk ?? null,
      lastSyncError: row?.lastSyncError ?? null,
      syncRequestedAt: iso(row?.syncRequestedAt),
    },
    vaultReady: vaultReady(env),
    maxLatenessMinutes: maxLatenessMinutes(row),
    ...(isCloud(env)
      ? {}
      : {
          mirror: {
            enabled: mirrorEnabled(row),
            url: row?.mirrorUrl ?? null,
            lastAt: iso(row?.mirrorLastAt),
            lastOk: row?.mirrorLastOk ?? null,
            lastError: row?.mirrorLastError ?? null,
          },
        }),
  };
}

/**
 * The cloud publisher URL and token for the worker; null when no cloud publisher is set.
 *
 * A configured but unreadable token (vault key changed, corrupt row) or a URL that is not
 * allowed any more throws (409): silently answering "no cloud publisher" would make the Mac
 * publish locally what the cloud publisher also holds.
 */
export async function cloudCredentials(
  row: PublishingSettingsRow | null,
  env: VaultEnv,
): Promise<{ url: string; token: string } | null> {
  if (!row?.cloudUrl || !row.cloudTokenCiphertext || !row.cloudTokenIv) return null;
  if (!isAllowedCloudPublisherUrl(row.cloudUrl)) {
    throw new ApiProblem(
      "conflict",
      "Bulut yayıncı adresi https:// değil; Ayarlar → Yayın'da adresi https:// ile yeniden kaydedin.",
    );
  }
  let token: string;
  try {
    token = await decryptSetting(env, CLOUD_TOKEN_SETTING, {
      ciphertext: row.cloudTokenCiphertext,
      iv: row.cloudTokenIv,
      keyVersion: row.cloudTokenKeyVersion,
    });
  } catch {
    throw new ApiProblem(
      "conflict",
      "Bulut yayıncı anahtarı çözülemedi (kasa anahtarı değişmiş olabilir); Ayarlar → Yayın'da bulut yayıncıyı yeniden kaydedin.",
    );
  }
  return { url: row.cloudUrl, token };
}

/** Most cancelled orders one write cancels at the cloud publisher (the worker does the rest). */
const CANCEL_BATCH = 20;
const CANCEL_TIMEOUT_MS = 10_000;

/**
 * Cloud mode: cancel at the cloud publisher, right away, the orders of schedules cancelled here
 * (`status = cancelled`, `delivery = cloud`) — what the worker's sync does (apps/worker
 * `cancelCloudOrders`), without waiting for a worker. Otherwise a post cancelled from the phone
 * while the Mac is off (cancel, trash, approval revoked) would still be published by the order
 * the cloud publisher holds ("iptal yayından önce gelir").
 *
 * Called after a write that asked for a sync (lib/changes.ts `nudgeOnSyncRequest`), so only when
 * something was cancelled: no request while idle. A cancelled order (2xx, also when it already
 * was) or one never created there (404) is recorded as the worker records it (`delivery = local`,
 * `cloud_synced_at = null`), so the worker's list skips it. One that had started publishing (409)
 * and anything that failed stay for the worker, which records what really happened. Never throws.
 */
export async function cancelCloudOrdersNow(
  env: VaultEnv,
  db: Db,
  doFetch: typeof fetch = globalThis.fetch.bind(globalThis),
): Promise<number> {
  try {
    const cloud = await cloudCredentials(await loadPublishingSettings(db), env);
    if (!cloud) return 0;
    const rows = await db
      .select({ id: schedules.id })
      .from(schedules)
      .where(
        and(
          eq(schedules.status, "cancelled"),
          eq(schedules.delivery, "cloud"),
          // The API's own schedules never had an order there.
          isNull(schedules.publisher),
        ),
      )
      .orderBy(asc(schedules.updatedAt))
      .limit(CANCEL_BATCH);
    let cancelled = 0;
    for (const row of rows) {
      const res = await doFetch(`${cloud.url}/v1/orders/${encodeURIComponent(row.id)}/cancel`, {
        method: "POST",
        headers: { authorization: `Bearer ${cloud.token}`, accept: "application/json" },
        signal: AbortSignal.timeout(CANCEL_TIMEOUT_MS),
      }).catch(() => null);
      if (!res || !(res.ok || res.status === 404)) continue;
      await db
        .update(schedules)
        .set({ delivery: "local", cloudSyncedAt: null, updatedAt: new Date() })
        .where(
          and(
            eq(schedules.id, row.id),
            eq(schedules.status, "cancelled"),
            eq(schedules.delivery, "cloud"),
          ),
        );
      cancelled++;
    }
    return cancelled;
  } catch (error) {
    console.warn("api: could not cancel at the cloud publisher (the worker will)", error);
    return 0;
  }
}
