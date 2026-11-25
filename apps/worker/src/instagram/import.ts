/**
 * `instagram.import_history` (Faz I1): a connected Instagram account's past posts into Studio.
 *
 * 1. The account and its token from the API (`/api/worker/instagram-import/{id}`).
 * 2. Every media from Graph, page by page (`/{ig-user-id}/media`, carousel children included).
 * 3. Which are already in Studio (imported before, or published by Studio itself) and which files
 *    an interrupted run already uploaded (`…/check`): those are skipped / reused, so a restarted
 *    import continues where it stopped.
 * 4. Oldest first, one media at a time: its pictures (a video's cover, a carousel's items) and
 *    videos are downloaded from Meta's CDN into the brand's media (`ingested`, named
 *    `instagram-<media id>-<n>…`), then the API writes the post (`…/items`): published, the
 *    caption, a version of the pictures, the published schedule with the media id. Each post is
 *    committed on its own; one that cannot be brought over is reported and skipped (the next
 *    import tries it again).
 *
 * Never publishes. Graph's rate limit (codes 4 / 17 / 32 / 613, 80000+, HTTP 429) is waited out
 * (Meta's own estimate, else 15 minutes) a few times before the job gives up; the job can be run
 * again and resumes. A video above Studio's video limit keeps its cover only (noted on the post).
 */
import {
  ASSET_MIME_RULES,
  type Asset,
  INSTAGRAM_IMPORT_MAX_PAGES,
  INSTAGRAM_IMPORT_MAX_SKIP_LIST,
  INSTAGRAM_IMPORT_PAGE_SIZE,
  type InstagramImportOutput,
  InstagramImportPayload,
  type InstagramImportSkip,
  instagramImportArtboard,
  instagramImportFilename,
  instagramImportSummary,
  type WorkerInstagramImportSlide,
} from "@studio/contract";
import sharp from "sharp";
import {
  classifyEngagementError,
  GraphClient,
  type InstagramHistoryChild,
  type InstagramHistoryMedia,
  type InstagramHistoryPage,
  readInstagramHistoryMedia,
  readInstagramHistoryPage,
} from "../../../../packages/publishers/src/index.ts";
import type { StudioApi } from "../api.ts";
import type { Logger } from "../log.ts";
import { defineHandler, type JobContext } from "../registry.ts";

export interface InstagramImportDeps {
  api: StudioApi;
  logger: Logger;
  /** Graph API fetch (tests: the fake Graph API). */
  publisherFetch?: typeof globalThis.fetch;
  /** Meta's CDN downloads (default: `publisherFetch`, then the global fetch). */
  downloadFetch?: typeof globalThis.fetch;
  /** Waiting out a rate limit (tests: instant). */
  sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
  /** Largest video file stored (default: Studio's `video/mp4` limit). */
  maxVideoBytes?: number;
}

/** Rate-limit waits in one job before it stops (it can be run again and resumes). */
const MAX_RATE_LIMIT_WAITS = 4;
/** Longest single wait for Meta's rate limit. */
const MAX_RATE_LIMIT_WAIT_MS = 30 * 60_000;
const DEFAULT_RATE_LIMIT_WAIT_MS = 15 * 60_000;
const MAX_IMAGE_BYTES = ASSET_MIME_RULES["image/jpeg"].maxBytes;
const NO_TOKEN =
  "Hesabın erişim anahtarı okunamadı; hesabı Ayarlar → Hesaplar'dan yeniden bağlayın.";

/** A failure that skips one media (reported, tried again by the next import). */
class SkipMedia extends Error {
  override name = "SkipMedia";
}

/** A CDN answer that says the signed link is no longer valid (refresh it from Graph). */
class ExpiredLink extends Error {
  override name = "ExpiredLink";
}

/** A video above the stored-video limit (its cover is kept). */
class TooLarge extends Error {
  override name = "TooLarge";
}

function abortableSleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) return reject(signal.reason);
    const t = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(t);
      reject(signal.reason);
    };
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

