import { createRoute } from "@hono/zod-openapi";
import {
  ApiErrorBody,
  isAllowedCloudPublisherUrl,
  MirrorSettingsPut,
  PublishingStatus,
  WorkerMirrorAck,
  WorkerMirrorApplied,
  WorkerMirrorApply,
  WorkerMirrorConfig,
  WorkerMirrorOutbox,
} from "@studio/contract";
import type { MiddlewareHandler } from "hono";
import { z } from "zod";
import { createDb } from "../db/client.ts";
import { auditActor, auditStatement } from "../lib/audit.ts";
import { announceChange } from "../lib/changes.ts";
import { badRequest, conflict, errorBody } from "../lib/errors.ts";
import { applyMirrorChanges } from "../lib/mirror/local-apply.ts";
import { buildOutbox } from "../lib/mirror/outbox.ts";
import {
  MIRROR_TOKEN_SETTING,
  mirrorCredentials,
  SMALL_HASH_MARK,
} from "../lib/mirror/settings.ts";
import { isCloud } from "../lib/mode.ts";
import {
  loadPublishingSettings,
  mirrorEnabled,
  publishingSettingsStatement,
  toPublishingStatus,
} from "../lib/publishing.ts";
import { type AppEnv, createRouter, errors, json, jsonBody } from "../lib/router.ts";
import { encryptSetting } from "../lib/token-vault.ts";
import { requireLocal } from "../middleware/access.ts";
import { requireWorkerToken } from "../middleware/worker-auth.ts";

/*
 * The Mac's side of mirroring (local mode, Aşama 5; contract mirror.ts):
 *
 * - PUT / DELETE /api/publishing/mirror (the Mac itself): the cloud API's address and the mirror
 *   token, sealed in the vault. Saved = on: the cloud publishes every schedule, this Mac publishes
 *   nothing (lib/publishing.ts `cloudPublishes`). Refused while a separate cloud publisher is set
 *   (it would publish too) or a local publish is under way.
 * - /api/worker/mirror/* (the worker token): its config, the outbox and its acknowledgement, the
 *   cloud's changes to apply, a customer's file to store.
 *
 * None of it exists in cloud mode (404).
 */

const tags = ["Mirror"];
const forbidden = json(ApiErrorBody, "Not the Mac itself (`forbidden`).");
const PUBLISHING_CHANGED = { clients: ["publishing"], workers: ["publishing"] } as const;

export const workerMirrorRoutes = createRouter();

const localOnly: MiddlewareHandler<AppEnv> = async (c, next) => {
  if (isCloud(c.env)) {
    return c.json(errorBody("not_found", "Aynalama ayarı yalnızca Mac'te (yerel kipte) var."), 404);
  }
  await next();
};
workerMirrorRoutes.use("/api/publishing/mirror", localOnly);
workerMirrorRoutes.use("/api/publishing/mirror", requireLocal);
workerMirrorRoutes.use("/api/worker/mirror/*", localOnly);
workerMirrorRoutes.use("/api/worker/mirror/*", requireWorkerToken);

/** Does the cloud take this token? null: yes; a Turkish reason when it plainly refused it. */
async function probeMirror(
  url: string,
  token: string,
): Promise<{ refused: string | null; reachable: boolean }> {
  try {
    const res = await fetch(`${url}/api/mirror/changes?limit=1`, {
      headers: { authorization: `Bearer ${token}`, accept: "application/json" },
      signal: AbortSignal.timeout(8_000),
    });
    await res.body?.cancel();
    if (res.status === 401 || res.status === 403) {
      return { refused: "Bulut bu aynalama anahtarını kabul etmedi.", reachable: true };
    }
    if (res.status === 404) {
      return {
        refused: "Bu adreste aynalama uçları yok (bulut kipinde Studio API değil).",
        reachable: true,
      };
    }
    return { refused: null, reachable: res.ok };
  } catch {
    return { refused: null, reachable: false };
  }
}

