/**
 * The `@studio/publishers` request of an API publish: the cloud publisher's `buildRequest`
 * (apps/cloud-publisher/src/build-request.ts) over the API's own prepared media. Meta pulls every
 * file from its signed URL; LinkedIn reads them through the media reader (`source: upload`).
 * Publish details (N13) go in as far as the kind supports them (`resolvePublishDetails`).
 */

import type { PublishKindName, ResolvedPublishDetails } from "@studio/contract";
import type {
  AnyMedia,
  DocumentMedia,
  ImageMedia,
  PublishRequest,
  VideoMedia,
} from "@studio/publishers";
import type { PreparedMedia } from "./media.ts";

export interface RequestContent {
  caption: string | null;
  title: string | null;
  isAiGenerated: boolean;
}

/** A LinkedIn author as a URN (accounts may store the bare member id). */
export function linkedInAuthorUrn(externalId: string): string {
  const trimmed = externalId.trim();
  return /^urn:li:[A-Za-z]+:\S+$/.test(trimmed) ? trimmed : `urn:li:person:${trimmed}`;
}

/** The worker's rule (publish/handler.ts): an AI picture marker in the version note or slides. */
export function hasAiGeneratedMarker(note: string | null, slidesHtml: readonly string[]): boolean {
  if (/ai[ _-]?görsel|yapay zek[aâ]/i.test(note ?? "")) return true;
  return slidesHtml.some((html) => /data-ai-generated|ai-image-/i.test(html));
}

function meta(m: PreparedMedia) {
  return {
    mimeType: m.mimeType,
    bytes: m.bytes,
    ...(m.width !== undefined ? { width: m.width } : {}),
    ...(m.height !== undefined ? { height: m.height } : {}),
  };
}

function image(m: PreparedMedia, url: string, opts: { tags?: boolean } = {}): ImageMedia {
  return {
    kind: "image",
    url,
    ...meta(m),
    ...(m.altText ? { altText: m.altText } : {}),
    ...(opts.tags && m.userTags?.length ? { userTags: m.userTags } : {}),
  } as ImageMedia;
}

function video(m: PreparedMedia, url: string): VideoMedia {
  return {
    kind: "video",
    source: { type: "url", url },
    ...meta(m),
    ...(m.durationMs !== undefined ? { durationMs: m.durationMs } : {}),
    frameRate: 30,
  } as VideoMedia;
}

const stored = (img: ImageMedia, m: PreparedMedia): ImageMedia => ({
  ...img,
  source: { type: "upload", key: m.id },
});

const any = (m: PreparedMedia, url: string, opts: { tags?: boolean } = {}): AnyMedia =>
  m.kind === "video" ? video(m, url) : image(m, url, opts);

/**
 * `urlOf(mediaId)` is the signed URL of each prepared file. Single-media kinds use the first file;
 * `validateRequest` (inside `publisher.start`) reports anything the platform would refuse.
 */
