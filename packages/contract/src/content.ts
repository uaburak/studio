import { z } from "zod";
import {
  EntityId,
  nonEmptyUpdate,
  PageQuery,
  Platform,
  pageOf,
  SyncQuery,
  syncPageOf,
  Timestamp,
  TrashFilter,
  utf8Length,
} from "./common.ts";
import { PublishDetails } from "./publish-details.ts";

export const ContentType = z
  .enum(["post", "carousel", "story", "reel"])
  .meta({ id: "ContentType" });
export type ContentType = z.infer<typeof ContentType>;

/** Lifecycle from PLAN.md §8. */
export const ContentStatus = z
  .enum(["draft", "in_review", "approved", "scheduled", "publishing", "published", "failed"])
  .meta({ id: "ContentStatus" });
export type ContentStatus = z.infer<typeof ContentStatus>;

// --- State machine -----------------------------------------------------------

/**
 * Every legal status change, whoever triggers it (user, API side effect, or
 * the publishing engine). The server refuses anything else with 409.
 *
 *   draft      -> in_review (submit) | approved (approve by hash)
 *   in_review  -> draft (send back / new version) | approved (approve by hash)
 *   approved   -> draft (revoke / new version / caption change) | scheduled (schedule created)
 *   scheduled  -> approved (last pending schedule cancelled) | draft (new version) | publishing
 *   publishing -> published | failed            (publishing engine, later phase)
 *   published  -> (terminal)
 *   failed     -> draft | approved (retry with the same approval) | scheduled
 */
export const CONTENT_TRANSITIONS = {
  draft: ["in_review", "approved"],
  in_review: ["draft", "approved"],
  approved: ["draft", "scheduled"],
  scheduled: ["approved", "draft", "publishing"],
  publishing: ["published", "failed"],
  published: [],
  failed: ["draft", "approved", "scheduled"],
} as const satisfies Record<ContentStatus, readonly ContentStatus[]>;

export function canTransitionContent(from: ContentStatus, to: ContentStatus): boolean {
  return (CONTENT_TRANSITIONS[from] as readonly ContentStatus[]).includes(to);
}

/**
 * Transitions a user may request directly via `POST /api/contents/{id}/transition`.
 * The others happen only as side effects: approve-by-hash, new version,
 * schedule create/cancel, and the publishing engine.
 */
export const MANUAL_CONTENT_TRANSITIONS = {
  draft: ["in_review"],
  in_review: ["draft"],
  approved: ["draft"],
  scheduled: [],
  publishing: [],
  published: [],
  failed: ["draft", "approved"],
} as const satisfies Record<ContentStatus, readonly ContentStatus[]>;

export function isManualContentTransition(from: ContentStatus, to: ContentStatus): boolean {
  return (MANUAL_CONTENT_TRANSITIONS[from] as readonly ContentStatus[]).includes(to);
}

/** Statuses from which `POST /api/contents/{id}/approve` is accepted. */
export const APPROVABLE_STATUSES = ["draft", "in_review"] as const satisfies ContentStatus[];

/**
 * Statuses in which a new version may be added. Adding one always moves the
 * content to `draft` (approval is tied to the previous version's hash).
 */
export const VERSIONABLE_STATUSES = [
  "draft",
  "in_review",
  "approved",
  "scheduled",
  "failed",
] as const satisfies ContentStatus[];

/** Statuses from which a schedule may be created (approval must still match). */
export const SCHEDULABLE_STATUSES = [
  "approved",
  "scheduled",
  "failed",
] as const satisfies ContentStatus[];

/** Statuses in which a content item cannot be deleted. */
export const UNDELETABLE_STATUSES = [
  "scheduled",
  "publishing",
  "published",
] as const satisfies ContentStatus[];

export function statusIn<T extends ContentStatus>(
  status: ContentStatus,
  list: readonly T[],
): status is T {
  return (list as readonly ContentStatus[]).includes(status);
}

// --- Slides and versions -----------------------------------------------------

export const MAX_SLIDE_HTML_BYTES = 1_000_000;
export const MAX_ARTBOARD_PX = 4096;

/** Slide count per content type (Instagram allows up to 20 carousel items). */
export const SLIDE_LIMITS = {
  post: { min: 1, max: 1 },
  carousel: { min: 2, max: 20 },
  story: { min: 1, max: 1 },
  reel: { min: 1, max: 20 },
} as const satisfies Record<ContentType, { min: number; max: number }>;