workerMirrorRoutes.openapi(
  createRoute({
    method: "put",
    path: "/api/publishing/mirror",
    tags,
    summary: "Turn mirroring to the cloud API on (the Mac itself, local mode)",
    description:
      "Saves the cloud API's address and the mirror token (sealed). From then on the cloud " +
      "publishes every schedule and this Mac publishes none. Refused (409) while a separate " +
      "cloud publisher is set or a local publish is under way. A token the cloud refuses is " +
      "400; an unreachable cloud is saved anyway (the loop retries) with the reason in `lastError`.",
    request: { body: jsonBody(MirrorSettingsPut) },
    responses: {
      200: json(PublishingStatus, "Saved."),
      400: errors[400],
      403: forbidden,
      409: errors[409],
    },
  }),
  async (c) => {
    const input = c.req.valid("json");
    const url = input.url.replace(/\/+$/, "");
    if (!isAllowedCloudPublisherUrl(url)) {
      throw badRequest("Adres https:// olmalı (yalnızca bu Mac için http).", [
        { path: "url", message: "https" },
      ]);
    }
    const db = createDb(c.env.DB);
    const row = await loadPublishingSettings(db);
    if (row?.cloudUrl) {
      throw conflict(
        "Ayrı bir bulut yayıncı kayıtlı; aynı post iki kez yayınlanmasın diye önce onu kaldırın (Ayarlar → Yayın).",
      );
    }
    const busy = await c.env.DB.prepare(
      "SELECT count(*) AS n FROM schedules WHERE status = 'publishing'",
    ).first<{ n: number }>();
    if ((busy?.n ?? 0) > 0) {
      throw conflict("Bu Mac'te süren bir yayın var; bitmesini bekleyip yeniden deneyin.");
    }
    const probe = await probeMirror(url, input.token);
    if (probe.refused) throw badRequest(probe.refused, [{ path: "token", message: probe.refused }]);
    const sealed = await encryptSetting(c.env, MIRROR_TOKEN_SETTING, input.token);
    const sameCloud = row?.mirrorUrl === url;
    const actor = await auditActor(db, c.get("principal"));
    // Another cloud holds none of what was pushed: forget the marks (and the fingerprint).
    if (!sameCloud) await c.env.DB.prepare("DELETE FROM mirror_marks").run();
    await db.batch([
      publishingSettingsStatement(db, {
        mirrorUrl: url,
        mirrorTokenCiphertext: sealed.ciphertext,
        mirrorTokenIv: sealed.iv,
        mirrorTokenKeyVersion: sealed.keyVersion,
        // Another cloud: everything goes again, its feed is read from the start.
        ...(sameCloud ? {} : { mirrorPushCursor: null, mirrorPullCursor: null }),
        mirrorLastAt: new Date(),
        mirrorLastOk: probe.reachable ? true : null,
        mirrorLastError: probe.reachable
          ? null
          : "Bulut API'sine şu an ulaşılamadı; aynalama yeniden deneyecek.",
      }),
      auditStatement(db, actor, {
        action: "publishing.cloud_set",
        entityType: "publishing",
        entityId: null,
        detail: { url, mirror: true },
      }),
    ]);
    await announceChange(c.env, PUBLISHING_CHANGED);
    return c.json(toPublishingStatus(await loadPublishingSettings(db), c.env), 200);
  },
);

