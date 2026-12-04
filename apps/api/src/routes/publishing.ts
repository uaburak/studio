import { createRoute } from "@hono/zod-openapi";
import {
  ApiErrorBody,
  PublishingCloudPut,
  PublishingSettingsPatch,
  PublishingStatus,
  PublishLogFeed,
  PublishLogFeedQuery,
  WorkerPublishingConfig,
  WorkerPublishingSyncReport,
} from "@studio/contract";
import { and, asc, count, desc, eq, gt, inArray, isNotNull, isNull, type SQL } from "drizzle-orm";
import { z } from "zod";
import { createDb, type Db } from "../db/client.ts";
import { toPublishLog, toSchedule } from "../db/mappers.ts";
import { contents, publishLogs, schedules, socialAccounts } from "../db/schema.ts";
import { pushScope } from "../lib/admin-scope.ts";
import { auditActor, auditStatement } from "../lib/audit.ts";
import { announceChange } from "../lib/changes.ts";
import { badRequest, conflict } from "../lib/errors.ts";

import {
  CLOUD_TOKEN_SETTING,
  cloudCredentials,
  cloudPublishes,
  loadPublishingSettings,
  maxLatenessMinutes,
  mirrorEnabled,
  type PublishingSettingsRow,
  publishingSettingsStatement,
  savePublishingSettings,
  toPublishingStatus,
} from "../lib/publishing.ts";
import { createRouter, errors, json, jsonBody } from "../lib/router.ts";
import { encryptSetting } from "../lib/token-vault.ts";
import { requireLocal, requireOwner } from "../middleware/access.ts";
import { requireWorkerToken } from "../middleware/worker-auth.ts";
import { kickPublisher } from "../publisher/kick.ts";
import { migrateLegacyTokens } from "./social-accounts.ts";

const tags = ["Publishing"];
const forbidden = json(ApiErrorBody, "Not called by the owner (`forbidden`).");
const security = [{ workerToken: [] }];
const unauthorized = { description: "Missing or wrong worker token (plain text)." };

/** Outbound calls to the cloud publisher give up after this long. */
const PROBE_TIMEOUT_MS = 15_000;

/** Check that a cloud publisher answers and accepts the token before saving it. */
async function probeCloudPublisher(url: string, token: string): Promise<string | null> {
  const base = url.replace(/\/+$/, "");
  try {
    const health = await fetch(`${base}/health`, {
      method: "GET",
      signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
    });
    if (!health.ok) return `Bulut yayıncı yanıt vermedi (${base}/health → HTTP ${health.status}).`;
    const list = await fetch(`${base}/v1/orders?limit=1`, {
      headers: { authorization: `Bearer ${token}`, accept: "application/json" },
      signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
    });
    if (list.status === 401)
      return "Bulut yayıncı anahtarı kabul etmedi (PUBLISHER_TOKEN ile aynı olmalı).";
    if (!list.ok) return `Bulut yayıncı siparişleri okunamadı (HTTP ${list.status}).`;
    return null;
  } catch {
    return `Bulut yayıncıya ulaşılamadı: ${base}. Adresi ve dağıtımı kontrol edin.`;
  }
}

/** Schedules the cloud publisher holds: pending/publishing there, or cancelled here but not there yet. */
async function cloudHeldSchedules(db: Db): Promise<number> {
  const [row] = await db
    .select({ n: count() })
    .from(schedules)
    .where(
      and(
        eq(schedules.delivery, "cloud"),
        inArray(schedules.status, ["pending", "publishing", "cancelled"]),
        // The API's own schedules (src/publisher) were never at the cloud publisher.
        isNull(schedules.publisher),
      ),
    );
  return row?.n ?? 0;
}

/**
 * Worker config: the cloud publisher (throws 409 when it is set but unreadable) and the limits.
 * When the API publishes itself (cloud mode, `STUDIO_DIRECT_PUBLISH=1`) the worker gets no cloud
 * publisher token at all and `apiPublishes: true`: it publishes, pushes and syncs nothing.
 */
async function workerConfig(row: PublishingSettingsRow | null, env: Env) {
  // Local mode with mirroring on (lib/mirror): the cloud API the Mac mirrors to publishes.
  const direct = cloudPublishes(env, row);
  return {
    cloud: direct ? null : await cloudCredentials(row, env),
    syncRequestedAt: row?.syncRequestedAt ? row.syncRequestedAt.toISOString() : null,
    maxLatenessMs: maxLatenessMinutes(row) * 60_000,
    ...(direct ? { apiPublishes: true } : {}),
  };
}

