import { z } from "zod";
import { ClaudeAccount, GeminiAccount } from "./agent.ts";
import { AiProviderStatus } from "./ai.ts";
import { MediaAnalyzePayload } from "./asset-analysis.ts";
import { BrandSkillDraftPayload } from "./brand-skill.ts";
import {
  AgentEffort,
  AgentModel,
  EntityId,
  jsonWithin,
  PageQuery,
  Platform,
  pageOf,
  Timestamp,
} from "./common.ts";
import { ContentVersionOrigin, MAX_ARTBOARD_PX, SLIDE_LIMITS } from "./content.ts";
import { ContentCheckPayload } from "./content-check.ts";
import { CommentsSuggestPayload, CommentsSyncPayload, InsightsSyncPayload } from "./engagement.ts";
import { ApprovalTarget, MAX_IMAGE_VARIANTS } from "./generation.ts";
import { ImageZone } from "./image-zone.ts";
import { InstagramImportPayload } from "./instagram-import.ts";
import { MusicAnalyzePayload, MusicGeneratePayload } from "./music.ts";
import { ReelSpecPatch } from "./reel.ts";
import { ImageOccasion } from "./special-days.ts";
import { ToolInstallPayload, ToolStatus, ToolUninstallPayload } from "./tools.ts";
import { CanvasImportPayload } from "./wecra-import.ts";

export const JobId = z.string().min(1).max(128);
export type JobId = z.infer<typeof JobId>;

/**
 * Known job types. Extend this enum as the worker learns new work.
 * - `demo.echo` exists only to prove the hub <-> worker round trip.
 * - `content.generate`, `content.render`, `brand.analyze` are reserved for
 *   the generation pipeline (F1-3) and brand profiling (F1-4); their payload
 *   schemas are defined by those tasks. Until then the payload is free-form.
 *   (`ContentGeneratePayload` in plan.ts describes what plan generation sends.)
 * - `image.generate` generates visual assets via Gemini image models.
 * - `image.layers` ("Katmanlara ayır") splits one picture of the brand's media into full-canvas
 *   layers with the Gemini image model (`ImageLayersPayload`): each layer becomes its own asset
 *   (`ImageLayersOutput`); the editor puts them on the canvas itself.
 * - `image.edit` ("Alanı düzelt") redraws the masked area of one picture from a prompt with the
 *   Gemini image model (`ImageEditPayload`): the edited picture becomes an asset
 *   (`ImageEditOutput`); the post editor keeps only the inside of its own lasso. Its `mode` also
 *   runs the post editor's other AI image tools on the same model (`ImageEditMode`: erase,
 *   remove the background, upscale, expand, edit with a prompt, make a picture).
 * - `image.segment` ("Nesne seçimi") finds the objects of one picture of the brand's media with
 *   Apple's Vision on the Mac (`ImageSegmentPayload`, free) and returns one pixel mask per object
 *   (`ImageSegmentOutput`); nothing is stored.
 * - `schedule.publish` publishes a due schedule from the local worker.
 * - `chat.turn` runs one agent turn of a conversation (A2). Only the API
 *   creates it (when a user message or answer arrives); `POST /api/jobs`
 *   refuses it. Payload: `ChatTurnPayload`.
 * - `brand.skill_draft` drafts a brand skill with AI (`BrandSkillDraftPayload`).
 * - `content.check` runs the generation checks on a version and fixes the fixable findings on
 *   request (`ContentCheckPayload`, roadmap 13).
 * - `canvas.read` / `canvas.apply` read and edit a canvas version's Wecra document (S1) with
 *   Wecra's own design operations. They run in the Mac app's hidden canvas runner (Wecra's
 *   engine, in an Electron page), not in the worker: `CANVAS_JOB_TYPES`. `canvas.create` makes a
 *   post's version from a blank Wecra document (one frame per slide), optionally designed at once
 *   with the same operations (the Wecra engine's first pass, "Boş tuvalden yeni post").
 * - `canvas.session` is the Wecra engine's design loop (`CanvasSessionPayload`): the runner keeps
 *   a blank Wecra document open while the design agent works on it with Wecra's own tools (one
 *   call at a time, read back as it goes), then stores it as the post's version. Created by the
 *   worker only; its calls usually go straight to the Mac app (`endpoint`), not through the hub.
 * - `canvas.import` ("Wecra dosyasından aktar", wecra-import.ts) brings the designs of a Wecra
 *   file on this Mac into the brand's posts as their Wecra versions (one job for the brand: it
 *   names no post). It runs in the canvas runner too.
 * - `image.batch_submit` ("Ucuz ama yavaş", Faz 5) sends a plan post's AI pictures to the Gemini
 *   Batch API at half price (`ImageBatchSubmitPayload`); the Mac's worker queues their
 *   `image.generate` jobs when the batch ends. Queued by the worker after a post's design.
 * - `content.details` ("Bilgileri üret") writes a post's caption, hashtags, title and publish
 *   details from its rendered design, never touching the design (no version).
 * - `media.analyze` tags uploaded pictures on the Mac with Apple's Vision (N12,
 *   `MediaAnalyzePayload`); the API queues it after an upload and for the backfill.
 * - `insights.sync` reads published posts' statistics and follower counts (N15),
 *   `comments.sync` sends queued replies and reads new comments (N16) — the Hub queues both
 *   while the worker is connected; `comments.suggest` drafts a reply with AI (never sent).
 * - `tool.install` / `tool.uninstall` install or remove one of the tools Studio uses (ffmpeg,
 *   Claude Code, Python …) on the Mac from its official source (tools.ts, `ToolInstallPayload`).
 * - `brand.series_profile` recomputes the brand's series profile (series-profile.ts: features,
 *   families, rhythm) from its approved / scheduled / published posts. The API queues it (one
 *   waiting job per brand) after approvals, schedules and imports; "Yeniden hesapla" too.
 * - `instagram.import_history` brings a connected Instagram account's past posts into Studio as
 *   published posts (instagram-import.ts, `InstagramImportPayload`). Only the API queues it
 *   (right after the account is connected, or `POST /api/social-accounts/{id}/instagram-import`).
 * - `product.label_read` reads a product's cover photo (label text verbatim, colours, packaging,
 *   net content, kind of photo) and stores it on the product (`ProductLabelReadPayload`;
 *   "Etiketi yeniden oku" on the Mac, `read_product_label` in the chat).
 * - `music.analyze` measures a music library track's length and BPM (music.ts); the API queues it
 *   after an upload. `music.generate` makes a track with ElevenLabs Music and adds it to the
 *   library (`POST /api/music/generate`, only while the owner has music generation switched on).
 *   Both are created by the API only.
 */
export const JobType = z
  .enum([
    "demo.echo",
    "content.generate",
    "content.render",
    "brand.analyze",
    "image.generate",
    "image.layers",
    "image.edit",
    "image.segment",
    "image.batch_submit",
    "schedule.publish",
    "chat.turn",
    "brand.skill_draft",
    "content.check",
    "canvas.read",
    "canvas.apply",
    "canvas.create",
    "canvas.session",
    "canvas.import",
    "media.analyze",
    "insights.sync",
    "comments.sync",
    "comments.suggest",
    "content.details",
    "tool.install",
    "tool.uninstall",
    "brand.series_profile",
    "instagram.import_history",
    "product.label_read",
    "music.analyze",
    "music.generate",
  ])
  .meta({ id: "JobType" });
export type JobType = z.infer<typeof JobType>;

export const JobStatus = z
  .enum(["queued", "running", "succeeded", "failed", "cancelled"])
  .meta({ id: "JobStatus" });
export type JobStatus = z.infer<typeof JobStatus>;

/** Which references a job type needs at creation time. */
export const JOB_TYPE_REQUIREMENTS = {
  "demo.echo": { brand: false, content: false },
  "content.generate": { brand: true, content: true },
  "content.render": { brand: true, content: true },
  "brand.analyze": { brand: true, content: false },
  "image.generate": { brand: true, content: false },
  "image.layers": { brand: true, content: false },
  "image.edit": { brand: true, content: false },
  "image.segment": { brand: true, content: false },
  "image.batch_submit": { brand: true, content: true },
  "schedule.publish": { brand: true, content: true },
  "chat.turn": { brand: false, content: false },
  "brand.skill_draft": { brand: true, content: false },
  "content.check": { brand: true, content: true },
  "canvas.read": { brand: true, content: true },
  "canvas.apply": { brand: true, content: true },
  "canvas.create": { brand: true, content: true },
  "canvas.session": { brand: true, content: true },
  "canvas.import": { brand: true, content: false },
  "media.analyze": { brand: false, content: false },
  "insights.sync": { brand: false, content: false },
  "comments.sync": { brand: false, content: false },
  "comments.suggest": { brand: true, content: false },
  "content.details": { brand: true, content: true },
  "tool.install": { brand: false, content: false },
  "tool.uninstall": { brand: false, content: false },
  "brand.series_profile": { brand: true, content: false },
  "instagram.import_history": { brand: true, content: false },
  "product.label_read": { brand: true, content: false },
  "music.analyze": { brand: false, content: false },
  "music.generate": { brand: false, content: false },
} as const satisfies Record<JobType, { brand: boolean; content: boolean }>;

