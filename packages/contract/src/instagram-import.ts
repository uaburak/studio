import { z } from "zod";
import { EntityId, Timestamp } from "./common.ts";
import { type ContentType, MAX_ARTBOARD_PX, SLIDE_LIMITS, type SlideLayout } from "./content.ts";

/**
 * Instagram history import (docs/PLAN-2026-11-25-seri-instagram.md, Faz I1–I2).
 *
 * `instagram.import_history` reads every media of a connected Instagram account through the
 * Graph API (`/{ig-user-id}/media`, page by page, carousel children included), downloads the
 * pictures (and, for videos and Reels, the video and its cover) into the brand's media, and makes
 * one Studio post per Instagram media: status `published`, the Instagram caption as its text, a
 * `manual_edit` version whose slides are the pictures, and a `published` schedule on the account
 * carrying the media id (`externalPostId`), the permalink and the original time — exactly how a
 * post Studio published itself is recorded. So statistics and comment syncs find them (I2), and
 * a second import only adds what is new (the media id is the key; posts Studio published itself
 * are recognised by the same id). It never publishes anything.
 *
 * Where the work happens: the Mac worker reads Graph and downloads (it has the network and the
 * image tools); the API keeps the ledger (`instagram_imports`) and writes each post in one batch.
 * Every post is committed on its own, so an interrupted import (Mac restart, worker restart)
 * continues where it stopped when the job runs again: what is committed is skipped, pictures
 * uploaded for a post that was not committed yet are reused (they are found by file name).
 */

export const INSTAGRAM_IMPORT_JOB_TYPE = "instagram.import_history" as const;

/** Media per Graph page (Meta allows up to 100 for `/media`; children make pages heavier). */
export const INSTAGRAM_IMPORT_PAGE_SIZE = 50;
/** Graph pages read at most in one import (100 × 50 = 5 000 media). */
export const INSTAGRAM_IMPORT_MAX_PAGES = 100;
/** Skipped media listed in a job's output at most. */
export const INSTAGRAM_IMPORT_MAX_SKIP_LIST = 50;

export const InstagramImportReason = z.enum(["connect", "manual"]).meta({
  id: "InstagramImportReason",
});
export type InstagramImportReason = z.infer<typeof InstagramImportReason>;

/** `instagram.import_history`: one Instagram account's whole history. */
export const InstagramImportPayload = z
  .object({
    socialAccountId: EntityId,
    /** `connect`: queued right after the account was connected; `manual`: the owner asked. */
    reason: InstagramImportReason.default("manual"),
  })
  .meta({ id: "InstagramImportPayload" });
export type InstagramImportPayload = z.infer<typeof InstagramImportPayload>;
export type InstagramImportPayloadInput = z.input<typeof InstagramImportPayload>;

export const InstagramImportSkip = z
  .object({
    mediaId: z.string().max(64),
    permalink: z.string().max(500).nullable(),
    /** Turkish, why it was not imported. */
    reason: z.string().max(300),
  })
  .meta({ id: "InstagramImportSkip" });
export type InstagramImportSkip = z.infer<typeof InstagramImportSkip>;

/** What a finished `instagram.import_history` reports. */
export const InstagramImportOutput = z
  .object({
    socialAccountId: EntityId,
    handle: z.string(),
    /** Media Instagram listed. */
    found: z.number().int().min(0),
    /** Posts made now. */
    imported: z.number().int().min(0),
    /** Already in Studio (imported before, or published by Studio itself). */
    alreadyInStudio: z.number().int().min(0),
    /** Not imported this time (tried again on the next import). */
    skipped: z.number().int().min(0),
    skippedItems: z.array(InstagramImportSkip).max(INSTAGRAM_IMPORT_MAX_SKIP_LIST),
    /** Videos stored without their file (larger than Studio's video limit): cover only. */
    videosWithoutFile: z.number().int().min(0),
    /** Turkish one-liner: "312 paylaşım çekildi, 4 atlandı". */
    summary: z.string(),
  })
  .meta({ id: "InstagramImportOutput" });