/** Common artboards (PLAN.md §5). Not enforced; any size up to MAX_ARTBOARD_PX is accepted. */
export const ARTBOARDS = {
  portrait: { width: 1080, height: 1350 },
  /** 3:4 feed post (product posts, "1080x1440" / "3:4" in the brief). */
  portrait34: { width: 1080, height: 1440 },
  square: { width: 1080, height: 1080 },
  vertical: { width: 1080, height: 1920 },
} as const;

const ArtboardPx = z.number().int().min(1).max(MAX_ARTBOARD_PX);

export const SlideInput = z
  .object({
    /** Full HTML document following the design contract. */
    html: z
      .string()
      .min(1)
      .refine((s) => utf8Length(s) <= MAX_SLIDE_HTML_BYTES, "slide HTML is too large"),
    width: ArtboardPx,
    height: ArtboardPx,
  })
  .meta({ id: "SlideInput" });
export type SlideInput = z.infer<typeof SlideInput>;

/**
 * Where one `[data-layer]` element sat in the rendered slide: its border box in
 * artboard px (transforms included), as the renderer measured it. Editors draw
 * selection boxes from it; it never affects the content hash.
 */
export const SlideLayerBox = z
  .object({
    /** `data-layer` id. */
    id: z.string().min(1).max(64),
    /** `data-type` (`text`, `image`, `shape`, `logo`, `slot`, `group`; empty when missing). */
    type: z.string().max(16),
    role: z.string().max(32).nullable(),
    /** Enclosing layer (a group), `null` on the artboard. */
    parent: z.string().max(64).nullable(),
    x: z.number().finite(),
    y: z.number().finite(),
    w: z.number().finite().min(0),
    h: z.number().finite().min(0),
    /** Painted (not hidden, not zero-sized). */
    visible: z.boolean(),
  })
  .meta({ id: "SlideLayerBox" });
export type SlideLayerBox = z.infer<typeof SlideLayerBox>;

export const MAX_SLIDE_LAYOUT_LAYERS = 200;

/** Layer boxes of one rendered slide, in document order. */
export const SlideLayout = z
  .array(SlideLayerBox)
  .max(MAX_SLIDE_LAYOUT_LAYERS)
  .meta({ id: "SlideLayout" });
export type SlideLayout = z.infer<typeof SlideLayout>;

export const Slide = z
  .object({
    html: z.string(),
    width: z.number().int(),
    height: z.number().int(),
    /** Rendered image of this slide, once the worker has produced it. */
    renderedAssetId: EntityId.nullable(),
    /**
     * Layer boxes measured in the render that produced `renderedAssetId`
     * (`null` until a render stored them; absent from older servers).
     */
    layers: SlideLayout.nullable().optional(),
  })
  .meta({ id: "Slide" });
export type Slide = z.infer<typeof Slide>;

/** Lowercase hex SHA-256. */
export const ContentHash = z.string().regex(/^[0-9a-f]{64}$/, "expected a hex SHA-256 hash");
export type ContentHash = z.infer<typeof ContentHash>;

/**
 * Canonical content hash of a version: SHA-256 over the ordered slides'
 * `{ width, height, html }` (fixed key order, JSON). Rendered assets and the
 * note are not part of it. The server computes it; clients can recompute it
 * to prove which exact design the user looked at before approving.
 */
export async function computeContentHash(
  slides: ReadonlyArray<Pick<SlideInput, "html" | "width" | "height">>,
): Promise<string> {
  const canonical = JSON.stringify(
    slides.map((s) => ({ width: s.width, height: s.height, html: s.html })),
  );
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(canonical));
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
}

export const ContentVersionOrigin = z
  .enum(["generated", "manual_edit", "ai_edit"])
  .meta({ id: "ContentVersionOrigin" });
export type ContentVersionOrigin = z.infer<typeof ContentVersionOrigin>;

/**
 * An editor's own document of a version, beside its slides: `wecra` — the post editor's canvas
 * (Wecra's document: the slides as top-level frames with their layers, auto layout, text and
 * images, as one bundle). A version saved from the canvas has its slides rendered by that
 * editor (the slide HTML shows those renders, so the content hash covers them); the document is
 * what the canvas opens the next time. Not part of the content hash.
 */
export const EditorDocumentKind = z.enum(["wecra"]).meta({ id: "EditorDocumentKind" });
export type EditorDocumentKind = z.infer<typeof EditorDocumentKind>;

/** Mime type of a Wecra document bundle (a zip: the document, its images, meta.json). */
export const WECRA_DOCUMENT_MIME = "application/vnd.wecra.document+zip";

