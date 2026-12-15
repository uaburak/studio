import { type SQL, sql } from "drizzle-orm";
import {
  type AnySQLiteColumn,
  check,
  index,
  integer,
  primaryKey,
  real,
  sqliteTable,
  text,
  uniqueIndex,
} from "drizzle-orm/sqlite-core";

/*
 * Studio data model (task F1-1). Conventions:
 * - ids are text UUIDv7 (time-ordered, see src/lib/ids.ts),
 * - timestamps are integer milliseconds since epoch, UTC,
 * - JSON columns are text,
 * - enum columns carry CHECK constraints with the values below, which must
 *   stay in sync with the zod enums in @studio/contract (a test asserts it).
 */

export const ENUMS = {
  brandStatus: ["active", "archived"],
  platform: ["instagram", "facebook", "linkedin"],
  socialAccountStatus: ["pending", "connected", "needs_reauth", "disabled"],
  brandProfileStatus: ["draft", "approved"],
  assetKind: ["image", "video", "audio", "document", "font", "logo", "other"],
  assetSource: ["upload", "generated", "ingested"],
  tokenHealth: ["valid", "expiring_soon", "invalid", "missing_scopes", "unchecked"],
  contentType: ["post", "carousel", "story", "reel"],
  contentStatus: [
    "draft",
    "in_review",
    "approved",
    "scheduled",
    "publishing",
    "published",
    "failed",
  ],
  versionOrigin: ["generated", "manual_edit", "ai_edit"],
  jobStatus: ["queued", "running", "succeeded", "failed", "cancelled"],
  scheduleStatus: ["pending", "publishing", "published", "failed", "cancelled"],
  scheduleDelivery: ["local", "cloud"],
  /**
   * Who publishes a schedule when it is not the worker (0080): the cloud API itself. Internal; no
   * CHECK constraint (adding one would rebuild `schedules`), the API writes only these values.
   */
  schedulePublisher: ["api"],
  publishLogStatus: ["started", "succeeded", "failed"],
  // --- chat (A2) ---
  conversationStatus: ["active", "archived"],
  /** Who a conversation is for (0038): the owner's own chat, or a customer's (client surface). */
  conversationAudience: ["owner", "client"],
  /** Who wrote a user message of a customer conversation (0038); null: the owner (own chats). */
  messageAuthorKind: ["client", "agency"],
  messageRole: ["user", "assistant", "system"],
  messageStatus: ["streaming", "complete", "failed", "cancelled"],
  agentRunStatus: ["queued", "running", "completed", "failed", "cancelled"],
  agentEffort: ["low", "medium", "high", "xhigh"],
  planStatus: ["draft", "proposed", "accepted", "rejected", "superseded"],
  planItemStatus: ["planned", "accepted", "skipped"],
  imageSlot: ["none", "user_upload", "ai_generate"],
  // --- devices (L1) ---
  devicePlatform: ["ios", "ipados", "macos", "other"],
  // --- account directory (Google sign-in, 0160; cloud mode only) ---
  computerPlatform: ["macos", "windows", "linux"],
  directorySessionKind: ["computer", "phone"],
  // --- brand skills ---
  brandSkillOrigin: ["manual", "ai_draft", "restore"],
  // --- generation checks (roadmap 13) ---
  checkTrigger: ["generate", "render", "manual", "fix"],
  checkStrictness: ["relaxed", "standard", "strict"],
  // --- editor documents (the post editor's canvas, 0016) ---
  editorDocumentKind: ["wecra"],
  // --- brand templates and repurposing (N9, N10; 0020) ---
  templateKind: ["html", "canvas"],
  contentSourceKind: ["story", "reel"],
  // --- media tagging (N12, 0022) ---
  assetAnalysisStatus: ["complete", "partial", "failed"],
  // --- statistics and comment inbox (N15, N16; 0023) ---
  postInsightStatus: ["pending", "ok", "partial", "deleted", "error"],
  commentActionKind: ["reply", "hide", "unhide", "delete"],
  commentActionStatus: ["pending", "sending", "done", "failed"],
  knownLocationSource: ["page", "manual", "used"],
  // --- post production (docs/URETIM-RESIM.md Faz 0; 0024) ---
  generationEngine: ["wecra", "html", "svg", "code"],
  approvalKind: ["product_image", "variant", "product_photo_upgrade"],
  approvalStatus: ["pending", "approved", "rejected", "superseded"],
  // --- Mac host settings bridge (iOS Ayarlar; 0027) ---
  hostSettingsChangeStatus: ["pending", "applied", "failed"],
  // --- design continuity (docs/DENETIM-2026-11-25.md Faz 3; 0028) ---
  seriesConsistency: ["strict", "loose"],
  // --- accounts (paket 1.1; 0031) ---
  userRole: ["owner", "member", "client"],
  sessionPlatform: ["ios", "ipados", "macos", "web", "android", "other"],
  // --- audit log (paket 1.3; 0032) ---
  auditActorKind: ["local", "device", "user", "worker"],
  // --- the customer surface (Aşama 5; 0037) ---
  clientShareMode: ["approval", "info"],
  clientShareState: ["pending", "approved", "changes_requested"],
  clientFeedbackAuthor: ["client", "agency"],
  clientFeedbackKind: ["comment", "changes_requested", "approved"],
  // --- verbal approvals (0040) ---
  clientDecisionSource: ["client", "agency"],
  // --- the music library (Reels music beds; 0070) ---
  musicTempo: ["slow", "medium", "fast"],
  musicTrackOrigin: ["upload", "generated"],
  musicAnalysisStatus: ["pending", "done", "failed"],
  // --- cloud connect flows (0042) ---
  oauthPlatform: ["meta", "linkedin"],
  oauthFlowStatus: ["pending", "exchanging", "ready", "connected", "failed", "cancelled"],
  // --- Mac → cloud mirroring (Aşama 4–5; 0130) ---
  /** Which side last moved or cancelled a schedule (`schedules.rev_source`; no CHECK, added column). */
  scheduleRevSource: ["mac", "cloud"],
  macRequestKind: ["content.generate"],
  macRequestStatus: ["queued", "accepted", "done", "failed", "cancelled"],
  macRequestAuthor: ["client", "member", "owner"],
} as const;

/**
 * The tenant every brand and account belongs to until there is more than one (migration 0031
 * inserts it). Equal to `DEFAULT_TENANT_ID` in @studio/contract (a test asserts it); written out
 * here because drizzle-kit loads this file on its own.
 */
export const DEFAULT_TENANT_ID = "00000000-0000-7000-8000-000000000001";

/** `col in ('a', 'b')` for CHECK constraints (values are constants above, never input). */
function oneOf(column: AnySQLiteColumn, values: readonly string[]): SQL {
  return sql`${column} in (${sql.raw(values.map((v) => `'${v}'`).join(", "))})`;
}

const createdAt = () => integer("created_at", { mode: "timestamp_ms" }).notNull();
const updatedAt = () => integer("updated_at", { mode: "timestamp_ms" }).notNull();

/** Trivial bootstrap table from the skeleton (migration 0000). */
export const appMeta = sqliteTable("app_meta", {
  key: text("key").primaryKey(),
  value: text("value").notNull(),
  updatedAt: integer("updated_at", { mode: "timestamp_ms" }).notNull(),
});

// --- brands -------------------------------------------------------------------

export const brands = sqliteTable(
  "brands",
  {
    id: text("id").primaryKey(),
    name: text("name").notNull(),
    slug: text("slug").notNull(),
    defaultLanguage: text("default_language").notNull(),
    status: text("status", { enum: ENUMS.brandStatus }).notNull().default("active"),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
    /**
     * Engine the agent uses without asking (0024; null = ask). `ENUMS.generationEngine`; no
     * CHECK (an added column), the API validates it.
     */
    defaultEngine: text("default_engine", { enum: ENUMS.generationEngine }),
    /** Style preset for generated pictures (0024; "" = none). */
    imageStylePreset: text("image_style_preset").notNull().default(""),
    /**
     * Series consistency of new posts (0028; `ENUMS.seriesConsistency`, "strict" by default). No
     * CHECK (an added column), the API validates it.
     */
    seriesConsistency: text("series_consistency", { enum: ENUMS.seriesConsistency })
      .notNull()
      .default("strict"),
    /**
     * Owning tenant (0031; existing brands get the default one). No foreign key: SQLite cannot
     * add a column with REFERENCES and a non-null default, and rebuilding `brands` (which many
     * tables reference) is not worth it; the API only ever writes known tenant ids.
     */
    tenantId: text("tenant_id").notNull().default(DEFAULT_TENANT_ID),
    /**
     * Monthly AI spend cap of the brand in USD (0039; null = none). Set by the owner only; once
     * the month's spend reached it the brand's new paid jobs are refused (contract ai.ts BRAND CAP).
     */
    aiMonthlyCapUsd: real("ai_monthly_cap_usd"),
  },
  (t) => [
    uniqueIndex("brands_slug_unique").on(t.slug),
    index("brands_status_idx").on(t.status, t.id),
    index("brands_tenant_idx").on(t.tenantId, t.id),
    index("brands_updated_idx").on(t.updatedAt),
    check("brands_status_check", oneOf(t.status, ENUMS.brandStatus)),
  ],
);

// --- social_accounts ------------------------------------------------------------
// No credentials here. The token vault (Faz 3) gets its own table keyed by
// social_accounts.id so secrets never sit next to ordinary metadata.

export const socialAccounts = sqliteTable(
  "social_accounts",
  {
    id: text("id").primaryKey(),
    brandId: text("brand_id")
      .notNull()
      .references(() => brands.id),
    platform: text("platform", { enum: ENUMS.platform }).notNull(),
    handle: text("handle").notNull(),
    externalId: text("external_id"),
    status: text("status", { enum: ENUMS.socialAccountStatus }).notNull().default("pending"),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    index("social_accounts_brand_idx").on(t.brandId, t.id),
    // One Studio record per platform-side account (NULL external ids are distinct).
    uniqueIndex("social_accounts_external_unique").on(t.platform, t.externalId),
    check("social_accounts_platform_check", oneOf(t.platform, ENUMS.platform)),
    check("social_accounts_status_check", oneOf(t.status, ENUMS.socialAccountStatus)),
  ],
);

// --- social_account_tokens (Faz 3 token vault) ----------------------------------