workerMirrorRoutes.openapi(
  createRoute({
    method: "delete",
    path: "/api/publishing/mirror",
    tags,
    summary: "Turn mirroring off (the Mac itself, local mode)",
    description:
      "Refused (409) while schedules this Mac mirrored are pending or publishing: the cloud holds " +
      "them and would publish them while the Mac did too. With `force=true` it is turned off " +
      "anyway; those schedules stay the cloud's (marked `delivery = cloud`, never published here).",
    request: { query: z.object({ force: z.enum(["true", "false"]).optional() }) },
    responses: { 200: json(PublishingStatus, "Off."), 403: forbidden, 409: errors[409] },
  }),
  async (c) => {
    const force = c.req.valid("query").force === "true";
    const db = createDb(c.env.DB);
    const held = await c.env.DB.prepare(
      "SELECT count(*) AS n FROM schedules s JOIN mirror_marks m ON m.table_name = 'schedules' AND m.row_id = s.id " +
        "WHERE s.status IN ('pending', 'publishing')",
    ).first<{ n: number }>();
    if ((held?.n ?? 0) > 0 && !force) {
      throw conflict(
        `Bulutta ${held?.n} bekleyen zamanlama var; aynalama kapanırsa bunlar bulutta kalır ve yayınlanır. ` +
          "Önce iptal edin ya da yine de kapatmak için zorlayın (bulut yayınlamaya devam eder).",
      );
    }
    const actor = await auditActor(db, c.get("principal"));
    const now = Date.now();
    // The cloud keeps publishing these: never here (the local due list skips `delivery = cloud`).
    await c.env.DB.prepare(
      "UPDATE schedules SET delivery = 'cloud', updated_at = ? WHERE status IN ('pending', 'publishing') " +
        "AND id IN (SELECT row_id FROM mirror_marks WHERE table_name = 'schedules')",
    )
      .bind(now)
      .run();
    await db.batch([
      publishingSettingsStatement(db, {
        mirrorUrl: null,
        mirrorTokenCiphertext: null,
        mirrorTokenIv: null,
        mirrorTokenKeyVersion: null,
        mirrorLastAt: null,
        mirrorLastOk: null,
        mirrorLastError: null,
      }),
      auditStatement(db, actor, {
        action: "publishing.cloud_clear",
        entityType: "publishing",
        entityId: null,
        detail: { mirror: true, forced: force && (held?.n ?? 0) > 0 },
      }),
    ]);
    await announceChange(c.env, PUBLISHING_CHANGED);
    return c.json(toPublishingStatus(await loadPublishingSettings(db), c.env), 200);
  },
);

// --- the worker's mirror loop ----------------------------------------------------------------------

workerMirrorRoutes.openapi(
  createRoute({
    method: "get",
    path: "/api/worker/mirror/config",
    tags,
    summary: "Mirroring on (the cloud and its token) or off",
    responses: { 200: json(WorkerMirrorConfig, "Config."), 409: errors[409] },
  }),
  async (c) => {
    const row = await loadPublishingSettings(createDb(c.env.DB));
    const creds = await mirrorCredentials(row, c.env);
    return c.json(
      {
        enabled: creds !== null,
        url: creds?.url ?? null,
        token: creds?.token ?? null,
        pullCursor: creds ? (row?.mirrorPullCursor ?? null) : null,
      },
      200,
    );
  },
);

async function smallHashOf(db: D1Database): Promise<number | null> {
  const row = await db
    .prepare("SELECT stamp FROM mirror_marks WHERE table_name = ? AND row_id = ?")
    .bind(SMALL_HASH_MARK.table, SMALL_HASH_MARK.id)
    .first<{ stamp: number }>();
  return row?.stamp ?? null;
}

workerMirrorRoutes.openapi(
  createRoute({
    method: "get",
    path: "/api/worker/mirror/outbox",
    tags,
    summary: "The next page to push to the cloud (nothing is saved until the ack)",
    request: { query: z.object({ limit: z.coerce.number().int().min(10).max(200).optional() }) },
    responses: { 200: json(WorkerMirrorOutbox, "A page."), 409: errors[409] },
  }),
  async (c) => {
    const row = await loadPublishingSettings(createDb(c.env.DB));
    if (!mirrorEnabled(row)) throw conflict("Aynalama kapalı.");
    const limit = c.req.valid("query").limit;
    const page = await buildOutbox(c.env.DB, {
      cursor: row?.mirrorPushCursor ?? null,
      smallHash: await smallHashOf(c.env.DB),
      now: Date.now(),
      media: c.env.MEDIA,
      ...(limit ? { maxItems: limit } : {}),
    });
    return c.json(WorkerMirrorOutbox.parse(page), 200);
  },
);