/**
 * Dispatch lanes (the "fast lane"). A worker that announces `lightConcurrency` in `hello` gets
 * `concurrency` slots for heavy jobs plus `lightConcurrency` slots reserved for light ones; the
 * hub dispatches light jobs even while every heavy slot is taken, and never lets a heavy job take
 * a reserved light slot (light jobs may use an idle heavy slot). Within a lane the order stays
 * priority desc, then FIFO. A worker without `lightConcurrency` (older workers, the Mac app's
 * canvas runner) keeps one shared pool of `concurrency` slots: lanes do not apply to it.
 *
 * Why (2026-11-25): a batch of ~15 `content.generate` jobs (Wecra design loops, 3–10 minutes
 * each) held all three slots for hours while 31 `content.check`, `media.analyze`, sync jobs and
 * chat turns sat queued.
 *
 * - heavy: paid and / or long work a batch can queue many of — `content.generate` (design loops),
 *   `image.generate` (paid image model; a generation batch queues one per AI slot),
 *   `brand.analyze` (long multi-call analysis), and the canvas runner's long `canvas.session` /
 *   `canvas.import` (the runner itself has no lanes today).
 * - light: what the owner waits for, or must never wait behind a generation batch — `chat.turn`
 *   (the owner talks to the chat while posts generate), `schedule.publish` (a due post must go
 *   out on time), `content.check` (no model pass, seconds), `media.analyze` (Vision, seconds),
 *   `image.segment` (free Vision object masks on the Mac, seconds; the editor waits for it),
 *   `insights.sync` / `comments.sync` (network reads), `comments.suggest`, `content.details` and
 *   `brand.skill_draft` (one model pass the owner is waiting for), `content.render` (no model;
 *   triggered by editor saves, slot fills and approvals — seconds for images, a reel re-render can
 *   take a few minutes but is a single owner action), `tool.install` / `tool.uninstall` (Settings
 *   waits for them), `demo.echo`, and the canvas runner's quick `canvas.read` / `canvas.apply` /
 *   `canvas.create`; `brand.series_profile` (no design loop: it measures stored posts, with a
 *   vision call only for image-only posts not read before; one waiting job per brand, and the
 *   next generation reads its result, so it must not wait behind a generation batch).
 * - `instagram.import_history` is heavy (2026-11-25): no model, but it is long — it pages through
 *   an account's whole history and downloads every picture and video (hundreds of files, minutes
 *   to an hour) — and nobody waits on it item by item. In a light slot it would hold one of the
 *   two reserved slots for the whole import, so chat turns, due publishes and checks would queue
 *   behind it. Behind a generation batch it waits, which is fine: it is resumable and nothing is
 *   due on it.
 * Unknown types count as heavy, so they can never take a reserved light slot.
 */
export const JOB_LANES = ["heavy", "light", "image"] as const;
export type JobLane = (typeof JOB_LANES)[number];

export const JOB_TYPE_LANES = {
  "demo.echo": "light",
  "content.generate": "heavy",
  "content.render": "light",
  "brand.analyze": "heavy",
  // Its own lane (2026-12-10, Burak: "görsel niye sırada bekliyor, direkt başlat"): a picture
  // is a wait on the image model, so it starts beside the designs that fill the heavy slots.
  "image.generate": "image",
  // One paid call of 50–70 s (the image model splits a picture): a picture's lane too.
  "image.layers": "image",
  // One paid masked edit of 10–15 s (the image model redraws an area): a picture's lane too.
  "image.edit": "image",
  // Free Vision object masks on the Mac (seconds): the post editor waits for them.
  "image.segment": "light",
  // Prepares a post's picture requests (product photos read, cached) and hands them to the
  // Gemini Batch API: seconds to a minute, no picture made here.
  "image.batch_submit": "image",
  "schedule.publish": "light",
  "chat.turn": "light",
  "brand.skill_draft": "light",
  "content.check": "light",
  "canvas.read": "light",
  "canvas.apply": "light",
  "canvas.create": "light",
  "canvas.session": "heavy",
  "canvas.import": "heavy",
  "media.analyze": "light",
  "insights.sync": "light",
  "comments.sync": "light",
  "comments.suggest": "light",
  "content.details": "light",
  "tool.install": "light",
  "tool.uninstall": "light",
  "brand.series_profile": "light",
  "instagram.import_history": "heavy",
  "product.label_read": "light",
  // Seconds of decoding / one paid call the owner waits for (never queued in batches).
  "music.analyze": "light",
  "music.generate": "light",
} as const satisfies Record<JobType, JobLane>;

/** The lane of a job type; unknown types are heavy. */
export function jobLane(type: string): JobLane {
  return (JOB_TYPE_LANES as Record<string, JobLane>)[type] ?? "heavy";
}

/**
 * Pictures a worker with lanes makes at once, on top of its heavy and light slots (a story with
 * three alternatives starts its three pictures together).
 */
export const IMAGE_LANE_CONCURRENCY = 4;

/** Light slots the Mac worker reserves next to its heavy `concurrency` by default. */
export const DEFAULT_LIGHT_CONCURRENCY = 2;

/**
 * Light job types that keep their worker slot while they wait for the owner or for other jobs
 * (C-08): a chat turn stays "running" through a question card, a consent card or `wait_jobs`
 * (it gives back only its Claude slot), for minutes or longer.
 */
export const SLOT_HOLDING_JOB_TYPES = ["chat.turn"] as const satisfies readonly JobType[];

/** Whether a job of this type may hold its slot while it waits (see `SLOT_HOLDING_JOB_TYPES`). */
export function jobHoldsSlotWhileWaiting(type: string): boolean {
  return (SLOT_HOLDING_JOB_TYPES as readonly string[]).includes(type);
}

/**
 * Whether a worker with these slots may start one more job of `lane`, given the heavy and total
 * jobs it already runs. `light === undefined` (or 0): one shared pool of `concurrency` slots.
 * Shared by the hub (dispatch) and the worker (accepting a dispatch) so both count the same way.
 *
 * `holdsSlot` (a `chat.turn`, `jobHoldsSlotWhileWaiting`): with two or more light slots, such a
 * job never takes the worker's last free slot (C-08). Heavy jobs never take a light slot, so
 * that last slot is always there for the other light jobs — a due `schedule.publish`,
 * `content.check`, `comments.sync`, `content.render` — even while generation fills the heavy
 * slots and chat turns sit waiting on cards. No new `hello` field: a worker without light slots
 * (older workers, the canvas runner) keeps one shared pool, as before; with one light slot the
 * rule is off (chat turns would otherwise only run in idle heavy slots).
 */
export function laneHasRoom(
  slots: { concurrency: number; light?: number | undefined },
  running: { heavy: number; total: number; image?: number },
  lane: JobLane,
  holdsSlot = false,
): boolean {
  const light = slots.light ?? 0;
  // `running.total` counts every job; the pictures of the image lane (`running.image`) have
  // their own slots on a worker with lanes and are taken out of the shared count there.
  const images = running.image ?? 0;
  if (light <= 0) return running.total < slots.concurrency;
  if (lane === "image") return images < IMAGE_LANE_CONCURRENCY;
  const total = slots.concurrency + light;
  if (running.total - images >= total) return false;
  if (lane === "heavy") return running.heavy < slots.concurrency;
  return !(holdsSlot && light >= 2 && running.total - images + 1 >= total);
}

export const MAX_JOB_PAYLOAD_BYTES = 100_000;
export const JOB_PRIORITY_MIN = -100;
export const JOB_PRIORITY_MAX = 100;
export const DEFAULT_JOB_MAX_ATTEMPTS = 3;
export const MAX_JOB_ATTEMPTS = 10;

/** Statuses a job never leaves. */
export const TERMINAL_JOB_STATUSES = [
  "succeeded",
  "failed",
  "cancelled",
] as const satisfies readonly JobStatus[];
export function isTerminalJobStatus(status: JobStatus): boolean {
  return (TERMINAL_JOB_STATUSES as readonly JobStatus[]).includes(status);
}

export const Job = z
  .object({
    id: JobId,
    type: JobType,
    status: JobStatus,
    /** Type-specific input. Validate with the per-type payload schema. */
    payload: z.record(z.string(), z.unknown()),
    /** Brand the job works for (absent for brand-less jobs such as `demo.echo`). */
    brandId: EntityId.optional(),
    /** Content item the job works on, when relevant. */
    contentId: EntityId.optional(),
    createdAt: Timestamp,
    updatedAt: Timestamp,
    startedAt: Timestamp.optional(),
    finishedAt: Timestamp.optional(),
    /** 0..1, last reported progress. */
    progress: z.number().min(0).max(1).optional(),
    /** Type-specific output (the job result) when status is `succeeded`. */
    output: z.record(z.string(), z.unknown()).optional(),
    /** Human-readable error when status is `failed`. */
    error: z.string().optional(),
    // --- queue fields (F1-6); optional so older producers stay valid ---
    /** Higher runs first; FIFO within the same priority. Default 0. */
    priority: z.number().int().optional(),
    /** Dispatch attempts so far (an attempt counts once the worker acknowledged it). */
    attempts: z.number().int().min(0).optional(),
    /** After this many lost attempts the job fails. */
    maxAttempts: z.number().int().min(1).optional(),
    /** Worker that runs (or last ran) the job. */
    workerId: z.string().optional(),
    /** Message attached to the last progress report. */
    progressMessage: z.string().optional(),
    /** Set while a cancel is pending on the worker (status is still `running`). */
    cancelRequestedAt: Timestamp.optional(),
  })
  .meta({ id: "Job" });
export type Job = z.infer<typeof Job>;

export const JobCreate = z
  .object({
    type: JobType,
    payload: z
      .record(z.string(), z.unknown())
      .refine(jsonWithin(MAX_JOB_PAYLOAD_BYTES), "payload is too large")
      .default({}),
    /** Required for brand/content jobs; derived from `contentId` when omitted. */
    brandId: EntityId.optional(),
    contentId: EntityId.optional(),
    /** Higher runs first (default 0); FIFO within the same priority. */
    priority: z.number().int().min(JOB_PRIORITY_MIN).max(JOB_PRIORITY_MAX).optional(),
    /** Attempts before the job fails when its worker keeps disappearing (default 3). */
    maxAttempts: z.number().int().min(1).max(MAX_JOB_ATTEMPTS).optional(),
  })
  .meta({ id: "JobCreate" });
export type JobCreate = z.input<typeof JobCreate>;