export const socialAccountTokens = sqliteTable(
  "social_account_tokens",
  {
    socialAccountId: text("social_account_id")
      .primaryKey()
      .references(() => socialAccounts.id, { onDelete: "cascade" }),
    ciphertext: text("ciphertext").notNull(),
    iv: text("iv").notNull(),
    scopes: text("scopes", { mode: "json" }).$type<string[]>().notNull().default([]),
    expiresAt: integer("expires_at", { mode: "timestamp_ms" }),
    health: text("health", { enum: ENUMS.tokenHealth }).notNull().default("valid"),
    checkedAt: integer("checked_at", { mode: "timestamp_ms" }),
    /** 1 = legacy (pre-P3 derived secret), 2 = per-install vault key. See lib/token-vault.ts. */
    keyVersion: integer("key_version").notNull().default(1),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [check("social_account_tokens_health_check", oneOf(t.health, ENUMS.tokenHealth))],
);

// --- brand_profiles -------------------------------------------------------------

export const brandProfiles = sqliteTable(
  "brand_profiles",
  {
    id: text("id").primaryKey(),
    brandId: text("brand_id")
      .notNull()
      .references(() => brands.id),
    version: integer("version").notNull(),
    status: text("status", { enum: ENUMS.brandProfileStatus }).notNull().default("draft"),
    isCurrent: integer("is_current", { mode: "boolean" }).notNull().default(false),
    tokens: text("tokens", { mode: "json" }).$type<Record<string, unknown>>().notNull(),
    designRules: text("design_rules").notNull().default(""),
    voice: text("voice").notNull().default(""),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
    approvedAt: integer("approved_at", { mode: "timestamp_ms" }),
  },
  (t) => [
    uniqueIndex("brand_profiles_brand_version_unique").on(t.brandId, t.version),
    // At most one current profile per brand.
    uniqueIndex("brand_profiles_current_unique").on(t.brandId).where(sql`${t.isCurrent} = 1`),
    check("brand_profiles_status_check", oneOf(t.status, ENUMS.brandProfileStatus)),
    check(
      "brand_profiles_current_is_approved",
      sql`${t.isCurrent} = 0 or ${t.status} = 'approved'`,
    ),
    check("brand_profiles_version_positive", sql`${t.version} >= 1`),
  ],
);

// --- brand_products ---------------------------------------------------------------
// The brand's products ("Ürünler"): name, short description, category, tags,
// notes and photos (image assets of the same brand, first = cover). Hard-deleted.

export const brandProducts = sqliteTable(
  "brand_products",
  {
    id: text("id").primaryKey(),
    brandId: text("brand_id")
      .notNull()
      .references(() => brands.id),
    name: text("name").notNull(),
    description: text("description").notNull().default(""),
    category: text("category").notNull().default(""),
    tags: text("tags", { mode: "json" }).$type<string[]>().notNull().default([]),
    notes: text("notes").notNull().default(""),
    imageAssetIds: text("image_asset_ids", { mode: "json" })
      .$type<string[]>()
      .notNull()
      .default([]),
    // The product picture line (0041): what was read from the cover once, or typed.
    labelText: text("label_text").notNull().default(""),
    /** `owner` | `vision`; null while there is no label text. */
    labelSource: text("label_source", { enum: ["owner", "vision"] }),
    labelReadAt: integer("label_read_at", { mode: "timestamp_ms" }),
    labelColors: text("label_colors", { mode: "json" }).$type<string[]>().notNull().default([]),
    packaging: text("packaging", {
      enum: ["jerrycan", "bottle", "bag", "box", "pouch", "bucket", "can", "other", "unknown"],
    })
      .notNull()
      .default("unknown"),
    photoKind: text("photo_kind", {
      enum: ["cutout", "white_studio", "environment", "ai", "unknown"],
    })
      .notNull()
      .default("unknown"),
    netQuantity: text("net_quantity").notNull().default(""),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    index("brand_products_brand_idx").on(t.brandId, t.id),
    index("brand_products_brand_updated_idx").on(t.brandId, t.updatedAt),
  ],
);

// --- brand skills (Marka Kiti → Skill'ler) ---------------------------------------
// Markdown instructions the agent follows for one brand. `brand_skills` holds the current
// text (copied from its newest version); every text change appends a `brand_skill_versions`
// row. Names are unique per brand. Deleting a skill deletes its versions.

export const brandSkills = sqliteTable(
  "brand_skills",
  {
    id: text("id").primaryKey(),
    brandId: text("brand_id")
      .notNull()
      .references(() => brands.id),
    name: text("name").notNull(),
    description: text("description").notNull().default(""),
    body: text("body").notNull(),
    enabled: integer("enabled", { mode: "boolean" }).notNull().default(true),
    version: integer("version").notNull().default(1),
    origin: text("origin", { enum: ENUMS.brandSkillOrigin }).notNull().default("manual"),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    uniqueIndex("brand_skills_brand_name_idx").on(t.brandId, t.name),
    index("brand_skills_brand_idx").on(t.brandId, t.id),
    check("brand_skills_origin_check", oneOf(t.origin, ENUMS.brandSkillOrigin)),
  ],
);

export const brandSkillVersions = sqliteTable(
  "brand_skill_versions",
  {
    id: text("id").primaryKey(),
    skillId: text("skill_id")
      .notNull()
      .references(() => brandSkills.id, { onDelete: "cascade" }),
    brandId: text("brand_id")
      .notNull()
      .references(() => brands.id),
    version: integer("version").notNull(),
    name: text("name").notNull(),
    description: text("description").notNull().default(""),
    body: text("body").notNull(),
    origin: text("origin", { enum: ENUMS.brandSkillOrigin }).notNull().default("manual"),
    note: text("note").notNull().default(""),
    jobId: text("job_id"),
    createdAt: createdAt(),
  },
  (t) => [
    uniqueIndex("brand_skill_versions_skill_version_idx").on(t.skillId, t.version),
    check("brand_skill_versions_origin_check", oneOf(t.origin, ENUMS.brandSkillOrigin)),
  ],
);

// --- assets ---------------------------------------------------------------------

export const assets = sqliteTable(
  "assets",
  {
    id: text("id").primaryKey(),
    brandId: text("brand_id")
      .notNull()
      .references(() => brands.id),
    kind: text("kind", { enum: ENUMS.assetKind }).notNull(),
    source: text("source", { enum: ENUMS.assetSource }).notNull(),
    objectKey: text("object_key").notNull(),
    mimeType: text("mime_type").notNull(),
    bytes: integer("bytes").notNull(),
    sha256: text("sha256").notNull(),
    width: integer("width"),
    height: integer("height"),
    durationMs: integer("duration_ms"),
    originalFilename: text("original_filename"),
    createdAt: createdAt(),
    /** In the trash since (0019); purged TRASH_RETENTION_DAYS later. Null = not deleted. */
    deletedAt: integer("deleted_at", { mode: "timestamp_ms" }),
    /**
     * Last change of the row (0036): created, trashed or restored. Delta sync (`updatedSince`)
     * reads it; set on every insert and update by drizzle itself, so no write can forget it.
     */
    updatedAt: integer("updated_at", { mode: "timestamp_ms" })
      .notNull()
      .$defaultFn(() => new Date())
      .$onUpdateFn(() => new Date()),
  },
  (t) => [
    uniqueIndex("assets_object_key_unique").on(t.objectKey),
    index("assets_brand_updated_idx").on(t.brandId, t.updatedAt),
    index("assets_brand_idx").on(t.brandId, t.id),
    index("assets_brand_kind_idx").on(t.brandId, t.kind, t.id),
    index("assets_sha256_idx").on(t.sha256),
    index("assets_deleted_idx").on(t.deletedAt),
    check("assets_kind_check", oneOf(t.kind, ENUMS.assetKind)),
    check("assets_source_check", oneOf(t.source, ENUMS.assetSource)),
    check("assets_bytes_check", sql`${t.bytes} >= 0`),
  ],
);

// --- asset analyses (N12, 0022) ------------------------------------------------------
// What Apple's Vision read in a picture on the Mac (the worker's `studio-vision` helper): Turkish
// tags, OCR text, main colours, shape, cutout / logo-like flags, a feature print for "Benzerleri"
// and an optional AI caption. One row per picture; it goes with the asset (cascade on purge).

export const assetAnalyses = sqliteTable(
  "asset_analyses",
  {
    assetId: text("asset_id")
      .primaryKey()
      .references(() => assets.id, { onDelete: "cascade" }),
    status: text("status", { enum: ENUMS.assetAnalysisStatus }).notNull(),
    /** ASSET_ANALYSIS_VERSION the worker used; older ones are redone by the backfill. */
    version: integer("version").notNull(),
    /** AssetTag[] */
    tags: text("tags", { mode: "json" })
      .$type<{ id: string; label: string; confidence: number }[]>()
      .notNull(),
    text: text("text").notNull().default(""),
    /** AssetColor[] */
    colors: text("colors", { mode: "json" })
      .$type<{ hex: string; share: number; name: string }[]>()
      .notNull(),
    /** AssetOrientation; the API validates it. */
    orientation: text("orientation"),
    aspectRatio: real("aspect_ratio"),
    isCutout: integer("is_cutout", { mode: "boolean" }).notNull().default(false),
    isLogoLike: integer("is_logo_like", { mode: "boolean" }).notNull().default(false),
    caption: text("caption"),
    /** Little-endian Float32 values, base64 (Vision feature print). */
    featurePrint: text("feature_print"),
    featureRevision: integer("feature_revision"),
    note: text("note"),
    helperVersion: text("helper_version"),
    analyzedAt: integer("analyzed_at", { mode: "timestamp_ms" }).notNull(),
  },
  (t) => [
    index("asset_analyses_status_idx").on(t.status, t.version),
    index("asset_analyses_analyzed_idx").on(t.analyzedAt),
    check("asset_analyses_status_check", oneOf(t.status, ENUMS.assetAnalysisStatus)),
  ],
);

// --- jobs -----------------------------------------------------------------------
// The single source of truth for jobs (F1-6). The API inserts rows as
// `queued`; the Hub Durable Object is the only writer after that (dispatch,
// lease, progress, result, cancel) and always uses conditional updates, so a
// restarted Hub can neither lose nor double-dispatch a job.
// Columns added in 0002 have no CHECK constraints on purpose: SQLite cannot
// add a CHECK without rebuilding the table; the API validates the ranges.

export const jobs = sqliteTable(
  "jobs",
  {
    id: text("id").primaryKey(),
    // No CHECK on type: new job types must not require a table rebuild.
    type: text("type").notNull(),
    status: text("status", { enum: ENUMS.jobStatus }).notNull().default("queued"),
    brandId: text("brand_id").references(() => brands.id),
    contentId: text("content_id").references((): AnySQLiteColumn => contents.id, {
      onDelete: "set null",
    }),
    payload: text("payload", { mode: "json" }).$type<Record<string, unknown>>().notNull(),
    output: text("output", { mode: "json" }).$type<Record<string, unknown>>(),
    error: text("error"),
    progress: real("progress"),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
    startedAt: integer("started_at", { mode: "timestamp_ms" }),
    finishedAt: integer("finished_at", { mode: "timestamp_ms" }),
    // --- queue / dispatch (0002) ---
    /** Higher runs first; FIFO (by id) within the same priority. */
    priority: integer("priority").notNull().default(0),
    /** Dispatches that the worker acknowledged or that ended abnormally. */
    attempts: integer("attempts").notNull().default(0),
    maxAttempts: integer("max_attempts").notNull().default(3),
    /** Worker that holds (or last held) the job. */
    workerId: text("worker_id"),
    /** While running: the Hub requeues the job when this passes without a heartbeat. */
    leaseExpiresAt: integer("lease_expires_at", { mode: "timestamp_ms" }),
    /** Current assignment was sent at / acknowledged at (null until acked). */
    dispatchedAt: integer("dispatched_at", { mode: "timestamp_ms" }),
    ackedAt: integer("acked_at", { mode: "timestamp_ms" }),
    cancelRequestedAt: integer("cancel_requested_at", { mode: "timestamp_ms" }),
    progressMessage: text("progress_message"),
    /**
     * What a worker needs to run the job besides its type (0035; worker-features.ts in
     * @studio/contract): computed from the payload when the job is created. Null: none.
     */
    requirements: text("requirements", { mode: "json" }).$type<string[]>(),
  },
  (t) => [
    index("jobs_status_idx").on(t.status, t.id),
    index("jobs_queue_idx").on(t.status, t.priority, t.id),
    index("jobs_lease_idx").on(t.status, t.leaseExpiresAt),
    index("jobs_brand_idx").on(t.brandId, t.id),
    index("jobs_content_idx").on(t.contentId, t.id),
    check("jobs_status_check", oneOf(t.status, ENUMS.jobStatus)),
    check(
      "jobs_progress_range",
      sql`${t.progress} is null or (${t.progress} >= 0 and ${t.progress} <= 1)`,
    ),
  ],
);

// --- contents -------------------------------------------------------------------

export const contents = sqliteTable(
  "contents",
  {
    id: text("id").primaryKey(),
    brandId: text("brand_id")
      .notNull()
      .references(() => brands.id),
    type: text("type", { enum: ENUMS.contentType }).notNull(),
    title: text("title").notNull(),
    brief: text("brief").notNull().default(""),
    status: text("status", { enum: ENUMS.contentStatus }).notNull().default("draft"),
    targetPlatforms: text("target_platforms", { mode: "json" })
      .$type<Array<(typeof ENUMS.platform)[number]>>()
      .notNull(),
    caption: text("caption").notNull().default(""),
    currentVersionId: text("current_version_id").references(
      (): AnySQLiteColumn => contentVersions.id,
      { onDelete: "set null" },
    ),
    // Approval is bound to a version AND its hash (PLAN.md §8).
    approvedVersionId: text("approved_version_id").references(
      (): AnySQLiteColumn => contentVersions.id,
      { onDelete: "set null" },
    ),
    approvedHash: text("approved_hash"),
    approvedAt: integer("approved_at", { mode: "timestamp_ms" }),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
    /** In the trash ("Silinenler") since (0019); purged TRASH_RETENTION_DAYS later. */
    deletedAt: integer("deleted_at", { mode: "timestamp_ms" }),
    /** The brand template the post was made from (N9, 0020). */
    templateId: text("template_id").references((): AnySQLiteColumn => contentTemplates.id, {
      onDelete: "set null",
    }),
    /** The post this one was converted from (N10, 0020), its version and what it became. */
    sourceContentId: text("source_content_id").references((): AnySQLiteColumn => contents.id, {
      onDelete: "set null",
    }),
    sourceVersion: integer("source_version"),
    /** `ENUMS.contentSourceKind`; no CHECK (an added column), the API validates it. */
    sourceKind: text("source_kind", { enum: ENUMS.contentSourceKind }),
    /**
     * Publish details (N13, 0023): first comment, alt texts, location, collaborators, people tags,
     * Reels cover (`PublishDetails` JSON). Not part of the approval.
     */
    publishDetails: text("publish_details", { mode: "json" }).$type<Record<string, unknown>>(),
    /**
     * Manual place in the profile grid (0180; null: never ordered, placed by its day / creation
     * time). `compareGridOrder` in the contract; written by /api/brands/{id}/grid/*.
     */
    gridPosition: integer("grid_position"),
  },
  (t) => [
    index("contents_brand_idx").on(t.brandId, t.id),
    index("contents_brand_updated_idx").on(t.brandId, t.updatedAt),
    index("contents_source_idx").on(t.sourceContentId),
    index("contents_template_idx").on(t.templateId),
    index("contents_brand_status_idx").on(t.brandId, t.status, t.id),
    index("contents_status_idx").on(t.status, t.id),
    index("contents_deleted_idx").on(t.deletedAt),
    check("contents_type_check", oneOf(t.type, ENUMS.contentType)),
    check("contents_status_check", oneOf(t.status, ENUMS.contentStatus)),
    check(
      "contents_approval_complete",
      sql`(${t.approvedVersionId} is null) = (${t.approvedHash} is null)`,
    ),
  ],
);

// --- content_versions + slides ----------------------------------------------------

/** Stored shape of `content_versions.design` (mirrors `VersionDesign` in @studio/contract). */
export type VersionDesignJson = {
  direction: string | null;
  archetype: string | null;
  keyMove?: string | null;
  category?: string | null;
  categorySource?: "plan" | "title" | "song" | "model" | "keyword" | null;
};

export const contentVersions = sqliteTable(
  "content_versions",
  {
    id: text("id").primaryKey(),
    contentId: text("content_id")
      .notNull()
      .references((): AnySQLiteColumn => contents.id, { onDelete: "cascade" }),
    version: integer("version").notNull(),
    origin: text("origin", { enum: ENUMS.versionOrigin }).notNull(),
    contentHash: text("content_hash").notNull(),
    slideCount: integer("slide_count").notNull(),
    note: text("note"),
    jobId: text("job_id").references(() => jobs.id, { onDelete: "set null" }),
    /** The design direction it was built from (0028; `VersionDesign` in @studio/contract). */
    design: text("design", { mode: "json" }).$type<VersionDesignJson>(),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    uniqueIndex("content_versions_content_version_unique").on(t.contentId, t.version),
    check("content_versions_origin_check", oneOf(t.origin, ENUMS.versionOrigin)),
    check("content_versions_version_positive", sql`${t.version} >= 1`),
  ],
);

/**
 * One row per slide (rather than a JSON array on the version) so a 20-slide
 * carousel never approaches D1's 2 MB row limit, and so rendered assets are
 * real foreign keys.
 */
/** Stored shape of `content_version_slides.layers` (mirrors `SlideLayout` in @studio/contract). */
export type SlideLayoutJson = Array<{
  id: string;
  type: string;
  role: string | null;
  parent: string | null;
  x: number;
  y: number;
  w: number;
  h: number;
  visible: boolean;
}>;

export const contentVersionSlides = sqliteTable(
  "content_version_slides",
  {
    versionId: text("version_id")
      .notNull()
      .references(() => contentVersions.id, { onDelete: "cascade" }),
    position: integer("position").notNull(),
    html: text("html").notNull(),
    width: integer("width").notNull(),
    height: integer("height").notNull(),
    renderedAssetId: text("rendered_asset_id").references(() => assets.id),
    /** Layer boxes measured in that render (`SlideLayout` JSON); null until measured. */
    layers: text("layers", { mode: "json" }).$type<SlideLayoutJson>(),
  },
  (t) => [
    primaryKey({ columns: [t.versionId, t.position] }),
    index("content_version_slides_asset_idx").on(t.renderedAssetId),
    check("content_version_slides_size_check", sql`${t.width} > 0 and ${t.height} > 0`),
  ],
);

/**
 * The editor's own document of a version (`EditorDocument` in @studio/contract): the post
 * editor's canvas (a Wecra document bundle, an asset of the brand). One per version at most;
 * goes with the version. Not part of the content hash (the slides are rendered from it).
 */
export const contentVersionDocuments = sqliteTable(
  "content_version_documents",
  {
    versionId: text("version_id")
      .primaryKey()
      .references(() => contentVersions.id, { onDelete: "cascade" }),
    kind: text("kind", { enum: ENUMS.editorDocumentKind }).notNull(),
    assetId: text("asset_id")
      .notNull()
      .references(() => assets.id),
    format: integer("format").notNull(),
    createdAt: createdAt(),
  },
  (t) => [
    index("content_version_documents_asset_idx").on(t.assetId),
    check("content_version_documents_kind_check", oneOf(t.kind, ENUMS.editorDocumentKind)),
    check("content_version_documents_format_check", sql`${t.format} >= 1`),
  ],
);

// --- brand templates (N9, 0020) ---------------------------------------------------
// An approved post saved as a layout of its brand: a copy of its slides (and, for a canvas
// version, its Wecra document) whose text layers and image slots are fillable fields
// (`TemplateField` JSON). The copy is the template's own: it outlives the post it came from.

/** Stored shape of `content_templates.fields` (mirrors `TemplateField` in @studio/contract). */
export type TemplateFieldJson = {
  key: string;
  label: string;
  kind: "text" | "image";
  role: string | null;
  slide: number;
  layer: string;
  nodeId: string | null;
  layerType: "text" | "slot" | "image";
  example: string;
  maxChars: number | null;
  minFontSize: number | null;
  multiline: boolean;
  ratio: string | null;
  metrics: {
    box: { x: number; y: number; w: number; h: number };
    fontSize: number | null;
    lineHeight: number | null;
    charWidth: number | null;
    lines: number;
    autoResize: "none" | "height" | "width-and-height" | null;
  } | null;
  autoFit: boolean;
  locked: boolean;
};

export const contentTemplates = sqliteTable(
  "content_templates",
  {
    id: text("id").primaryKey(),
    brandId: text("brand_id")
      .notNull()
      .references(() => brands.id),
    name: text("name").notNull(),
    description: text("description").notNull().default(""),
    kind: text("kind", { enum: ENUMS.templateKind }).notNull(),
    contentType: text("content_type", { enum: ENUMS.contentType }).notNull(),
    width: integer("width").notNull(),
    height: integer("height").notNull(),
    slideCount: integer("slide_count").notNull(),
    fields: text("fields", { mode: "json" }).$type<TemplateFieldJson[]>().notNull(),
    sourceContentId: text("source_content_id").references((): AnySQLiteColumn => contents.id, {
      onDelete: "set null",
    }),
    sourceVersion: integer("source_version").notNull(),
    sourceTitle: text("source_title").notNull().default(""),
    /** Canvas templates: the Wecra bundle (an asset of the brand) and its format. */
    documentAssetId: text("document_asset_id").references(() => assets.id),
    documentFormat: integer("document_format"),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    index("content_templates_brand_idx").on(t.brandId, t.id),
    index("content_templates_document_idx").on(t.documentAssetId),
    check("content_templates_kind_check", oneOf(t.kind, ENUMS.templateKind)),
    check("content_templates_type_check", oneOf(t.contentType, ENUMS.contentType)),
    check("content_templates_slides_check", sql`${t.slideCount} >= 1`),
  ],
);

/** The template's slides (one row each, like a version's). */
export const contentTemplateSlides = sqliteTable(
  "content_template_slides",
  {
    templateId: text("template_id")
      .notNull()
      .references(() => contentTemplates.id, { onDelete: "cascade" }),
    position: integer("position").notNull(),
    html: text("html").notNull(),
    width: integer("width").notNull(),
    height: integer("height").notNull(),
    renderedAssetId: text("rendered_asset_id").references(() => assets.id),
    layers: text("layers", { mode: "json" }).$type<SlideLayoutJson>(),
  },
  (t) => [
    primaryKey({ columns: [t.templateId, t.position] }),
    index("content_template_slides_asset_idx").on(t.renderedAssetId),
    check("content_template_slides_size_check", sql`${t.width} > 0 and ${t.height} > 0`),
  ],
);

// --- generation checks (roadmap 13) ---------------------------------------------
// One row per check run over one content version: the results are a JSON array (at most
// 200 small entries, far below D1's row limit). Summary and blocking count are stored for
// lists. Runs go with their content / version.

/** Stored shape of `content_check_runs.results` (mirrors `ContentCheckResult`). */
export type CheckResultJson = Array<{
  checkId: string;
  category: string;
  status: string;
  message: string;
  refs: Array<{ slide: number | null; layer: string | null }>;
  evidence: Record<string, unknown> | null;
  source: string;
  fixable: boolean;
}>;

export const contentCheckRuns = sqliteTable(
  "content_check_runs",
  {
    id: text("id").primaryKey(),
    contentId: text("content_id")
      .notNull()
      .references(() => contents.id, { onDelete: "cascade" }),
    brandId: text("brand_id")
      .notNull()
      .references(() => brands.id),
    version: integer("version").notNull(),
    versionId: text("version_id").references(() => contentVersions.id, { onDelete: "cascade" }),
    trigger: text("trigger", { enum: ENUMS.checkTrigger }).notNull(),
    jobId: text("job_id"),
    strictness: text("strictness", { enum: ENUMS.checkStrictness }).notNull().default("standard"),
    summary: text("summary", { mode: "json" })
      .$type<{ pass: number; warn: number; fail: number; fixed: number; skipped: number }>()
      .notNull(),
    blocking: integer("blocking").notNull().default(0),
    results: text("results", { mode: "json" }).$type<CheckResultJson>().notNull(),
    model: text("model"),
    fromVersion: integer("from_version"),
    fixedVersion: integer("fixed_version"),
    note: text("note").notNull().default(""),
    createdAt: createdAt(),
  },
  (t) => [
    index("content_check_runs_content_idx").on(t.contentId, t.version, t.id),
    check("content_check_runs_trigger_check", oneOf(t.trigger, ENUMS.checkTrigger)),
    check("content_check_runs_strictness_check", oneOf(t.strictness, ENUMS.checkStrictness)),
    check("content_check_runs_version_positive", sql`${t.version} >= 1`),
  ],
);

/** Per-brand check settings; a brand without a row uses the defaults. */
export const brandCheckSettings = sqliteTable(
  "brand_check_settings",
  {
    brandId: text("brand_id")
      .primaryKey()
      .references(() => brands.id),
    disabledChecks: text("disabled_checks", { mode: "json" })
      .$type<string[]>()
      .notNull()
      .default([]),
    bannedWords: text("banned_words", { mode: "json" }).$type<string[]>().notNull().default([]),
    strictness: text("strictness", { enum: ENUMS.checkStrictness }).notNull().default("standard"),
    autoFix: integer("auto_fix", { mode: "boolean" }).notNull().default(true),
    updatedAt: updatedAt(),
  },
  (t) => [
    check("brand_check_settings_strictness_check", oneOf(t.strictness, ENUMS.checkStrictness)),
  ],
);

// --- schedules + publish_logs (tables and reads only; engine is Faz 3) ------------

export const schedules = sqliteTable(
  "schedules",
  {
    id: text("id").primaryKey(),
    contentId: text("content_id")
      .notNull()
      .references(() => contents.id, { onDelete: "cascade" }),
    brandId: text("brand_id")
      .notNull()
      .references(() => brands.id),
    platform: text("platform", { enum: ENUMS.platform }).notNull(),
    socialAccountId: text("social_account_id")
      .notNull()
      .references(() => socialAccounts.id),
    versionId: text("version_id")
      .notNull()
      .references(() => contentVersions.id, { onDelete: "cascade" }),
    contentHash: text("content_hash").notNull(),
    scheduledAt: integer("scheduled_at", { mode: "timestamp_ms" }).notNull(),
    status: text("status", { enum: ENUMS.scheduleStatus }).notNull().default("pending"),
    permalink: text("permalink"),
    /** Who publishes it: `cloud` (order pushed) or `local` (Mac worker). Null until decided. */
    delivery: text("delivery", { enum: ENUMS.scheduleDelivery }),
    /** When the order and all its media reached the cloud publisher; null = not (or no longer) there. */
    cloudSyncedAt: integer("cloud_synced_at", { mode: "timestamp_ms" }),
    /** Last publishing-path error (Turkish). */
    lastError: text("last_error"),
    /**
     * Local publishing (Mac worker): the publisher state machine's state, saved before the
     * worker acts on it, so a crashed or retried publish resumes (and reconciles with the
     * platform) instead of posting again. No tokens inside. Null for cloud delivery.
     */
    publishState: text("publish_state", { mode: "json" }).$type<Record<string, unknown>>(),
    /** When the local worker claimed the schedule (or last saved its state): a stale claim is taken over. */
    claimedAt: integer("claimed_at", { mode: "timestamp_ms" }),
    /** Platform id of the published post (0023; the statistics and comments are read with it). */
    externalPostId: text("external_post_id"),
    publishedAt: integer("published_at", { mode: "timestamp_ms" }),
    /** Warnings of the publish (0023, JSON `[{ code, message }]`; the first comment failed …). */
    publishWarnings: text("publish_warnings", { mode: "json" }).$type<
      { code: string; message: string }[]
    >(),
    /** Bumped when the post's publish details change while pending (0023): re-push the order. */
    detailsRev: integer("details_rev").notNull().default(0),
    cancelledAt: integer("cancelled_at", { mode: "timestamp_ms" }),
    /*
     * Cloud mode, the API publishes itself (0080, src/publisher): `publisher = 'api'` marks a
     * schedule the cloud API holds and publishes (its `Publisher` Durable Object); no worker ever
     * sees it. Null: the earlier paths (the Mac worker, locally or through the cloud publisher).
     */
    publisher: text("publisher", { enum: ENUMS.schedulePublisher }),
    /** When the API's publisher looks at this schedule next (a publish step, a retry, a follow-up). */
    publishNextAt: integer("publish_next_at", { mode: "timestamp_ms" }),
    /** Driver-level restarts after a retryable failure the state machine gave up on. */
    publishResumes: integer("publish_resumes").notNull().default(0),
    /** The prepared media of an API publish (R2 keys, types, sizes); served by signed URLs. */
    publishMedia: text("publish_media", { mode: "json" }).$type<Record<string, unknown>[]>(),
    /** The API publisher run that may step this schedule now, and until when (lease). */
    publishLease: text("publish_lease"),
    publishLeaseUntil: integer("publish_lease_until", { mode: "timestamp_ms" }),
    /**
     * A schedule the API took over from the earlier paths: not published before the cloud
     * publisher confirmed it holds no live order for it (cancelled there, or never there), checked
     * at this time. Null: nothing to check.
     */
    cloudCheckAfter: integer("cloud_check_after", { mode: "timestamp_ms" }),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
    /*
     * Mac → cloud mirroring (0130, lib/mirror): the schedule's time revision. Every move (and
     * cancel, publish-now, retry) by a person raises it by one, on whichever side it happened;
     * when the Mac's and the cloud's copies disagree the higher (`rev`, `rev_at`) wins. A cancel is
     * final on both sides, and once the cloud started publishing its copy wins.
     */
    rev: integer("rev").notNull().default(0),
    revAt: integer("rev_at", { mode: "timestamp_ms" }),
    /** `ENUMS.scheduleRevSource`: which side made the last revision. */
    revSource: text("rev_source", { enum: ENUMS.scheduleRevSource }),
  },
  (t) => [
    // The scheduler's scan: due pending schedules in time order.
    index("schedules_status_time_idx").on(t.status, t.scheduledAt),
    // The API publisher's scan (0080): its schedules by status and next step.
    index("schedules_publisher_idx").on(t.publisher, t.status, t.publishNextAt),
    index("schedules_brand_time_idx").on(t.brandId, t.scheduledAt),
    index("schedules_brand_updated_idx").on(t.brandId, t.updatedAt),
    index("schedules_content_idx").on(t.contentId),
    index("schedules_account_idx").on(t.socialAccountId),
    index("schedules_published_idx").on(t.status, t.publishedAt),
    // The mirror change feed (0130): changed rows since a time.
    index("schedules_updated_idx").on(t.updatedAt),
    // One active schedule per content item and account.
    uniqueIndex("schedules_active_unique")
      .on(t.contentId, t.socialAccountId)
      .where(sql`${t.status} in ('pending', 'publishing')`),
    check("schedules_platform_check", oneOf(t.platform, ENUMS.platform)),
    check("schedules_status_check", oneOf(t.status, ENUMS.scheduleStatus)),
  ],
);

/**
 * Publishing path settings (single row, id `main`): the cloud publisher URL and its
 * bearer token (sealed with the token vault), plus the worker's last sync report.
 */
export const publishingSettings = sqliteTable("publishing_settings", {
  id: text("id").primaryKey(),
  cloudUrl: text("cloud_url"),
  cloudTokenCiphertext: text("cloud_token_ciphertext"),
  cloudTokenIv: text("cloud_token_iv"),
  cloudTokenKeyVersion: integer("cloud_token_key_version"),
  syncRequestedAt: integer("sync_requested_at", { mode: "timestamp_ms" }),
  lastSyncAt: integer("last_sync_at", { mode: "timestamp_ms" }),
  lastSyncOk: integer("last_sync_ok", { mode: "boolean" }),
  lastSyncError: text("last_sync_error"),
  /** Maximum lateness (S6) in minutes; null = the default (2 hours). */
  maxLatenessMinutes: integer("max_lateness_minutes"),
  updatedAt: updatedAt(),
  /*
   * Mac → cloud mirroring (local mode, 0130, lib/mirror): the cloud API's origin and its mirror
   * token (`smt_…`, sealed with the token vault). Both set = mirroring is on: the cloud publishes,
   * this Mac publishes nothing. The cursors: the local outbox's (ms watermark) and the cloud
   * change feed's (opaque); the last round's result.
   */
  mirrorUrl: text("mirror_url"),
  mirrorTokenCiphertext: text("mirror_token_ciphertext"),
  mirrorTokenIv: text("mirror_token_iv"),
  mirrorTokenKeyVersion: integer("mirror_token_key_version"),
  mirrorPushCursor: text("mirror_push_cursor"),
  mirrorPullCursor: text("mirror_pull_cursor"),
  mirrorLastAt: integer("mirror_last_at", { mode: "timestamp_ms" }),
  mirrorLastOk: integer("mirror_last_ok", { mode: "boolean" }),
  mirrorLastError: text("mirror_last_error"),
});

export const publishLogs = sqliteTable(
  "publish_logs",
  {
    id: text("id").primaryKey(),
    scheduleId: text("schedule_id")
      .notNull()
      .references(() => schedules.id, { onDelete: "cascade" }),
    attempt: integer("attempt").notNull(),
    status: text("status", { enum: ENUMS.publishLogStatus }).notNull(),
    externalPostId: text("external_post_id"),
    permalink: text("permalink"),
    error: text("error"),
    startedAt: integer("started_at", { mode: "timestamp_ms" }).notNull(),
    finishedAt: integer("finished_at", { mode: "timestamp_ms" }),
    createdAt: createdAt(),
  },
  (t) => [
    uniqueIndex("publish_logs_schedule_attempt_unique").on(t.scheduleId, t.attempt),
    check("publish_logs_status_check", oneOf(t.status, ENUMS.publishLogStatus)),
  ],
);

// --- chat (task A2): conversations, messages, agent runs, stream events ---------------
// All writes to these tables happen inside the Hub Durable Object's serial
// queue (src/chat/service.ts), so check-then-write sequences cannot race and
// stream sequence numbers are assigned without gaps. Every change is written
// together with its stream event(s) in one D1 batch (a transaction).

export const conversations = sqliteTable(
  "conversations",
  {
    id: text("id").primaryKey(),
    brandId: text("brand_id").references(() => brands.id),
    title: text("title").notNull().default(""),
    status: text("status", { enum: ENUMS.conversationStatus }).notNull().default("active"),
    /** Seq of the last event in conversation_events (0 = none). */
    lastSeq: integer("last_seq").notNull().default(0),
    lastActivityAt: integer("last_activity_at", { mode: "timestamp_ms" }).notNull(),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
    /**
     * Claude Code session of the last completed agent turn (A5): its id, the
     * number of messages it had seen, the run and when. All null = none.
     */
    agentSessionId: text("agent_session_id"),
    agentSessionMessages: integer("agent_session_messages"),
    agentSessionRunId: text("agent_session_run_id"),
    agentSessionAt: integer("agent_session_at", { mode: "timestamp_ms" }),
    /**
     * 0038: `client` = a customer's conversation (client surface, brand-scoped, agent in customer
     * mode); `owner` = the owner's own chat, never shown to a customer. Checked in code.
     */
    audience: text("audience", { enum: ENUMS.conversationAudience }).notNull().default("owner"),
    /** The customer account that opened a `client` conversation (null for the owner's chats). */
    clientUserId: text("client_user_id").references((): AnySQLiteColumn => users.id, {
      onDelete: "set null",
    }),
    /** Oldest customer message the agency has not answered or marked read yet; null: none. */
    clientWaitingAt: integer("client_waiting_at", { mode: "timestamp_ms" }),
  },
  (t) => [
    index("conversations_activity_idx").on(t.lastActivityAt, t.id),
    index("conversations_audience_brand_idx").on(t.audience, t.brandId, t.lastActivityAt, t.id),
    index("conversations_brand_activity_idx").on(t.brandId, t.lastActivityAt, t.id),
    index("conversations_updated_idx").on(t.updatedAt),
    check("conversations_status_check", oneOf(t.status, ENUMS.conversationStatus)),
    check("conversations_last_seq_check", sql`${t.lastSeq} >= 0`),
  ],
);

/**
 * Parts are one JSON array per message (typed by the contract's MessagePart
 * union): a message is always read and written as a whole, and the Hub
 * serialises writes, so appending a text delta is a read-modify-write of one
 * row. `delta_seqs[i]` is the last applied text-delta seq of part i.
 */
export const messages = sqliteTable(
  "messages",
  {
    id: text("id").primaryKey(),
    conversationId: text("conversation_id")
      .notNull()
      .references(() => conversations.id, { onDelete: "cascade" }),
    role: text("role", { enum: ENUMS.messageRole }).notNull(),
    status: text("status", { enum: ENUMS.messageStatus }).notNull(),
    runId: text("run_id").references((): AnySQLiteColumn => agentRuns.id, {
      onDelete: "set null",
    }),
    parts: text("parts", { mode: "json" }).$type<unknown[]>().notNull(),
    deltaSeqs: text("delta_seqs", { mode: "json" }).$type<number[]>().notNull(),
    /** Resolved `@alias` mentions of a user message (contract MessageMention[]); null = none. */
    mentions: text("mentions", { mode: "json" }).$type<unknown[]>(),
    /** Resolved `@product` / `@post` mentions (contract MessageEntityMention[], 0024); null = none. */
    entityMentions: text("entity_mentions", { mode: "json" }).$type<unknown[]>(),
    /** Idempotency key of a user message (unique per conversation). */
    clientMessageId: text("client_message_id"),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
    /** 0038: who wrote a user message of a customer conversation; null: the owner. */
    authorKind: text("author_kind", { enum: ENUMS.messageAuthorKind }),
    /** 0038: the account that wrote it (the customer); null otherwise. */
    authorUserId: text("author_user_id").references((): AnySQLiteColumn => users.id, {
      onDelete: "set null",
    }),
  },
  (t) => [
    index("messages_conversation_idx").on(t.conversationId, t.id),
    index("messages_updated_idx").on(t.updatedAt),
    uniqueIndex("messages_client_id_unique").on(t.conversationId, t.clientMessageId),
    // One assistant message per run.
    uniqueIndex("messages_run_assistant_unique").on(t.runId).where(sql`${t.role} = 'assistant'`),
    check("messages_role_check", oneOf(t.role, ENUMS.messageRole)),
    check("messages_status_check", oneOf(t.status, ENUMS.messageStatus)),
  ],
);

export const agentRuns = sqliteTable(
  "agent_runs",
  {
    id: text("id").primaryKey(),
    conversationId: text("conversation_id")
      .notNull()
      .references(() => conversations.id, { onDelete: "cascade" }),
    triggerMessageId: text("trigger_message_id")
      .notNull()
      .references((): AnySQLiteColumn => messages.id, { onDelete: "cascade" }),
    jobId: text("job_id").references(() => jobs.id, { onDelete: "set null" }),
    status: text("status", { enum: ENUMS.agentRunStatus }).notNull().default("queued"),
    /** Worker attempt that currently writes (0 until started). */
    attempt: integer("attempt").notNull().default(0),
    /** Requested model (opus / sonnet / haiku) until the worker reports the one it used. */
    model: text("model"),
    /** Requested reasoning effort (low / medium / high / xhigh); null = worker default. */
    effort: text("effort", { enum: ENUMS.agentEffort }),
    usage: text("usage", { mode: "json" }).$type<Record<string, unknown>>(),
    error: text("error"),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
    startedAt: integer("started_at", { mode: "timestamp_ms" }),
    finishedAt: integer("finished_at", { mode: "timestamp_ms" }),
    /**
     * The `member` ("Admin") account whose message started the run (0039; null = the owner, the
     * Mac or a paired device). The run is then limited to that account's brands that include the
     * conversation's brand (src/lib/admin-scope.ts `runScopeGuard`). No foreign key on purpose: a
     * deleted account must not turn its runs into unscoped ones (`set null`); an unknown or
     * disabled account scopes the run to nothing.
     */
    scopeUserId: text("scope_user_id"),
  },
  (t) => [
    index("agent_runs_conversation_idx").on(t.conversationId, t.id),
    index("agent_runs_job_idx").on(t.jobId),
    index("agent_runs_updated_idx").on(t.updatedAt),
    // At most one queued/running run per conversation.
    uniqueIndex("agent_runs_active_unique")
      .on(t.conversationId)
      .where(sql`${t.status} in ('queued', 'running')`),
    check("agent_runs_status_check", oneOf(t.status, ENUMS.agentRunStatus)),
    check("agent_runs_attempt_check", sql`${t.attempt} >= 0`),
  ],
);

/** The conversation stream's durable log: replayed on resume (`?after=`). */
export const conversationEvents = sqliteTable(
  "conversation_events",
  {
    conversationId: text("conversation_id")
      .notNull()
      .references(() => conversations.id, { onDelete: "cascade" }),
    seq: integer("seq").notNull(),
    type: text("type").notNull(),
    /** The stream frame without `seq`. */
    data: text("data", { mode: "json" }).$type<Record<string, unknown>>().notNull(),
    createdAt: createdAt(),
  },
  (t) => [
    primaryKey({ columns: [t.conversationId, t.seq] }),
    check("conversation_events_seq_check", sql`${t.seq} >= 1`),
  ],
);

/**
 * Attachment aliases (task A2b): one row per (conversation, asset), holding
 * the current name. Written only in the Hub's serial queue, like messages.
 */
export const conversationAliases = sqliteTable(
  "conversation_aliases",
  {
    /** Stable alias id (survives renames). */
    id: text("id").primaryKey(),
    conversationId: text("conversation_id")
      .notNull()
      .references(() => conversations.id, { onDelete: "cascade" }),
    assetId: text("asset_id")
      .notNull()
      .references(() => assets.id),
    /** Current name: lower-case, unique in the conversation. */
    alias: text("alias").notNull(),
    /** Message whose attachment introduced the alias. */
    messageId: text("message_id").references((): AnySQLiteColumn => messages.id, {
      onDelete: "set null",
    }),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    uniqueIndex("conversation_aliases_name_unique").on(t.conversationId, t.alias),
    uniqueIndex("conversation_aliases_asset_unique").on(t.conversationId, t.assetId),
    check(
      "conversation_aliases_alias_check",
      sql`length(${t.alias}) between 1 and 40 and ${t.alias} = lower(${t.alias})`,
    ),
  ],
);

/**
 * Every name ever given to an alias of a conversation (current and earlier).
 * The primary key makes a name unusable for any other asset, forever.
 */
export const conversationAliasNames = sqliteTable(
  "conversation_alias_names",
  {
    conversationId: text("conversation_id")
      .notNull()
      .references(() => conversations.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    aliasId: text("alias_id")
      .notNull()
      .references(() => conversationAliases.id, { onDelete: "cascade" }),
    createdAt: createdAt(),
  },
  (t) => [
    primaryKey({ columns: [t.conversationId, t.name] }),
    index("conversation_alias_names_alias_idx").on(t.aliasId),
  ],
);

// --- content plans ---------------------------------------------------------------------

/** Stored shape of `plan_items.similar` (mirrors `PlanItemSimilar` in @studio/contract). */
export type PlanItemSimilarJson = {
  kind: "post" | "planned" | "rejected" | "skipped" | "deleted" | "same_plan";
  contentId: string | null;
  planItemId: string | null;
  title: string;
  date: string | null;
  field: "title" | "hook" | "topic";
  score: number;
};

/**
 * Per-brand planning settings (0021, N5): the sector tags whose special days the plan agent and
 * the calendar show, and the special-day categories switched off. A brand without a row uses
 * tags guessed from its profile and products.
 */
export const brandPlanningSettings = sqliteTable("brand_planning_settings", {
  brandId: text("brand_id")
    .primaryKey()
    .references(() => brands.id),
  sectorTags: text("sector_tags", { mode: "json" }).$type<string[]>().notNull().default([]),
  disabledCategories: text("disabled_categories", { mode: "json" })
    .$type<string[]>()
    .notNull()
    .default([]),
  updatedAt: updatedAt(),
});

/**
 * Per-brand series profile (0029, Faz S): what the worker's `brand.series_profile` job learned
 * from the brand's posts (`SeriesProfileData`: features, families, rhythm) and the owner's
 * corrections (`SeriesSettings`), kept apart so a recompute never undoes them.
 */
export const brandSeriesProfiles = sqliteTable("brand_series_profiles", {
  brandId: text("brand_id")
    .primaryKey()
    .references(() => brands.id),
  profile: text("profile", { mode: "json" }).$type<Record<string, unknown>>(),
  settings: text("settings", { mode: "json" }).$type<Record<string, unknown>>(),
  computedAt: integer("computed_at", { mode: "timestamp_ms" }),
  updatedAt: updatedAt(),
});

export const contentPlans = sqliteTable(
  "content_plans",
  {
    id: text("id").primaryKey(),
    brandId: text("brand_id")
      .notNull()
      .references(() => brands.id),
    conversationId: text("conversation_id").references(() => conversations.id, {
      onDelete: "set null",
    }),
    runId: text("run_id").references(() => agentRuns.id, { onDelete: "set null" }),
    title: text("title").notNull().default(""),
    /** Inclusive `YYYY-MM-DD` dates. */
    periodStart: text("period_start").notNull(),
    periodEnd: text("period_end").notNull(),
    status: text("status", { enum: ENUMS.planStatus }).notNull(),
    summary: text("summary").notNull().default(""),
    revision: integer("revision").notNull().default(1),
    decidedAt: integer("decided_at", { mode: "timestamp_ms" }),
    rejectionReason: text("rejection_reason"),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    index("content_plans_conversation_idx").on(t.conversationId, t.id),
    index("content_plans_brand_idx").on(t.brandId, t.id),
    index("content_plans_brand_updated_idx").on(t.brandId, t.updatedAt),
    index("content_plans_status_idx").on(t.status, t.id),
    check("content_plans_status_check", oneOf(t.status, ENUMS.planStatus)),
    check("content_plans_period_check", sql`${t.periodStart} <= ${t.periodEnd}`),
    check("content_plans_revision_check", sql`${t.revision} >= 1`),
  ],
);

export const planItems = sqliteTable(
  "plan_items",
  {
    id: text("id").primaryKey(),
    planId: text("plan_id")
      .notNull()
      .references(() => contentPlans.id, { onDelete: "cascade" }),
    position: integer("position").notNull(),
    date: text("date"),
    platforms: text("platforms", { mode: "json" })
      .$type<Array<(typeof ENUMS.platform)[number]>>()
      .notNull(),
    contentType: text("content_type", { enum: ENUMS.contentType }).notNull(),
    title: text("title").notNull(),
    brief: text("brief").notNull().default(""),
    pillar: text("pillar"),
    /** Planned opening line of the post (0021, N6). */
    hook: text("hook"),
    imageSlot: text("image_slot", { enum: ENUMS.imageSlot }).notNull().default("none"),
    imageBrief: text("image_brief"),
    /** A brand template the post is made from (N9, 0020). */
    templateId: text("template_id").references((): AnySQLiteColumn => contentTemplates.id, {
      onDelete: "set null",
    }),
    /** Products the post is about (`string[]` JSON; 0025); null = none (older items). */
    productIds: text("product_ids", { mode: "json" }).$type<string[]>(),
    /** The products' side the AI picture shows (0025); null = any. */
    imageView: text("image_view"),
    /** false: the user makes the post by hand; generation skips it by default (0026). */
    generate: integer("generate", { mode: "boolean" }).notNull().default(true),
    status: text("status", { enum: ENUMS.planItemStatus }).notNull().default("planned"),
    contentId: text("content_id").references(() => contents.id, { onDelete: "set null" }),
    /** Latest content.generate job; its live status is read through a join. */
    generationJobId: text("generation_job_id").references(() => jobs.id, {
      onDelete: "set null",
    }),
    /** Last job status pushed to the stream (change detection only). */
    generationStatus: text("generation_status"),
    /**
     * Near-duplicates found when the item was written (`PlanItemSimilar[]` JSON; 0021, N6);
     * null = none / not checked.
     */
    similar: text("similar", { mode: "json" }).$type<PlanItemSimilarJson[]>(),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    index("plan_items_plan_idx").on(t.planId, t.position),
    index("plan_items_updated_idx").on(t.updatedAt),
    index("plan_items_content_idx").on(t.contentId),
    index("plan_items_job_idx").on(t.generationJobId),
    check("plan_items_type_check", oneOf(t.contentType, ENUMS.contentType)),
    check("plan_items_slot_check", oneOf(t.imageSlot, ENUMS.imageSlot)),
    check("plan_items_status_check", oneOf(t.status, ENUMS.planItemStatus)),
    check("plan_items_position_check", sql`${t.position} >= 0`),
  ],
);

// --- devices and pairing (L1) ------------------------------------------------------
// The API runs on the owner's Mac. Phones pair once with a short code shown in
// the Mac app and then send a long random bearer token; only its SHA-256 hash
// is stored. See src/middleware/access.ts and src/routes/devices.ts.

export const devices = sqliteTable(
  "devices",
  {
    id: text("id").primaryKey(),
    name: text("name").notNull(),
    platform: text("platform", { enum: ENUMS.devicePlatform }).notNull().default("other"),
    /** Hex SHA-256 of the bearer token. */
    tokenHash: text("token_hash").notNull(),
    lastSeenAt: integer("last_seen_at", { mode: "timestamp_ms" }),
    revokedAt: integer("revoked_at", { mode: "timestamp_ms" }),
    createdAt: createdAt(),
    /**
     * The directory account (Google) whose pairing ticket paired this phone (0160); null for a
     * code / QR pairing. Linking this computer to another account revokes these devices.
     */
    directoryAccountId: text("directory_account_id"),
  },
  (t) => [
    uniqueIndex("devices_token_hash_idx").on(t.tokenHash),
    check("devices_platform_check", oneOf(t.platform, ENUMS.devicePlatform)),
  ],
);

/**
 * Single-use pairing offers: a 6-digit code and (since QR pairing) a long QR secret that
 * unlock the same claim. Creating a new offer invalidates the unused ones.
 */
export const pairingCodes = sqliteTable(
  "pairing_codes",
  {
    id: text("id").primaryKey(),
    /** Hex SHA-256 of the 6-digit code. */
    codeHash: text("code_hash").notNull(),
    expiresAt: integer("expires_at", { mode: "timestamp_ms" }).notNull(),
    /** Hex SHA-256 of the QR secret (null for offers made before QR pairing). */
    secretHash: text("secret_hash"),
    secretExpiresAt: integer("secret_expires_at", { mode: "timestamp_ms" }),
    /** Set when claimed or superseded; a used offer never works again (code or secret). */
    usedAt: integer("used_at", { mode: "timestamp_ms" }),
    deviceId: text("device_id").references(() => devices.id, { onDelete: "set null" }),
    createdAt: createdAt(),
  },
  (t) => [
    index("pairing_codes_hash_idx").on(t.codeHash),
    index("pairing_codes_secret_idx").on(t.secretHash),
  ],
);

/** Failed claims, for rate limiting (per client address and in total). */
export const pairingFailures = sqliteTable(
  "pairing_failures",
  {
    id: text("id").primaryKey(),
    clientIp: text("client_ip").notNull(),
    createdAt: createdAt(),
  },
  (t) => [
    index("pairing_failures_time_idx").on(t.createdAt),
    index("pairing_failures_client_idx").on(t.clientIp, t.createdAt),
  ],
);

// --- AI providers (roadmap 7 + 11) ------------------------------------------------------------

/**
 * API keys the owner entered in Ayarlar → Yapay zekâ (Gemini, OpenAI), sealed with the token
 * vault (AES-GCM, `TOKEN_ENCRYPTION_KEY`) and bound to the provider name. Only the worker reads
 * the plaintext (`GET /api/worker/ai/credentials`); the apps see `hint` (last 4 characters).
 */
export const aiKeys = sqliteTable("ai_keys", {
  provider: text("provider").primaryKey(),
  ciphertext: text("ciphertext").notNull(),
  iv: text("iv").notNull(),
  keyVersion: integer("key_version").notNull(),
  hint: text("hint"),
  /** Result of the last models.list check; null = not checked (or not reachable). */
  valid: integer("valid", { mode: "boolean" }),
  checkedAt: integer("checked_at", { mode: "timestamp_ms" }),
  detail: text("detail"),
  /** JSON array of model ids the key can use (from the last check). */
  models: text("models").notNull().default("[]"),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
});

/**
 * One row per paid AI call the worker made (today: Gemini API calls), with its token counts
 * and the cost the worker computed from its pricing table. `cost_usd` null = model not priced.
 */
export const aiUsage = sqliteTable(
  "ai_usage",
  {
    id: text("id").primaryKey(),
    provider: text("provider").notNull(),
    model: text("model").notNull(),
    /** chat | generate | brand | image | transcribe | reel | other */
    kind: text("kind").notNull(),
    jobId: text("job_id"),
    runId: text("run_id"),
    inputTokens: integer("input_tokens").notNull().default(0),
    outputTokens: integer("output_tokens").notNull().default(0),
    thoughtsTokens: integer("thoughts_tokens").notNull().default(0),
    cachedTokens: integer("cached_tokens").notNull().default(0),
    costUsd: real("cost_usd"),
    /** Date the worker's pricing table was checked (YYYY-MM-DD). */
    pricingVersion: text("pricing_version"),
    occurredAt: integer("occurred_at", { mode: "timestamp_ms" }).notNull(),
    createdAt: createdAt(),
    /**
     * The brand the spend belongs to (0039), derived by the API from `job_id` / `run_id` when the
     * worker reports it (never taken from the worker); null = none (brandless work, older rows).
     */
    brandId: text("brand_id"),
  },
  (t) => [
    index("ai_usage_provider_time_idx").on(t.provider, t.occurredAt),
    index("ai_usage_job_idx").on(t.jobId),
    index("ai_usage_brand_time_idx").on(t.brandId, t.occurredAt),
  ],
);

// --- statistics (N15, 0023) ------------------------------------------------------------------

/**
 * The latest statistics of one published post on one account (a published schedule), and when
 * they are read next. `comment_count` / `comments_synced_at` belong to the comment inbox (N16):
 * the count Meta reported last time, so unchanged posts are not read again.
 */
export const postInsights = sqliteTable(
  "post_insights",
  {
    scheduleId: text("schedule_id")
      .primaryKey()
      .references(() => schedules.id, { onDelete: "cascade" }),
    brandId: text("brand_id")
      .notNull()
      .references(() => brands.id),
    contentId: text("content_id")
      .notNull()
      .references(() => contents.id, { onDelete: "cascade" }),
    socialAccountId: text("social_account_id")
      .notNull()
      .references(() => socialAccounts.id),
    platform: text("platform", { enum: ENUMS.platform }).notNull(),
    externalPostId: text("external_post_id").notNull(),
    status: text("status", { enum: ENUMS.postInsightStatus }).notNull().default("pending"),
    /** `InsightMetrics` JSON. */
    metrics: text("metrics", { mode: "json" })
      .$type<Record<string, number>>()
      .notNull()
      .default({}),
    note: text("note"),
    error: text("error"),
    /** Reads in a row that did not find the post (deleted after two). */
    missCount: integer("miss_count").notNull().default(0),
    syncedAt: integer("synced_at", { mode: "timestamp_ms" }),
    /** Null: no more reads (90 days passed, or deleted). */
    nextSyncAt: integer("next_sync_at", { mode: "timestamp_ms" }),
    commentCount: integer("comment_count"),
    commentsSyncedAt: integer("comments_synced_at", { mode: "timestamp_ms" }),
    updatedAt: updatedAt(),
  },
  (t) => [
    index("post_insights_brand_idx").on(t.brandId),
    index("post_insights_next_idx").on(t.nextSyncAt),
    index("post_insights_content_idx").on(t.contentId),
    check("post_insights_status_check", oneOf(t.status, ENUMS.postInsightStatus)),
  ],
);

/** Every read of a post's statistics (history; the 1 h / 24 h / 72 h / daily points). */
export const insightSnapshots = sqliteTable(
  "insight_snapshots",
  {
    id: text("id").primaryKey(),
    scheduleId: text("schedule_id")
      .notNull()
      .references(() => schedules.id, { onDelete: "cascade" }),
    at: integer("at", { mode: "timestamp_ms" }).notNull(),
    /** Hours after publishing (null when the publish time is unknown). */
    hoursAfter: real("hours_after"),
    metrics: text("metrics", { mode: "json" }).$type<Record<string, number>>().notNull(),
  },
  (t) => [index("insight_snapshots_schedule_idx").on(t.scheduleId, t.at)],
);

/** Follower count of an account per day (Türkiye time). */
export const accountInsights = sqliteTable(
  "account_insights",
  {
    socialAccountId: text("social_account_id")
      .notNull()
      .references(() => socialAccounts.id, { onDelete: "cascade" }),
    /** YYYY-MM-DD. */
    day: text("day").notNull(),
    followers: integer("followers").notNull(),
    updatedAt: updatedAt(),
  },
  (t) => [primaryKey({ columns: [t.socialAccountId, t.day] })],
);

/**
 * Per account: how the last statistics and comment reads went. A rate limit (`retry_at`) pauses
 * the account; a missing permission or invalid token asks the owner to reconnect it.
 */
export const engagementSync = sqliteTable("engagement_sync", {
  socialAccountId: text("social_account_id")
    .primaryKey()
    .references(() => socialAccounts.id, { onDelete: "cascade" }),
  insightsSyncedAt: integer("insights_synced_at", { mode: "timestamp_ms" }),
  commentsSyncedAt: integer("comments_synced_at", { mode: "timestamp_ms" }),
  /** `ok` | `permission` | `auth` | `rate_limited` | `error` (the last report). */
  status: text("status"),
  error: text("error"),
  retryAt: integer("retry_at", { mode: "timestamp_ms" }),
  updatedAt: updatedAt(),
});

// --- comment inbox (N16, 0023) ----------------------------------------------------------------

export const postComments = sqliteTable(
  "post_comments",
  {
    id: text("id").primaryKey(),
    brandId: text("brand_id")
      .notNull()
      .references(() => brands.id),
    socialAccountId: text("social_account_id")
      .notNull()
      .references(() => socialAccounts.id),
    platform: text("platform", { enum: ENUMS.platform }).notNull(),
    scheduleId: text("schedule_id").references(() => schedules.id, { onDelete: "set null" }),
    contentId: text("content_id").references(() => contents.id, { onDelete: "set null" }),
    externalPostId: text("external_post_id").notNull(),
    externalId: text("external_id").notNull(),
    parentId: text("parent_id"),
    parentExternalId: text("parent_external_id"),
    author: text("author"),
    authorId: text("author_id"),
    text: text("text").notNull(),
    likeCount: integer("like_count"),
    hidden: integer("hidden", { mode: "boolean" }).notNull().default(false),
    /** Written by the account itself (our replies, the first comment). */
    own: integer("own", { mode: "boolean" }).notNull().default(false),
    /** Platform time (or first seen when Meta does not say). */
    createdAt: createdAt(),
    firstSeenAt: integer("first_seen_at", { mode: "timestamp_ms" }).notNull(),
    readAt: integer("read_at", { mode: "timestamp_ms" }),
    deletedAt: integer("deleted_at", { mode: "timestamp_ms" }),
    /** "Yanıt öner" draft (never sent by itself). */
    suggestion: text("suggestion"),
    suggestionAt: integer("suggestion_at", { mode: "timestamp_ms" }),
    updatedAt: updatedAt(),
  },
  (t) => [
    uniqueIndex("post_comments_external_unique").on(t.platform, t.externalId),
    index("post_comments_brand_idx").on(t.brandId, t.createdAt),
    index("post_comments_schedule_idx").on(t.scheduleId),
    index("post_comments_content_idx").on(t.contentId),
    index("post_comments_parent_idx").on(t.parentId),
    index("post_comments_unread_idx").on(t.brandId, t.readAt),
    check("post_comments_platform_check", oneOf(t.platform, ENUMS.platform)),
  ],
);

/** Replies, hides and deletes waiting for the worker (it holds the tokens). */
export const commentActions = sqliteTable(
  "comment_actions",
  {
    id: text("id").primaryKey(),
    commentId: text("comment_id")
      .notNull()
      .references(() => postComments.id, { onDelete: "cascade" }),
    kind: text("kind", { enum: ENUMS.commentActionKind }).notNull(),
    text: text("text"),
    status: text("status", { enum: ENUMS.commentActionStatus }).notNull().default("pending"),
    attempts: integer("attempts").notNull().default(0),
    externalId: text("external_id"),
    error: text("error"),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    index("comment_actions_status_idx").on(t.status, t.createdAt),
    index("comment_actions_comment_idx").on(t.commentId),
    check("comment_actions_kind_check", oneOf(t.kind, ENUMS.commentActionKind)),
    check("comment_actions_status_check", oneOf(t.status, ENUMS.commentActionStatus)),
  ],
);

/** Known Instagram locations of a brand (N13): its Pages with an address, entered, used. */
export const publishLocations = sqliteTable(
  "publish_locations",
  {
    brandId: text("brand_id")
      .notNull()
      .references(() => brands.id, { onDelete: "cascade" }),
    locationId: text("location_id").notNull(),
    name: text("name").notNull(),
    source: text("source", { enum: ENUMS.knownLocationSource }).notNull(),
    lastUsedAt: integer("last_used_at", { mode: "timestamp_ms" }),
    createdAt: createdAt(),
  },
  (t) => [
    primaryKey({ columns: [t.brandId, t.locationId] }),
    check("publish_locations_source_check", oneOf(t.source, ENUMS.knownLocationSource)),
  ],
);

/**
 * AI settings (single row, id `main`): the owner's monthly budget of every paid AI service (the
 * column keeps its old Gemini name) and the S7 preferences.
 */
export const aiSettings = sqliteTable("ai_settings", {
  id: text("id").primaryKey(),
  geminiMonthlyBudgetUsd: real("gemini_monthly_budget_usd"),
  /** ClaudeLimitMode (`ask` | `gemini` | `wait`); null = `ask`. */
  claudeLimitMode: text("claude_limit_mode"),
  /** Refuse paid calls once this month's spend reached the budget. */
  stopAtBudget: integer("stop_at_budget", { mode: "boolean" }).notNull().default(false),
  /**
   * U8 (0060): when the owner last set `stopAtBudget` explicitly; null = never. While null, the
   * first budget set turns `stopAtBudget` on (the default for a new budget).
   */
  stopAtBudgetSetAt: integer("stop_at_budget_set_at", { mode: "timestamp_ms" }),
  /** The owner's answer for the current Claude limit window (ClaudeLimitChoice); null = none. */
  limitChoice: text("limit_choice"),
  limitUntil: integer("limit_until", { mode: "timestamp_ms" }),
  limitDecidedAt: integer("limit_decided_at", { mode: "timestamp_ms" }),
  /** N12 (0022): describe new pictures with the AI (paid, within the budget); off by default. */
  mediaCaptions: integer("media_captions", { mode: "boolean" }).notNull().default(false),
  /** Reels music (0070): make tracks with ElevenLabs Music (paid, within the budget); off by default. */
  musicGeneration: integer("music_generation", { mode: "boolean" }).notNull().default(false),
  /**
   * ClaudeAuthMode (0150): `subscription` | `api_key` (Claude Code on the stored Anthropic key);
   * null = `subscription`.
   */
  claudeAuthMode: text("claude_auth_mode"),
  updatedAt: updatedAt(),
});

// --- music library (Reels music beds; 0070) ------------------------------------------------
// A track of the music library (contract music.ts): an audio asset plus its tags. `brand_id` null
// = the general library (every brand may use it, only the owner manages it). The file itself is
// an asset of `asset_brand_id`'s media (assets need a brand), hidden from that brand's library
// list and protected from the media delete (usage `music`).

export const musicTracks = sqliteTable(
  "music_tracks",
  {
    id: text("id").primaryKey(),
    /** null = the general library. */
    brandId: text("brand_id").references(() => brands.id),
    assetId: text("asset_id")
      .notNull()
      .references(() => assets.id, { onDelete: "cascade" }),
    title: text("title").notNull(),
    /** string[] (Turkish mood words). */
    moods: text("moods", { mode: "json" }).$type<string[]>().notNull(),
    tempo: text("tempo", { enum: ENUMS.musicTempo }),
    bpm: real("bpm"),
    durationMs: integer("duration_ms"),
    license: text("license").notNull().default(""),
    origin: text("origin", { enum: ENUMS.musicTrackOrigin }).notNull(),
    analysisStatus: text("analysis_status", { enum: ENUMS.musicAnalysisStatus }).notNull(),
    analysisNote: text("analysis_note"),
    analyzedAt: integer("analyzed_at", { mode: "timestamp_ms" }),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    uniqueIndex("music_tracks_asset_unique").on(t.assetId),
    index("music_tracks_brand_idx").on(t.brandId, t.id),
    check(
      "music_tracks_tempo_check",
      sql`${t.tempo} is null or ${oneOf(t.tempo, ENUMS.musicTempo)}`,
    ),
    check("music_tracks_origin_check", oneOf(t.origin, ENUMS.musicTrackOrigin)),
    check("music_tracks_analysis_check", oneOf(t.analysisStatus, ENUMS.musicAnalysisStatus)),
  ],
);

/** The "müzik kütüphanen boş" note was shown for the brand (once per brand; 0070). */
export const musicNotices = sqliteTable("music_notices", {
  brandId: text("brand_id")
    .primaryKey()
    .references(() => brands.id),
  emptyNoticeAt: integer("empty_notice_at", { mode: "timestamp_ms" }).notNull(),
});

// --- approval requests ("Onay bekleyenler", docs/URETIM-RESIM.md; 0024) ----------------------
// A generated picture waiting for the owner's word (contract approval.ts). Rows are kept after
// the decision (history); a post's pending rows make it "Onay bekliyor".

export const approvalRequests = sqliteTable(
  "approval_requests",
  {
    id: text("id").primaryKey(),
    brandId: text("brand_id")
      .notNull()
      .references(() => brands.id),
    contentId: text("content_id").references(() => contents.id, { onDelete: "cascade" }),
    /** No foreign key: products are hard-deleted and the history stays. */
    productId: text("product_id"),
    conversationId: text("conversation_id").references(() => conversations.id, {
      onDelete: "set null",
    }),
    messageId: text("message_id").references(() => messages.id, { onDelete: "set null" }),
    kind: text("kind", { enum: ENUMS.approvalKind }).notNull(),
    assetIds: text("asset_ids", { mode: "json" }).$type<string[]>().notNull(),
    /** ApprovalCheckReport JSON; null = no check ran. */
    checkReport: text("check_report", { mode: "json" }).$type<Record<string, unknown>>(),
    status: text("status", { enum: ENUMS.approvalStatus }).notNull().default("pending"),
    slotId: text("slot_id"),
    replacesAssetId: text("replaces_asset_id"),
    approvedAssetId: text("approved_asset_id"),
    sourceJobId: text("source_job_id"),
    regenerateJobId: text("regenerate_job_id"),
    /** ApprovalRegenerateRequest JSON (`{ jobType, payload }`); null = cannot regenerate. */
    request: text("request", { mode: "json" }).$type<Record<string, unknown>>(),
    decisionNote: text("decision_note"),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
    decidedAt: integer("decided_at", { mode: "timestamp_ms" }),
  },
  (t) => [
    index("approval_requests_brand_status_idx").on(t.brandId, t.status, t.id),
    index("approval_requests_updated_idx").on(t.updatedAt),
    index("approval_requests_content_status_idx").on(t.contentId, t.status),
    index("approval_requests_conversation_idx").on(t.conversationId, t.id),
    index("approval_requests_status_idx").on(t.status, t.id),
    check("approval_requests_kind_check", oneOf(t.kind, ENUMS.approvalKind)),
    check("approval_requests_status_check", oneOf(t.status, ENUMS.approvalStatus)),
  ],
);

// --- Mac host settings bridge (iOS Ayarlar; 0027) --------------------------------------------

/** One key change inside a queued host settings change; `sealed` is erased once finished. */
export interface HostKeyChangeRow {
  name: string;
  action: "set" | "remove";
  sealed: { ciphertext: string; iv: string; keyVersion: number } | null;
}

/**
 * Changes a paired phone queued for the Mac app's own settings (routes/host-settings.ts). The Mac
 * app picks pending rows up on its sync and reports each result; secret values are sealed in the
 * token vault and dropped when the row is finished.
 */
export const hostSettingsChanges = sqliteTable(
  "host_settings_changes",
  {
    id: text("id").primaryKey(),
    deviceId: text("device_id"),
    /** HostSettingsPatch JSON. */
    values: text("values", { mode: "json" }).$type<Record<string, unknown>>().notNull(),
    keys: text("keys", { mode: "json" }).$type<HostKeyChangeRow[]>().notNull(),
    status: text("status", { enum: ENUMS.hostSettingsChangeStatus }).notNull().default("pending"),
    message: text("message"),
    createdAt: createdAt(),
    finishedAt: integer("finished_at", { mode: "timestamp_ms" }),
  },
  (t) => [
    index("host_settings_changes_status_idx").on(t.status, t.createdAt),
    check("host_settings_changes_status_check", oneOf(t.status, ENUMS.hostSettingsChangeStatus)),
  ],
);

// --- Instagram history import (Faz I1; 0029) ---------------------------------------------------
// The ledger of an Instagram account's past posts brought into Studio: one row per Instagram
// media, written in the same batch as the post it became (content, version, published schedule,
// statistics row). The primary key is what makes a second import add only what is new; the row
// stays when the post is deleted, so a deleted post is not imported again. `asset_ids` are the
// files brought over (assets `ingested`, named `instagram-<media id>-<n>…`), `posted_at` the
// original Instagram time.

export const instagramImports = sqliteTable(
  "instagram_imports",
  {
    socialAccountId: text("social_account_id")
      .notNull()
      .references(() => socialAccounts.id, { onDelete: "cascade" }),
    mediaId: text("media_id").notNull(),
    brandId: text("brand_id")
      .notNull()
      .references(() => brands.id),
    contentId: text("content_id").references((): AnySQLiteColumn => contents.id, {
      onDelete: "set null",
    }),
    scheduleId: text("schedule_id").references((): AnySQLiteColumn => schedules.id, {
      onDelete: "set null",
    }),
    mediaType: text("media_type").notNull(),
    productType: text("product_type"),
    permalink: text("permalink"),
    postedAt: integer("posted_at", { mode: "timestamp_ms" }).notNull(),
    assetIds: text("asset_ids", { mode: "json" }).$type<string[]>().notNull(),
    jobId: text("job_id"),
    createdAt: createdAt(),
  },
  (t) => [
    primaryKey({ columns: [t.socialAccountId, t.mediaId] }),
    index("instagram_imports_brand_idx").on(t.brandId, t.postedAt),
    index("instagram_imports_content_idx").on(t.contentId),
  ],
);

// --- accounts (paket 1.1: kimlik temeli; 0031) --------------------------------------------------
// People with accounts, next to the owner's `local` / `device` access (middleware/access.ts).
// `local`, `device` and `worker` requests never read these tables: only a `sus_` bearer token does.

export const tenants = sqliteTable("tenants", {
  id: text("id").primaryKey(),
  name: text("name").notNull(),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
});

/**
 * Accounts. `email` is stored lower-cased; `password_hash` is null until the invite is accepted
 * (`pbkdf2_sha256$<iterations>$<salt>$<hash>`, src/lib/passwords.ts).
 */
export const users = sqliteTable(
  "users",
  {
    id: text("id").primaryKey(),
    tenantId: text("tenant_id")
      .notNull()
      .references(() => tenants.id),
    email: text("email").notNull(),
    name: text("name").notNull(),
    role: text("role", { enum: ENUMS.userRole }).notNull(),
    passwordHash: text("password_hash"),
    disabledAt: integer("disabled_at", { mode: "timestamp_ms" }),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
    /**
     * Sign-in name, as typed (0140). Unique in lower case (`users_username_unique`); null for an
     * e-mail-only account. A username-only account stores a placeholder e-mail
     * (`<id>@kullanici-adi.invalid`, contract `placeholderEmail`) in the NOT NULL `email`.
     */
    username: text("username"),
    /**
     * When `password_hash` was last set (0140). The mirror keeps the newer password of the two
     * sides (cloud-apply.ts): a reset on the Mac reaches the cloud, a change in the cloud stays.
     */
    passwordSetAt: integer("password_set_at", { mode: "timestamp_ms" }),
    /** The account's role (0190, "Roller ve yetkiler"); null = its side's built-in role. */
    roleId: text("role_id").references((): AnySQLiteColumn => roles.id, { onDelete: "set null" }),
  },
  (t) => [
    uniqueIndex("users_email_unique").on(t.email),
    uniqueIndex("users_username_unique").on(sql`lower(${t.username})`),
    index("users_tenant_idx").on(t.tenantId, t.id),
    check("users_role_check", oneOf(t.role, ENUMS.userRole)),
  ],
);

/**
 * Roles of the agency (`member`) or customer (`client`) side (0190): `permissions` is JSON text,
 * area id → allowed actions (contract roles.ts). The built-in ones (`system`) are never deleted.
 */
export const roles = sqliteTable(
  "roles",
  {
    id: text("id").primaryKey(),
    tenantId: text("tenant_id")
      .notNull()
      .references(() => tenants.id),
    name: text("name").notNull(),
    description: text("description").notNull().default(""),
    kind: text("kind", { enum: ["member", "client"] }).notNull(),
    system: integer("system", { mode: "boolean" }).notNull().default(false),
    permissions: text("permissions").notNull().default("{}"),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    index("roles_tenant_idx").on(t.tenantId, t.kind),
    check("roles_kind_check", oneOf(t.kind, ["member", "client"])),
  ],
);

/** Brands a `member` or `client` may see. `owner` sees every brand and needs no rows. */
export const userBrands = sqliteTable(
  "user_brands",
  {
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    brandId: text("brand_id")
      .notNull()
      .references(() => brands.id, { onDelete: "cascade" }),
    createdAt: createdAt(),
  },
  (t) => [
    primaryKey({ columns: [t.userId, t.brandId] }),
    index("user_brands_brand_idx").on(t.brandId),
  ],
);

/**
 * Sign-in sessions: `Authorization: Bearer sus_…`; only the token's SHA-256 is stored. 30 days,
 * sliding (`expires_at` and `last_seen_at` are written at most once an hour).
 */
export const userSessions = sqliteTable(
  "user_sessions",
  {
    id: text("id").primaryKey(),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    tokenHash: text("token_hash").notNull(),
    deviceName: text("device_name").notNull(),
    platform: text("platform", { enum: ENUMS.sessionPlatform }).notNull().default("other"),
    createdAt: createdAt(),
    lastSeenAt: integer("last_seen_at", { mode: "timestamp_ms" }).notNull(),
    expiresAt: integer("expires_at", { mode: "timestamp_ms" }).notNull(),
    revokedAt: integer("revoked_at", { mode: "timestamp_ms" }),
    /**
     * When the password was last checked on this session (sign-in, invite, bootstrap,
     * `POST /api/auth/reauth`; 0033). Cloud mode's step-up reads it. Null for older sessions.
     */
    reauthedAt: integer("reauthed_at", { mode: "timestamp_ms" }),
  },
  (t) => [
    uniqueIndex("user_sessions_token_hash_unique").on(t.tokenHash),
    index("user_sessions_user_idx").on(t.userId, t.expiresAt),
    check("user_sessions_platform_check", oneOf(t.platform, ENUMS.sessionPlatform)),
  ],
);

/**
 * Single-use invites (`sui_…`, 72 hours); also how a password is reset. Only the SHA-256 is
 * stored. A new invite marks the user's earlier unused ones used. `created_by` is the account
 * that made it; null when the owner did (the Mac or a paired phone).
 */
export const userInvites = sqliteTable(
  "user_invites",
  {
    id: text("id").primaryKey(),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    codeHash: text("code_hash").notNull(),
    createdBy: text("created_by").references((): AnySQLiteColumn => users.id, {
      onDelete: "set null",
    }),
    createdAt: createdAt(),
    expiresAt: integer("expires_at", { mode: "timestamp_ms" }).notNull(),
    usedAt: integer("used_at", { mode: "timestamp_ms" }),
  },
  (t) => [
    uniqueIndex("user_invites_code_hash_unique").on(t.codeHash),
    index("user_invites_user_idx").on(t.userId),
  ],
);

/**
 * Fixed-window failure counters (sign-in, invites). `key` is `<rule>:<sha256(subject)>`, so no
 * raw e-mail or address is stored. One atomic upsert per attempt (src/lib/rate-limit.ts).
 */
export const rateLimits = sqliteTable("rate_limits", {
  key: text("key").primaryKey(),
  windowStart: integer("window_start").notNull(),
  count: integer("count").notNull(),
});

// --- audit log (paket 1.3; 0032) ----------------------------------------------------------------
// Who did what: one row per recorded action, written in the same D1 batch as the change itself
// (src/lib/audit.ts). No foreign keys on purpose: an entry outlives the device, account, brand or
// post it names (`actor_label` keeps the name of the moment). Kept indefinitely for now (no
// retention yet). `detail` is small JSON and never holds a secret or token.

export const auditLog = sqliteTable(
  "audit_log",
  {
    id: text("id").primaryKey(),
    tenantId: text("tenant_id").notNull().default(DEFAULT_TENANT_ID),
    at: integer("at", { mode: "timestamp_ms" }).notNull(),
    actorKind: text("actor_kind", { enum: ENUMS.auditActorKind }).notNull(),
    actorId: text("actor_id"),
    actorLabel: text("actor_label"),
    action: text("action").notNull(),
    brandId: text("brand_id"),
    entityType: text("entity_type").notNull(),
    entityId: text("entity_id"),
    detail: text("detail", { mode: "json" }).$type<Record<string, unknown>>().notNull(),
  },
  (t) => [
    index("audit_log_tenant_at_idx").on(t.tenantId, t.at, t.id),
    index("audit_log_brand_at_idx").on(t.brandId, t.at),
    index("audit_log_entity_idx").on(t.entityType, t.entityId, t.at),
    index("audit_log_action_at_idx").on(t.action, t.at),
    check("audit_log_actor_kind_check", oneOf(t.actorKind, ENUMS.auditActorKind)),
  ],
);

// --- worker tokens (0034) -------------------------------------------------------------------------
// One revocable credential per worker (`Authorization: Bearer swt_…`): the Mac's worker and cloud
// workers once the API runs in the cloud. Only the token's SHA-256 is stored; the token itself is
// shown once, when it is made. Read ONLY for `swt_` requests, so local mode with the shared
// `WORKER_TOKEN` keeps working against a database this migration has not reached yet.
// `created_by` is the account that made it (null: the Mac itself); no foreign key, so the row
// (and the audit trail it explains) outlives a deleted account.

export const workerTokens = sqliteTable(
  "worker_tokens",
  {
    id: text("id").primaryKey(),
    tenantId: text("tenant_id")
      .notNull()
      .default(DEFAULT_TENANT_ID)
      .references(() => tenants.id),
    name: text("name").notNull(),
    tokenHash: text("token_hash").notNull(),
    createdBy: text("created_by"),
    createdAt: createdAt(),
    /** Written at most once a minute. */
    lastSeenAt: integer("last_seen_at", { mode: "timestamp_ms" }),
    revokedAt: integer("revoked_at", { mode: "timestamp_ms" }),
  },
  (t) => [
    uniqueIndex("worker_tokens_token_hash_unique").on(t.tokenHash),
    index("worker_tokens_tenant_idx").on(t.tenantId, t.createdAt),
  ],
);

/**
 * Rows removed for good (0036), so a phone that keeps lists on disk learns about them with its next
 * `updatedSince` round (trashed rows need none: they come as changed rows with `deletedAt`). Kept
 * `SYNC_TOMBSTONE_RETENTION_MS`; a client whose token is older gets the whole list (`reset`).
 */
export const syncTombstones = sqliteTable(
  "sync_tombstones",
  {
    /** `contents`, `assets`, `brand_products`, … (`SyncCollection` in src/lib/sync.ts). */
    collection: text("collection").notNull(),
    rowId: text("row_id").notNull(),
    /** The brand the row belonged to (null: none). */
    scopeId: text("scope_id"),
    deletedAt: integer("deleted_at", { mode: "timestamp_ms" }).notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.collection, t.rowId] }),
    index("sync_tombstones_time_idx").on(t.collection, t.deletedAt),
  ],
);

