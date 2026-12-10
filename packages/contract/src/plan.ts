import { z } from "zod";
import {
  AgentEffort,
  AgentModel,
  EntityId,
  PageQuery,
  Platform,
  SyncQuery,
  syncPageOf,
  Timestamp,
} from "./common.ts";
import { ContentType } from "./content.ts";
import {
  ChosenPicture,
  DeviceFrameRequest,
  GenerationEngine,
  GenerationVariants,
  SlotImageRequest,
} from "./generation.ts";
import { Job, JobStatus } from "./job.ts";
import { ReelGenerateOptions } from "./reel.ts";
import { RepurposeSpec, TemplateFill } from "./template.ts";
import { EngineSource } from "./worker-features.ts";

/*
 * Content plans (task A2). The chat agent proposes a plan for a period
 * (typically a month): one item per post with date, platforms, type, title,
 * brief, pillar and what kind of image it needs. The user edits, accepts or
 * rejects it. Accepting creates one draft content item per plan item (no
 * generation yet); generation is requested separately and creates
 * `content.generate` jobs whose payload is `ContentGeneratePayload` below.
 */

/** `YYYY-MM-DD` calendar date (no time zone; the brand's local calendar). */
export const IsoDate = z.iso.date();
export type IsoDate = z.infer<typeof IsoDate>;

/** What a plan item expects for its image slot(s) (PLAN.md §5 "Görsel yuvaları"). */
export const ImageSlotExpectation = z
  .enum(["none", "user_upload", "ai_generate"])
  .meta({ id: "ImageSlotExpectation" });
export type ImageSlotExpectation = z.infer<typeof ImageSlotExpectation>;

export const PlanStatus = z
  .enum(["draft", "proposed", "accepted", "rejected", "superseded"])
  .meta({ id: "PlanStatus" });
export type PlanStatus = z.infer<typeof PlanStatus>;

/**
 * Plan lifecycle. The server refuses anything else with 409 `invalid_transition`.
 *
 *   draft     -> proposed (agent) | rejected (user) | superseded (newer plan in the conversation)
 *   proposed  -> accepted (user, by revision) | rejected (user) | superseded
 *   accepted, rejected, superseded: final
 *
 * Edits (user PATCH or the agent replacing its own proposal) are allowed only
 * in `draft` and `proposed` and bump `revision`.
 */
export const PLAN_TRANSITIONS = {
  draft: ["proposed", "rejected", "superseded"],
  proposed: ["accepted", "rejected", "superseded"],
  accepted: [],
  rejected: [],
  superseded: [],
} as const satisfies Record<PlanStatus, readonly PlanStatus[]>;

export function canTransitionPlan(from: PlanStatus, to: PlanStatus): boolean {
  return (PLAN_TRANSITIONS[from] as readonly PlanStatus[]).includes(to);
}

/** Statuses in which a plan can still be edited. */
export const EDITABLE_PLAN_STATUSES = ["draft", "proposed"] as const satisfies PlanStatus[];
export function isPlanEditable(status: PlanStatus): boolean {
  return (EDITABLE_PLAN_STATUSES as readonly PlanStatus[]).includes(status);
}

/**
 * Item status:
 * - `planned`: part of an open plan (or of a rejected / superseded one);
 * - `accepted`: the plan was accepted and a draft content item was created (`contentId`);
 * - `skipped`: left out when the plan was accepted.
 * Generation progress is reported separately in `PlanItem.generation`.
 */
export const PlanItemStatus = z
  .enum(["planned", "accepted", "skipped"])
  .meta({ id: "PlanItemStatus" });
export type PlanItemStatus = z.infer<typeof PlanItemStatus>;

export const MAX_PLAN_ITEMS = 60;
/** Longest plan period, inclusive (a quarter). */
export const MAX_PLAN_PERIOD_DAYS = 92;

const PlanTitle = z.string().trim().max(200);
const PlanSummary = z.string().max(20_000);
const ItemTitle = z.string().trim().min(1).max(200);
const ItemBrief = z.string().max(20_000);
const Pillar = z.string().trim().min(1).max(120);
/** The post's planned opening line (N6); compared with earlier hooks so they do not repeat. */
const Hook = z.string().trim().min(1).max(300);
const ImageBrief = z.string().max(4_000);
/** Most products one plan item names (the picture line takes at most 4). */
export const MAX_PLAN_ITEM_PRODUCTS = 4;
const PlanItemProducts = z
  .array(EntityId)
  .max(MAX_PLAN_ITEM_PRODUCTS)
  .refine((list) => new Set(list).size === list.length, "products must be unique");