workerMirrorRoutes.openapi(
  createRoute({
    method: "post",
    path: "/api/worker/mirror/outbox/ack",
    tags,
    summary: "The cloud took a page (cursor, marks, fingerprint saved) or a round's result",
    request: { body: jsonBody(WorkerMirrorAck) },
    responses: { 204: { description: "Saved." }, 409: errors[409] },
  }),
  async (c) => {
    const input = c.req.valid("json");
    const db = createDb(c.env.DB);
    if (!mirrorEnabled(await loadPublishingSettings(db))) throw conflict("Aynalama kapalı.");
    const now = Date.now();
    const raw = c.env.DB;
    const statements: D1PreparedStatement[] = [];
    for (const mark of input.marks ?? []) {
      statements.push(
        raw
          .prepare(
            "INSERT INTO mirror_marks (table_name, row_id, stamp) VALUES (?, ?, ?) " +
              "ON CONFLICT (table_name, row_id) DO UPDATE SET stamp = excluded.stamp",
          )
          .bind(mark.table, mark.id, now),
      );
    }
    for (const gone of input.deleted ?? []) {
      statements.push(
        raw
          .prepare("DELETE FROM mirror_marks WHERE table_name = ? AND row_id = ?")
          .bind(gone.table, gone.id),
      );
    }
    if (input.smallHash !== undefined && input.smallHash !== null) {
      statements.push(
        raw
          .prepare(
            "INSERT INTO mirror_marks (table_name, row_id, stamp) VALUES (?, ?, ?) " +
              "ON CONFLICT (table_name, row_id) DO UPDATE SET stamp = excluded.stamp",
          )
          .bind(SMALL_HASH_MARK.table, SMALL_HASH_MARK.id, input.smallHash),
      );
    }
    const report =
      input.ok === undefined
        ? {}
        : {
            mirrorLastAt: new Date(now),
            mirrorLastOk: input.ok,
            mirrorLastError: input.ok ? null : (input.error ?? "Aynalama başarısız oldu."),
          };
    for (let i = 0; i < statements.length; i += 50) {
      await raw.batch(statements.slice(i, i + 50));
    }
    if (input.cursor !== undefined || Object.keys(report).length > 0) {
      await publishingSettingsStatement(db, {
        ...(input.cursor !== undefined ? { mirrorPushCursor: input.cursor } : {}),
        ...report,
      });
    }
    return c.body(null, 204);
  },
);

workerMirrorRoutes.openapi(
  createRoute({
    method: "post",
    path: "/api/worker/mirror/apply",
    tags,
    summary: "Write the cloud's changes here and save the feed's cursor",
    request: { body: jsonBody(WorkerMirrorApply) },
    responses: { 200: json(WorkerMirrorApplied, "Applied."), 409: errors[409] },
  }),
  async (c) => {
    const input = c.req.valid("json");
    const db = createDb(c.env.DB);
    if (!mirrorEnabled(await loadPublishingSettings(db))) throw conflict("Aynalama kapalı.");
    const result = await applyMirrorChanges(c.env, input.items);
    await publishingSettingsStatement(db, { mirrorPullCursor: input.cursor });
    // The Mac's own apps refresh what changed (no worker nudge: nothing to push back).
    const clients = new Set<"schedules" | "client-shares" | "conversations" | "publishing">();
    if (result.tables.has("social_accounts") || result.tables.has("social_account_tokens")) {
      clients.add("publishing");
    }
    if (result.tables.has("schedules") || result.tables.has("publish_logs"))
      clients.add("schedules");
    if (result.tables.has("client_shares") || result.tables.has("client_feedback")) {
      clients.add("client-shares");
    }
    if (result.tables.has("conversations") || result.tables.has("messages")) {
      clients.add("conversations");
    }
    if (clients.size > 0) await announceChange(c.env, { clients: [...clients] });
    const { tables: _t, ...body } = result;
    return c.json(WorkerMirrorApplied.parse(body), 200);
  },
);

/** A customer's file from the cloud, stored under its key in this Mac's media bucket. */
workerMirrorRoutes.put("/api/worker/mirror/media/:key", async (c) => {
  const key = c.req.param("key");
  if (!/^brands\/[A-Za-z0-9_-]{1,128}\/[A-Za-z0-9._/-]+$/.test(key) || key.includes("..")) {
    return c.json(errorBody("validation_error", "geçersiz medya anahtarı"), 400);
  }
  const body = c.req.raw.body;
  if (!body) return c.json(errorBody("validation_error", "boş dosya"), 400);
  const existing = await c.env.MEDIA.head(key);
  if (existing) {
    await body.cancel();
    return c.json({ key, stored: false, skipped: true }, 200);
  }
  await c.env.MEDIA.put(key, body, {
    httpMetadata: { contentType: c.req.header("content-type") ?? "application/octet-stream" },
  });
  return c.json({ key, stored: true, skipped: false }, 200);
});