// --- the customer surface (Aşama 5; 0037) -----------------------------------------------------------
// What a `client` account (the agency's customer) may see: only posts the owner sent them, in the
// version sent (`client_shares`), the notes both sides wrote on them (`client_feedback`), and the
// files customers uploaded to their brand (`client_uploads`). Every customer query joins these
// tables and filters by the account's brands (`user_brands`) in SQL (src/lib/client-scope.ts).

/** A post sent to the brand's customers: one row per post, replaced when it is sent again. */
export const clientShares = sqliteTable(
  "client_shares",
  {
    contentId: text("content_id")
      .primaryKey()
      .references(() => contents.id, { onDelete: "cascade" }),
    brandId: text("brand_id")
      .notNull()
      .references(() => brands.id),
    /** The version the customer sees (never a newer draft). */
    versionId: text("version_id")
      .notNull()
      .references(() => contentVersions.id, { onDelete: "cascade" }),
    contentHash: text("content_hash").notNull(),
    mode: text("mode", { enum: ENUMS.clientShareMode }).notNull(),
    state: text("state", { enum: ENUMS.clientShareState }).notNull(),
    /** The title the customer sees (the internal one never goes out). */
    title: text("title"),
    message: text("message"),
    sharedAt: integer("shared_at", { mode: "timestamp_ms" }).notNull(),
    /** Who sent it (the audit actor's label at the time). */
    sharedBy: text("shared_by"),
    decidedAt: integer("decided_at", { mode: "timestamp_ms" }),
    decidedBy: text("decided_by").references(() => users.id, { onDelete: "set null" }),
    /**
     * Who recorded the decision (0040): `client` (the customer, in the app) or `agency` (a verbal
     * approval the owner / an Admin recorded). null: no decision (or one from before 0040).
     */
    decisionSource: text("decision_source", { enum: ENUMS.clientDecisionSource }),
    /** The agency's note with a verbal approval. */
    decisionNote: text("decision_note"),
    /** The audit actor's label of an agency decision (the owner, an Admin, a device). */
    decidedByLabel: text("decided_by_label"),
    /**
     * A verbal approval on a post never sent (0040): kept for the owner's label only, invisible
     * to the customers until the post is settled (`syncAutoShares` then shows it).
     */
    hidden: integer("hidden", { mode: "boolean" }).notNull().default(false),
    updatedAt: updatedAt(),
  },
  (t) => [
    index("client_shares_brand_idx").on(t.brandId, t.sharedAt),
    index("client_shares_version_idx").on(t.versionId),
    index("client_shares_updated_idx").on(t.updatedAt),
    check("client_shares_mode_check", oneOf(t.mode, ENUMS.clientShareMode)),
    check("client_shares_state_check", oneOf(t.state, ENUMS.clientShareState)),
  ],
);

