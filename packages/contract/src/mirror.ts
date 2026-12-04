import { z } from "zod";
import { EntityId, Timestamp } from "./common.ts";

/*
 * Mac → bulut aynalaması (docs/raporlar/2026-12-04/MAC-ONCELIKLI-PLAN.md, Aşama 4–5).
 *
 * Mac yerel kipe geçince (Aşama 6) bütün veri Mac'te kalır; bulut yalnızca müşterinin göreceğini,
 * yayınlanacak zamanlamaları ve müşteri sohbetini tutar. Bulut tarafında (STUDIO_MODE=cloud):
 *
 *   POST /api/mirror/batch            Mac'in satırları: idempotent upsert / replace / delete
 *   POST /api/mirror/media/check      hangi medya anahtarları bulutta yok (hash ya da boyutla)
 *   PUT  /api/mirror/media/{key}      bir medya dosyası R2'ye (zaten varsa atlanır)
 *   GET  /api/mirror/media/{key}      müşterinin yüklediği bir dosya (Mac indirir)
 *   GET  /api/mirror/changes?since=   imleçli değişiklik akışı (müşteri kararları, notlar, yayın
 *                                     sonuçları, buluttan tarih değişikliği / iptal, yüklemeler,
 *                                     müşteri sohbetleri, Mac'e üretim istekleri)
 *   GET  /api/mirror/stream           WebSocket: değişince `studio.changed` (`mirror`) dürtüsü
 *
 * Kimlik: `smt_…` aynalama anahtarı (sahip üretir; yalnızca SHA-256'sı saklanır). Bu anahtar
 * /api/mirror/* dışında hiçbir uca erişemez; /api/mirror/* de bu anahtardan başkasını kabul etmez.
 *
 * Mac tarafında (yerel kip) worker'ın uçları: /api/worker/mirror/{config,outbox,outbox/ack,apply,
 * media}. Anahtar ve bulut adresi Mac'in kasasında (`publishing_settings`); yoksa döngü çalışmaz.
 */

export const MIRROR_TOKEN_PREFIX = "smt_";
export const MIRROR_TOKEN_RE = new RegExp(`^${MIRROR_TOKEN_PREFIX}[A-Za-z0-9_-]{43}$`);

export const MirrorTokenSecret = z
  .string()
  .regex(MIRROR_TOKEN_RE, "mirror token is smt_ + 43 base64url characters")
  .meta({ id: "MirrorTokenSecret" });

export const MirrorToken = z
  .object({
    id: EntityId,
    name: z.string(),
    createdBy: z.string().nullable(),
    createdAt: Timestamp,
    lastSeenAt: Timestamp.nullable(),
    revokedAt: Timestamp.nullable(),
  })
  .meta({ id: "MirrorToken", description: "A mirror credential (never the token itself)." });
export type MirrorToken = z.infer<typeof MirrorToken>;

export const MirrorTokenList = z
  .object({ items: z.array(MirrorToken) })
  .meta({ id: "MirrorTokenList" });
export type MirrorTokenList = z.infer<typeof MirrorTokenList>;

export const MirrorTokenCreate = z
  .object({ name: z.string().trim().min(1).max(80) })
  .meta({ id: "MirrorTokenCreate" });
export type MirrorTokenCreate = z.input<typeof MirrorTokenCreate>;

export const MirrorTokenIssued = z
  .object({ mirror: MirrorToken, token: MirrorTokenSecret })
  .meta({ id: "MirrorTokenIssued" });
export type MirrorTokenIssued = z.infer<typeof MirrorTokenIssued>;

// --- rows --------------------------------------------------------------------------------------

/** Tables the Mac writes to the cloud (whitelist; columns are whitelisted per table too). */
export const MIRROR_PUSH_TABLES = [
  "brands",
  "users",
  "user_brands",
  "social_accounts",
  "social_account_tokens",
  "publish_locations",
  "assets",
  "contents",
  "content_versions",
  "content_version_slides",
  "client_shares",
  "client_feedback",
  "schedules",
  "post_insights",
  "mac_requests",
  /** Invites of customer and Admin accounts made on the Mac (hash only): accepted in the cloud. */
  "user_invites",
  /**
   * The customer-visible part of a brand kit (`brand_id`, `logos` and `palette` as JSON text):
   * written into the cloud's `brands/{id}/kit.json`, the logo files travel as assets.
   */
  "brand_kits",
] as const;
export const MirrorPushTable = z.enum(MIRROR_PUSH_TABLES);
export type MirrorPushTable = z.infer<typeof MirrorPushTable>;

/** Tables of the cloud's change feed. */
export const MIRROR_PULL_TABLES = [
  /** The asset row of a customer's upload (its file: GET /api/mirror/media/{key}). */
  "assets",
  "client_feedback",
  "client_shares",
  "schedules",
  "publish_logs",
  "client_uploads",
  "conversations",
  "messages",
  "mac_requests",
  /** An account the cloud's publisher marked (`needs_reauth`): its status only. */
  "social_accounts",
  /** Its token's health (`invalid`) only; the sealed token never comes back. */
  "social_account_tokens",
] as const;
export const MirrorPullTable = z.enum(MIRROR_PULL_TABLES);
export type MirrorPullTable = z.infer<typeof MirrorPullTable>;