export type InstagramImportOutput = z.infer<typeof InstagramImportOutput>;

/** `GET /api/social-accounts/{id}/instagram-import`: what was imported and the latest run. */
export const InstagramImportStatus = z
  .object({
    socialAccountId: EntityId,
    /** Posts in Studio that came from this account's history (deleted ones included). */
    importedCount: z.number().int().min(0),
    /** When the last post was imported (null: never). */
    lastImportedAt: Timestamp.nullable(),
    /** The latest `instagram.import_history` job of the account (null: never run). */
    jobId: z.string().nullable(),
    jobStatus: z.enum(["queued", "running", "succeeded", "failed", "cancelled"]).nullable(),
    /** 0..1 while running. */
    progress: z.number().min(0).max(1).nullable(),
    /** Turkish progress line while running, the summary when finished, the error when failed. */
    message: z.string().nullable(),
    /** The finished job's report. */
    output: InstagramImportOutput.nullable(),
  })
  .meta({ id: "InstagramImportStatus" });
export type InstagramImportStatus = z.infer<typeof InstagramImportStatus>;

/** `POST /api/social-accounts/{id}/instagram-import`: the queued (or already running) job. */
export const InstagramImportStart = z
  .object({
    jobId: z.string(),
    /** False: an import of this account was already queued or running (that one is returned). */
    created: z.boolean(),
  })
  .meta({ id: "InstagramImportStart" });
export type InstagramImportStart = z.infer<typeof InstagramImportStart>;

// --- the worker's side --------------------------------------------------------------------------

/** `GET /api/worker/instagram-import/{socialAccountId}`: the account with its token. */
export const WorkerInstagramImportContext = z
  .object({
    socialAccountId: EntityId,
    brandId: EntityId,
    igUserId: z.string(),
    handle: z.string(),
    /** Null when the token cannot be read (the owner reconnects the account). */
    accessToken: z.string().nullable(),
  })
  .meta({ id: "WorkerInstagramImportContext" });
export type WorkerInstagramImportContext = z.infer<typeof WorkerInstagramImportContext>;

export const IgMediaId = z.string().min(1).max(64);

/** `POST /api/worker/instagram-import/{socialAccountId}/check`: which of these are known. */
export const WorkerInstagramImportCheck = z
  .object({ mediaIds: z.array(IgMediaId).min(1).max(200) })
  .meta({ id: "WorkerInstagramImportCheck" });
export type WorkerInstagramImportCheck = z.infer<typeof WorkerInstagramImportCheck>;

export const WorkerInstagramImportKnown = z
  .object({
    /** Already in Studio: imported before, or published by Studio itself on this account. */
    known: z.array(z.string()),
    /**
     * Files already uploaded for the asked media by an import that stopped before committing
     * the post (reused instead of downloaded again), by file name (`instagramImportFilename`).
     */
    uploaded: z.array(z.object({ filename: z.string(), assetId: EntityId })),
  })
  .meta({ id: "WorkerInstagramImportKnown" });
export type WorkerInstagramImportKnown = z.infer<typeof WorkerInstagramImportKnown>;

const SlidePx = z.number().int().min(1).max(MAX_ARTBOARD_PX);

export const WorkerInstagramImportSlide = z
  .object({
    /** The picture (a carousel image, a video's cover). */
    imageAssetId: EntityId,
    width: SlidePx,
    height: SlidePx,
    /** The video of a video slide (null: not stored, e.g. larger than the limit). */
    videoAssetId: EntityId.nullable().optional(),
    durationMs: z.number().int().positive().nullable().optional(),
  })
  .meta({ id: "WorkerInstagramImportSlide" });
export type WorkerInstagramImportSlide = z.infer<typeof WorkerInstagramImportSlide>;