/** Notes on a shared post: the customer's comments, change requests and approvals, the agency's replies. */
export const clientFeedback = sqliteTable(
  "client_feedback",
  {
    id: text("id").primaryKey(),
    contentId: text("content_id")
      .notNull()
      .references(() => contents.id, { onDelete: "cascade" }),
    brandId: text("brand_id")
      .notNull()
      .references(() => brands.id),
    versionId: text("version_id").references(() => contentVersions.id, { onDelete: "set null" }),
    /** The account that wrote it (null: the Mac / a paired phone, or the account is gone). */
    userId: text("user_id").references(() => users.id, { onDelete: "set null" }),
    authorKind: text("author_kind", { enum: ENUMS.clientFeedbackAuthor }).notNull(),
    /** The author's name at the time. */
    authorName: text("author_name").notNull(),
    kind: text("kind", { enum: ENUMS.clientFeedbackKind }).notNull(),
    body: text("body").notNull(),
    slideIndex: integer("slide_index"),
    x: real("x"),
    y: real("y"),
    createdAt: createdAt(),
  },
  (t) => [
    index("client_feedback_content_idx").on(t.contentId, t.id),
    index("client_feedback_brand_idx").on(t.brandId, t.id),
    index("client_feedback_created_idx").on(t.createdAt),
    check("client_feedback_author_check", oneOf(t.authorKind, ENUMS.clientFeedbackAuthor)),
    check("client_feedback_kind_check", oneOf(t.kind, ENUMS.clientFeedbackKind)),
  ],
);