export const EditorDocument = z
  .object({
    kind: EditorDocumentKind,
    /** The bundle, an asset of the content's brand (`WECRA_DOCUMENT_MIME`). */
    assetId: EntityId,
    /** The bundle's format version (1). */
    format: z.number().int().min(1).max(1000),
  })
  .meta({ id: "EditorDocument" });
export type EditorDocument = z.infer<typeof EditorDocument>;

const VersionNote = z.string().max(2_000);

/**
 * The design direction a generated version was built from (the craft layer's choice): its name
 * and layout archetype. Later designs of the brand read the last posts' archetypes so they rotate
 * within the series instead of repeating one. Not part of the content hash.
 */
export const VersionDesign = z
  .object({
    /** The direction's short name ("Kalın manşet, alt imza"). */
    direction: z.string().max(120).nullable(),
    /** The layout archetype id (`typographic-poster`, `split-photo` …). */
    archetype: z.string().max(40).nullable(),
    /** The direction's one memorable move. */
    keyMove: z.string().max(600).nullable().optional(),
    /**
     * The post's category in the brand's series ("Özellik", "Bu haftanın şarkısı" …) as known
     * before the design: the plan's pillar, the title, a song post, or inferred (model / keywords).
     */
    category: z.string().max(80).nullable().optional(),
    categorySource: z.enum(["plan", "title", "song", "model", "keyword"]).nullable().optional(),
  })
  .meta({ id: "VersionDesign" });
export type VersionDesign = z.infer<typeof VersionDesign>;
const RenderedAssetIds = z.array(EntityId.nullable()).max(SLIDE_LIMITS.carousel.max);
/** Empty, or one layout per slide (`null` = not measured). */
const SlideLayouts = z.array(SlideLayout.nullable()).max(SLIDE_LIMITS.carousel.max);

export const ContentVersionNumber = z.coerce.number().int().min(1);

/** Version without slide HTML (list responses). */
export const ContentVersionSummary = z
  .object({
    id: EntityId,
    contentId: EntityId,
    /** 1, 2, 3, ... per content item. */
    version: z.number().int().min(1),
    origin: ContentVersionOrigin,
    contentHash: ContentHash,
    slideCount: z.number().int().min(1),
    note: z.string().nullable(),
    /** Job that produced this version, when it was generated. */
    jobId: EntityId.nullable(),
    /** The design direction it was built from (`null`: none; absent from older servers). */
    design: VersionDesign.nullable().optional(),
    createdAt: Timestamp,
    updatedAt: Timestamp,
  })
  .meta({ id: "ContentVersionSummary" });
export type ContentVersionSummary = z.infer<typeof ContentVersionSummary>;

export const ContentVersion = ContentVersionSummary.extend({
  slides: z.array(Slide),
  /** The editor's document of this version (`null`: none; absent from older servers). */
  editorDocument: EditorDocument.nullable().optional(),
}).meta({ id: "ContentVersion" });
export type ContentVersion = z.infer<typeof ContentVersion>;

export const ContentVersionCreate = z
  .object({
    origin: ContentVersionOrigin,
    /** Ordered slides; the count must fit SLIDE_LIMITS for the content type. */
    slides: z.array(SlideInput).min(1).max(SLIDE_LIMITS.carousel.max),
    note: VersionNote.optional(),
    jobId: EntityId.optional(),
    /** Empty, or exactly one entry per slide (`null` = not rendered yet). */
    renderedAssetIds: RenderedAssetIds.optional(),
    /** Empty, or exactly one layer layout per slide, measured with `renderedAssetIds`. */
    layouts: SlideLayouts.optional(),
    /** The editor's document the slides were rendered from (the post editor's canvas). */
    editorDocument: EditorDocument.optional(),
    /**
     * The post's current version this one was made against. When it is no longer current (another
     * version landed meanwhile) nothing is stored: 409. Absent: the newest write becomes current.
     */
    expectedCurrentVersion: z.number().int().min(1).optional(),
  })
  .meta({ id: "ContentVersionCreate" });
export type ContentVersionCreate = z.input<typeof ContentVersionCreate>;

/**
 * Versions are immutable except for metadata that does not affect the hash:
 * the note, the rendered asset references and their measured layer layouts
 * (renders arrive after creation).
 */