const ImageView = z.string().trim().max(80);
const ItemPlatforms = z
  .array(Platform)
  .min(1)
  .max(3)
  .refine((list) => new Set(list).size === list.length, "platforms must be unique");

/** A plan item as the agent or the user writes it. `id` only when editing an existing item. */
export const PlanItemInput = z
  .object({
    id: EntityId.optional(),
    /** Planned publication day; must fall inside the plan period. */
    date: IsoDate.nullable().default(null),
    platforms: ItemPlatforms,
    contentType: ContentType,
    title: ItemTitle,
    brief: ItemBrief.default(""),
    /** Content pillar / theme, e.g. "ürün tanıtımı", "sezon ipuçları". */
    pillar: Pillar.nullable().default(null),
    /** Planned opening line (hook) of the post. */
    hook: Hook.nullable().default(null),
    imageSlot: ImageSlotExpectation.default("none"),
    /** What the image should show (for the user's upload or the image model). */
    imageBrief: ImageBrief.nullable().default(null),
    /** A brand template (N9) the post is made from: its layout stays, the AI fills its fields. */
    templateId: EntityId.nullable().optional(),
    /**
     * Products of the brand the post is about (`@ürün` mentions): their facts go to the designer
     * and an AI picture shows them (reference photos, exact description, check). Editing an
     * existing item without the field keeps its products.
     */
    productIds: PlanItemProducts.optional(),
    /** The products' side the AI picture shows ("sol", "arka"…); null: any. Kept like `productIds`. */
    imageView: ImageView.nullable().optional(),
    /**
     * Whether Studio designs the post. `false`: the user brings the finished post (image and
     * caption) and uploads it to the draft; a plain generation request skips it (`manual`).
     * Absent: `true` for a new item; an edit keeps the item's value.
     */
    generate: z.boolean().optional(),
  })
  .meta({ id: "PlanItemInput" });
export type PlanItemInput = z.input<typeof PlanItemInput>;

/** Generation state of an accepted item, read from its latest `content.generate` job. */
export const PlanItemGeneration = z
  .object({
    jobId: EntityId,
    status: JobStatus,
    error: z.string().nullable(),
  })
  .meta({ id: "PlanItemGeneration" });
export type PlanItemGeneration = z.infer<typeof PlanItemGeneration>;

/**
 * A near-duplicate of a plan item (N6), found when the plan was written: a post of the brand's
 * last months, an item of another plan, something rejected or deleted, or another item of the
 * same plan. See `planItemSimilarities` (planning.ts) and `similarLabel`.
 */
export const PlanItemSimilar = z
  .object({
    kind: z.enum(["post", "planned", "rejected", "skipped", "deleted", "same_plan"]),
    /** The post (kinds `post`, `deleted`, and items that became posts). */
    contentId: EntityId.nullable(),
    /** The other plan item (kinds `planned`, `rejected`, `skipped`, `same_plan`). */
    planItemId: EntityId.nullable(),
    title: z.string(),
    date: IsoDate.nullable(),
    /** What matched: the topic (title), the opening line (hook) or the whole message. */
    field: z.enum(["title", "hook", "topic"]),
    /** Jaccard similarity of the compared texts, 0–1. */
    score: z.number().min(0).max(1),
  })
  .meta({ id: "PlanItemSimilar" });
export type PlanItemSimilar = z.infer<typeof PlanItemSimilar>;