/** Files a customer uploaded to their brand (the asset itself is an ordinary `assets` row). */
export const clientUploads = sqliteTable(
  "client_uploads",
  {
    assetId: text("asset_id")
      .primaryKey()
      .references(() => assets.id, { onDelete: "cascade" }),
    brandId: text("brand_id")
      .notNull()
      .references(() => brands.id),
    userId: text("user_id").references(() => users.id, { onDelete: "set null" }),
    note: text("note").notNull().default(""),
    createdAt: createdAt(),
  },
  (t) => [
    index("client_uploads_brand_idx").on(t.brandId, t.createdAt),
    index("client_uploads_created_idx").on(t.createdAt),
  ],
);

/**
 * Cloud mode's account connect flows (0042): Facebook Login / LinkedIn OAuth return to the cloud
 * API (`/api/oauth/{platform}/callback`) instead of the Mac's loopback port. A row is made when the
 * owner starts a flow and is looked up by the SHA-256 of its `state` (the raw state only travels in
 * the login URL). The App / Client Secret is sealed here until the redirect has used it, the Meta
 * user token only until the owner picked the Pages; both are wiped as soon as the flow ends or
 * expires (src/routes/oauth-flows.ts). Never copied to another database (scripts/cloud-migrate).
 */
export const oauthFlows = sqliteTable(
  "oauth_flows",
  {
    id: text("id").primaryKey(),
    stateHash: text("state_hash").notNull(),
    platform: text("platform", { enum: ENUMS.oauthPlatform }).notNull(),
    brandId: text("brand_id")
      .notNull()
      .references(() => brands.id, { onDelete: "cascade" }),
    /** The owner who started it (its session must finish it). */
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    /** Meta App ID / LinkedIn Client ID. */
    clientId: text("client_id").notNull(),
    redirectUri: text("redirect_uri").notNull(),
    secretCiphertext: text("secret_ciphertext"),
    secretIv: text("secret_iv"),
    secretKeyVersion: integer("secret_key_version"),
    /** Meta: the (long-lived) user token between the redirect and the Page pick. */
    tokenCiphertext: text("token_ciphertext"),
    tokenIv: text("token_iv"),
    tokenKeyVersion: integer("token_key_version"),
    tokenExpiresAt: integer("token_expires_at", { mode: "timestamp_ms" }),
    longLived: integer("long_lived", { mode: "boolean" }).notNull().default(false),
    /** Meta: the Pages the user manages, without their tokens. */
    pages: text("pages", { mode: "json" }).$type<unknown[]>().notNull().default([]),
    missingScopes: text("missing_scopes", { mode: "json" }).$type<string[]>().notNull().default([]),
    connectedAccountIds: text("connected_account_ids", { mode: "json" })
      .$type<string[]>()
      .notNull()
      .default([]),
    status: text("status", { enum: ENUMS.oauthFlowStatus }).notNull(),
    error: text("error"),
    /**
     * Where the redirect sends the browser afterwards (contract `OAuthReturnTo`: one of a fixed
     * set, never a URL); null: the result page.
     */
    returnTo: text("return_to", { enum: ["app", "web"] }),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
    expiresAt: integer("expires_at", { mode: "timestamp_ms" }).notNull(),
  },
  (t) => [
    uniqueIndex("oauth_flows_state_hash_unique").on(t.stateHash),
    index("oauth_flows_expires_idx").on(t.expiresAt),
    check("oauth_flows_platform_check", oneOf(t.platform, ENUMS.oauthPlatform)),
    check("oauth_flows_status_check", oneOf(t.status, ENUMS.oauthFlowStatus)),
  ],
);