/** `POST /api/worker/instagram-import/{socialAccountId}/items`: one media as a Studio post. */
export const WorkerInstagramImportItem = z
  .object({
    /** The import job (stored on the version). */
    jobId: z.string().max(128).optional(),
    mediaId: IgMediaId,
    /** Meta's `media_type`: IMAGE, VIDEO, CAROUSEL_ALBUM. */
    mediaType: z.string().max(40),
    /** Meta's `media_product_type`: FEED, REELS, STORY, AD … */
    productType: z.string().max(40).nullable(),
    caption: z.string().max(10_000),
    permalink: z.string().max(500).nullable(),
    /** When it was posted on Instagram. */
    timestamp: Timestamp,
    slides: z.array(WorkerInstagramImportSlide).min(1).max(SLIDE_LIMITS.carousel.max),
    /** Stored on the version next to the standard note (what could not be brought over). */
    note: z.string().max(500).nullable().optional(),
  })
  .meta({ id: "WorkerInstagramImportItem" });
export type WorkerInstagramImportItem = z.infer<typeof WorkerInstagramImportItem>;

export const WorkerInstagramImportItemResult = z
  .object({
    /** `duplicate`: the media was already in Studio (nothing written). */
    status: z.enum(["imported", "duplicate"]),
    contentId: EntityId.nullable(),
    scheduleId: EntityId.nullable(),
  })
  .meta({ id: "WorkerInstagramImportItemResult" });
export type WorkerInstagramImportItemResult = z.infer<typeof WorkerInstagramImportItemResult>;

// --- shared rules ---------------------------------------------------------------------------------

/**
 * Studio's post type of an Instagram media: Reels and videos are `reel`, stories `story`, an
 * album `carousel` (a `post` when only one of its items could be brought over), else `post`.
 */
export function instagramContentType(
  mediaType: string,
  productType: string | null,
  slideCount: number,
): ContentType {
  const product = (productType ?? "").toUpperCase();
  const media = mediaType.toUpperCase();
  if (product === "STORY") return "story";
  if (product === "REELS" || media === "VIDEO") return "reel";
  if (media === "CAROUSEL_ALBUM")
    return slideCount >= SLIDE_LIMITS.carousel.min ? "carousel" : "post";
  return "post";
}

/** The file name an imported file is stored under (and found again by on a resumed import). */
export function instagramImportFilename(
  mediaId: string,
  index: number,
  kind: "image" | "video",
  ext: string,
): string {
  return `instagram-${mediaId}-${index + 1}${kind === "video" ? "-video" : ""}${ext}`;
}

const FILENAME_RE = /^instagram-([A-Za-z0-9_]+)-(\d{1,2})(-video)?\.[a-z0-9]+$/;

export function parseInstagramImportFilename(
  name: string,
): { mediaId: string; index: number; kind: "image" | "video" } | null {
  const m = FILENAME_RE.exec(name);
  if (!m) return null;
  return { mediaId: m[1] as string, index: Number(m[2]) - 1, kind: m[3] ? "video" : "image" };
}

const TR_MONTHS = [
  "Ocak",
  "Şubat",
  "Mart",
  "Nisan",
  "Mayıs",
  "Haziran",
  "Temmuz",
  "Ağustos",
  "Eylül",
  "Ekim",
  "Kasım",
  "Aralık",
];

/** A post's title: the caption's first line (shortened), else "Instagram · 12 Mart 2024". */
export function instagramImportTitle(caption: string, timestamp: string): string {
  const first = caption
    .split("\n")
    .map((l) => l.trim())
    .find((l) => l.length > 0);
  if (first) {
    const chars = [...first];
    return chars.length > 80 ? `${chars.slice(0, 79).join("").trimEnd()}…` : first;
  }
  // Türkiye time (UTC+3) for the day.
  const d = new Date(new Date(timestamp).getTime() + 3 * 3_600_000);
  return `Instagram · ${d.getUTCDate()} ${TR_MONTHS[d.getUTCMonth()]} ${d.getUTCFullYear()}`;
}

const esc = (s: string) =>
  s.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