export const PlanItem = z
  .object({
    id: EntityId,
    planId: EntityId,
    /** 0-based order inside the plan. */
    position: z.number().int().min(0),
    date: IsoDate.nullable(),
    platforms: z.array(Platform),
    contentType: ContentType,
    title: z.string(),
    brief: z.string(),
    pillar: z.string().nullable(),
    /** Planned opening line (absent from older servers). */
    hook: z.string().nullable().default(null),
    imageSlot: ImageSlotExpectation,
    imageBrief: z.string().nullable(),
    /** The brand template the post is made from (null: designed anew; absent from older servers). */
    templateId: EntityId.nullable().optional(),
    /** Products the post is about (`@ürün`); empty for older items and servers. */
    productIds: z.array(EntityId).default([]),
    /** The products' side the AI picture shows (null: any; absent from older servers). */
    imageView: z.string().nullable().default(null),
    /**
     * `false`: the user brings the finished post; Studio does not design it unless asked for
     * this item by name (`itemIds` + `force`). Absent from older servers: `true`.
     */
    generate: z.boolean().optional(),
    status: PlanItemStatus,
    /** Near-duplicates found when the item was written (absent from older servers). */
    similar: z.array(PlanItemSimilar).default([]),
    /** Draft content item created when the plan was accepted (null if it was deleted since). */
    contentId: EntityId.nullable(),
    /** Latest generation request for this item, if any. */
    generation: PlanItemGeneration.nullable(),
    createdAt: Timestamp,
    updatedAt: Timestamp,
  })
  .meta({ id: "PlanItem" });
export type PlanItem = z.infer<typeof PlanItem>;

/** The user makes this item's post by hand: Studio does not design it unless asked by name. */
export function isHandMadeItem(item: { generate?: boolean | undefined }): boolean {
  return item.generate === false;
}

export const Plan = z
  .object({
    id: EntityId,
    brandId: EntityId,
    /** Conversation the plan was proposed in (null for plans made elsewhere). */
    conversationId: EntityId.nullable(),
    /** Agent run that proposed the plan. */
    runId: EntityId.nullable(),
    title: z.string(),
    /** Inclusive period, e.g. 2026-12-01 .. 2026-12-31 for a monthly plan. */
    periodStart: IsoDate,
    periodEnd: IsoDate,
    status: PlanStatus,
    summary: z.string(),
    /**
     * Bumped by every edit. Accepting and editing require the revision the
     * user looked at, so a concurrent change by the agent is never accepted blind.
     */
    revision: z.number().int().min(1),
    /** When the plan was accepted or rejected. */
    decidedAt: Timestamp.nullable(),
    rejectionReason: z.string().nullable(),
    items: z.array(PlanItem),
    createdAt: Timestamp,
    updatedAt: Timestamp,
  })
  .meta({ id: "Plan" });
export type Plan = z.infer<typeof Plan>;

function daysBetween(start: string, end: string): number {
  return Math.round(
    (Date.parse(`${end}T00:00:00Z`) - Date.parse(`${start}T00:00:00Z`)) / 86_400_000,
  );
}

/** Period check shared by the server and clients; returns an error message or null. */
export function checkPlanPeriod(
  periodStart: string,
  periodEnd: string,
  itemDates: ReadonlyArray<string | null | undefined> = [],
): string | null {
  const span = daysBetween(periodStart, periodEnd);
  if (span < 0) return "periodEnd must not be before periodStart";
  if (span + 1 > MAX_PLAN_PERIOD_DAYS) return `a plan covers at most ${MAX_PLAN_PERIOD_DAYS} days`;
  for (const date of itemDates) {
    if (date && (date < periodStart || date > periodEnd)) {
      return `item date ${date} is outside the plan period`;
    }
  }
  return null;
}

/** `"2026-12"` -> `{ periodStart: "2026-12-01", periodEnd: "2026-12-31" }`. */
export function monthPeriod(month: string): { periodStart: string; periodEnd: string } {
  const match = /^(\d{4})-(\d{2})$/.exec(month);
  const year = Number(match?.[1]);
  const mon = Number(match?.[2]);
  if (!match || mon < 1 || mon > 12) throw new Error(`expected YYYY-MM, got ${month}`);
  const last = new Date(Date.UTC(year, mon, 0)).getUTCDate();
  return {
    periodStart: `${match[1]}-${match[2]}-01`,
    periodEnd: `${match[1]}-${match[2]}-${last}`,
  };
}

const PlanItems = z.array(PlanItemInput).min(1).max(MAX_PLAN_ITEMS);