function graphFor(deps: InstagramImportDeps, signal: AbortSignal): GraphClient {
  const base = deps.publisherFetch ?? globalThis.fetch.bind(globalThis);
  const sleep = deps.sleep;
  return new GraphClient({
    fetch: (input, init) =>
      base(input, {
        ...init,
        signal: init?.signal ? AbortSignal.any([init.signal, signal]) : signal,
      }),
    ...(sleep ? { sleep: (ms: number) => sleep(ms, signal) } : {}),
    // Reads: short waits inline; a longer rate limit comes back as `retryAfterMs`.
    retry: { maxAttempts: 4, baseDelayMs: 1_000, maxDelayMs: 30_000, maxInlineWaitMs: 60_000 },
  });
}

/** Download a file from Meta's CDN, refusing more than `maxBytes` (null: too large). */
async function download(
  fetchImpl: typeof globalThis.fetch,
  url: string,
  maxBytes: number,
  signal: AbortSignal,
): Promise<{ bytes: Uint8Array; contentType: string } | null> {
  let lastError: unknown = null;
  for (let attempt = 1; attempt <= 3; attempt++) {
    signal.throwIfAborted();
    let res: Response;
    try {
      res = await fetchImpl(url, {
        signal: AbortSignal.any([signal, AbortSignal.timeout(120_000)]),
      });
    } catch (error) {
      if (signal.aborted) throw error;
      lastError = error;
      continue;
    }
    if (res.status === 403 || res.status === 404 || res.status === 410) {
      await res.body?.cancel().catch(() => undefined);
      throw new ExpiredLink(`HTTP ${res.status}`);
    }
    if (!res.ok) {
      await res.body?.cancel().catch(() => undefined);
      lastError = new Error(`HTTP ${res.status}`);
      if (res.status >= 500 || res.status === 429) continue;
      break;
    }
    const declared = Number(res.headers.get("content-length") ?? "0");
    if (declared > maxBytes) {
      await res.body?.cancel().catch(() => undefined);
      return null;
    }
    const contentType = (res.headers.get("content-type") ?? "").split(";")[0]?.trim() ?? "";
    if (!res.body) return { bytes: new Uint8Array(await res.arrayBuffer()), contentType };
    const reader = res.body.getReader();
    const parts: Uint8Array[] = [];
    let total = 0;
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        total += value.byteLength;
        if (total > maxBytes) {
          await reader.cancel().catch(() => undefined);
          return null;
        }
        parts.push(value);
      }
    } catch (error) {
      if (signal.aborted) throw error;
      lastError = error;
      continue;
    }
    const bytes = new Uint8Array(total);
    let offset = 0;
    for (const p of parts) {
      bytes.set(p, offset);
      offset += p.byteLength;
    }
    return { bytes, contentType };
  }
  throw new SkipMedia(
    `Dosya indirilemedi (${lastError instanceof Error ? lastError.message : String(lastError)}).`,
  );
}

/** The picture as a JPEG with its size (Instagram serves JPEG; anything else is converted). */
async function asJpeg(
  bytes: Uint8Array,
): Promise<{ jpeg: Uint8Array; width: number; height: number }> {
  try {
    const meta = await sharp(bytes).metadata();
    if (meta.format === "jpeg" && meta.width && meta.height) {
      return { jpeg: bytes, width: meta.width, height: meta.height };
    }
    const { data, info } = await sharp(bytes)
      .rotate()
      .flatten({ background: "#ffffff" })
      .jpeg({ quality: 92 })
      .toBuffer({ resolveWithObject: true });
    return { jpeg: new Uint8Array(data), width: info.width, height: info.height };
  } catch {
    throw new SkipMedia("Görsel okunamadı (bozuk ya da desteklenmeyen dosya).");
  }
}

interface SlideSource {
  image: string | null;
  video: string | null;
}