/**
 * One row as the database stores it: snake_case column names, integers (ms timestamps, booleans
 * 0/1), text (JSON columns as their text) or null. Encrypted columns travel byte for byte.
 */
export const MirrorRow = z.record(
  z.string().min(1).max(64),
  z.union([z.string().max(2_000_000), z.number(), z.null()]),
);
export type MirrorRow = z.infer<typeof MirrorRow>;

export const MirrorUpsert = z.object({
  op: z.literal("upsert"),
  table: MirrorPushTable,
  row: MirrorRow,
});

/** The whole set of child rows of a parent (slides of a version, brands of a user, locations). */
export const MirrorReplace = z.object({
  op: z.literal("replace"),
  table: z.enum(["content_version_slides", "user_brands", "publish_locations"]),
  parentId: EntityId,
  rows: z.array(MirrorRow).max(200),
});

export const MirrorDelete = z.object({
  op: z.literal("delete"),
  table: z.enum(["contents", "client_shares", "schedules", "users"]),
  id: EntityId,
});

export const MirrorItem = z.discriminatedUnion("op", [MirrorUpsert, MirrorReplace, MirrorDelete]);
export type MirrorItem = z.infer<typeof MirrorItem>;

export const MirrorBatch = z
  .object({ items: z.array(MirrorItem).max(250) })
  .meta({ id: "MirrorBatch" });
export type MirrorBatch = z.infer<typeof MirrorBatch>;

export const MirrorBatchResult = z
  .object({
    /** Items written (or found unchanged). */
    applied: z.number().int().min(0),
    /** Items the conflict rules kept as the cloud has them (e.g. a cancel from the cloud). */
    kept: z.number().int().min(0),
    /** Items that could not be written (index in `items`, Turkish reason). */
    rejected: z.array(z.object({ index: z.number().int().min(0), error: z.string() })),
  })
  .meta({ id: "MirrorBatchResult" });
export type MirrorBatchResult = z.infer<typeof MirrorBatchResult>;

export const MirrorMediaRef = z.object({
  key: z.string().min(1).max(512),
  sha256: z.string().regex(/^[0-9a-f]{64}$/),
  bytes: z.number().int().min(0),
});
export type MirrorMediaRef = z.infer<typeof MirrorMediaRef>;

export const MirrorMediaCheck = z
  .object({ items: z.array(MirrorMediaRef).max(500) })
  .meta({ id: "MirrorMediaCheck" });
export type MirrorMediaCheck = z.infer<typeof MirrorMediaCheck>;

export const MirrorMediaMissing = z
  .object({ missing: z.array(z.string()) })
  .meta({ id: "MirrorMediaMissing" });
export type MirrorMediaMissing = z.infer<typeof MirrorMediaMissing>;

export const MirrorMediaStored = z
  .object({ key: z.string(), stored: z.boolean(), skipped: z.boolean() })
  .meta({ id: "MirrorMediaStored" });
export type MirrorMediaStored = z.infer<typeof MirrorMediaStored>;

export const MirrorChange = z.object({ table: MirrorPullTable, row: MirrorRow });
export type MirrorChange = z.infer<typeof MirrorChange>;

export const MirrorChangesQuery = z.object({
  /** The cursor of the last page (absent: from the beginning). */
  since: z.string().max(64).optional(),
  limit: z.coerce.number().int().min(1).max(500).optional(),
});

export const MirrorChanges = z
  .object({
    items: z.array(MirrorChange),
    /** Pass as `since` next time (also when `items` is empty). */
    cursor: z.string(),
    /** More changes wait: ask again at once. */
    more: z.boolean(),
  })
  .meta({ id: "MirrorChanges" });
export type MirrorChanges = z.infer<typeof MirrorChanges>;

// --- the Mac's settings and its worker's endpoints ----------------------------------------------

/** Body of `PUT /api/publishing/mirror` (the Mac itself, local mode). */
export const MirrorSettingsPut = z
  .object({
    /** The cloud API's origin (https; http only for a loopback test instance). */
    url: z.string().trim().min(1).max(300),
    token: MirrorTokenSecret,
  })
  .meta({ id: "MirrorSettingsPut" });
export type MirrorSettingsPut = z.input<typeof MirrorSettingsPut>;

export const MirrorStatus = z
  .object({
    enabled: z.boolean(),
    url: z.string().nullable(),
    lastAt: Timestamp.nullable(),
    lastOk: z.boolean().nullable(),
    lastError: z.string().nullable(),
  })
  .meta({ id: "MirrorStatus" });
export type MirrorStatus = z.infer<typeof MirrorStatus>;