/** User edit of a draft/proposed plan. `items` replaces the list: items with `id` are kept/updated, others created, missing ones removed. */
export const PlanUpdate = z
  .object({
    revision: z.number().int().min(1),
    title: PlanTitle.optional(),
    summary: PlanSummary.optional(),
    periodStart: IsoDate.optional(),
    periodEnd: IsoDate.optional(),
    items: PlanItems.optional(),
  })
  .refine(
    (v) => [v.title, v.summary, v.periodStart, v.periodEnd, v.items].some((x) => x !== undefined),
    "at least one field besides revision is required",
  )
  .meta({ id: "PlanUpdate" });
export type PlanUpdate = z.input<typeof PlanUpdate>;

export const PlanAccept = z
  .object({
    /** The revision the user reviewed; must equal the plan's current revision. */
    revision: z.number().int().min(1),
    /** Items to leave out; they become `skipped` and get no content item. */
    skipItemIds: z.array(EntityId).max(MAX_PLAN_ITEMS).default([]),
  })
  .meta({ id: "PlanAccept" });
export type PlanAccept = z.input<typeof PlanAccept>;

export const PlanReject = z
  .object({ reason: z.string().max(2_000).optional() })
  .meta({ id: "PlanReject" });
export type PlanReject = z.input<typeof PlanReject>;

/**
 * `POST /api/plans/{id}/generate` (U2, N3).
 *
 * Without `itemIds` only the items that still need a design are queued: accepted items whose post
 * has no successful generation yet (no design), or whose last generation failed or was stopped —
 * and never a post the user edited, uploaded or approved since, nor an item the user makes
 * by hand (`generate: false`). Everything else comes back in `skipped`.
 *
 * With `itemIds` the named items are queued. An item whose post already has a design (its last
 * generation succeeded) or that the user makes by hand (`generate: false`) needs `force`; a post with hand / AI edits or an approval (it would be
 * replaced by the new design, the approval revoked and pending schedules cancelled) needs
 * `overwriteEdits` as well, which a client sends only after the user confirmed. Published or
 * publishing posts are never regenerated.
 */
export const PlanGenerate = z
  .object({
    /** Items to generate; omitted = the items that still need a design (see above). */
    itemIds: z.array(EntityId).min(1).max(MAX_PLAN_ITEMS).optional(),
    /** Extra instructions for this generation round. */
    instructions: z.string().max(4_000).optional(),
    /** Model for the generation jobs; copied into each job's payload. */
    model: AgentModel.optional(),
    /** Reasoning effort for the generation jobs; copied into each job's payload. */
    effort: AgentEffort.optional(),
    /** With `itemIds`: regenerate items whose post already has a design, or design a hand-made one. */
    force: z.boolean().optional(),
    /** With `force`: the user confirmed replacing edited or approved posts. */
    overwriteEdits: z.boolean().optional(),
    /**
     * Design engine for these posts (default: the brand's `defaultEngine`, else `wecra` — a
     * Reel item `html`: `resolveGenerationEngine`). All four engines run; one that is not ready
     * is refused with "Bu motor henüz hazır değil".
     */
    engine: GenerationEngine.optional(),
    /**
     * Fill the AI image slots of these posts through the product-image line (the owner consented
     * to the paid generation); copied into the payload of every item whose `imageSlot` is
     * `ai_generate`. Each item's own `productIds` / `imageView` fill `productIds` / `view` when
     * the request names none.
     */
    slotImage: SlotImageRequest.optional(),
    /**
     * A device frame these posts must (or must not) use (the owner's "cihaz çerçevesi kullan");
     * copied into every item's payload (`DeviceFrameRequest`).
     */
    deviceFrame: DeviceFrameRequest.optional(),
  })
  .meta({ id: "PlanGenerate" });
export type PlanGenerate = z.input<typeof PlanGenerate>;

/**
 * Why an item was not queued:
 * - `generating`: a generation is queued or running;
 * - `generated`: its post already has a design (regenerate with `itemIds` + `force`);
 * - `edited`: its post was edited by hand or by the AI after generation;
 * - `approved`: its post is approved or scheduled;
 * - `published`: its post is publishing or published;
 * - `no_content`: its post was deleted (or the item was never accepted);
 * - `manual`: the user makes this post by hand (`generate: false`); it is never designed by default.
 */
export const PlanGenerateSkipReason = z
  .enum(["generating", "generated", "edited", "approved", "published", "no_content", "manual"])
  .meta({ id: "PlanGenerateSkipReason" });
export type PlanGenerateSkipReason = z.infer<typeof PlanGenerateSkipReason>;