/**
 * One imported slide as the design contract stores it: the picture fills the artboard (its own
 * size) and is also the slide's render, so every client shows it as it is. A Reel's slide carries
 * its video like Studio's own reel versions (`data-reel`, `data-video-asset-id`,
 * `data-cover-asset-id`), so the Mac and the iPhone play it.
 */
export function instagramImportSlideHtml(o: {
  mediaId: string;
  imageAssetId: string;
  width: number;
  height: number;
  reel: boolean;
  videoAssetId?: string | null | undefined;
  durationMs?: number | null | undefined;
  alt?: string;
}): string {
  const alt = esc((o.alt ?? "").slice(0, 300));
  const size = `width:${o.width}px;height:${o.height}px`;
  const src = `/media/${encodeURIComponent(o.imageAssetId)}.jpg`;
  const video = o.videoAssetId ? ` data-video-asset-id="${esc(o.videoAssetId)}"` : "";
  const duration =
    o.durationMs && Number.isInteger(o.durationMs) ? ` data-duration-ms="${o.durationMs}"` : "";
  const main = o.reel
    ? `<main data-artboard data-reel="1"${video} data-cover-asset-id="${esc(o.imageAssetId)}"${duration} style="${size}">
<img data-layer="cover" data-type="image" data-role="background" class="reel-cover" src="${src}" alt="${alt}">
</main>`
    : `<main data-artboard${video}${duration} style="${size}">
<img data-layer="photo" data-type="image" data-role="background" src="${src}" alt="${alt}" style="position:absolute;left:0;top:0;${size};object-fit:cover">
</main>`;
  return `<!doctype html>
<html lang="tr">
<head>
<meta charset="utf-8">
<meta name="studio:contract" content="v1">
<meta name="studio:format" content="${o.width}x${o.height}">${o.reel ? '\n<meta name="studio:kind" content="reel">' : ""}
<meta name="studio:source" content="instagram">
<meta name="studio:instagram-media" content="${esc(o.mediaId)}">
<style>html, body { margin: 0; } main[data-artboard] { position: relative; overflow: hidden; background: #000; } .reel-cover { position: absolute; inset: 0; width: 100%; height: 100%; object-fit: cover; }</style>
</head>
<body>
${main}
</body>
</html>`;
}

/** The measured layout of an imported slide: the one picture over the whole artboard. */
export function instagramImportSlideLayout(
  width: number,
  height: number,
  reel: boolean,
): SlideLayout {
  return [
    {
      id: reel ? "cover" : "photo",
      type: "image",
      role: "background",
      parent: null,
      x: 0,
      y: 0,
      w: width,
      h: height,
      visible: true,
    },
  ];
}

/** Fit a picture's size into the artboard limit (proportionally; Instagram's are far below it). */
export function instagramImportArtboard(
  width: number,
  height: number,
): { width: number; height: number } {
  const w = Math.max(1, Math.round(width));
  const h = Math.max(1, Math.round(height));
  const scale = Math.min(1, MAX_ARTBOARD_PX / Math.max(w, h));
  return {
    width: Math.max(1, Math.min(MAX_ARTBOARD_PX, Math.round(w * scale))),
    height: Math.max(1, Math.min(MAX_ARTBOARD_PX, Math.round(h * scale))),
  };
}

/** "312 paylaşım çekildi, 4 atlandı" (the parts that are not zero). */
export function instagramImportSummary(
  o: Pick<InstagramImportOutput, "imported" | "skipped" | "alreadyInStudio" | "videosWithoutFile">,
): string {
  const parts = [`${o.imported} paylaşım çekildi`];
  if (o.alreadyInStudio > 0) parts.push(`${o.alreadyInStudio} zaten Studio'daydı`);
  if (o.skipped > 0) parts.push(`${o.skipped} atlandı`);
  if (o.videosWithoutFile > 0) parts.push(`${o.videosWithoutFile} videonun yalnızca kapağı alındı`);
  return parts.join(", ");
}