export const ContentVersionUpdate = z
  .object({
    note: VersionNote.nullable().optional(),
    renderedAssetIds: RenderedAssetIds.optional(),
    layouts: SlideLayouts.optional(),
    /** The design direction it was built from (`null` clears it). */
    design: VersionDesign.nullable().optional(),
  })
  .refine(nonEmptyUpdate, "at least one field is required")
  .meta({ id: "ContentVersionUpdate" });
export type ContentVersionUpdate = z.input<typeof ContentVersionUpdate>;

/**
 * The post editor's HTML engine saves an edit of a version (`POST /contents/{id}/versions/{v}/html-edit`):
 * the slides it changed, each as its whole HTML document. The API sanitises them with the same
 * rules as the worker's edit path, keeps every other slide (and its render) as it is, stores a
 * `manual_edit` version and queues the `content.render` job that renders the changed slides and
 * checks the version.
 */
export const ContentHtmlEdit = z
  .object({
    slides: z
      .array(
        z
          .object({
            /** 0-based slide index in the edited version. */
            index: z
              .number()
              .int()
              .min(0)
              .max(SLIDE_LIMITS.carousel.max - 1),
            html: SlideInput.shape.html,
          })
          .strict(),
      )
      .min(1)
      .max(SLIDE_LIMITS.carousel.max)
      .refine(
        (list) => new Set(list.map((s) => s.index)).size === list.length,
        "slide indexes must be unique",
      ),
    note: VersionNote.optional(),
    /**
     * The post's current version the edit was made against. When it is no longer current (another
     * version landed meanwhile) nothing is stored: 409. Absent: the edit becomes current.
     */
    expectedCurrentVersion: z.number().int().min(1).optional(),
  })
  .meta({ id: "ContentHtmlEdit" });
export type ContentHtmlEdit = z.input<typeof ContentHtmlEdit>;

export const ContentHtmlEditResult = z
  .object({
    /** The new version (or the edited one, when nothing changed). */
    version: ContentVersion,
    /** The edit changed nothing once sanitised: no version was stored. */
    unchanged: z.boolean(),
    /** The render job of the new version (`null` when nothing changed). */
    jobId: EntityId.nullable(),
    /** What the sanitiser removed, per slide changed (`[]`: nothing). */
    sanitized: z.array(z.object({ index: z.number().int(), findings: z.number().int() })),
  })
  .meta({ id: "ContentHtmlEditResult" });
export type ContentHtmlEditResult = z.infer<typeof ContentHtmlEditResult>;

export const ContentVersionListQuery = PageQuery;
export type ContentVersionListQuery = z.input<typeof ContentVersionListQuery>;

export const ContentVersionList = pageOf(ContentVersionSummary, "ContentVersionList");
export type ContentVersionList = z.infer<typeof ContentVersionList>;

/** Most version ids one `GET /api/content-versions` takes. */
export const MAX_VERSION_BATCH = 50;

/**
 * `GET /api/content-versions?ids=a,b,c`: several versions (with slides) in one answer, so a list
 * of posts does not cost one request per post. Unknown ids are left out.
 */
export const ContentVersionBatchQuery = z.object({
  ids: z
    .string()
    .min(1)
    .max(MAX_VERSION_BATCH * 130)
    .transform((raw) => [
      ...new Set(
        raw
          .split(",")
          .map((s) => s.trim())
          .filter(Boolean),
      ),
    ])
    .pipe(z.array(EntityId).min(1).max(MAX_VERSION_BATCH)),
});
export type ContentVersionBatchQuery = z.input<typeof ContentVersionBatchQuery>;

export const ContentVersionBatch = z
  .object({ items: z.array(ContentVersion) })
  .meta({ id: "ContentVersionBatch" });
export type ContentVersionBatch = z.infer<typeof ContentVersionBatch>;

// --- Content -----------------------------------------------------------------

const Title = z.string().trim().min(1).max(200);
const Brief = z.string().max(20_000);
const Caption = z.string().max(10_000);
const TargetPlatforms = z
  .array(Platform)
  .max(3)
  .refine((list) => new Set(list).size === list.length, "platforms must be unique");

export const ContentVersionRef = z
  .object({
    id: EntityId,
    version: z.number().int().min(1),
    contentHash: ContentHash,
    /**
     * When the version last changed (its renders and layer layouts arrive after it was created):
     * a client that keeps versions on disk refetches one only when this moved. Absent from older
     * servers.
     */
    updatedAt: Timestamp.optional(),
  })
  .meta({ id: "ContentVersionRef" });
export type ContentVersionRef = z.infer<typeof ContentVersionRef>;