/** What a media's slides are made of, in order (a carousel's items; a video's cover + video). */
function slideSources(media: InstagramHistoryMedia): SlideSource[] {
  const one = (m: Pick<InstagramHistoryChild, "mediaType" | "mediaUrl" | "thumbnailUrl">) =>
    m.mediaType === "VIDEO"
      ? { image: m.thumbnailUrl, video: m.mediaUrl }
      : { image: m.mediaUrl, video: null };
  if (media.mediaType === "CAROUSEL_ALBUM" && media.children.length > 0) {
    return media.children.slice(0, 20).map(one);
  }
  return [one(media)];
}

export async function runInstagramImport(
  deps: InstagramImportDeps,
  payload: InstagramImportPayload,
  ctx: Pick<JobContext, "signal" | "progress" | "jobId">,
): Promise<InstagramImportOutput> {
  const { signal } = ctx;
  const api = deps.api.client;
  const sleep = deps.sleep ?? abortableSleep;
  const fetchCdn = deps.downloadFetch ?? deps.publisherFetch ?? globalThis.fetch.bind(globalThis);
  const maxVideoBytes = deps.maxVideoBytes ?? ASSET_MIME_RULES["video/mp4"].maxBytes;

  ctx.progress(0.01, "Instagram hesabı okunuyor");
  const account = await api.workerInstagramImport.context(payload.socialAccountId, { signal });
  const token = account.accessToken;
  if (!token) throw new Error(NO_TOKEN);
  const graph = graphFor(deps, signal);
  let waits = 0;
  let lastProgress = 0.01;
  const progress = (value: number, message: string) => {
    lastProgress = value;
    ctx.progress(value, message);
  };

  /** A Graph read; a rate limit is waited out (a few times), other account problems stop. */
  async function graphRead<T>(read: () => Promise<T>): Promise<T> {
    for (;;) {
      try {
        return await read();
      } catch (error) {
        if (signal.aborted) throw error;
        const e = classifyEngagementError(error, [token as string]);
        if (e.kind === "rate_limit" && waits < MAX_RATE_LIMIT_WAITS) {
          waits++;
          const ms = Math.min(e.retryAfterMs ?? DEFAULT_RATE_LIMIT_WAIT_MS, MAX_RATE_LIMIT_WAIT_MS);
          ctx.progress(
            Math.max(0.01, lastProgress),
            `Meta istek sınırına ulaşıldı; ${Math.max(1, Math.round(ms / 60_000))} dakika bekleniyor`,
          );
          deps.logger.info(`instagram import: rate limited, waiting ${Math.round(ms / 1000)} s`);
          await sleep(ms, signal);
          continue;
        }
        if (e.kind === "auth") throw new Error(NO_TOKEN);
        if (e.kind === "permission")
          throw new Error(
            "Hesabın paylaşımları okuma izni yok; hesabı yeniden bağlayıp Instagram izinlerini onaylayın.",
          );
        if (e.kind === "rate_limit")
          throw new Error(
            "Meta istek sınırı geçmedi; biraz sonra yeniden çekin (çekilenler korunur, kalanlar eklenir).",
          );
        throw error;
      }
    }
  }

  // 1. Every media, newest first as Meta lists them.
  progress(0.02, "Instagram paylaşımları listeleniyor");
  const listed: InstagramHistoryMedia[] = [];
  const seen = new Set<string>();
  let after: string | null = null;
  for (let page = 0; page < INSTAGRAM_IMPORT_MAX_PAGES; page++) {
    signal.throwIfAborted();
    const cursor: string | null = after;
    const res: InstagramHistoryPage = await graphRead(() =>
      readInstagramHistoryPage(graph, account.igUserId, token, {
        after: cursor,
        limit: INSTAGRAM_IMPORT_PAGE_SIZE,
      }),
    );
    for (const m of res.media) {
      if (seen.has(m.id)) continue;
      seen.add(m.id);
      listed.push(m);
    }
    progress(0.02 + Math.min(0.06, page * 0.01), `${listed.length} paylaşım bulundu`);
    if (!res.after) break;
    after = res.after;
  }

  // 2. What Studio has already, and files an interrupted run uploaded.
  const known = new Set<string>();
  const uploaded = new Map<string, string>();
  for (let i = 0; i < listed.length; i += 200) {
    const ids = listed.slice(i, i + 200).map((m) => m.id);
    const res = await api.workerInstagramImport.check(
      account.socialAccountId,
      { mediaIds: ids },
      { signal },
    );
    for (const id of res.known) known.add(id);
    for (const f of res.uploaded) uploaded.set(f.filename, f.assetId);
  }
  const todo = listed.filter((m) => !known.has(m.id)).reverse(); // oldest first

  const skippedItems: InstagramImportSkip[] = [];
  let imported = 0;
  let alreadyInStudio = listed.length - todo.length;
  let skipped = 0;
  let videosWithoutFile = 0;
  const skip = (m: InstagramHistoryMedia, reason: string) => {
    skipped++;
    if (skippedItems.length < INSTAGRAM_IMPORT_MAX_SKIP_LIST)
      skippedItems.push({ mediaId: m.id, permalink: m.permalink, reason: reason.slice(0, 300) });
    deps.logger.warn(`instagram import: skipped ${m.id}: ${reason}`);
  };

  /** Upload one file (or reuse the one an earlier run uploaded under the same name). */
  async function store(
    filename: string,
    build: () => Promise<{ blob: Blob; width?: number; height?: number; kind: "image" | "video" }>,
  ): Promise<Pick<Asset, "id" | "width" | "height">> {
    const existing = uploaded.get(filename);
    if (existing) {
      try {
        return await api.assets.get(existing, { signal });
      } catch {
        uploaded.delete(filename);
      }
    }
    const file = await build();
    const asset = await api.assets.upload(
      {
        brandId: account.brandId,
        kind: file.kind,
        source: "ingested",
        ...(file.width ? { width: file.width } : {}),
        ...(file.height ? { height: file.height } : {}),
        file: file.blob,
        filename,
      },
      { signal },
    );
    uploaded.set(filename, asset.id);
    return asset;
  }

  async function importOne(media: InstagramHistoryMedia): Promise<"imported" | "duplicate"> {
    let current = media;
    let refreshed = false;
    /** Download with one refresh of the media's signed links when the CDN refuses them. */
    const fetchFile = async (
      pick: (m: InstagramHistoryMedia) => string | null,
      maxBytes: number,
    ) => {
      for (;;) {
        const url = pick(current);
        if (!url) return null;
        try {
          return await download(fetchCdn, url, maxBytes, signal);
        } catch (error) {
          if (!(error instanceof ExpiredLink) || refreshed) {
            if (error instanceof ExpiredLink)
              throw new SkipMedia(`Instagram dosyayı vermedi (${error.message}).`);
            throw error;
          }
          refreshed = true;
          const fresh = await graphRead(() =>
            readInstagramHistoryMedia(graph, media.id, token as string),
          );
          if (!fresh) throw new SkipMedia("Paylaşım Instagram'da artık bulunamadı.");
          current = fresh;
        }
      }
    };

    const sources = slideSources(media);
    const slides: WorkerInstagramImportSlide[] = [];
    const notes: string[] = [];
    let missingVideos = 0;
    for (let index = 0; index < sources.length; index++) {
      signal.throwIfAborted();
      const pickSource = (m: InstagramHistoryMedia) => slideSources(m)[index];
      if (!sources[index]?.image) {
        notes.push(`${index + 1}. karenin görseli Instagram'dan alınamadı.`);
        continue;
      }
      const image = await store(
        instagramImportFilename(media.id, index, "image", ".jpg"),
        async () => {
          const file = await fetchFile((m) => pickSource(m)?.image ?? null, MAX_IMAGE_BYTES);
          if (!file) throw new SkipMedia("Görsel Studio'nun görsel sınırından büyük.");
          const { jpeg, width, height } = await asJpeg(file.bytes);
          return {
            blob: new Blob([jpeg.slice()], { type: "image/jpeg" }),
            width,
            height,
            kind: "image",
          };
        },
      );
      const size = instagramImportArtboard(image.width ?? 1080, image.height ?? 1350);
      let videoAssetId: string | null = null;
      if (sources[index]?.video) {
        try {
          const video = await store(
            instagramImportFilename(media.id, index, "video", ".mp4"),
            async () => {
              const file = await fetchFile((m) => pickSource(m)?.video ?? null, maxVideoBytes);
              if (!file) throw new TooLarge();
              const type = file.contentType === "video/quicktime" ? "video/quicktime" : "video/mp4";
              return {
                blob: new Blob([file.bytes.slice()], { type }),
                width: size.width,
                height: size.height,
                kind: "video",
              };
            },
          );
          videoAssetId = video.id;
        } catch (error) {
          if (!(error instanceof TooLarge)) throw error;
          missingVideos++;
        }
      }
      slides.push({
        imageAssetId: image.id,
        width: size.width,
        height: size.height,
        ...(sources[index]?.video ? { videoAssetId } : {}),
      });
    }
    if (slides.length === 0) {
      throw new SkipMedia(
        "Instagram bu paylaşımın dosyasını vermedi (telif hakkı olan müzik ya da kısıtlanmış medya olabilir).",
      );
    }
    if (missingVideos > 0) {
      videosWithoutFile += missingVideos;
      notes.push(
        `Video ${Math.round(maxVideoBytes / 1024 / 1024)} MB sınırından büyük olduğu için yalnızca kapağı alındı.`,
      );
    }
    const result = await api.workerInstagramImport.item(
      account.socialAccountId,
      {
        jobId: ctx.jobId,
        mediaId: media.id,
        mediaType: media.mediaType,
        productType: media.productType,
        caption: media.caption.slice(0, 10_000),
        permalink: media.permalink ? media.permalink.slice(0, 500) : null,
        timestamp: media.timestamp ?? new Date(0).toISOString(),
        slides,
        note: notes.length ? notes.join(" ").slice(0, 500) : null,
      },
      { signal },
    );
    return result.status;
  }

  // 3. One media at a time, oldest first.
  const total = todo.length;
  for (let i = 0; i < total; i++) {
    signal.throwIfAborted();
    const media = todo[i] as InstagramHistoryMedia;
    progress(0.1 + 0.89 * (i / Math.max(1, total)), `${i + 1}/${total} paylaşım çekiliyor`);
    if (!media.timestamp) {
      skip(media, "Paylaşım tarihi okunamadı.");
      continue;
    }
    try {
      const status = await importOne(media);
      if (status === "imported") imported++;
      else alreadyInStudio++;
    } catch (error) {
      if (signal.aborted) throw error;
      if (error instanceof SkipMedia) {
        skip(media, error.message);
        continue;
      }
      // An account-level problem (token, permission, rate limit) ended the run above; an API
      // refusal of this one media (400 / 404 / 413 …) is reported and the rest go on. 401 / 403
      // and 409 (the account was disconnected meanwhile) stop the run.
      const status = (error as { status?: number }).status;
      if (
        typeof status === "number" &&
        status >= 400 &&
        status < 500 &&
        ![401, 403, 409].includes(status)
      ) {
        skip(media, `Studio kaydetmedi: ${(error as Error).message.slice(0, 200)}`);
        continue;
      }
      throw error;
    }
  }

  const output: InstagramImportOutput = {
    socialAccountId: account.socialAccountId,
    handle: account.handle,
    found: listed.length,
    imported,
    alreadyInStudio,
    skipped,
    skippedItems,
    videosWithoutFile,
    summary: "",
  };
  output.summary = instagramImportSummary(output);
  ctx.progress(1, output.summary);
  return output;
}

export function createInstagramImportHandler(deps: InstagramImportDeps) {
  return defineHandler({
    payload: InstagramImportPayload,
    run: async (payload, ctx: JobContext) => runInstagramImport(deps, payload, ctx),
  });
}