export const JobListQuery = PageQuery.extend({
  brandId: EntityId.optional(),
  contentId: EntityId.optional(),
  status: JobStatus.optional(),
  type: JobType.optional(),
});
export type JobListQuery = z.input<typeof JobListQuery>;

export const JobList = pageOf(Job, "JobList");
export type JobList = z.infer<typeof JobList>;

// --- demo.echo -------------------------------------------------------------

export const DemoEchoPayload = z.object({
  text: z.string().max(10_000),
  /** Optional artificial duration, to exercise progress, cancel and requeue. */
  delayMs: z.number().int().min(0).max(600_000).optional(),
  /** Progress reports spread over `delayMs` (default 4). */
  steps: z.number().int().min(1).max(100).optional(),
});
export type DemoEchoPayload = z.infer<typeof DemoEchoPayload>;

export const DemoEchoOutput = z.object({
  text: z.string(),
  reversed: z.string(),
  workerId: z.string(),
});
export type DemoEchoOutput = z.infer<typeof DemoEchoOutput>;

// --- chat.turn (A2) ------------------------------------------------------------

/**
 * One agent turn. The worker reads everything else through the turn API
 * (`POST /api/worker/runs/{runId}/start` returns the full context).
 */
export const ChatTurnPayload = z
  .object({
    conversationId: EntityId,
    runId: EntityId,
  })
  .meta({ id: "ChatTurnPayload" });
export type ChatTurnPayload = z.infer<typeof ChatTurnPayload>;

// --- content.render / image.generate / brand.analyze / schedule.publish --------

/**
 * A code engine layer's edit in the post editor (params.json, keyed "<slide index>:<layer id>"):
 * the text (line breaks kept), a move in artboard px, a colour (a brand token, "#RRGGBB" or
 * "rgb()"), the font size, the opacity, hidden. studio_brand applies it over the program.
 */
export const CodeParamOverride = z
  .object({
    text: z.string().max(4_000).optional(),
    dx: z.number().min(-4_000).max(4_000).optional(),
    dy: z.number().min(-4_000).max(4_000).optional(),
    color: z.string().max(120).optional(),
    fontSize: z.number().min(6).max(600).optional(),
    opacity: z.number().min(0).max(1).optional(),
    hidden: z.boolean().optional(),
  })
  .meta({ id: "CodeParamOverride" });
export type CodeParamOverride = z.infer<typeof CodeParamOverride>;

/**
 * `content.render`:
 * - with `slotAssignments` / `patches` (design-kit patch ops, each with a `slide`
 *   index): a new `manual_edit` version based on `version` (default: current) is
 *   stored and rendered; unchanged slides keep their renders;
 * - `jpeg` without edits: renders slides that have no render or no measured
 *   layout yet (`force` re-renders all) and stores them on that version;
 * - `png`: lossless exports (`pngAssetIds`, one per slide, `null` for slides not
 *   in `slides`); the version is not changed;
 * - `pdf` / `both`: one multi-page PDF (`pdfAssetId`).
 */
export const ContentRenderPayload = z
  .object({
    version: z.number().int().min(1).optional(),
    format: z.enum(["jpeg", "png", "pdf", "both", "mp4"]).default("jpeg"),
    slotAssignments: z.record(z.string(), EntityId).optional(),
    /**
     * Code engine: the version's whole parameter map as the editor has it (replaces the
     * version's), written to params.json before re-running the program.
     */
    codeParams: z.record(z.string(), CodeParamOverride).optional(),
    /**
     * The post's current version the edit was made against: a different current version (a
     * revision landed meanwhile) fails the job without a change, so it isn't replaced silently.
     */
    expectedCurrentVersion: z.number().int().min(1).optional(),
    patches: z.array(z.record(z.string(), z.unknown())).optional(),
    /** Slide indexes (0-based) to export as PNG; default all. */
    slides: z.array(z.number().int().min(0).max(19)).max(20).optional(),
    /** Re-render every slide even when renders exist. */
    force: z.boolean().optional(),
    /** Note stored on the new version (edits only). */
    note: z.string().max(2_000).optional(),
    /**
     * `version` is an edit of this version, already stored (the post editor's HTML engine:
     * `POST /contents/{id}/versions/{v}/html-edit`). The slides it changed are rendered and the
     * version is checked like an edit made here; unchanged slides keep their renders and carry
     * their check results over.
     */
    editedFrom: z.number().int().min(1).optional(),
    /**
     * Reels: edits to the version's `ReelSpec` (texts, timings, duration). The video is
     * re-rendered without AI and stored as a new `manual_edit` version.
     */
    reel: ReelSpecPatch.optional(),
  })
  .meta({ id: "ContentRenderPayload" });
export type ContentRenderPayload = z.infer<typeof ContentRenderPayload>;
export type ContentRenderPayloadInput = z.input<typeof ContentRenderPayload>;

/**
 * Where the real product goes in a label-preserving composite (U9). `auto`: the emptiest of the
 * usual spots in the generated scene (Vision saliency), lower centre when that cannot be read.
 */
export const ProductPosition = z
  .enum(["auto", "center", "bottom-center", "bottom-left", "bottom-right", "left", "right"])
  .meta({ id: "ProductPosition" });
export type ProductPosition = z.infer<typeof ProductPosition>;

/** Product pictures: the most tries one job makes (each paid). */
export const MAX_IMAGE_ATTEMPTS = 5;
/** Product pictures: the tries when the request does not say. */
export const DEFAULT_IMAGE_ATTEMPTS = 3;

/** The two ways of making a product picture (see `ImageGeneratePayload.strategy`). */
export const ProductImageStrategy = z
  .enum(["composite", "full"])
  .meta({ id: "ProductImageStrategy" });
export type ProductImageStrategy = z.infer<typeof ProductImageStrategy>;

export const ProductImageStrategyRequest = z
  .enum(["auto", "composite", "full"])
  .meta({ id: "ProductImageStrategyRequest" });
export type ProductImageStrategyRequest = z.infer<typeof ProductImageStrategyRequest>;

/** The aspect ratios the image model makes (Gemini image `imageConfig.aspectRatio`). */
export const IMAGE_ASPECT_RATIOS = [
  "4:5",
  "9:16",
  "1:1",
  "16:9",
  "3:2",
  "4:3",
  "5:4",
  "3:4",
  "2:3",
  "21:9",
] as const;

/**
 * The picture model image jobs use when none is set (the worker's STUDIO_GEMINI_IMAGE_MODEL
 * overrides it, e.g. to go back to `gemini-nano-banana-2.1`).
 */
export const DEFAULT_IMAGE_MODEL = "gemini-nano-banana-3";

export const ImageGeneratePayload = z
  .object({
    prompt: z.string().trim().min(1).max(4000),
    /**
     * The picture's shape: every ratio the image model (Gemini image) makes. The first three are
     * the original values; the wide and tall ones serve slots of other shapes (a 1080×480 band).
     */
    aspectRatio: z.enum(IMAGE_ASPECT_RATIOS).default("4:5"),
    imageSize: z.enum(["1K", "2K"]).default("2K"),
    referenceAssetIds: z.array(EntityId).max(10).default([]),
    preserveProductLabel: z.boolean().default(false),
    targetContentId: EntityId.optional(),
    targetSlotId: z.string().max(128).optional(),
    model: z.string().max(128).optional(),
    /** Label preservation (U9): where the product is placed in the scene. */
    productPosition: ProductPosition.optional(),
    /** Label preservation (U9): the product's height as a share of the picture's (0.2…0.9). */
    productScale: z.number().min(0.2).max(0.9).optional(),
    /**
     * The post's layout the picture has to fit (see `ImageZone`): the box the product fills and
     * the bands the text and logo layers cover. The picture is generated to fit it and checked
     * against it; it is never scaled or shifted afterwards.
     */
    zone: ImageZone.optional(),
    /**
     * Label preservation (U9): the label's exact text when the owner has it (more reliable than
     * reading the photo); checked against the final picture.
     */
    labelText: z.string().trim().max(4000).optional(),
    /**
     * Ask the owner before the picture is used: the result becomes an approval request of this
     * kind (`POST /api/worker/approvals`) instead of filling `targetSlotId` right away.
     */
    approval: ApprovalTarget.optional(),
    /**
     * The products the picture shows (docs/URETIM-RESIM.md §8–9): their reference photos are
     * read and described exactly (label text verbatim, colours, shape…) into the prompt — the
     * model may change only framing, setting, ambience, light and quality — and the result is
     * checked against them by the AI (`checkReport`).
     */
    productIds: z.array(EntityId).max(4).optional(),
    /**
     * This picture's style ("vintage", "retro"). Absent: the brand's `imageStylePreset`; "" = no
     * style at all.
     */
    style: z.string().trim().max(500).optional(),
    /** One of N variants asked for at once (each its own job and approval request). */
    variant: z
      .object({
        index: z.number().int().min(1).max(MAX_IMAGE_VARIANTS),
        count: z.number().int().min(1).max(MAX_IMAGE_VARIANTS),
      })
      .optional(),
    /**
     * Kept for older callers and ignored: a product picture is always a full redraw (`full`,
     * the model re-photographs the product inside the scene; docs/URETIM-RESIM.md "Ürün postu
     * hattı"). Cut-and-paste (`composite`, also `preserveProductLabel`) was dropped on
     * 2026-11-30: the pasted product looked taped on. The worker never composites.
     */
    strategy: ProductImageStrategyRequest.optional(),
    /**
     * Product pictures: how many tries at most (1–5) when the check finds the product changed
     * (label, shape, colour, extra text, cropped, a second product). Each try is paid and
     * reserves the monthly budget first; the best try is kept. Absent: the worker's default (3).
     */
    maxAttempts: z.number().int().min(1).max(MAX_IMAGE_ATTEMPTS).optional(),
    /**
     * A special-day story picture: `prompt` is the owner's wish (or just the day), merged into
     * the special-day base prompt. Absent: an ordinary picture.
     */
    occasion: ImageOccasion.optional(),
    /**
     * The first try already came from the Gemini Batch API (Faz 5): the Mac's worker kept it
     * under `image-batches/<batchId>/<slotId>` and this job takes it as its first try's picture
     * (no second charge). Only the Mac's worker runs such a job (the file is on its disk).
     */
    batchRaw: z
      .object({
        /** The `image.batch_submit` job that sent the request. */
        batchId: z
          .string()
          .regex(/^[A-Za-z0-9_-]{1,128}$/)
          .max(128),
        slotId: z.string().min(1).max(128),
      })
      .optional(),
    /**
     * Why this picture is made the usual way although it was asked for in the Batch API ("Toplu
     * üretim olmadı: …"); shown on the post's tile and kept in the job.
     */
    batchNote: z.string().max(300).optional(),
  })
  .meta({ id: "ImageGeneratePayload" });