export const PlanGenerateSkip = z
  .object({ itemId: EntityId, reason: PlanGenerateSkipReason })
  .meta({ id: "PlanGenerateSkip" });
export type PlanGenerateSkip = z.infer<typeof PlanGenerateSkip>;

export const PlanGenerateResult = z
  .object({
    plan: Plan,
    /** The `content.generate` jobs created now (empty when every item is already generating). */
    jobs: z.array(Job),
    /** Accepted items left alone this round, with the reason (absent from older servers). */
    skipped: z.array(PlanGenerateSkip).default([]),
  })
  .meta({ id: "PlanGenerateResult" });
export type PlanGenerateResult = z.infer<typeof PlanGenerateResult>;

// --- item edits (N2: the plan page) ------------------------------------------------------

/**
 * `PATCH /api/plans/{id}/items/{itemId}`: edit one item. In a draft / proposed plan this is a
 * plan edit (the revision goes up). In an accepted plan it also updates the item's draft post
 * (title, brief, platforms; the type only while the post has no design yet); the post's own
 * edits are never touched otherwise. Rejected and superseded plans are final (409).
 */
export const PlanItemPatch = z
  .object({
    date: IsoDate.nullable().optional(),
    platforms: ItemPlatforms.optional(),
    contentType: ContentType.optional(),
    title: ItemTitle.optional(),
    brief: ItemBrief.optional(),
    pillar: Pillar.nullable().optional(),
    hook: Hook.nullable().optional(),
    imageSlot: ImageSlotExpectation.optional(),
    imageBrief: ImageBrief.nullable().optional(),
    templateId: EntityId.nullable().optional(),
    productIds: PlanItemProducts.optional(),
    imageView: ImageView.nullable().optional(),
    generate: z.boolean().optional(),
  })
  .refine((v) => Object.values(v).some((x) => x !== undefined), "at least one field is required")
  .meta({ id: "PlanItemPatch" });
export type PlanItemPatch = z.input<typeof PlanItemPatch>;

/**
 * `POST /api/plans/{id}/items`: add an item at the end. In an accepted plan it is accepted at
 * once and gets its draft post (no generation yet).
 */
export const PlanItemCreate = PlanItemInput.omit({ id: true }).meta({ id: "PlanItemCreate" });
export type PlanItemCreate = z.input<typeof PlanItemCreate>;

/** `DELETE /api/plans/{id}/items/{itemId}`. */
export const PlanItemRemoveResult = z
  .object({
    plan: Plan,
    /**
     * The item's post when it had no design yet and went to the trash with the item (restorable
     * from "Silinenler"); a post with a design stays on the board, only the plan forgets it.
     */
    trashedContentId: EntityId.nullable(),
  })
  .meta({ id: "PlanItemRemoveResult" });
export type PlanItemRemoveResult = z.infer<typeof PlanItemRemoveResult>;

export const PlanListQuery = PageQuery.extend({
  ...SyncQuery.shape,
  brandId: EntityId.optional(),
  conversationId: EntityId.optional(),
  status: PlanStatus.optional(),
});
export type PlanListQuery = z.input<typeof PlanListQuery>;

export const PlanList = syncPageOf(Plan, "PlanList");
export type PlanList = z.infer<typeof PlanList>;

// --- content.generate payload ------------------------------------------------------

/**
 * Payload of a `content.generate` job (consumed by the worker, task A4).
 *
 * Plan generation (`POST /api/plans/{id}/generate`) always fills every field
 * it knows. `POST /api/jobs` does not enforce this schema yet (older callers
 * send a subset), so `brandId` / `contentId` are optional here: the job row's
 * `brandId` / `contentId` are authoritative. Use `parseContentGenerateJob` to
 * get a payload with both ids filled in from the job.
 */