const router = createRouter();

/** The publishing settings changed: the worker reads its config again, the apps their status. */
const PUBLISHING_CHANGED = { clients: ["publishing"], workers: ["publishing"] } as const;

// Setting or forgetting the cloud publisher: only the Mac itself. The worker sends every social
// account token to that URL, so a paired (or stolen) device token must not be able to redirect it
// (G-02). Phones still read the state (GET /api/publishing/status).
router.on(["PUT", "DELETE"], "/api/publishing/cloud", requireLocal);
// Maximum lateness: the owner (the Mac or a paired phone, iOS Ayarlar → Yayın); never the worker.
router.use("/api/publishing/settings", requireOwner);
router.use("/api/worker/publishing/*", requireWorkerToken);

export const publishingRoutes = router
  .openapi(
    createRoute({
      method: "get",
      path: "/api/publishing/status",
      tags,
      summary: "Publishing path: cloud publisher or this Mac, last cloud sync, vault state",
      responses: { 200: json(PublishingStatus, "Status.") },
    }),
    async (c) => {
      const db = createDb(c.env.DB);
      await migrateLegacyTokens(db, c.env);
      return c.json(toPublishingStatus(await loadPublishingSettings(db), c.env), 200);
    },
  )
  .openapi(
    createRoute({
      method: "put",
      path: "/api/publishing/cloud",
      tags,
      summary: "Set the cloud publisher URL and bearer token (Mac only)",
      description:
        "Probes `{url}/health` and `{url}/v1/orders` with the token first; the token is sealed " +
        "with the token vault and only handed to the worker. Only the Mac itself (paired " +
        "devices get 403): the worker sends every social account token to this URL. Changing " +
        "the token at the same URL is always allowed. Moving to a different URL is refused " +
        "(409) while the current cloud publisher holds schedules (the same rule as DELETE): " +
        "their orders would stay there (and publish) while cancels went to the new one. With " +
        "`force=true` it is moved anyway and pending cloud schedules are pushed again to the " +
        "new publisher (their `cloudSyncedAt` is cleared); orders already publishing or " +
        "cancelled here stay at the old one.",
      request: {
        body: jsonBody(PublishingCloudPut),
        query: z.object({ force: z.enum(["true", "false"]).optional() }),
      },
      responses: {
        200: json(PublishingStatus, "Saved."),
        400: errors[400],
        403: forbidden,
        409: errors[409],
      },
    }),
    async (c) => {
      const input = c.req.valid("json");
      const force = c.req.valid("query").force === "true";
      const url = input.url.replace(/\/+$/, "");
      const db = createDb(c.env.DB);
      const saved = await loadPublishingSettings(db);
      // Mirroring on: the cloud API publishes; a separate cloud publisher would publish twice.
      if (mirrorEnabled(saved)) {
        throw conflict(
          "Aynalama açıkken ayrı bulut yayıncı kaydedilemez; yayını aynalanan bulut yapar.",
        );
      }
      const previousUrl = saved?.cloudUrl?.replace(/\/+$/, "") ?? null;
      const moved = previousUrl !== null && previousUrl !== url;
      if (moved && !force) {
        const held = await cloudHeldSchedules(db);
        if (held > 0) {
          throw conflict(
            `Kayıtlı bulut yayıncıda ${held} zamanlama var (bekleyen, yayınlanan ya da iptali henüz iletilmemiş). ` +
              "Adres değişirse bunlar eski yayıncıda kalır ve yine paylaşılır, iptaller yeni adrese gider. " +
              "Önce Takvim'den iptal edip eşitlenmesini bekleyin ya da yine de değiştirmek için zorlayın; " +
              "zorlarsanız bekleyen zamanlamalar yeni yayıncıya yeniden gönderilir (eski yayıncıdaki siparişleri orada iptal etmeniz gerekir).",
          );
        }
      }
      const problem = await probeCloudPublisher(url, input.token);
      if (problem) throw badRequest(problem, [{ path: "url", message: problem }]);
      const sealed = await encryptSetting(c.env, CLOUD_TOKEN_SETTING, input.token);
      const actor = await auditActor(db, c.get("principal"));
      await db.batch([
        publishingSettingsStatement(db, {
          cloudUrl: url,
          cloudTokenCiphertext: sealed.ciphertext,
          cloudTokenIv: sealed.iv,
          cloudTokenKeyVersion: sealed.keyVersion,
          syncRequestedAt: new Date(),
          lastSyncError: null,
        }),
        // The new publisher has none of them: the worker pushes pending ones there again.
        ...(moved
          ? [
              db
                .update(schedules)
                .set({ cloudSyncedAt: null, updatedAt: new Date() })
                .where(
                  and(
                    eq(schedules.delivery, "cloud"),
                    eq(schedules.status, "pending"),
                    isNull(schedules.publisher),
                  ),
                ),
            ]
          : []),
        // The URL only: the token never reaches the audit log.
        auditStatement(db, actor, {
          action: "publishing.cloud_set",
          entityType: "publishing",
          entityId: null,
          detail: { url, previousUrl, forced: moved && force },
        }),
      ]);
      await announceChange(c.env, PUBLISHING_CHANGED);
      return c.json(toPublishingStatus(await loadPublishingSettings(db), c.env), 200);
    },
  )
  .openapi(
    createRoute({
      method: "delete",
      path: "/api/publishing/cloud",
      tags,
      summary: "Forget the cloud publisher; this Mac publishes again (Mac only)",
      description:
        "Refused (409) while schedules handed to the cloud publisher are pending or publishing " +
        "there, or cancelled here but not yet cancelled there: without the cloud publisher the " +
        "Mac could neither cancel nor follow them. With `force=true` it is cleared anyway; those " +
        "orders stay at the cloud publisher and still publish (the Mac never publishes them). " +
        "Only the Mac itself (paired devices get 403).",
      request: {
        query: z.object({ force: z.enum(["true", "false"]).optional() }),
      },
      responses: {
        200: json(PublishingStatus, "Cleared."),
        403: forbidden,
        409: errors[409],
      },
    }),
    async (c) => {
      const db = createDb(c.env.DB);
      const force = c.req.valid("query").force === "true";
      if (!force) {
        const held = await cloudHeldSchedules(db);
        if (held > 0) {
          throw conflict(
            `Bulut yayıncıda ${held} zamanlama var (bekleyen ya da iptali henüz iletilmemiş). ` +
              "Önce Takvim'den iptal edip eşitlenmesini bekleyin; yoksa bunlar bulutta kalır ve yine paylaşılır.",
          );
        }
      }
      const previousUrl = (await loadPublishingSettings(db))?.cloudUrl ?? null;
      const actor = await auditActor(db, c.get("principal"));
      await db.batch([
        publishingSettingsStatement(db, {
          cloudUrl: null,
          cloudTokenCiphertext: null,
          cloudTokenIv: null,
          cloudTokenKeyVersion: null,
          lastSyncAt: null,
          lastSyncOk: null,
          lastSyncError: null,
        }),
        auditStatement(db, actor, {
          action: "publishing.cloud_clear",
          entityType: "publishing",
          entityId: null,
          detail: { previousUrl, forced: force },
        }),
      ]);
      await announceChange(c.env, PUBLISHING_CHANGED);
      return c.json(toPublishingStatus(await loadPublishingSettings(db), c.env), 200);
    },
  )
  .openapi(
    createRoute({
      method: "patch",
      path: "/api/publishing/settings",
      tags,
      summary: "Change publishing settings: maximum lateness (owner)",
      description:
        "`maxLatenessMinutes` (default 120): a schedule whose time passed more than this long " +
        "ago (the Mac was asleep, the cloud publisher was down) is not published; it fails as " +
        "missed and the owner reschedules it.",
      request: { body: jsonBody(PublishingSettingsPatch) },
      responses: {
        200: json(PublishingStatus, "Saved."),
        400: errors[400],
        403: forbidden,
      },
    }),
    async (c) => {
      const input = c.req.valid("json");
      const db = createDb(c.env.DB);
      if (input.maxLatenessMinutes !== undefined) {
        await savePublishingSettings(db, { maxLatenessMinutes: input.maxLatenessMinutes });
        await announceChange(c.env, PUBLISHING_CHANGED);
      }
      return c.json(toPublishingStatus(await loadPublishingSettings(db), c.env), 200);
    },
  )
  .openapi(
    createRoute({
      method: "post",
      path: "/api/publishing/sync",
      tags,
      summary: "Ask the worker to push and pull cloud orders now (app focus)",
      description:
        "When the cloud API publishes itself it also wakes its publisher: schedules of the " +
        "earlier paths are taken over without waiting for another change (after the switch).",
      responses: { 200: json(PublishingStatus, "Requested.") },
    }),
    async (c) => {
      const db = createDb(c.env.DB);
      await savePublishingSettings(db, { syncRequestedAt: new Date() });
      // The worker runs a round now (it no longer reads the config every few seconds).
      await announceChange(c.env, { workers: ["publishing"] });
      await kickPublisher(c.env);
      return c.json(toPublishingStatus(await loadPublishingSettings(db), c.env), 200);
    },
  )
  .openapi(
    createRoute({
      method: "get",
      path: "/api/publish-logs",
      tags,
      summary: "Publish attempts with their schedule, title and account",
      description:
        "Without `finishedAfter`: newest first (log screen). With it: only finished attempts " +
        "(succeeded/failed) finished after that time, oldest first (notifications).",
      request: { query: PublishLogFeedQuery },
      responses: { 200: json(PublishLogFeed, "Log entries."), 400: errors[400] },
    }),
    async (c) => {
      const q = c.req.valid("query");
      const db = createDb(c.env.DB);
      const where: SQL[] = [];
      if (q.brandId) where.push(eq(schedules.brandId, q.brandId));
      // An Admin: its brands' publish attempts only, in the SQL (lib/admin-scope.ts).
      pushScope(c, where, schedules.brandId);
      if (q.finishedAfter) {
        where.push(isNotNull(publishLogs.finishedAt));
        where.push(gt(publishLogs.finishedAt, new Date(q.finishedAfter)));
        where.push(inArray(publishLogs.status, ["succeeded", "failed"]));
      }
      const rows = await db
        .select({
          log: publishLogs,
          schedule: schedules,
          title: contents.title,
          handle: socialAccounts.handle,
        })
        .from(publishLogs)
        .innerJoin(schedules, eq(publishLogs.scheduleId, schedules.id))
        .innerJoin(contents, eq(schedules.contentId, contents.id))
        .innerJoin(socialAccounts, eq(schedules.socialAccountId, socialAccounts.id))
        .where(and(...where))
        .orderBy(
          ...(q.finishedAfter
            ? [asc(publishLogs.finishedAt), asc(publishLogs.id)]
            : [desc(publishLogs.startedAt), desc(publishLogs.id)]),
        )
        .limit(q.limit);
      return c.json(
        {
          items: rows.map((r) => ({
            log: toPublishLog(r.log),
            schedule: toSchedule(r.schedule),
            contentTitle: r.title,
            accountHandle: r.handle,
          })),
        },
        200,
      );
    },
  )
  .openapi(
    createRoute({
      method: "get",
      path: "/api/worker/publishing/config",
      tags,
      security,
      summary: "Cloud publisher URL + token (or null), the last sync request, the maximum lateness",
      description:
        "409 when a cloud publisher is set but its token cannot be read: the worker must not " +
        "fall back to publishing locally what the cloud publisher holds.",
      responses: {
        200: json(WorkerPublishingConfig, "Config."),
        401: unauthorized,
        409: errors[409],
      },
    }),
    async (c) => {
      const row = await loadPublishingSettings(createDb(c.env.DB));
      return c.json(await workerConfig(row, c.env), 200);
    },
  )
  .openapi(
    createRoute({
      method: "post",
      path: "/api/worker/publishing/report",
      tags,
      security,
      summary: "Record the result of a cloud sync round",
      request: { body: jsonBody(WorkerPublishingSyncReport) },
      responses: {
        200: json(WorkerPublishingConfig, "Config after the report."),
        400: errors[400],
        401: unauthorized,
      },
    }),
    async (c) => {
      const input = c.req.valid("json");
      const db = createDb(c.env.DB);
      await savePublishingSettings(db, {
        lastSyncAt: new Date(),
        lastSyncOk: input.ok,
        lastSyncError: input.ok ? null : (input.error ?? "Bilinmeyen hata"),
      });
      const row = await loadPublishingSettings(db);
      // The report must land even when the token is unreadable (that is what it reports).
      const config = await workerConfig(row, c.env).catch(() => ({
        cloud: null,
        syncRequestedAt: row?.syncRequestedAt ? row.syncRequestedAt.toISOString() : null,
        maxLatenessMs: maxLatenessMinutes(row) * 60_000,
      }));
      return c.json(config, 200);
    },
  );