export type ImageGeneratePayload = z.infer<typeof ImageGeneratePayload>;
export type ImageGeneratePayloadInput = z.input<typeof ImageGeneratePayload>;

/** Most pictures one `image.batch_submit` carries (a post's AI slots). */
export const MAX_IMAGE_BATCH_ITEMS = 10;

/**
 * `image.batch_submit` ("Ucuz ama yavaş", Faz 5): the AI pictures of one post of a plan, sent to
 * the Gemini Batch API at half price instead of being made at once. The Mac's worker prepares
 * each picture's request exactly as `image.generate` would (product photos read, references,
 * layout guide), sends them in one batch and keeps the batch's name on its disk; its poll writes
 * every finished picture where an `image.generate` job finds it (`batchRaw`), then queues that
 * job, which checks, uploads and makes the approval card without paying again. A batch that
 * fails, is cancelled or expires: the pictures are queued the usual way (`batchNote`). The job
 * ends once the batch is sent (`ImageBatchSubmitOutput`).
 */
export const ImageBatchSubmitPayload = z
  .object({
    contentId: EntityId,
    items: z
      .array(
        z.object({
          /** The design's AI slot the picture fills (the approval's `slotId`). */
          slotId: z.string().min(1).max(128),
          /** The `image.generate` job the picture becomes. */
          payload: ImageGeneratePayload,
        }),
      )
      .min(1)
      .max(MAX_IMAGE_BATCH_ITEMS),
    /** The post's plan day (YYYY-MM-DD): the 48-hour rule is checked again before sending. */
    date: z.string().max(32).nullable().optional(),
  })
  .meta({ id: "ImageBatchSubmitPayload" });
export type ImageBatchSubmitPayload = z.infer<typeof ImageBatchSubmitPayload>;
export type ImageBatchSubmitPayloadInput = z.input<typeof ImageBatchSubmitPayload>;

export const ImageBatchSubmitOutput = z
  .object({
    /** Waiting in the Batch API (false: everything went the usual way at once). */
    waiting: z.boolean(),
    /** The Batch API's name (`batches/…`); null when nothing was sent. */
    batchName: z.string().nullable(),
    /** Slots waiting in the batch. */
    slotIds: z.array(z.string()),
    /** Slots queued the usual way right away, with why. */
    normal: z.array(z.object({ slotId: z.string(), jobId: z.string(), note: z.string() })),
    /** The estimated cost reserved from the budget at sending (half price). */
    estimatedUsd: z.number().min(0),
  })
  .meta({ id: "ImageBatchSubmitOutput" });
export type ImageBatchSubmitOutput = z.infer<typeof ImageBatchSubmitOutput>;

/** The fewest layers a split may return (a background and one element). */
export const MIN_IMAGE_LAYERS = 2;
/** The most layers one split keeps (the model is asked for 3–6). */
export const MAX_IMAGE_LAYERS = 16;

/**
 * `image.layers` ("Katmanlara ayır", docs/URETIM-RESIM.md): one picture of the brand's media split
 * by the image model (`gemini-nano-banana-3`, docs/NB3-API-NOTLARI.md §4) into 3–6 full-canvas
 * layers, bottom first: layer 0 the opaque background with the elements taken out and the gap
 * filled, the others transparent PNGs of one element each, at the same place and size as in the
 * picture. Each layer is stored as its own asset of the brand (`source: generated`); the job does
 * not touch any post (the editor places the layers itself). One paid call (≈ 0,14 $ at 1K, 50–70
 * s): `estimateImageLayersUsd`.
 */
export const ImageLayersPayload = z
  .object({
    /** The picture to split (an image asset of the job's brand). */
    sourceAssetId: EntityId,
    /** The post the picture is in, when there is one (logs only; optional). */
    contentId: EntityId.optional(),
    /** The layers' size (`imageConfig.imageSize`); 1K is the size verified with the real API. */
    imageSize: z.enum(["1K", "2K"]).default("1K"),
    /** The image model (default `DEFAULT_IMAGE_MODEL`; layering is verified on NB3 only). */
    model: z.string().trim().max(128).optional(),
    /**
     * The layers are temporary files (`isTemporaryAsset`, asset.ts): the post editor takes them
     * into its own document and deletes them once read ("Bir görsel = tek dosya"). (A source that
     * is a temporary file is deleted when the job ends, done or failed for good.)
     */
    temporary: z.boolean().optional(),
  })
  .meta({ id: "ImageLayersPayload" });
export type ImageLayersPayload = z.infer<typeof ImageLayersPayload>;
export type ImageLayersPayloadInput = z.input<typeof ImageLayersPayload>;

/** One layer of a split: its own asset (PNG; layer 0 the opaque background). */
export const ImageLayer = z
  .object({
    assetId: EntityId,
    /** 0 = the bottom layer (the background), then upwards. */
    index: z
      .number()
      .int()
      .min(0)
      .max(MAX_IMAGE_LAYERS - 1),
    width: z.number().int().min(1),
    height: z.number().int().min(1),
    mimeType: z.string().max(64),
  })
  .meta({ id: "ImageLayer" });
export type ImageLayer = z.infer<typeof ImageLayer>;

export const ImageLayersOutput = z
  .object({
    /** Bottom first; every layer covers the whole picture (the source's framing). */
    layers: z.array(ImageLayer).min(MIN_IMAGE_LAYERS).max(MAX_IMAGE_LAYERS),
    /** The model that answered. */
    model: z.string().max(128),
    sourceAssetId: EntityId,
    /** The source picture's pixel size, upright. */
    sourceWidth: z.number().int().min(1).optional(),
    sourceHeight: z.number().int().min(1).optional(),
    /** The layers came from an earlier attempt of this job (no second charge). */
    reusedGeneration: z.boolean().optional(),
    /** What the owner should know (a layer of another shape than the source …). */
    notes: z.array(z.string().max(500)).max(10).optional(),
  })
  .meta({ id: "ImageLayersOutput" });
export type ImageLayersOutput = z.infer<typeof ImageLayersOutput>;

/** Reference pictures one edit may send besides the picture and its mask. */
export const MAX_IMAGE_EDIT_REFERENCES = 3;

/**
 * How an edit's mask marks the area to change: `white` — white (light) on black, Gemini's MASK
 * reference; `alpha` — transparent (alpha below 128) on opaque, the post editor's (Wecra's and
 * OpenAI's) convention. The worker turns either into Gemini's, at the picture's size.
 */
export const ImageEditMaskMode = z.enum(["white", "alpha"]).meta({ id: "ImageEditMaskMode" });
export type ImageEditMaskMode = z.infer<typeof ImageEditMaskMode>;

/**
 * What an `image.edit` does (docs/URETIM-RESIM.md "Düzenleyicinin yapay zekâ araçları"), one paid
 * Nano Banana 3 call each:
 * - `area` (the default, "Alanı düzelt"): the masked area redrawn from `prompt`.
 * - `erase` ("Sil"): the masked area filled from its surroundings (no prompt needed); always
 *   composited — outside the mask the picture's own pixels.
 * - `remove-background` ("Arka planı kaldır"): the picture with a transparent background
 *   (`imageConfig.background: TRANSPARENT`, an RGBA PNG at the picture's size). The post editor's
 *   "Ayır" sends the lasso's crop this way.
 * - `upscale` ("Çözünürlüğü artır"): the picture larger (`imageConfig.task: UPSCALE`, no text:
 *   the API refuses text; NB3 makes exactly ×2). `imageSize` 2K or 4K (default by the picture).
 * - `expand` ("Genişlet"): the larger canvas (`baseAssetId`, the new area anything) and its mask
 *   (the new area marked); the new area drawn, the original area composited back exactly.
 * - `edit` ("İstemle düzenle"): the whole picture changed from `prompt` (+ references), no mask.
 * - `generate` ("Görsel üret"): a new picture from `prompt` (+ references) at `aspectRatio`;
 *   no picture in, no product check (an editor tool).
 * - `harmonize` ("Uyumlu hale getir", Photoshop's Harmonize): a layer pasted onto a scene and its
 *   mask (the layer and the room for its shadow marked); the subject relit to the scene, its
 *   shadows drawn, its edges blended; shape, identity, text and logos kept (`prompt` optional).
 */
export const ImageEditMode = z
  .enum([
    "area",
    "erase",
    "remove-background",
    "upscale",
    "expand",
    "edit",
    "generate",
    "harmonize",
  ])
  .meta({ id: "ImageEditMode" });
export type ImageEditMode = z.infer<typeof ImageEditMode>;

/** Modes that send a picture (`baseAssetId`), a mask (`maskAssetId`), and need a prompt. */
export const IMAGE_EDIT_MODE_NEEDS: Record<
  ImageEditMode,
  { base: boolean; mask: boolean; prompt: "required" | "optional" | "none" }
