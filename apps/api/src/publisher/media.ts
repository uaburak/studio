/**
 * The files an API publish sends (cloud mode), prepared from what is already in `studio-media`:
 *
 * - Pictures: the approved version's slide renders. The post editor keeps them at 2x; the
 *   platforms get them at the slide's own size, Instagram as JPEG no wider than 1440 px (the same
 *   rules as the Mac worker, apps/worker publish/handler.ts). A render that already fits is sent
 *   as it is (no copy); one that does not is converted once with the Images binding and kept under
 *   `publish/{scheduleId}/` until the publish is over.
 * - Videos (Reels, LinkedIn video): the rendered video asset as it is. Never read into memory here:
 *   Meta pulls it from the signed URL, which streams it from R2 (Range requests included), and
 *   LinkedIn gets it in parts read by range (`r2MediaReader`).
 * - Reels cover picture: a 1080 × 1920 JPEG copy (Instagram takes JPEG only, at most 8 MB).
 * - LinkedIn documents (carousels): a PDF built from the slides as JPEG pages (`pdf.ts`).
 *
 * What only the Mac can make (slide renders, the Reels video) is not made here: when it is
 * missing, the publish fails with `MediaNotReady` and says so in Turkish.
 */

import {
  type PublishKindName,
  type ResolvedPublishDetails,
  readReelVersionInfo,
} from "@studio/contract";
import type { MediaReader } from "@studio/publishers";
import { inArray } from "drizzle-orm";
import type { Db } from "../db/client.ts";
import { assets } from "../db/schema.ts";
import { jpegPagesToPdf } from "./pdf.ts";

export interface PreparedMedia {
  /** File name in the signed URL and the publisher's media key: `slide-1.jpg`, `reel.mp4` … */
  id: string;
  /** R2 key the bytes are read from. */
  key: string;
  kind: "image" | "video" | "document";
  mimeType: string;
  bytes: number;
  width?: number;
  height?: number;
  durationMs?: number;
  /** The Reels cover picture (not a post medium). */
  role?: "cover";
  /** A copy made for this publish (under `publish/{scheduleId}/`), removed after it. */
  owned: boolean;
  altText?: string;
  userTags?: { username: string; x: number; y: number }[];
}

/** The content misses something only the Mac makes (slide renders, the Reels video). */
export class MediaNotReady extends Error {
  override name = "MediaNotReady";
}

export interface MediaEnv {
  MEDIA: R2Bucket;
  IMAGES: ImagesBinding;
}

export interface SlideInput {
  html: string;
  width: number;
  height: number;
  renderedAssetId: string | null;
}

type AssetRow = typeof assets.$inferSelect;

export const publishMediaPrefix = (scheduleId: string) => `publish/${scheduleId}/`;

/** Instagram rejects wider images (Graph API); the worker uses the same limit. */
const INSTAGRAM_MAX_WIDTH = 1440;
const COVER_MAX_BYTES = 8 * 1024 * 1024;

async function loadAssets(db: Db, ids: string[]): Promise<Map<string, AssetRow>> {
  const unique = [...new Set(ids)];
  if (unique.length === 0) return new Map();
  const rows = await db.select().from(assets).where(inArray(assets.id, unique));
  return new Map(rows.map((r) => [r.id, r]));
}

async function sourceStream(env: MediaEnv, row: AssetRow): Promise<ReadableStream<Uint8Array>> {
  const object = await env.MEDIA.get(row.objectKey);
  if (!object) throw new MediaNotReady("Yayınlanacak dosya depoda bulunamadı.");
  return object.body;
}

/** Width and height of a stored picture: its row, else the Images binding reads them. */
async function sizeOf(
  env: MediaEnv,
  row: AssetRow,
): Promise<{ width: number; height: number } | null> {
  if (row.width && row.height) return { width: row.width, height: row.height };
  try {
    const info = await env.IMAGES.info(await sourceStream(env, row));
    if ("width" in info && info.width && info.height) {
      return { width: info.width, height: info.height };
    }
  } catch {
    // unknown size: the caller converts conservatively
  }
  return null;
}

async function convert(
  env: MediaEnv,
  row: AssetRow,
  transform: ImageTransform | null,
  format: "image/jpeg" | "image/png",
  quality: number,
): Promise<Uint8Array> {
  let pipeline = env.IMAGES.input(await sourceStream(env, row));
  if (transform) pipeline = pipeline.transform(transform);
  const result = await pipeline.output({
    format,
    ...(format === "image/jpeg" ? { quality, background: "#ffffff" } : {}),
  });
  const bytes = new Uint8Array(await result.response().arrayBuffer());
  if (bytes.byteLength === 0) throw new Error("image conversion returned nothing");
  return bytes;
}

