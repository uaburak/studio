// "Wecra dosyasından aktar" (Faz 2, W1–W6): designs the owner made in Wecra itself (the Wecra app
// on this Mac, the same engine Studio's canvas embeds) become the posts' Studio versions as
// editable Wecra documents, 1:1 — not images.
//
// `canvas.import` runs in the Mac app's canvas runner (Wecra's engine): the Mac app copies the
// Wecra file out of Wecra's workspace (Wecra's own files are never written, an open Wecra app is
// never touched), merges its snapshot and journal, and for every post of the brand whose number
// matches a frame of the page builds a document with only that post's frames (in slide order:
// `07 · …`, `07 · 2/4 · …`, `07 · 3/4 · …`), keeping what they use (components, styles, variables,
// pictures — the pictures become the brand's assets). The document is stored as the post's
// `manual_edit` version exactly as the canvas saves one (renders, facts, the bundle, checks).
//
// Matching is by the leading number of a frame's name and of a post's title ("06 · Özellik · …"
// ↔ "06 · Özellik · Akora dokun, duy"); carousel extra slides are named "NN · k/m · …". Frames
// without a post and posts without frames are reported, nothing is created for them.
//
// K1: each imported version is approved (`approve`) and the post's pending schedules — cancelled
// by the API when a version is added, since approval is bound to a hash — are put back at the same
// times on the same accounts. A published or publishing post takes no new version (the API
// refuses); it is reported. `dryRun` (the default) only reports the mapping.
import { z } from "zod";
import { EntityId } from "./common.ts";
import { ContentStatus, ContentType } from "./content.ts";

/** A Wecra file key (Workspace/files/<fileKey>). */
export const WecraFileKey = z.string().regex(/^[A-Za-z0-9_-]{1,64}$/);

export const CanvasImportPayload = z
  .object({
    /** The Wecra file on this Mac. */
    fileKey: WecraFileKey,
    /**
     * The page whose top-level frames are the posts: its id ("6291460:1") or its name. Absent:
     * the page with the most numbered frames.
     */
    page: z.string().trim().min(1).max(200).optional(),
    /** Only the mapping, nothing changes (default). */
    dryRun: z.boolean().default(true),
    /** Approve each imported version and put its pending schedules back (K1). */
    approve: z.boolean().default(true),
    /**
     * Approve only when the mean pixel difference between the new render and the old approved
     * image is at most this (percent of 255). Absent: approve every imported version.
     */
    maxDiffPercent: z.number().min(0).max(100).optional(),
    /** Only these post numbers ("6", "06", "15"). */
    only: z
      .array(z.string().regex(/^\d{1,3}$/))
      .max(200)
      .optional(),
    /** Import again although the post's current version is this very import already. */
    force: z.boolean().default(false),
  })
  .meta({ id: "CanvasImportPayload" });
export type CanvasImportPayload = z.infer<typeof CanvasImportPayload>;
export type CanvasImportPayloadInput = z.input<typeof CanvasImportPayload>;

export const WecraImportFrame = z.object({
  id: z.string(),
  name: z.string(),
  width: z.number(),
  height: z.number(),
});
export type WecraImportFrame = z.infer<typeof WecraImportFrame>;

export const WecraImportDiff = z.object({
  /** Mean absolute difference of the RGB channels, percent of 255, over every slide. */
  meanPercent: z.number(),
  /** Pixels whose largest channel difference is over 10 %, percent of all. */
  changedPercent: z.number(),
  /** Per slide (null: the old version has no image for it). */
  slides: z.array(z.object({ meanPercent: z.number(), changedPercent: z.number() }).nullable()),
  /** The old approved version the new one was compared with. */
  againstVersion: z.number().int().nullable(),
});
export type WecraImportDiff = z.infer<typeof WecraImportDiff>;

export const WecraImportResult = z.object({
  version: z.number().int(),
  approved: z.boolean(),
  approveError: z.string().optional(),
  /** The content.check run of the new version when it was approved (or the wait ended). */
  checkStatus: z.string().optional(),
  /** Pending schedules put back (new ids) and the ones that could not be. */
  schedules: z.array(
    z.object({
      platform: z.string(),
      scheduledAt: z.string(),
      scheduleId: z.string().optional(),
      error: z.string().optional(),
    }),
  ),
  diff: WecraImportDiff.nullable(),
  /** Pictures of the document: uploaded now / already the brand's. */
  images: z.object({ total: z.number().int(), missing: z.number().int() }),
});
export type WecraImportResult = z.infer<typeof WecraImportResult>;

export const WecraImportMatch = z.object({
  /** The number both names start with ("06"). */
  number: z.string(),
  contentId: EntityId,
  title: z.string(),
  type: ContentType,
  status: ContentStatus,
  /** The post's frames in slide order. */
  frames: z.array(WecraImportFrame),
  action: z.enum(["import", "skip", "imported", "failed"]),
  /** Why it is skipped or failed (Turkish). */
  reason: z.string().optional(),
  result: WecraImportResult.optional(),
});
export type WecraImportMatch = z.infer<typeof WecraImportMatch>;

export const CanvasImportOutput = z
  .object({
    file: z.object({ fileKey: z.string(), name: z.string() }),
    page: z.object({ id: z.string(), name: z.string() }),
    dryRun: z.boolean(),
    matches: z.array(WecraImportMatch),
    /** Frames of the page with no post (unnumbered covers, numbers with no post). */
    unmatchedFrames: z.array(WecraImportFrame.extend({ reason: z.string() })),
    /** Posts of the brand no frame matches (Reels made in Studio, …). */
    unmatchedPosts: z.array(
      z.object({
        contentId: EntityId,
        title: z.string(),
        status: ContentStatus,
        reason: z.string(),
      }),
    ),
    /** Problems of the file itself (Turkish): a damaged journal tail, missing pictures … */
    notes: z.array(z.string()),
    summary: z.object({
      matched: z.number().int(),
      imported: z.number().int(),
      approved: z.number().int(),
      skipped: z.number().int(),
      failed: z.number().int(),
    }),
  })
  .meta({ id: "CanvasImportOutput" });
export type CanvasImportOutput = z.infer<typeof CanvasImportOutput>;