> = {
  area: { base: true, mask: true, prompt: "required" },
  erase: { base: true, mask: true, prompt: "optional" },
  "remove-background": { base: true, mask: false, prompt: "none" },
  upscale: { base: true, mask: false, prompt: "none" },
  expand: { base: true, mask: true, prompt: "optional" },
  edit: { base: true, mask: false, prompt: "required" },
  generate: { base: false, mask: false, prompt: "required" },
  harmonize: { base: true, mask: true, prompt: "optional" },
};

/** An edit's mode (absent: `area`, the first one). */
export const imageEditMode = (payload: { mode?: ImageEditMode | undefined }): ImageEditMode =>
  payload.mode ?? "area";

/** The model's aspect ratio nearest `width` × `height` (by the log of the ratio). */
export function nearestImageAspect(
  width: number,
  height: number,
): (typeof IMAGE_ASPECT_RATIOS)[number] {
  const want = Math.log(Math.max(1, width) / Math.max(1, height));
  let best: (typeof IMAGE_ASPECT_RATIOS)[number] = IMAGE_ASPECT_RATIOS[0];
  let gap = Number.POSITIVE_INFINITY;
  for (const ratio of IMAGE_ASPECT_RATIOS) {
    const [w, h] = ratio.split(":").map(Number) as [number, number];
    const d = Math.abs(Math.log(w / h) - want);
    if (d < gap) {
      gap = d;
      best = ratio;
    }
  }
  return best;
}

/**
 * `image.edit` ("Alanı düzelt", docs/URETIM-RESIM.md): the masked area of one picture of the
 * brand's media redrawn from `prompt` by the image model (`gemini-nano-banana-3`, a masked edit:
 * parts BASE_IMAGE + MASK + references + text, docs/NB3-API-NOTLARI.md §3; PNG out). The answer
 * is brought to the picture's pixel size and stored as one asset of the brand. Outside the mask
 * the model is not exact (±1–4 noise, ≈ 30 px spill): with `composite` only the mask's inside
 * (its edge softened inside) is laid over the picture, so everything outside stays the picture's
 * own; without it the whole answer is stored (the post editor keeps the inside itself). One paid
 * call (≈ 0,045 $ at 1K, 10–15 s): `estimateImageEditUsd`.
 */
export const ImageEditPayload = z
  .object({
    /** What the edit does (`ImageEditMode`; absent: `area`). */
    mode: ImageEditMode.optional(),
    /** The picture to edit (an image asset of the job's brand); every mode but `generate`. */
    baseAssetId: EntityId.optional(),
    /**
     * The area to change (see `maskMode`), any size: brought to the picture's. `area`, `erase`
     * and `expand` (the new area) only.
     */
    maskAssetId: EntityId.optional(),
    maskMode: ImageEditMaskMode.default("white"),
    /** What to change in the area (the owner's words); see `IMAGE_EDIT_MODE_NEEDS`. */
    prompt: z.string().trim().min(1).max(4000).optional(),
    /** Pictures the prompt refers to (a product photo …), in order; at most three. */
    referenceAssetIds: z.array(EntityId).max(MAX_IMAGE_EDIT_REFERENCES).optional(),
    /**
     * The answer's size; default the one nearest the picture's long side (1K below ≈ 1450 px).
     * 4K only with `upscale` (default there: 2K up to a 1K picture, else 4K).
     */
    imageSize: z.enum(["1K", "2K", "4K"]).optional(),
    /** `generate`: the picture's aspect ratio (one the model takes; default 1:1). */
    aspectRatio: z.enum(IMAGE_ASPECT_RATIOS).optional(),
    /** The image model (default `DEFAULT_IMAGE_MODEL`; masked edits are verified on NB3 only). */
    model: z.string().trim().max(128).optional(),
    /** The post the picture is in, when there is one (logs only; optional). */
    contentId: EntityId.optional(),
    /** Lay the answer over the picture through the softened mask (outside: the picture's own). */
    composite: z.boolean().optional(),
    /**
     * The result is a temporary file (`isTemporaryAsset`, asset.ts) the caller deletes once read.
     * (Inputs that are temporary files — the post editor's picture and mask — are deleted when the
     * job ends, done or failed for good, with or without this flag.)
     */
    temporary: z.boolean().optional(),
    /**
     * "Alanı düzelt" in the chat's viewer: the approval request (`product_image`, `variant`,
     * `product_photo_upgrade`; pending or approved) whose picture `baseAssetId` is. The result
     * becomes that picture's new version as a new request (`approvalEditPlan`, approval.ts): a
     * pending one is superseded by it; an approved post picture's is approved at once and fills
     * the same slot (a new version of the post). Never with `temporary`.
     */
    approvalId: EntityId.optional(),
  })
  .refine((p) => !(p.approvalId && p.temporary), {
    message: "an edit that becomes an approval request is never a temporary file",
    path: ["temporary"],
  })
  .superRefine((p, ctx) => {
    const mode = imageEditMode(p);
    const needs = IMAGE_EDIT_MODE_NEEDS[mode];
    const issue = (path: string, message: string) =>
      ctx.addIssue({ code: "custom", path: [path], message });
    if (needs.base && !p.baseAssetId) issue("baseAssetId", `${mode} needs the picture`);
    if (!needs.base && p.baseAssetId) issue("baseAssetId", `${mode} takes no picture`);
    if (needs.mask && !p.maskAssetId) issue("maskAssetId", `${mode} needs a mask`);
    if (!needs.mask && p.maskAssetId) issue("maskAssetId", `${mode} takes no mask`);
    if (needs.prompt === "required" && !p.prompt) issue("prompt", `${mode} needs a prompt`);
    if (needs.prompt === "none" && p.prompt) issue("prompt", `${mode} takes no prompt`);
    if (p.imageSize === "4K" && mode !== "upscale") issue("imageSize", "4K is for upscale only");
    if (p.aspectRatio && mode !== "generate") issue("aspectRatio", "for generate only");
    if (p.approvalId && mode !== "area") issue("approvalId", "only an area edit");
    if (p.referenceAssetIds?.length && (mode === "upscale" || mode === "remove-background")) {
      issue("referenceAssetIds", `${mode} takes no references`);
    }
  })
  .meta({ id: "ImageEditPayload" });
export type ImageEditPayload = z.infer<typeof ImageEditPayload>;
export type ImageEditPayloadInput = z.input<typeof ImageEditPayload>;

export const ImageEditOutput = z
  .object({
    /** The edited picture (PNG; with `composite` in the picture's own format). */
    assetId: EntityId,
    /** Its pixel size: the picture's, upright (`upscale`, `generate`: the answer's own). */
    width: z.number().int().min(1),
    height: z.number().int().min(1),
    mimeType: z.string().max(64),
    /** The model that answered. */
    model: z.string().max(128),
    baseAssetId: EntityId.optional(),
    /** The answer was laid over the picture through the mask (`composite`). */
    composited: z.boolean().optional(),
    /** The edit's mode when it is not `area`. */
    mode: ImageEditMode.optional(),
    /** The answer came from an earlier attempt of this job (no second charge). */
    reusedGeneration: z.boolean().optional(),
    /** With `approvalId`: the new approval request that carries the picture. */
    approvalId: EntityId.optional(),
    /** With `approvalId`: the picture was approved at once (placed into its post's slot). */
    approved: z.boolean().optional(),
  })
  .meta({ id: "ImageEditOutput" });
export type ImageEditOutput = z.infer<typeof ImageEditOutput>;

/**
 * `product.label_read` ("Etiketi yeniden oku"): read the product's cover photo(s) — the label's
 * text verbatim (Apple Vision OCR + the vision model), its colours, the packaging, the net
 * content and the kind of photo — and store it on the product (`labelText` with `labelSource:
 * vision`, unless the owner typed the label: then only the other fields). `force` reads again
 * even when the photo was read before (the per-photo cache is skipped).
 */
export const ProductLabelReadPayload = z
  .object({
    productId: EntityId,
    force: z.boolean().default(false),
  })
  .meta({ id: "ProductLabelReadPayload" });
export type ProductLabelReadPayload = z.infer<typeof ProductLabelReadPayload>;

export const BrandAnalyzePayload = z
  .object({
    notes: z.string().max(10_000).optional(),
    samplePosts: z
      .array(
        z.object({
          caption: z.string().max(4000),
          imageAssetId: EntityId.optional(),
          likes: z.number().int().nonnegative().optional(),
          comments: z.number().int().nonnegative().optional(),
        }),
      )
      .max(30)
      .default([]),
    includeApprovedContentFeedback: z.boolean().default(true),
    autoApprove: z.boolean().default(false),
    model: AgentModel.optional(),
    effort: AgentEffort.optional(),
  })
  .meta({ id: "BrandAnalyzePayload" });
export type BrandAnalyzePayload = z.infer<typeof BrandAnalyzePayload>;
export type BrandAnalyzePayloadInput = z.input<typeof BrandAnalyzePayload>;

export const SchedulePublishPayload = z
  .object({
    scheduleId: EntityId,
  })
  .meta({ id: "SchedulePublishPayload" });
export type SchedulePublishPayload = z.infer<typeof SchedulePublishPayload>;

// --- canvas.read / canvas.apply (S1) ------------------------------------------------------
//
// A version saved from the post editor's canvas has a Wecra document (`editorDocument`): that
// document is the design. The chat agent reads it (`canvas.read`, or the facts its slide HTML
// carries) and edits it with Wecra's own design operations (`canvas.apply`): each operation is
// one of Wecra's MCP write tools with its arguments, as Wecra's agents call them (Figma's Plugin
// API vocabulary: `update_nodes {updates: [{nodeId, characters, fills, fontSize …}]}` …). The
// Mac app's canvas runner (a hidden Electron page with Wecra's engine) loads the version's
// document, applies them, exports the slides and stores a new `ai_edit` version whose document is
// the edited one — the hand edits made on the canvas stay.