// --- Mac → cloud mirroring (Aşama 4–5; 0130) ------------------------------------------------------
// docs/raporlar/2026-12-04/MAC-ONCELIKLI-PLAN.md. The Mac keeps every row; the cloud keeps what the
// customers see and what it publishes (src/lib/mirror). Only additions: nothing existing changes.

/**
 * The cloud's mirror credentials (`Authorization: Bearer smt_…`): they reach /api/mirror/* and
 * nothing else (middleware/access.ts). Minted by the owner; only the SHA-256 is stored.
 */
export const mirrorTokens = sqliteTable(
  "mirror_tokens",
  {
    id: text("id").primaryKey(),
    tenantId: text("tenant_id")
      .notNull()
      .default(DEFAULT_TENANT_ID)
      .references(() => tenants.id),
    name: text("name").notNull(),
    tokenHash: text("token_hash").notNull(),
    createdBy: text("created_by"),
    createdAt: createdAt(),
    lastSeenAt: integer("last_seen_at", { mode: "timestamp_ms" }),
    revokedAt: integer("revoked_at", { mode: "timestamp_ms" }),
  },
  (t) => [uniqueIndex("mirror_tokens_token_hash_unique").on(t.tokenHash)],
);

/**
 * Production requests for the Mac (a customer or an Admin asked in the cloud; the Mac makes it).
 * Written in the cloud, copied to the Mac by the change feed; the Mac turns each into a local job
 * and mirrors its state back. `job_id` / `content_id` name the Mac's rows (no foreign keys: the
 * cloud may never hold them).
 */
