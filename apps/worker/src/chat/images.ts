/**
 * Which images the chat agent sees in a turn: only those the latest user message
 * attached or @mentioned (never the whole history), capped in number and size.
 */
import type { Message, TurnAlias, TurnContext } from "@studio/contract";
import type { StudioApi } from "../api.ts";
import type { ClaudeContentBlock } from "../claude/runner.ts";
import type { Logger } from "../log.ts";
import { imageBlock, prepareModelImage } from "../media.ts";
import type { ChatImageNote } from "./prompt.ts";

export interface SelectedImage {
  alias: string;
  aliasId: string | null;
  assetId: string;
  mimeType: string;
  width: number | null;
  height: number | null;
  filename: string | null;
  reason: "mentioned" | "attached";
}

/** The user message this turn answers: the trigger when it is a user message, else the latest one. */
export function latestUserMessage(context: TurnContext): Message | undefined {
  const trigger = context.messages.find((m) => m.id === context.run.triggerMessageId);
  if (trigger?.role === "user") return trigger;
  return [...context.messages].reverse().find((m) => m.role === "user");
}

const isImage = (mime: string) => /^image\//i.test(mime) && !/svg/i.test(mime);

export function selectTurnImages(context: TurnContext, max: number): SelectedImage[] {
  const message = latestUserMessage(context);
  if (!message) return [];
  const aliases: readonly TurnAlias[] = context.aliases ?? [];
  const byId = new Map(aliases.map((a) => [a.id, a]));
  const byAsset = new Map(aliases.map((a) => [a.assetId, a]));
  const out: SelectedImage[] = [];
  const add = (img: SelectedImage) => {
    if (!isImage(img.mimeType) || out.some((o) => o.assetId === img.assetId)) return;
    out.push(img);
  };
  for (const mention of message.mentions ?? []) {
    const alias = byId.get(mention.aliasId);
    if (!alias) continue;
    add({
      alias: alias.alias,
      aliasId: alias.id,
      assetId: alias.assetId,
      mimeType: alias.mimeType,
      width: alias.width,
      height: alias.height,
      filename: alias.filename,
      reason: "mentioned",
    });
  }
  for (const part of message.parts) {
    if (part.type !== "attachment") continue;
    const alias = (part.aliasId ? byId.get(part.aliasId) : undefined) ?? byAsset.get(part.assetId);
    add({
      alias: alias?.alias ?? part.alias ?? part.assetId,
      aliasId: alias?.id ?? part.aliasId ?? null,
      assetId: part.assetId,
      mimeType: part.mimeType,
      width: part.width,
      height: part.height,
      filename: part.filename,
      reason: "attached",
    });
  }
  return out.slice(0, Math.max(0, max));
}

export interface LoadedImages {
  blocks: ClaudeContentBlock[];
  notes: ChatImageNote[];
}

/** Download, downscale and label the selected images for the model. Failures become notes. */
export async function loadTurnImages(
  api: StudioApi,
  selected: readonly SelectedImage[],
  options: { maxEdge: number; maxBytes: number; signal?: AbortSignal; logger?: Logger },
): Promise<LoadedImages> {
  const blocks: ClaudeContentBlock[] = [];
  const notes: ChatImageNote[] = [];
  for (const img of selected) {
    const base = {
      alias: img.alias,
      mimeType: img.mimeType,
      width: img.width,
      height: img.height,
      filename: img.filename,
    };
    try {
      const { bytes } = await api.downloadAsset(img.assetId, {
        maxBytes: options.maxBytes,
        ...(options.signal ? { signal: options.signal } : {}),
      });
      const prepared = await prepareModelImage(bytes, { maxEdge: options.maxEdge });
      if (!prepared) {
        notes.push({ ...base, attached: false, note: "görüntü açılamadı (raster değil)" });
        continue;
      }
      blocks.push({
        type: "text",
        text: `Görsel @${img.alias} (${img.reason === "mentioned" ? "son mesajda anıldı" : "son mesaja eklendi"}; ${img.filename ?? img.mimeType}, özgün boyut ${prepared.original.width}x${prepared.original.height}):`,
      });
      blocks.push(imageBlock(prepared));
      notes.push({
        ...base,
        width: prepared.original.width,
        height: prepared.original.height,
        attached: true,
      });
    } catch (error) {
      options.signal?.throwIfAborted();
      options.logger?.warn(
        `could not load @${img.alias} (${img.assetId}): ${(error as Error).message}`,
      );
      notes.push({ ...base, attached: false, note: "indirilemedi" });
    }
  }
  return { blocks, notes };
}

/** At most this many pictures of one tool result go to an API model (U-12). */
export const TOOL_RESULT_MAX_IMAGES = 10;
/** A picture larger than this (base64 characters, ~3.75 MB of bytes) is left out (U-12). */
export const TOOL_RESULT_MAX_IMAGE_CHARS = 5_000_000;
/** All pictures of one tool result together stay under this (base64 characters, U-12). */
export const TOOL_RESULT_MAX_TOTAL_CHARS = 12_000_000;

/**
 * The pictures of a tool result (view_post, canvas_screenshot, view_alias…) that go to an API
 * model (Gemini API / OpenAI Responses), within the count and size limits above; raster images
 * only (no SVG). The tools already shrink them for the model (`prepareModelImage`).
 */
export function toolImagesForModel(
  images: readonly { mediaType: string; data: string }[] | undefined,
): { mediaType: string; data: string }[] {
  const out: { mediaType: string; data: string }[] = [];
  let total = 0;
  for (const image of images ?? []) {
    if (out.length >= TOOL_RESULT_MAX_IMAGES) break;
    if (!isImage(image.mediaType) || !image.data) continue;
    if (image.data.length > TOOL_RESULT_MAX_IMAGE_CHARS) continue;
    if (total + image.data.length > TOOL_RESULT_MAX_TOTAL_CHARS) break;
    total += image.data.length;
    out.push({ mediaType: image.mediaType, data: image.data });
  }
  return out;
}