/** Job types the Mac app's canvas runner executes (Wecra's engine), never the worker. */
export const CANVAS_JOB_TYPES = [
  "canvas.read",
  "canvas.apply",
  "canvas.create",
  "canvas.session",
  "canvas.import",
] as const satisfies readonly JobType[];

/**
 * The canvas jobs a phone runs with the Wecra engine it carries (apps/apple WecraWeb, Aşama 4), on
 * `GET /api/hub/canvas` with an owner or Admin session, only while no other worker that runs the
 * type (the Mac app's canvas runner) is connected ("Mac first"). Not `canvas.session` (its calls go
 * straight to the Mac app) nor `canvas.import` (the Wecra files are on the Mac).
 */
export const DEVICE_CANVAS_JOB_TYPES = [
  "canvas.read",
  "canvas.apply",
  "canvas.create",
] as const satisfies readonly (typeof CANVAS_JOB_TYPES)[number][];

/**
 * A connected worker that only runs canvas jobs: the Mac app's canvas runner. It is not "the Mac
 * worker" (presence `online`, Claude / Gemini commands): only the jobs it announces go to it.
 */
export function isCanvasRunner(capabilities: readonly string[]): boolean {
  return (
    capabilities.length > 0 &&
    capabilities.every((c) => (CANVAS_JOB_TYPES as readonly string[]).includes(c))
  );
}

/** Wecra's MCP write tools a `canvas.apply` operation may name. */
export const CANVAS_EDIT_TOOLS = [
  "update_nodes",
  "create_nodes",
  "set_properties",
  "delete_nodes",
  "duplicate_nodes",
  "reparent_nodes",
  "set_auto_layout",
  "place_image",
] as const;
export type CanvasEditTool = (typeof CANVAS_EDIT_TOOLS)[number];

export const MAX_CANVAS_OPERATIONS = 60;

export const CanvasOperation = z
  .object({
    tool: z.enum(CANVAS_EDIT_TOOLS),
    /**
     * The tool's arguments as Wecra's MCP server takes them. `place_image` takes `assetId` (a
     * picture of the brand's media) instead of a file path or the bytes.
     */
    args: z.record(z.string(), z.unknown()).default({}),
  })
  .meta({ id: "CanvasOperation" });
export type CanvasOperation = z.infer<typeof CanvasOperation>;

export const CanvasApplyPayload = z
  .object({
    /**
     * The version the operations were written against. It must still be the post's current
     * version, else the job fails without a change (the post was edited meanwhile: read again).
     */
    version: z.number().int().min(1),
    operations: z.array(CanvasOperation).min(1).max(MAX_CANVAS_OPERATIONS),
    /** The new version's note (default "AI tuvalde düzenledi."). */
    note: z.string().trim().max(500).optional(),
    /** The conversation that asked for it. */
    conversationId: EntityId.optional(),
  })
  .meta({ id: "CanvasApplyPayload" });
export type CanvasApplyPayload = z.infer<typeof CanvasApplyPayload>;
export type CanvasApplyPayloadInput = z.input<typeof CanvasApplyPayload>;

/** What one operation did (Wecra's own read back: what was applied, refused, did not take). */
export const CanvasOperationResult = z
  .object({
    tool: z.enum(CANVAS_EDIT_TOOLS),
    ok: z.boolean(),
    /** Wecra's summary line ("update_nodes: everything applied." …), or the error. */
    summary: z.string().max(2_000),
    /** Layers it changed or made. */
    touched: z.array(z.string()).max(200).default([]),
  })
  .meta({ id: "CanvasOperationResult" });
export type CanvasOperationResult = z.infer<typeof CanvasOperationResult>;

export const CanvasApplyOutput = z
  .object({
    contentId: EntityId,
    /** The new version (the edited document, its renders). */
    version: z.number().int().min(1),
    baseVersion: z.number().int().min(1),
    results: z.array(CanvasOperationResult).max(MAX_CANVAS_OPERATIONS),
    slides: z.number().int().min(1),
    /** The `content.check` job over the new version (null: it could not be queued). */
    checkJobId: JobId.nullable(),
  })
  .meta({ id: "CanvasApplyOutput" });
export type CanvasApplyOutput = z.infer<typeof CanvasApplyOutput>;

export const CanvasReadPayload = z
  .object({
    /** Default: the post's current version. */
    version: z.number().int().min(1).optional(),
    /** Layers to read in full (Wecra's `get_design_context`: layout, effects, constraints …). */
    nodeIds: z.array(z.string().min(1).max(64)).max(20).optional(),
  })
  .meta({ id: "CanvasReadPayload" });
export type CanvasReadPayload = z.infer<typeof CanvasReadPayload>;

// --- canvas.create (Faz 2: the Wecra engine, "Boş tuvalden yeni post") ----------------------
//
// A post's version from a blank Wecra document: one top-level frame per slide ("Kare 1", "Kare 2"
// …, the slide size, white, side by side), then — optionally — Wecra's design operations as in
// `canvas.apply`. Frames are not known by id before they exist, so an operation names the N-th
// frame as `"frame:N"` (1-based) in `parentId`, `nodeId` or `nodeIds`; the runner puts the frame's
// id there. The version is stored exactly as the canvas saves one (renders, facts, the bundle as
// `editorDocument`, checks), so the post opens on the canvas and is editable there.

/** `"frame:N"`: the N-th slide frame (1-based) of a `canvas.create` document. */
export const CANVAS_FRAME_REF = /^frame:(\d{1,2})$/;

export function canvasFrameRef(slide: number): string {
  return `frame:${slide}`;
}

const FRAME_REF_KEYS = new Set(["parentId", "nodeId", "nodeIds"]);

/**
 * `args` with every `"frame:N"` in `parentId` / `nodeId` / `nodeIds` (at any depth: nested
 * `nodes`, `updates`) replaced by the N-th frame's id. Unknown frames stay as they are (Wecra then
 * says the layer does not exist).
 */
export function resolveCanvasFrameRefs(
  args: Record<string, unknown>,
  frameIds: readonly string[],
): Record<string, unknown> {
  const swap = (v: unknown): unknown => {
    if (typeof v !== "string") return v;
    const m = CANVAS_FRAME_REF.exec(v);
    return m ? (frameIds[Number(m[1]) - 1] ?? v) : v;
  };
  const walk = (value: unknown): unknown => {
    if (Array.isArray(value)) return value.map(walk);
    if (value && typeof value === "object") {
      const out: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
        if (!FRAME_REF_KEYS.has(k)) out[k] = walk(v);
        else out[k] = Array.isArray(v) ? v.map(swap) : swap(v);
      }
      return out;
    }
    return value;
  };
  return walk(args) as Record<string, unknown>;
}

const CanvasPx = z.number().int().min(1).max(MAX_ARTBOARD_PX);

export const CanvasCreatePayload = z
  .object({
    /**
     * The post's current version the blank document replaces (null / absent: the post has no
     * version yet). A different current version fails the job without a change.
     */
    baseVersion: z.number().int().min(1).nullable().optional(),
    slides: z.number().int().min(1).max(SLIDE_LIMITS.carousel.max),
    width: CanvasPx,
    height: CanvasPx,
    /** Design operations on the blank frames (`"frame:N"` names a frame); none: a blank post. */
    operations: z.array(CanvasOperation).max(MAX_CANVAS_OPERATIONS).default([]),
    /** The version's origin: `generated` (the Wecra engine) or `manual_edit` (the owner's blank). */
    origin: ContentVersionOrigin.exclude(["ai_edit"]).default("generated"),
    note: z.string().trim().max(500).optional(),
    conversationId: EntityId.optional(),
    /** The `content.generate` job this is part of (logs). */
    generateJobId: JobId.optional(),
  })
  .meta({ id: "CanvasCreatePayload" });
export type CanvasCreatePayload = z.infer<typeof CanvasCreatePayload>;
export type CanvasCreatePayloadInput = z.input<typeof CanvasCreatePayload>;

export const CanvasCreateOutput = z
  .object({
    contentId: EntityId,
    version: z.number().int().min(1),
    /** The slide frames' ids, in reading order (what `"frame:N"` became). */
    frameIds: z.array(z.string()).max(SLIDE_LIMITS.carousel.max),
    results: z.array(CanvasOperationResult).max(MAX_CANVAS_OPERATIONS),
    slides: z.number().int().min(1),
    checkJobId: JobId.nullable(),
  })
  .meta({ id: "CanvasCreateOutput" });
export type CanvasCreateOutput = z.infer<typeof CanvasCreateOutput>;

// --- canvas.session (the Wecra engine's design loop) ------------------------------------------
//
// The design agent designs on Wecra's canvas the way Wecra's own agent does: it creates frames'
// layers with Wecra's tools, reads them back (outline, design context, a screenshot), refines, and
// says when it is done. The Mac app's canvas runner holds the document between calls:
//
// - `open`: a blank Wecra document for the post (one white frame per slide, as `canvas.create`
//   makes it), kept in the runner's page as a session. The output names the frames and — added
//   by the Mac app's main process — `endpoint`, a loopback URL the worker sends the session's
//   other actions to directly (bearer token: the one whose SHA-256 the open carried), so tool
//   calls and screenshots never go through the hub (nor its job list and live stream);
// - `tools`: Wecra's tool definitions (their JSON Schemas), Wecra's agent instructions and the
//   skills, as the vendored Wecra code has them — the worker (public code) never carries them;
// - `call`: one of Wecra's tools on the session's document (Wecra's own `runTool`), with Studio's
//   additions (pictures by `assetId`, `"frame:N"`, the slide count, Studio's review);
// - `check`: the slides' review (layers with their effects, blend, type, the fonts as resolved;
//   text outside the safe area, overlaps, missing fonts, pictures not loaded …) and, on request,
//   each slide's render;
// - `commit`: the document becomes the post's version exactly as `canvas.create` stores one;
// - `close`: the session ends without a version (an idle one ends by itself).