export const ContentGeneratePayload = z
  .object({
    brandId: EntityId.optional(),
    contentId: EntityId.optional(),
    title: z.string().max(200).optional(),
    /** What to make. */
    brief: z.string().max(20_000),
    /** Content type (`post`, `carousel`, ...). */
    type: ContentType.optional(),
    targetPlatforms: z.array(Platform).max(3).optional(),
    /** Version number to start from (regeneration / edit); absent = from scratch. */
    baseVersion: z.number().int().min(1).optional(),
    /** Image slot expectation: leave a slot for the user, ask the image model, or no image. */
    imageSlot: ImageSlotExpectation.optional(),
    imageBrief: z.string().max(4_000).nullable().optional(),
    /** Present when the content comes from a plan. */
    planItem: z
      .object({
        planId: EntityId,
        itemId: EntityId,
        date: IsoDate.nullable(),
        pillar: z.string().nullable(),
      })
      .optional(),
    /** Conversation to report into (the agent may add a `content_ref` part there). */
    conversationId: EntityId.optional(),
    /** Approved brand profile version current when the job was created. */
    brandProfileVersion: z.number().int().min(1).optional(),
    /** Extra instructions from the user for this round. */
    instructions: z.string().max(4_000).optional(),
    /** Model the user picked; absent = the worker's default. */
    model: AgentModel.optional(),
    /** Reasoning effort the user picked; absent = the worker's default. */
    effort: AgentEffort.optional(),
    /** Reel options (recipe, footage, audio, length, a ready spec); reels only. */
    reel: ReelGenerateOptions.optional(),
    /**
     * Fill a brand template (N9): the template's layout exactly, only its fields' texts and
     * pictures change (HTML: layer patches; canvas: a `canvas.apply` job on a copy of its document).
     */
    template: TemplateFill.optional(),
    /** Convert a post (N10): its texts and pictures become a story or a Reels. */
    repurpose: RepurposeSpec.optional(),
    /**
     * Design engine (docs/URETIM-RESIM.md). Absent = `html`. `html` and `wecra` (a blank Wecra
     * document designed with Wecra's operations by the Mac's canvas runner) run today; the worker
     * fails the job with "Bu motor henüz hazır değil" for the others (never falls back).
     */
    engine: GenerationEngine.optional(),
    /**
     * How `engine` was chosen: the request named it, the brand's default, or nobody did (the
     * default engine). A Wecra post nobody chose Wecra for may be made with HTML by the cloud
     * worker while the Mac is off (worker-features.ts); one the owner or the brand chose waits
     * for the Mac. Absent (older producers): treated as chosen.
     */
    engineSource: EngineSource.optional(),
    /** How many variants the owner asked for in this request (each is its own post and job). */
    variants: GenerationVariants.optional(),
    /** Which of the `variants` this job makes (1-based). */
    variantIndex: GenerationVariants.optional(),
    /** Products of the brand the post is about (`@ürün` mentions); their facts go to the designer. */
    productIds: z.array(EntityId).max(8).optional(),
    /**
     * Fill the design's AI image slot through the product-image line once the version is stored
     * (HTML engine; only after the owner consented to the paid generation).
     */
    slotImage: SlotImageRequest.optional(),
    /** The picture the owner chose for this post (made earlier in the chat, or uploaded). */
    picture: ChosenPicture.optional(),
    /**
     * A device frame the design must (`required: true`) or must not (`false`) use: the owner's
     * request in the chat, or the brand's series requirement (`source: "series"`). Absent: the
     * engine's own choice. Every engine honours it (`DeviceFrameRequest`).
     */
    deviceFrame: DeviceFrameRequest.optional(),
  })
  .meta({ id: "ContentGeneratePayload" });
export type ContentGeneratePayload = z.infer<typeof ContentGeneratePayload>;

export type ContentGenerateJobInput = ContentGeneratePayload & {
  brandId: string;
  contentId: string;
};

export type ContentGenerateParseResult =
  | { ok: true; payload: ContentGenerateJobInput }
  | { ok: false; error: string };

/** Validate a `content.generate` job's payload, taking brand/content ids from the job row. */
export function parseContentGenerateJob(job: {
  payload: Record<string, unknown>;
  brandId?: string | undefined;
  contentId?: string | undefined;
}): ContentGenerateParseResult {
  const parsed = ContentGeneratePayload.safeParse(job.payload);
  if (!parsed.success) return { ok: false, error: z.prettifyError(parsed.error) };
  const brandId = job.brandId ?? parsed.data.brandId;
  const contentId = job.contentId ?? parsed.data.contentId;
  if (!brandId || !contentId) return { ok: false, error: "brandId and contentId are required" };
  return { ok: true, payload: { ...parsed.data, brandId, contentId } };
}