export const macRequests = sqliteTable(
  "mac_requests",
  {
    id: text("id").primaryKey(),
    brandId: text("brand_id")
      .notNull()
      .references(() => brands.id, { onDelete: "cascade" }),
    kind: text("kind", { enum: ENUMS.macRequestKind }).notNull(),
    /** What to make (`ContentGeneratePayload` fields: title, brief, type, targetPlatforms …). */
    payload: text("payload", { mode: "json" }).$type<Record<string, unknown>>().notNull(),
    requestedBy: text("requested_by").references(() => users.id, { onDelete: "set null" }),
    requestedByKind: text("requested_by_kind", { enum: ENUMS.macRequestAuthor }).notNull(),
    conversationId: text("conversation_id"),
    status: text("status", { enum: ENUMS.macRequestStatus }).notNull().default("queued"),
    jobId: text("job_id"),
    contentId: text("content_id"),
    error: text("error"),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    index("mac_requests_updated_idx").on(t.updatedAt),
    index("mac_requests_brand_idx").on(t.brandId, t.createdAt),
    check("mac_requests_kind_check", oneOf(t.kind, ENUMS.macRequestKind)),
    check("mac_requests_status_check", oneOf(t.status, ENUMS.macRequestStatus)),
    check("mac_requests_author_check", oneOf(t.requestedByKind, ENUMS.macRequestAuthor)),
  ],
);