export const CANVAS_SESSION_ACTIONS = [
  "open",
  "tools",
  "call",
  "check",
  "commit",
  "close",
] as const;
export type CanvasSessionAction = (typeof CANVAS_SESSION_ACTIONS)[number];

export const CanvasSessionId = z.string().regex(/^[A-Za-z0-9_-]{8,64}$/);

/** Arguments of one call: room for a whole slide's layers, not for pictures (by asset id). */
export const MAX_CANVAS_SESSION_ARGS_BYTES = 90_000;

const SessionArgs = z
  .record(z.string(), z.unknown())
  .default({})
  .refine(jsonWithin(MAX_CANVAS_SESSION_ARGS_BYTES), {
    message: `arguments over ${MAX_CANVAS_SESSION_ARGS_BYTES} bytes`,
  });

/** The longest a canvas session may wait for its next call (the design loop's longest budget). */
export const CANVAS_SESSION_MAX_IDLE_MS = 65 * 60_000;

export const CanvasSessionOpen = z.object({
  action: z.literal("open"),
  sessionId: CanvasSessionId,
  /** SHA-256 (hex) of the bearer token of the session's direct calls (never the token). */
  tokenHash: z.string().regex(/^[0-9a-f]{64}$/),
  /** As `canvas.create`: the post's current version the new one replaces (null: none yet). */
  baseVersion: z.number().int().min(1).nullable().optional(),
  slides: z.number().int().min(1).max(SLIDE_LIMITS.carousel.max),
  /** What the slide count may become (`set_slide_count`); default: `slides`. */
  minSlides: z.number().int().min(1).max(SLIDE_LIMITS.carousel.max).optional(),
  maxSlides: z.number().int().min(1).max(SLIDE_LIMITS.carousel.max).optional(),
  width: CanvasPx,
  height: CanvasPx,
  /** The platforms (the safe areas of the review). */
  platforms: z.array(Platform).max(3).optional(),
  /** The `content.generate` job the session is part of (the version's job, logs). */
  generateJobId: JobId.optional(),
  /**
   * How long the session may wait for its next call before the runner ends it: the design loop's
   * own budget (the model may think for minutes between calls). The runner's default otherwise.
   */
  idleMs: z.number().int().min(60_000).max(CANVAS_SESSION_MAX_IDLE_MS).optional(),
});

export const CanvasSessionTools = z.object({
  action: z.literal("tools"),
  sessionId: CanvasSessionId,
});

export const CanvasSessionCall = z.object({
  action: z.literal("call"),
  sessionId: CanvasSessionId,
  tool: z.string().min(1).max(64),
  args: SessionArgs,
});

export const CanvasSessionCheck = z.object({
  action: z.literal("check"),
  sessionId: CanvasSessionId,
  /** Each slide's render too (JPEG, at most `renderMaxEdge` px on its long side). */
  renders: z.boolean().optional(),
  renderMaxEdge: z.number().int().min(128).max(2048).optional(),
});

export const CanvasSessionCommit = z.object({
  action: z.literal("commit"),
  sessionId: CanvasSessionId,
  origin: ContentVersionOrigin.exclude(["ai_edit"]).default("generated"),
  note: z.string().trim().max(500).optional(),
  conversationId: EntityId.optional(),
  /** Keep the session open after the version (default: it ends). */
  keepOpen: z.boolean().optional(),
});

export const CanvasSessionClose = z.object({
  action: z.literal("close"),
  sessionId: CanvasSessionId,
});

export const CanvasSessionPayload = z
  .discriminatedUnion("action", [
    CanvasSessionOpen,
    CanvasSessionTools,
    CanvasSessionCall,
    CanvasSessionCheck,
    CanvasSessionCommit,
    CanvasSessionClose,
  ])
  .meta({ id: "CanvasSessionPayload" });
export type CanvasSessionPayload = z.infer<typeof CanvasSessionPayload>;
export type CanvasSessionPayloadInput = z.input<typeof CanvasSessionPayload>;

export const CanvasSessionOpenOutput = z.object({
  sessionId: CanvasSessionId,
  contentId: EntityId,
  /** The slide frames' ids, in reading order. */
  frameIds: z.array(z.string()).max(SLIDE_LIMITS.carousel.max),
  /** The Mac app's loopback URL for the session's other actions (absent: through the hub). */
  endpoint: z.string().url().optional(),
  /** The vendored Wecra version the tools come from. */
  wecraVersion: z.string().max(64).optional(),
});
export type CanvasSessionOpenOutput = z.infer<typeof CanvasSessionOpenOutput>;

/** One tool as an MCP server lists it (Wecra's ToolDef without `write`). */
export const CanvasSessionTool = z.object({
  name: z.string().min(1).max(64),
  title: z.string().max(200).optional(),
  description: z.string().max(20_000),
  inputSchema: z.record(z.string(), z.unknown()),
});
export type CanvasSessionTool = z.infer<typeof CanvasSessionTool>;

export const CanvasSessionToolsOutput = z.object({
  tools: z.array(CanvasSessionTool).max(200),
  /** Wecra's own design-agent instructions (its MCP server's `instructions`). */
  instructions: z.string().max(100_000),
  /** The skills `get_skill` answers (name and description). */
  skills: z
    .array(z.object({ name: z.string().max(80), description: z.string().max(2_000) }))
    .max(50),
  wecraVersion: z.string().max(64).optional(),
});
export type CanvasSessionToolsOutput = z.infer<typeof CanvasSessionToolsOutput>;

export const CanvasSessionContent = z.discriminatedUnion("type", [
  z.object({ type: z.literal("text"), text: z.string() }),
  z.object({ type: z.literal("image"), data: z.string(), mimeType: z.string().max(64) }),
]);
export type CanvasSessionContent = z.infer<typeof CanvasSessionContent>;

export const CanvasSessionCallOutput = z.object({
  ok: z.boolean(),
  content: z.array(CanvasSessionContent).max(20),
  /** Layers it made or changed. */
  touched: z.array(z.string()).max(500).default([]),
  /** The slide frames now (after `set_slide_count`). */
  frameIds: z.array(z.string()).max(SLIDE_LIMITS.carousel.max).optional(),
});
export type CanvasSessionCallOutput = z.infer<typeof CanvasSessionCallOutput>;

/** A concrete problem of a slide the review found. */
export const CanvasReviewProblem = z.object({
  slide: z.number().int().min(1),
  /** The layer (Wecra id), when it is one layer's. */
  nodeId: z.string().max(64).optional(),
  name: z.string().max(200).optional(),
  kind: z.enum([
    "empty_slide",
    "text_overflow",
    "outside_safe_area",
    "outside_frame",
    "text_overlap",
    "text_on_picture_area",
    "missing_font",
    "image_not_loaded",
    "text_too_small",
    "picture_area",
    "slide_frame",
  ]),
  /** Must be fixed before the design is done (the others are worth a look). */
  blocking: z.boolean(),
  detail: z.string().max(600),
});
export type CanvasReviewProblem = z.infer<typeof CanvasReviewProblem>;

export const CanvasSessionCheckOutput = z.object({
  /** Each slide's layers as the review reads them (JSON, for the model). */
  slides: z.array(z.record(z.string(), z.unknown())).max(SLIDE_LIMITS.carousel.max),
  problems: z.array(CanvasReviewProblem).max(200),
  renders: z
    .array(z.object({ slide: z.number().int().min(1), data: z.string(), mimeType: z.string() }))
    .max(SLIDE_LIMITS.carousel.max)
    .optional(),
});
export type CanvasSessionCheckOutput = z.infer<typeof CanvasSessionCheckOutput>;

export const CanvasSessionCommitOutput = z.object({
  contentId: EntityId,
  version: z.number().int().min(1),
  frameIds: z.array(z.string()).max(SLIDE_LIMITS.carousel.max),
  slides: z.number().int().min(1),
  checkJobId: JobId.nullable(),
});
export type CanvasSessionCommitOutput = z.infer<typeof CanvasSessionCommitOutput>;

// --- content.details ("Bilgileri üret", Faz 2) ------------------------------------------------

/** What "Bilgileri üret" may write. */
export const CONTENT_DETAIL_FIELDS = ["title", "caption", "altText", "firstComment"] as const;
export type ContentDetailField = (typeof CONTENT_DETAIL_FIELDS)[number];

export const ContentDetailsPayload = z
  .object({
    /** The version whose design is read (default: the current one). */
    version: z.number().int().min(1).optional(),
    /** Default: all of them. */
    fields: z.array(z.enum(CONTENT_DETAIL_FIELDS)).min(1).max(4).optional(),
    /** The owner's note for this round ("daha kısa", "soru ile bitsin"). */
    instructions: z.string().trim().max(2_000).optional(),
    model: AgentModel.optional(),
    effort: AgentEffort.optional(),
  })
  .meta({ id: "ContentDetailsPayload" });
export type ContentDetailsPayload = z.infer<typeof ContentDetailsPayload>;
export type ContentDetailsPayloadInput = z.input<typeof ContentDetailsPayload>;

export const ContentDetailsOutput = z
  .object({
    contentId: EntityId,
    /** The version that was read; the design is never changed (no new version). */
    version: z.number().int().min(1),
    written: z.array(z.enum(CONTENT_DETAIL_FIELDS)),
    title: z.string().nullable(),
    caption: z.string().nullable(),
    hashtags: z.array(z.string()),
    altTexts: z.array(z.string().nullable()),
    firstComment: z.string().nullable(),
    /** What was left as it was, and why ("onaylı post: açıklama değişmedi"). */
    notes: z.array(z.string()).max(10),
  })
  .meta({ id: "ContentDetailsOutput" });
export type ContentDetailsOutput = z.infer<typeof ContentDetailsOutput>;

