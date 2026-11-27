// The chat's image viewer over its post cards (plain values): a click on a post's slide opens
// the viewer on it among every post image of the conversation, in transcript order (each post
// once, at the card that was clicked or else its latest card); ‹ › page across posts and the
// chat follows (`postThumb` finds the thumbnail to scroll to and to zoom back into).
import type { Content, ContentVersion } from "@studio/contract";
import type { QueryClient } from "@tanstack/react-query";
import { createContext } from "react";
import type { LightboxImage } from "../../lib/lightbox.ts";
import { thumbUrl } from "../../lib/thumbnail.ts";
import type { TranscriptItem } from "../../lib/transcript.ts";
import { postKeys } from "./data.ts";
import { viewerUrl } from "./post-lightbox.ts";
import { coverAssetId } from "./post-media.tsx";

/** A post card in the transcript: its unique key (message + block) and its post. */
export interface ChatPostEntry {
  key: string;
  contentId: string;
}

/** Where an image of the viewer is in the chat: the card and the slide (its own index). */
export interface ChatPostOwner extends ChatPostEntry {
  slide: number;
}

export interface ChatPostLightbox {
  images: LightboxImage[];
  owners: ChatPostOwner[];
  index: number;
}

/** What the viewer needs of a post: the post and its current version (null: not loaded). */
export interface ChatPostData {
  content: Pick<Content, "id" | "title" | "type">;
  version: ContentVersion | null;
}

/** The CSS width the chat's slide thumbnails are drawn at (their URL: already in the cache). */
export const CHAT_THUMB_WIDTH = 96;

/** Every post card of a transcript, in order. */
export function chatPostEntries(items: readonly TranscriptItem[]): ChatPostEntry[] {
  return items.flatMap((item) =>
    item.kind === "assistant"
      ? item.blocks.flatMap((block) =>
          block.kind === "post"
            ? [{ key: `${item.message.id}:${block.key}`, contentId: block.contentId }]
            : [],
        )
      : [],
  );
}

/** A post's images with their slide indices (a reel: its cover, playable). */
function imagesOf(post: ChatPostData): { image: LightboxImage; slide: number }[] {
  const version = post.version;
  if (!version) return [];
  const title = post.content.title;
  if (post.content.type === "reel") {
    const cover = coverAssetId(version, true);
    const first = version.slides[0];
    return cover
      ? [
          {
            slide: 0,
            image: {
              assetId: cover,
              width: first?.width ?? null,
              height: first?.height ?? null,
              caption: title,
              url: viewerUrl(cover),
              preview: thumbUrl(cover, CHAT_THUMB_WIDTH),
              playable: true,
            },
          },
        ]
      : [];
  }
  const rendered = version.slides.flatMap((s, slide) =>
    s.renderedAssetId
      ? [{ slide, assetId: s.renderedAssetId, width: s.width, height: s.height }]
      : [],
  );
  return rendered.map((r, index) => ({
    slide: r.slide,
    image: {
      assetId: r.assetId,
      width: r.width,
      height: r.height,
      caption: title,
      url: viewerUrl(r.assetId),
      preview: thumbUrl(r.assetId, CHAT_THUMB_WIDTH),
      group: { id: post.content.id, index, count: rendered.length },
    },
  }));
}

/**
 * The viewer over the conversation's post images, opened on `clicked` (null: the clicked post has
 * no rendered picture yet — the click opens the post instead). A post that appears in several
 * cards is shown once: at the clicked card, else at its latest card.
 */
export function chatPostLightbox(
  entries: readonly ChatPostEntry[],
  clicked: { key: string; slide: number },
  postOf: (contentId: string) => ChatPostData | null,
): ChatPostLightbox | null {
  const clickedPost = entries.find((e) => e.key === clicked.key)?.contentId ?? null;
  const chosen = new Map<string, string>();
  for (const entry of entries) chosen.set(entry.contentId, entry.key);
  if (clickedPost) chosen.set(clickedPost, clicked.key);
  const images: LightboxImage[] = [];
  const owners: ChatPostOwner[] = [];
  let index = -1;
  let firstOfClicked = -1;
  for (const entry of entries) {
    if (chosen.get(entry.contentId) !== entry.key) continue;
    const post = postOf(entry.contentId);
    if (!post) continue;
    for (const { image, slide } of imagesOf(post)) {
      if (entry.key === clicked.key) {
        if (firstOfClicked < 0) firstOfClicked = images.length;
        if (slide === clicked.slide) index = images.length;
      }
      images.push(image);
      owners.push({ ...entry, slide });
    }
  }
  if (index < 0) index = firstOfClicked;
  return index < 0 ? null : { images, owners, index };
}

/** A post and its current version from the query cache (what the cards loaded). */
export function cachedChatPost(queryClient: QueryClient, contentId: string): ChatPostData | null {
  const content = queryClient.getQueryData<Content>(postKeys.content(contentId));
  if (!content) return null;
  const current = content.currentVersion?.version;
  const version = current
    ? (queryClient.getQueryData<ContentVersion>(postKeys.version(contentId, current)) ?? null)
    : null;
  return { content, version };
}

/** `data-post-thumb` of a slide thumbnail: card key and slide. */
export function postThumbId(key: string, slide: number): string {
  return `${key}#${slide}`;
}

/** The thumbnail of `owner` inside `root` (the transcript), else null. */
export function postThumb(root: ParentNode | null | undefined, owner: ChatPostOwner | undefined) {
  if (!root || !owner) return null;
  const id = postThumbId(owner.key, owner.slide);
  for (const el of root.querySelectorAll<HTMLElement>("[data-post-thumb]")) {
    if (el.dataset.postThumb === id) return el;
  }
  return null;
}

/**
 * Opens the chat's viewer on a card's slide (`clicked`: the thumbnail clicked). Returns false
 * when there is nothing to show (no chat around it, or no rendered picture): open the post then.
 */
export type OpenChatPostImages = (key: string, slide: number, clicked: Element | null) => boolean;

export const ChatPostLightboxContext = createContext<OpenChatPostImages | null>(null);