/**
 * Source tags of mirrored rows. On the Mac: the root rows it pushed (contents, shares, schedules,
 * accounts), so one that is gone locally is deleted in the cloud too. On the cloud: rows the Mac
 * wrote (`stamp` = their `updated_at` then).
 */
export const mirrorMarks = sqliteTable(
  "mirror_marks",
  {
    tableName: text("table_name").notNull(),
    rowId: text("row_id").notNull(),
    stamp: integer("stamp").notNull(),
  },
  (t) => [primaryKey({ columns: [t.tableName, t.rowId] })],
);

// --- Pairing tickets (0160): used ticket ids on this computer ------------------------------------

/** `jti` of every pairing ticket this computer accepted, kept until the ticket would expire. */
export const pairingTicketUses = sqliteTable(
  "pairing_ticket_uses",
  {
    jti: text("jti").primaryKey(),
    expiresAt: integer("expires_at", { mode: "timestamp_ms" }).notNull(),
  },
  (t) => [index("pairing_ticket_uses_expires_idx").on(t.expiresAt)],
);

// --- Account directory (0160): cloud mode only (routes/directory.ts) -----------------------------
//
// Google accounts, the computers they signed in on and their sessions. No content, no brand data.
// These tables are never read by the single-tenant routes under /api.

export const directoryAccounts = sqliteTable(
  "directory_accounts",
  {
    id: text("id").primaryKey(),
    /** Google's stable account id (`sub`). */
    googleSub: text("google_sub").notNull(),
    email: text("email").notNull(),
    name: text("name").notNull().default(""),
    pictureUrl: text("picture_url"),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [uniqueIndex("directory_accounts_sub_unique").on(t.googleSub)],
);

export const directoryComputers = sqliteTable(
  "directory_computers",
  {
    id: text("id").primaryKey(),
    accountId: text("account_id")
      .notNull()
      .references(() => directoryAccounts.id, { onDelete: "cascade" }),
    /** Hex SHA-256 of the computer's sealed install id (the same computer signing in again). */
    installHash: text("install_hash").notNull(),
    name: text("name").notNull(),
    platform: text("platform", { enum: ENUMS.computerPlatform }).notNull(),
    macId: text("mac_id"),
    /** `ComputerRoutes` JSON. */
    routes: text("routes", { mode: "json" }).$type<Record<string, unknown>>().notNull(),
    /** Short random id of its managed tunnel host name (`studio-<slug>.<zone>`). */
    tunnelSlug: text("tunnel_slug"),
    tunnelId: text("tunnel_id"),
    tunnelHostname: text("tunnel_hostname"),
    tunnelDnsRecordId: text("tunnel_dns_record_id"),
    lastSeenAt: integer("last_seen_at", { mode: "timestamp_ms" }),
    createdAt: createdAt(),
  },
  (t) => [
    uniqueIndex("directory_computers_install_unique").on(t.installHash),
    index("directory_computers_account_idx").on(t.accountId, t.createdAt),
    check("directory_computers_platform_check", oneOf(t.platform, ENUMS.computerPlatform)),
  ],
);

export const directorySessions = sqliteTable(
  "directory_sessions",
  {
    id: text("id").primaryKey(),
    accountId: text("account_id")
      .notNull()
      .references(() => directoryAccounts.id, { onDelete: "cascade" }),
    /** Hex SHA-256 of the `sds_` token. */
    tokenHash: text("token_hash").notNull(),
    kind: text("kind", { enum: ENUMS.directorySessionKind }).notNull(),
    /** A computer session's computer (gone with it). */
    computerId: text("computer_id").references(() => directoryComputers.id, {
      onDelete: "cascade",
    }),
    deviceName: text("device_name"),
    createdAt: createdAt(),
    /** Written at most once a minute. */
    lastUsedAt: integer("last_used_at", { mode: "timestamp_ms" }),
    expiresAt: integer("expires_at", { mode: "timestamp_ms" }).notNull(),
    revokedAt: integer("revoked_at", { mode: "timestamp_ms" }),
  },
  (t) => [
    uniqueIndex("directory_sessions_token_unique").on(t.tokenHash),
    index("directory_sessions_account_idx").on(t.accountId),
    check("directory_sessions_kind_check", oneOf(t.kind, ENUMS.directorySessionKind)),
  ],
);

/**
 * The desktop's sign-ins in the browser: the Google `state` (hash), Google's PKCE verifier and
 * nonce (short-lived), the app's loopback redirect, state and PKCE challenge, then the one-time
 * code (hash) the app trades. Rows end after DIRECTORY_LOGIN_TTL_MS and are swept.
 */
export const directoryLoginFlows = sqliteTable(
  "directory_login_flows",
  {
    id: text("id").primaryKey(),
    stateHash: text("state_hash").notNull(),
    googleVerifier: text("google_verifier").notNull(),
    nonce: text("nonce").notNull(),
    appRedirect: text("app_redirect").notNull(),
    appState: text("app_state").notNull(),
    appChallenge: text("app_challenge").notNull(),
    /** Set once Google answered (the callback ran). */
    usedAt: integer("used_at", { mode: "timestamp_ms" }),
    codeHash: text("code_hash"),
    accountId: text("account_id").references(() => directoryAccounts.id, {
      onDelete: "cascade",
    }),
    codeExpiresAt: integer("code_expires_at", { mode: "timestamp_ms" }),
    codeUsedAt: integer("code_used_at", { mode: "timestamp_ms" }),
    createdAt: createdAt(),
    expiresAt: integer("expires_at", { mode: "timestamp_ms" }).notNull(),
  },
  (t) => [
    uniqueIndex("directory_login_flows_state_unique").on(t.stateHash),
    uniqueIndex("directory_login_flows_code_unique").on(t.codeHash),
    index("directory_login_flows_expires_idx").on(t.expiresAt),
  ],
);