async function store(env: MediaEnv, key: string, bytes: Uint8Array, mimeType: string) {
  await env.MEDIA.put(key, bytes, { httpMetadata: { contentType: mimeType } });
}

async function readAll(env: MediaEnv, key: string): Promise<Uint8Array> {
  const object = await env.MEDIA.get(key);
  if (!object) throw new MediaNotReady("Yayınlanacak dosya depoda bulunamadı.");
  return new Uint8Array(await object.arrayBuffer());
}

/** One slide picture, as the platform wants it (see the module comment). */
async function prepareSlide(
  env: MediaEnv,
  scheduleId: string,
  index: number,
  slide: SlideInput,
  row: AssetRow,
  opts: { instagram: boolean; forceJpeg: boolean },
): Promise<PreparedMedia> {
  if (row.deletedAt) {
    throw new MediaNotReady(`Slayt ${index + 1} görseli silinmiş; postu yeniden üretin.`);
  }
  if (!row.mimeType.startsWith("image/")) {
    throw new MediaNotReady(`Slayt ${index + 1} için kayıtlı dosya bir görsel değil.`);
  }
  const size = await sizeOf(env, row);
  const downscale = Boolean(
    size &&
      size.width > slide.width &&
      Math.abs(size.width * slide.height - size.height * slide.width) <=
        Math.max(size.width, size.height),
  );
  const tooWide = !downscale && opts.instagram && (size?.width ?? 0) > INSTAGRAM_MAX_WIDTH;
  const isJpeg = row.mimeType === "image/jpeg";
  const outJpeg = isJpeg || opts.instagram || opts.forceJpeg;
  const needsFormat = outJpeg ? !isJpeg : row.mimeType !== "image/png";
  const ext = outJpeg ? "jpg" : "png";
  const id = `slide-${index + 1}.${ext}`;

  if (!downscale && !tooWide && !needsFormat) {
    return {
      id,
      key: row.objectKey,
      kind: "image",
      mimeType: row.mimeType,
      bytes: row.bytes,
      ...(size ? { width: size.width, height: size.height } : {}),
      owned: false,
    };
  }
  const width = downscale ? slide.width : tooWide ? INSTAGRAM_MAX_WIDTH : size?.width;
  const height = downscale
    ? slide.height
    : tooWide && size
      ? Math.round((size.height * INSTAGRAM_MAX_WIDTH) / size.width)
      : size?.height;
  const transform: ImageTransform | null = downscale
    ? { width: slide.width, height: slide.height, fit: "cover" }
    : tooWide
      ? { width: INSTAGRAM_MAX_WIDTH, fit: "scale-down" }
      : null;
  const mimeType = outJpeg ? "image/jpeg" : "image/png";
  const bytes = await convert(env, row, transform, mimeType, 92);
  const key = `${publishMediaPrefix(scheduleId)}${id}`;
  await store(env, key, bytes, mimeType);
  return {
    id,
    key,
    kind: "image",
    mimeType,
    bytes: bytes.byteLength,
    ...(width && height ? { width, height } : {}),
    owned: true,
  };
}

const isReelKind = (kind: PublishKindName) =>
  kind === "instagram.reel" || kind === "facebook.reel" || kind === "linkedin.video";

/**
 * Everything the publish needs for `kind`, in post order (the Reels cover last). Writes copies to
 * R2 only where a file must change; idempotent (same keys on a second run).
 */