export const ContentApproval = z
  .object({
    versionId: EntityId,
    /** Hash the user approved; must equal the current version's hash. */
    contentHash: ContentHash,
    approvedAt: Timestamp,
  })
  .meta({ id: "ContentApproval" });
export type ContentApproval = z.infer<typeof ContentApproval>;

/**
 * What a post was made from by a conversion (N10): the source post and version, and what it was
 * turned into (`story`, `reel`). Shown as "Kaynak: … postu" on the new post.
 */
export const ContentSource = z
  .object({
    contentId: EntityId,
    version: z.number().int().min(1),
    kind: z.enum(["story", "reel"]),
  })
  .meta({ id: "ContentSource" });
export type ContentSource = z.infer<typeof ContentSource>;

/** How a post was sent to the brand's customers: for their approval, or only so they see it. */
export const ClientShareMode = z.enum(["approval", "info"]).meta({ id: "ClientShareMode" });
export type ClientShareMode = z.infer<typeof ClientShareMode>;

/** The customer's decision on the version they were sent (`pending` until they decide). */
export const ClientShareState = z
  .enum(["pending", "approved", "changes_requested"])
  .meta({ id: "ClientShareState" });
export type ClientShareState = z.infer<typeof ClientShareState>;

/**
 * Who recorded the customer's decision: `client` (the customer, in their app) or `agency` (a
 * verbal approval the owner / an Admin recorded: "Müşteri onayladı (sözlü)"). null: no decision.
 */
export const ClientDecisionSource = z
  .enum(["client", "agency"])
  .meta({ id: "ClientDecisionSource" });
export type ClientDecisionSource = z.infer<typeof ClientDecisionSource>;

/**
 * The post's customer share in the owner's lists (`Content.clientShare`): what the brand's
 * customers were sent and what they decided, read in the same query as the list (no request per
 * card). Refetch on `studio.changed` with `client-shares`.
 */
export const ContentClientShare = z
  .object({
    mode: ClientShareMode,
    state: ClientShareState,
    /** The post has a newer version than the one sent ("Yeni sürüm müşteriye gitmedi"). */
    stale: z.boolean(),
    sharedAt: Timestamp,
    decidedAt: Timestamp.nullable(),
    decisionSource: ClientDecisionSource.nullable(),
    /**
     * false: only a verbal approval was recorded on a post never sent; the customers do not see
     * it (it becomes visible once the agency approves / schedules it, like any settled post).
     */
    /** Shown to the customers automatically (the agency settled the post; nobody sent it). */
    automatic: z.boolean(),
    visible: z.boolean(),
    /** Customer notes (comments, change requests) after the agency's last note on the post. */
    unansweredNotes: z.number().int().min(0),
  })
  .meta({ id: "ContentClientShare" });
export type ContentClientShare = z.infer<typeof ContentClientShare>;

export const Content = z
  .object({
    id: EntityId,
    brandId: EntityId,
    type: ContentType,
    title: z.string(),
    /** The brief / prompt the content was (or will be) generated from. */
    brief: z.string(),
    status: ContentStatus,
    targetPlatforms: z.array(Platform),
    caption: z.string(),
    /** Latest version; `null` until the first version is added. */
    currentVersion: ContentVersionRef.nullable(),
    /** Set while the content is approved (or scheduled/publishing/published/failed). */
    approval: ContentApproval.nullable(),
    createdAt: Timestamp,
    updatedAt: Timestamp,
    /**
     * Set while the post is in the trash ("Silinenler"): `POST /api/contents/{id}/restore` brings
     * it back; `TRASH_RETENTION_DAYS` after this moment it is purged with its files. Absent from
     * older servers (= not deleted).
     */
    deletedAt: Timestamp.nullable().optional(),
    /** The brand template the post was made from (N9; null: none; absent from older servers). */
    templateId: EntityId.nullable().optional(),
    /** The post this one was converted from (N10; null: none; absent from older servers). */
    source: ContentSource.nullable().optional(),
    /**
     * First comment, alt texts, location, collaborators, people tags, Reels cover (N13; null:
     * none; absent from older servers). Set with `PUT /api/contents/{id}/publish-details`.
     */
    publishDetails: PublishDetails.nullable().optional(),
    /**
     * Manual place in the profile grid (`compareGridOrder`, grid-order.ts; null: never ordered,
     * placed by its day / creation time; absent from older servers = null).
     */
    gridPosition: z.number().int().nullable().optional(),
    /**
     * Approval requests of this post still waiting for the owner (`ApprovalRequest`); above 0 the
     * post shows as "Onay bekliyor". Always sent by this server; absent from older ones (= 0).
     */
    pendingApprovals: z.number().int().min(0).optional(),
    /**
     * What the brand's customers were sent and decided (null: never sent). Sent by the list and
     * the single post of this server; absent from other answers and older servers (= unknown).
     */
    clientShare: ContentClientShare.nullable().optional(),
  })
  .meta({ id: "Content" });