export function buildPublishRequest(input: {
  kind: PublishKindName;
  externalId: string;
  content: RequestContent;
  media: readonly PreparedMedia[];
  details: ResolvedPublishDetails;
  urlOf: (mediaId: string) => string;
}): PublishRequest {
  const { kind, content, details: d, urlOf } = input;
  const caption = content.caption?.trim() ? content.caption : undefined;
  const title = content.title?.trim() ? content.title : undefined;
  const ai = content.isAiGenerated ? { isAiGenerated: true } : {};
  const comment = d.firstComment ? { firstComment: d.firstComment } : {};
  const igExtras = {
    ...comment,
    ...(d.collaborators?.length ? { collaborators: d.collaborators } : {}),
    ...(d.locationId ? { locationId: d.locationId } : {}),
  };
  const externalId = input.externalId;

  if (kind === "linkedin.text") {
    return {
      kind,
      authorUrn: linkedInAuthorUrn(externalId),
      commentary: caption ?? title ?? "",
    };
  }

  const cover = input.media.find((m) => m.role === "cover");
  const media = input.media.filter((m) => m.role !== "cover");
  const [first] = media;
  if (!first) throw new Error("no media prepared for this post");
  const firstUrl = urlOf(first.id);

  switch (kind) {
    case "instagram.image":
      return {
        kind,
        igUserId: externalId,
        image: image(first, firstUrl),
        ...(caption ? { caption } : {}),
        ...ai,
        ...igExtras,
        ...(first.userTags?.length ? { userTags: first.userTags } : {}),
      } as PublishRequest;
    case "instagram.carousel":
      return {
        kind,
        igUserId: externalId,
        items: media.map((m) => any(m, urlOf(m.id), { tags: true })),
        ...(caption ? { caption } : {}),
        ...ai,
        ...igExtras,
      } as PublishRequest;
    case "instagram.reel": {
      const reelTags = d.userTags[0] ?? [];
      return {
        kind,
        igUserId: externalId,
        video: video(first, firstUrl),
        ...(caption ? { caption } : {}),
        shareToFeed: d.shareToFeed ?? true,
        ...ai,
        ...igExtras,
        ...(reelTags.length ? { userTags: reelTags.map((t) => ({ username: t.username })) } : {}),
        // A cover picture wins over a frame (Meta ignores the frame then).
        ...(cover
          ? { coverUrl: urlOf(cover.id), coverMimeType: cover.mimeType, coverBytes: cover.bytes }
          : d.reelCover?.kind === "frame"
            ? { thumbOffsetMs: d.reelCover.offsetMs }
            : {}),
      } as PublishRequest;
    }
    case "instagram.story":
      return { kind, igUserId: externalId, media: any(first, firstUrl), ...ai } as PublishRequest;
    case "facebook.photo":
      return {
        kind,
        pageId: externalId,
        image: image(first, firstUrl),
        ...(caption ? { caption } : {}),
        ...comment,
      } as PublishRequest;
    case "facebook.multi_photo":
      return {
        kind,
        pageId: externalId,
        images: media.map((m) => image(m, urlOf(m.id))),
        ...(caption ? { message: caption } : {}),
        ...comment,
      } as PublishRequest;
    case "facebook.video":
      return {
        kind,
        pageId: externalId,
        video: video(first, firstUrl),
        title: title ?? "Gönderi",
        ...(caption ? { description: caption } : {}),
        ...comment,
      } as PublishRequest;
    case "facebook.reel":
      return {
        kind,
        pageId: externalId,
        video: video(first, firstUrl),
        title: title ?? "Gönderi",
        ...(caption ? { description: caption } : {}),
        ...ai,
        ...comment,
      } as PublishRequest;
    case "facebook.story":
      return { kind, pageId: externalId, media: any(first, firstUrl), ...ai } as PublishRequest;
    case "linkedin.image":
      return {
        kind,
        authorUrn: linkedInAuthorUrn(externalId),
        image: stored(image(first, firstUrl), first),
        ...(caption ? { commentary: caption } : {}),
      } as PublishRequest;
    case "linkedin.multi_image":
      return {
        kind,
        authorUrn: linkedInAuthorUrn(externalId),
        images: media.map((m) => stored(image(m, urlOf(m.id)), m)),
        ...(caption ? { commentary: caption } : {}),
      } as PublishRequest;
    case "linkedin.document": {
      const docTitle = title ?? "Belge";
      const document: DocumentMedia = {
        kind: "document",
        url: firstUrl,
        source: { type: "upload", key: first.id },
        mimeType: "application/pdf",
        bytes: first.bytes,
        title: docTitle,
      } as DocumentMedia;
      return {
        kind,
        authorUrn: linkedInAuthorUrn(externalId),
        document,
        title: docTitle,
        ...(caption ? { commentary: caption } : {}),
      } as PublishRequest;
    }
    case "linkedin.video":
      return {
        kind,
        authorUrn: linkedInAuthorUrn(externalId),
        video: { ...video(first, firstUrl), source: { type: "upload", key: first.id } },
        title: title ?? "Video",
        ...(caption ? { commentary: caption } : {}),
      } as PublishRequest;
  }
}

/** Kind, account and texts of a request: what a resumed state must still match (worker rule). */
export function requestIdentity(request: PublishRequest): string {
  const r = request as Partial<Record<string, unknown>>;
  return JSON.stringify([
    request.kind,
    r.igUserId ?? r.pageId ?? r.authorUrn ?? null,
    r.caption ?? null,
    r.commentary ?? null,
    r.message ?? null,
    r.description ?? null,
    r.title ?? null,
    r.firstComment ?? null,
  ]);
}