/** `GET /api/worker/mirror/config`: off (no key) or the cloud and its key. */
export const WorkerMirrorConfig = z
  .object({
    enabled: z.boolean(),
    url: z.string().nullable(),
    token: z.string().nullable(),
    /** Where the cloud's change feed was read up to (pass as `since`). */
    pullCursor: z.string().nullable(),
  })
  .meta({ id: "WorkerMirrorConfig" });
export type WorkerMirrorConfig = z.infer<typeof WorkerMirrorConfig>;

const MirrorMark = z.object({ table: z.string().max(40), id: z.string().max(128) });

export const WorkerMirrorOutbox = z
  .object({
    /** In write order, at most `MIRROR_PAGE_ITEMS` (one cloud batch). */
    items: z.array(MirrorItem),
    /** Media files the items name (assets): uploaded before the batch. */
    media: z.array(MirrorMediaRef.extend({ assetId: EntityId })),
    /** Hand back with `outbox/ack` once the cloud took the items. */
    cursor: z.string().max(400),
    /** Root rows pushed (for later deletions), handed back with the ack. */
    marks: z.array(MirrorMark),
    /** Rows gone on the Mac whose deletion is among `items`, handed back with the ack. */
    deleted: z.array(MirrorMark),
    /** Fingerprint of the small tables sent whole (brands, accounts, customers); hand it back. */
    smallHash: z.number().int().min(0).nullable(),
    more: z.boolean(),
  })
  .meta({ id: "WorkerMirrorOutbox" });
export type WorkerMirrorOutbox = z.infer<typeof WorkerMirrorOutbox>;

/** Most items in one outbox page (and so in one cloud batch). */
export const MIRROR_PAGE_ITEMS = 200;

export const WorkerMirrorAck = z
  .object({
    /** The page's cursor; absent: only report the round's result. */
    cursor: z.string().max(400).optional(),
    marks: z.array(MirrorMark).max(2000).optional(),
    deleted: z.array(MirrorMark).max(2000).optional(),
    smallHash: z.number().int().min(0).nullable().optional(),
    ok: z.boolean().optional(),
    error: z.string().max(2000).nullable().optional(),
  })
  .meta({ id: "WorkerMirrorAck" });
export type WorkerMirrorAck = z.input<typeof WorkerMirrorAck>;

export const WorkerMirrorApply = z
  .object({
    items: z.array(MirrorChange).max(1000),
    /** The cloud cursor after these items (saved with them). */
    cursor: z.string().max(64),
  })
  .meta({ id: "WorkerMirrorApply" });
export type WorkerMirrorApply = z.infer<typeof WorkerMirrorApply>;

export const WorkerMirrorApplied = z
  .object({
    applied: z.number().int().min(0),
    skipped: z.number().int().min(0),
    /** Local jobs queued for the cloud's production requests. */
    jobs: z.array(z.string()),
  })
  .meta({ id: "WorkerMirrorApplied" });
export type WorkerMirrorApplied = z.infer<typeof WorkerMirrorApplied>;

/** The cloud change feed's nudge on the mirror stream (a `studio.changed` frame). */
export const MIRROR_CHANGE_TOPIC = "mirror";

/** `mac_requests.kind`: what the Mac makes for a request. */
export const MAC_REQUEST_KINDS = ["content.generate"] as const;
export const MAC_REQUEST_STATUSES = ["queued", "accepted", "done", "failed", "cancelled"] as const;
export type MacRequestStatus = (typeof MAC_REQUEST_STATUSES)[number];

/**
 * `POST /api/worker/runs/{runId}/mac-requests` (cloud chat, Aşama 8): a production request of the
 * run's conversation for the Mac. The brand comes from the run: a customer conversation's own
 * brand (any `brandId` is ignored), an Admin's conversation brand, the owner's `brandId` or the
 * conversation's brand. Nothing is made in the cloud.
 */
export const MacRequestCreate = z
  .object({
    brandId: EntityId.optional(),
    title: z.string().trim().max(200).optional(),
    brief: z.string().trim().min(1).max(20_000),
    type: z.enum(["post", "carousel", "story", "reel"]).optional(),
    targetPlatforms: z
      .array(z.enum(["instagram", "facebook", "linkedin"]))
      .max(3)
      .optional(),
    instructions: z.string().trim().max(4_000).optional(),
  })
  .meta({ id: "MacRequestCreate" });
export type MacRequestCreate = z.input<typeof MacRequestCreate>;

/**
 * `queued`: written to `mac_requests` (the Mac takes it from the change feed). Not queued
 * (`mirror_off`, owner and Admin conversations only): no Mac mirrors to this cloud yet, nothing
 * was written; the chat queues a `content.generate` job for a Mac connected as a worker instead.
 * Never both, so a request is never made twice.
 */
export const MacRequestQueued = z
  .object({
    queued: z.boolean(),
    requestId: EntityId.nullable(),
    brandId: EntityId,
    reason: z.enum(["mirror_off"]).nullable(),
  })
  .meta({ id: "MacRequestQueued" });
export type MacRequestQueued = z.infer<typeof MacRequestQueued>;