export type Content = z.infer<typeof Content>;

export const ContentCreate = z
  .object({
    brandId: EntityId,
    type: ContentType,
    title: Title,
    brief: Brief.default(""),
    targetPlatforms: TargetPlatforms.default([]),
    caption: Caption.default(""),
  })
  .meta({ id: "ContentCreate" });
export type ContentCreate = z.input<typeof ContentCreate>;

/**
 * `title` and `brief` can change at any time. Changing `caption` or
 * `targetPlatforms` revokes an existing approval (back to `draft`, pending
 * schedules cancelled) and is refused while publishing or published.
 */
export const ContentUpdate = z
  .object({
    title: Title.optional(),
    brief: Brief.optional(),
    targetPlatforms: TargetPlatforms.optional(),
    caption: Caption.optional(),
  })
  .refine(nonEmptyUpdate, "at least one field is required")
  .meta({ id: "ContentUpdate" });
export type ContentUpdate = z.input<typeof ContentUpdate>;

export const ContentApprove = z
  .object({
    hash: ContentHash,
    /**
     * The user saw the version's check results (failures, or no finished run yet) and approves
     * anyway. Without it the API refuses (409 `conflict`, a Turkish message about "kontroller")
     * while the latest run of that version holds approval back or no run has finished yet and
     * the brand has checks switched on.
     */
    acknowledgeChecks: z.boolean().optional(),
  })
  .meta({
    id: "ContentApprove",
    description:
      "Approve the current version, identified by its hash. `acknowledgeChecks`: approve " +
      "although its checks did not pass (or have not finished).",
  });
export type ContentApprove = z.input<typeof ContentApprove>;

export const ContentTransition = z
  .object({ to: z.enum(["draft", "in_review", "approved"]) })
  .meta({ id: "ContentTransition" });
export type ContentTransition = z.input<typeof ContentTransition>;

/**
 * `POST /api/contents/{id}/duplicate`: a new draft with the same brief, caption,
 * platforms and a copy of the current version (slides, renders, layouts, editor document).
 * Approval and schedules are not copied.
 */
export const ContentDuplicate = z
  .object({
    /** Default: the original title with " (kopya)". */
    title: Title.optional(),
  })
  .meta({ id: "ContentDuplicate" });
export type ContentDuplicate = z.input<typeof ContentDuplicate>;

/**
 * `POST /api/contents/{id}/versions/{version}/restore`: add a new version that is
 * an exact copy of an older one (same slides, so the same hash; renders,
 * layouts and the editor document are reused). Like any new version it returns the content to draft.
 */
export const ContentVersionRestore = z
  .object({
    /** Default: "vN geri yüklendi." */
    note: VersionNote.optional(),
  })
  .meta({ id: "ContentVersionRestore" });
export type ContentVersionRestore = z.input<typeof ContentVersionRestore>;

export const ContentListQuery = PageQuery.extend({
  ...SyncQuery.shape,
  brandId: EntityId.optional(),
  status: ContentStatus.optional(),
  type: ContentType.optional(),
  /** Trashed posts: left out by default (`exclude`), `only` lists "Silinenler". */
  deleted: TrashFilter.optional(),
  /** Posts converted from this one (N10). */
  sourceContentId: EntityId.optional(),
  /** Posts made from this template (N9). */
  templateId: EntityId.optional(),
  /** Search: every word must appear in the title, brief or caption (Turkish-insensitive). */
  q: z.string().trim().max(200).optional(),
});
export type ContentListQuery = z.input<typeof ContentListQuery>;

/**
 * `DELETE /api/contents/{id}`: moves the post to the trash (undo with `/restore`). `permanent`:
 * removes a post that is already in the trash for good, with its files.
 */
export const ContentDeleteQuery = z.object({ permanent: z.stringbool().optional() });
export type ContentDeleteQuery = z.input<typeof ContentDeleteQuery>;

export const ContentList = syncPageOf(Content, "ContentList");
export type ContentList = z.infer<typeof ContentList>;