/** Job types only the API itself creates; `POST /api/jobs` refuses them. */
export const INTERNAL_JOB_TYPES = [
  "chat.turn",
  "tool.install",
  "tool.uninstall",
  "instagram.import_history",
  "music.analyze",
  "music.generate",
] as const satisfies readonly JobType[];

/** The most objects one `image.segment` returns (the largest first). */
export const MAX_IMAGE_SEGMENT_OBJECTS = 16;

/**
 * `image.segment` ("Nesne seçimi", the post editor): the objects of one picture of the brand's
 * media found by Apple's Vision on the Mac (`VNGenerateForegroundInstanceMaskRequest`, the
 * vision helper's `instance-masks`). Free (no model call, seconds); nothing is stored: the masks
 * come back in the job's output (`ImageSegmentOutput`).
 */
export const ImageSegmentPayload = z
  .object({
    /** The picture (an image asset of the job's brand). */
    sourceAssetId: EntityId,
    /**
     * The picture is a temporary file (`isTemporaryAsset`, asset.ts) the post editor uploaded:
     * it is deleted when the job ends, done or failed for good (with or without this flag).
     */
    temporary: z.boolean().optional(),
    /** The post the picture is in, when there is one (logs only; optional). */
    contentId: EntityId.optional(),
    /** The masks' long side in pixels (the picture's aspect kept; never larger than it). */
    maxSide: z.number().int().min(64).max(2048).default(1024),
  })
  .meta({ id: "ImageSegmentPayload" });
export type ImageSegmentPayload = z.infer<typeof ImageSegmentPayload>;
export type ImageSegmentPayloadInput = z.input<typeof ImageSegmentPayload>;

/** One object of a picture: its mask and where it is. */
export const ImageSegmentObject = z
  .object({
    /**
     * PNG, base64 without a `data:` prefix, `width` × `height` of the output: opaque 8-bit grey,
     * 255 (white) the object, 0 (black) the rest.
     */
    mask: z.string().min(1),
    /** The object's bounding box, 0…1 of the picture, from its top-left corner. */
    box: z.object({
      x: z.number().min(0).max(1),
      y: z.number().min(0).max(1),
      width: z.number().min(0).max(1),
      height: z.number().min(0).max(1),
    }),
    /** The share of the picture the object covers, 0…1. */
    area: z.number().min(0).max(1),
  })
  .meta({ id: "ImageSegmentObject" });
export type ImageSegmentObject = z.infer<typeof ImageSegmentObject>;

export const ImageSegmentOutput = z
  .object({
    sourceAssetId: EntityId,
    /** The picture's pixel size, upright. */
    sourceWidth: z.number().int().min(1),
    sourceHeight: z.number().int().min(1),
    /** The masks' pixel size: the picture's long side brought to `maxSide`, aspect kept. */
    width: z.number().int().min(1),
    height: z.number().int().min(1),
    /** Largest (`area`) first; empty when Vision finds no object (not an error). */
    objects: z.array(ImageSegmentObject).max(MAX_IMAGE_SEGMENT_OBJECTS),
  })
  .meta({ id: "ImageSegmentOutput" });
export type ImageSegmentOutput = z.infer<typeof ImageSegmentOutput>;

/**
 * Job types `POST /api/jobs/{id}/retry` queues again (a new job: same type, brand, content and
 * payload; a plan item's generation goes through the plan, so the item follows the new job).
 * Not `chat.turn` (the conversation retries itself) nor `schedule.publish` (publishing has its
 * own safe retry: a second job could post twice).
 */
export const RETRYABLE_JOB_TYPES = [
  "demo.echo",
  "content.generate",
  "content.render",
  "brand.analyze",
  "image.generate",
  "image.layers",
  "image.edit",
  "brand.skill_draft",
  "content.check",
  "canvas.read",
  "canvas.apply",
  "canvas.create",
  "content.details",
  "tool.install",
  "product.label_read",
] as const satisfies readonly JobType[];

/** A finished job the user may queue again ("Yeniden dene"): failed or cancelled, of a retryable type. */
export function isRetryableJob(job: Pick<Job, "type" | "status">): boolean {
  return (
    (RETRYABLE_JOB_TYPES as readonly string[]).includes(job.type) &&
    (job.status === "failed" || job.status === "cancelled")
  );
}

/** Per-type payload schemas known so far; other types accept any object. */
export const JOB_PAYLOAD_SCHEMAS: Partial<Record<JobType, z.ZodType>> = {
  "demo.echo": DemoEchoPayload,
  "chat.turn": ChatTurnPayload,
  "content.render": ContentRenderPayload,
  "image.generate": ImageGeneratePayload,
  "image.layers": ImageLayersPayload,
  "image.edit": ImageEditPayload,
  "image.segment": ImageSegmentPayload,
  "image.batch_submit": ImageBatchSubmitPayload,
  "schedule.publish": SchedulePublishPayload,
  "brand.skill_draft": BrandSkillDraftPayload,
  "content.check": ContentCheckPayload,
  "canvas.read": CanvasReadPayload,
  "canvas.apply": CanvasApplyPayload,
  "media.analyze": MediaAnalyzePayload,
  "insights.sync": InsightsSyncPayload,
  "comments.sync": CommentsSyncPayload,
  "comments.suggest": CommentsSuggestPayload,
  "canvas.create": CanvasCreatePayload,
  "canvas.session": CanvasSessionPayload,
  "canvas.import": CanvasImportPayload,
  "content.details": ContentDetailsPayload,
  "tool.install": ToolInstallPayload,
  "tool.uninstall": ToolUninstallPayload,
  "instagram.import_history": InstagramImportPayload,
  "product.label_read": ProductLabelReadPayload,
  "music.analyze": MusicAnalyzePayload,
  "music.generate": MusicGeneratePayload,
};

// --- Live updates and worker presence (F1-6) --------------------------------

/** Filter for `GET /api/jobs/stream`: one job, one brand, or (neither) all jobs. */
export const JobStreamQuery = z
  .object({ jobId: JobId.optional(), brandId: EntityId.optional() })
  .refine((q) => !(q.jobId && q.brandId), "pass jobId or brandId, not both");
export type JobStreamQuery = z.input<typeof JobStreamQuery>;

export const ConnectedWorker = z
  .object({
    workerId: z.string(),
    workerVersion: z.string().optional(),
    capabilities: z.array(z.string()),
    /** Jobs the worker runs at the same time. */
    concurrency: z.number().int().min(1),
    connectedAt: Timestamp,
    lastSeenAt: Timestamp,
    /** True after the worker announced a graceful shutdown. */
    draining: z.boolean(),
    /** `hello.preference` when the worker sent one (higher gets jobs first). */
    preference: z.number().int().optional(),
    /** `hello.features` when the worker sent them (worker-features.ts); absent: older worker. */
    features: z.array(z.string()).optional(),
  })
  .meta({ id: "ConnectedWorker" });
export type ConnectedWorker = z.infer<typeof ConnectedWorker>;

export const PresenceJob = z
  .object({
    id: JobId,
    type: JobType,
    brandId: EntityId.optional(),
    workerId: z.string().optional(),
    progress: z.number().min(0).max(1).optional(),
    progressMessage: z.string().optional(),
    startedAt: Timestamp.optional(),
  })
  .meta({ id: "PresenceJob" });
export type PresenceJob = z.infer<typeof PresenceJob>;

/** One subscription limit window as the worker observed it. */
export const UsageWindow = z
  .object({
    kind: z.enum(["five_hour", "weekly", "other"]),
    /** 0..100 */
    usedPercent: z.number().min(0).max(100).optional(),
    resetsAt: Timestamp.optional(),
    /** True when the window's limit is reached. */
    limited: z.boolean(),
  })
  .meta({ id: "UsageWindow" });
export type UsageWindow = z.infer<typeof UsageWindow>;

/** Remaining subscription usage, last reported by a worker (`worker.usage`). */
export const WorkerUsage = z
  .object({
    windows: z.array(UsageWindow).max(16),
    /** Where the worker read it (free-form, e.g. "claude-cli"). */
    source: z.string().min(1).max(200),
    observedAt: Timestamp,
  })
  .meta({ id: "WorkerUsage" });
export type WorkerUsage = z.infer<typeof WorkerUsage>;

/** "Is the Mac online?" — `GET /api/workers/presence` and the job stream. */
export const WorkerPresence = z
  .object({
    online: z.boolean(),
    /** Last message from any worker; null if no worker ever connected. */
    lastSeenAt: Timestamp.nullable(),
    workers: z.array(ConnectedWorker),
    /** Jobs currently `running`. */
    currentJobs: z.array(PresenceJob),
    /** Jobs waiting in `queued`. */
    queueLength: z.number().int().min(0),
    /** Latest `worker.usage` report (kept across hub restarts); absent until a worker sent one. */
    usage: WorkerUsage.optional(),
    /**
     * The Mac's Claude sign-in as the worker last reported it (`worker.claude`,
     * kept across hub restarts); absent until a worker sent one.
     */
    claude: ClaudeAccount.optional(),
    /**
     * The Mac's Gemini API / CLI readiness as the worker last reported it
     * (`worker.gemini`, kept across hub restarts); absent until a worker sent one.
     */
    gemini: GeminiAccount.optional(),
    /**
     * The Mac's other AI providers (Codex CLI, OpenAI API, Antigravity CLI) as the worker last
     * reported them (`worker.providers`); absent until a worker sent them.
     */
    providers: z.array(AiProviderStatus).optional(),
    /**
     * The tools Studio uses on the Mac (ffmpeg, Claude Code …) as the worker last reported them
     * (`worker.tools`, tools.ts); absent until a worker sent them.
     */
    tools: z.array(ToolStatus).optional(),
  })
  .meta({ id: "WorkerPresence" });
export type WorkerPresence = z.infer<typeof WorkerPresence>;