export async function prepareMedia(
  env: MediaEnv,
  db: Db,
  input: {
    scheduleId: string;
    kind: PublishKindName;
    slides: SlideInput[];
    details: ResolvedPublishDetails;
  },
): Promise<PreparedMedia[]> {
  const { scheduleId, kind, slides, details } = input;
  if (kind === "linkedin.text") return [];

  if (isReelKind(kind)) {
    const info = readReelVersionInfo(slides[0]?.html ?? "");
    if (!info.videoAssetId) {
      throw new MediaNotReady(
        "Reels videosu henüz üretilmemiş; Mac açıkken videoyu üretip postu yeniden onaylayın ve zamanlayın.",
      );
    }
    const ids = [info.videoAssetId];
    const coverId =
      kind === "instagram.reel" && details.reelCover?.kind === "image"
        ? details.reelCover.assetId
        : null;
    if (coverId) ids.push(coverId);
    const rows = await loadAssets(db, ids);
    const video = rows.get(info.videoAssetId);
    if (!video || video.deletedAt) {
      throw new MediaNotReady("Reels videosu depoda bulunamadı ya da silinmiş.");
    }
    if (video.mimeType !== "video/mp4" && video.mimeType !== "video/quicktime") {
      throw new MediaNotReady("Reels videosu MP4 ya da MOV olmalı.");
    }
    const out: PreparedMedia[] = [
      {
        id: video.mimeType === "video/quicktime" ? "reel.mov" : "reel.mp4",
        key: video.objectKey,
        kind: "video",
        mimeType: video.mimeType,
        bytes: video.bytes,
        width: video.width ?? 1080,
        height: video.height ?? 1920,
        ...((video.durationMs ?? info.durationMs)
          ? { durationMs: video.durationMs ?? info.durationMs ?? undefined }
          : {}),
        owned: false,
      },
    ];
    const coverRow = coverId ? rows.get(coverId) : undefined;
    if (coverRow && !coverRow.deletedAt && coverRow.mimeType.startsWith("image/")) {
      // A cover that cannot be made is left out: Instagram then uses the video's frame.
      try {
        const bytes = await convert(
          env,
          coverRow,
          { width: 1080, height: 1920, fit: "cover" },
          "image/jpeg",
          90,
        );
        if (bytes.byteLength <= COVER_MAX_BYTES) {
          const key = `${publishMediaPrefix(scheduleId)}cover.jpg`;
          await store(env, key, bytes, "image/jpeg");
          out.push({
            id: "cover.jpg",
            key,
            kind: "image",
            mimeType: "image/jpeg",
            bytes: bytes.byteLength,
            width: 1080,
            height: 1920,
            role: "cover",
            owned: true,
          });
        }
      } catch (error) {
        console.warn(`publisher: Reels cover of ${scheduleId} skipped`, error);
      }
    }
    return out;
  }

  const missing = slides.findIndex((s) => !s.renderedAssetId);
  if (missing >= 0) {
    throw new MediaNotReady(
      `Slayt ${missing + 1} için görsel henüz üretilmemiş; Mac açıkken postu açıp görselleri üretin, sonra yeniden zamanlayın.`,
    );
  }
  const rows = await loadAssets(
    db,
    slides.map((s) => s.renderedAssetId ?? ""),
  );
  const instagram = kind.startsWith("instagram.");
  const document = kind === "linkedin.document";
  const pictures: PreparedMedia[] = [];
  for (const [i, slide] of slides.entries()) {
    const row = rows.get(slide.renderedAssetId ?? "");
    if (!row) throw new MediaNotReady(`Slayt ${i + 1} görseli depoda bulunamadı.`);
    const picture = await prepareSlide(env, scheduleId, i, slide, row, {
      instagram,
      forceJpeg: document,
    });
    const alt = details.altTexts[i];
    const tags = details.userTags[i];
    pictures.push({
      ...picture,
      ...(alt ? { altText: alt.slice(0, 1000) } : {}),
      ...(tags?.length ? { userTags: tags } : {}),
    });
  }
  if (!document) return pictures;

  // LinkedIn carousel: one PDF, a page per slide (read one by one; a few MB in all).
  const pages: Uint8Array[] = [];
  for (const p of pictures) pages.push(await readAll(env, p.key));
  const pdf = jpegPagesToPdf(pages);
  const key = `${publishMediaPrefix(scheduleId)}carousel.pdf`;
  await store(env, key, pdf, "application/pdf");
  return [
    {
      id: "carousel.pdf",
      key,
      kind: "document",
      mimeType: "application/pdf",
      bytes: pdf.byteLength,
      owned: true,
    },
  ];
}

/** Reads prepared files from R2 by media id (LinkedIn pushes the bytes itself). */
export function r2MediaReader(env: MediaEnv, media: readonly PreparedMedia[]): MediaReader {
  return {
    async read(key, range) {
      const entry = media.find((m) => m.id === key);
      if (!entry) throw new Error(`no prepared media ${key}`);
      const object = await env.MEDIA.get(entry.key, {
        range:
          range.length !== undefined
            ? { offset: range.offset, length: range.length }
            : { offset: range.offset },
      });
      if (!object) throw new Error(`stored media missing for ${key}`);
      return object.body;
    },
  };
}

/** Removes the copies an API publish made (best effort). */
export async function deletePreparedMedia(env: MediaEnv, scheduleId: string): Promise<void> {
  const prefix = publishMediaPrefix(scheduleId);
  let cursor: string | undefined;
  do {
    const page = await env.MEDIA.list({ prefix, ...(cursor ? { cursor } : {}) });
    const keys = page.objects.map((o) => o.key);
    if (keys.length) await env.MEDIA.delete(keys);
    cursor = page.truncated ? page.cursor : undefined;
  } while (cursor);
}

/** Reads the prepared media list stored on a schedule (`publish_media`). */
export function readPreparedMedia(value: unknown): PreparedMedia[] {
  if (!Array.isArray(value)) return [];
  return value.filter(
    (m): m is PreparedMedia =>
      !!m &&
      typeof m === "object" &&
      typeof (m as PreparedMedia).id === "string" &&
      typeof (m as PreparedMedia).key === "string" &&
      typeof (m as PreparedMedia).mimeType === "string",
  );
}
