/**
 * I5 (docs/PLAN-2026-11-25-seri-instagram.md): every caption Studio writes continues the brand's
 * caption voice — the voice of the post's series family and category (contract
 * caption-voice.ts), with that voice's exemplary captions.
 *
 * - `attachCaptionVoice` puts the post's `<caption_voice>` block after the brand's VOICE: every
 *   prompt that carries `brand.voice` gets it — the four design engines, a revision, a template,
 *   "Bilgileri üret" (the chat's caption writer) and the checks' voice check.
 * - The voice of a post: its own family and category when it is in the series profile (a redesign),
 *   else the slot's (`loadBrandContext` guesses it from the stored profile; the craft session
 *   replaces it with the slot it found before the design, `prepareCraft`).
 * - `captionVoiceIssues`: the cheap tone check of a written caption (English lines for the
 *   engines' revise / fix passes — they ride along, they never start a pass of their own);
 *   `finishCaption`: what can be fixed without a model (too many hashtags, emoji where the brand
 *   has none) is fixed, the rest becomes a Turkish note on the version (never fatal).
 */
import {
  type BrandSeriesProfile,
  type CaptionVoiceTarget,
  captionToneIssues,
  captionVoiceBlock,
  captionVoiceTarget,
  guessSeriesCategory,
  hashtagRange,
  isFeedType,
  splitCaptionHashtags,
  stripEmoji,
} from "@studio/contract";
import type { StudioApi } from "../../api.ts";
import { limitHashtags } from "../../checks/text.ts";
import type { BrandContext } from "../brand.ts";
import { resolveSeriesSlot } from "./series-slot.ts";

/** Puts (or replaces) the post's caption voice in the brand context; null removes it. */
export function attachCaptionVoice(brand: BrandContext, target: CaptionVoiceTarget | null): void {
  const base = brand.voiceBase ?? brand.voice;
  brand.voiceBase = base;
  brand.captionVoice = target;
  brand.voice = target ? `${base}\n\n${captionVoiceBlock(target)}` : base;
}

/** The post a voice is looked up for. */
export interface CaptionVoicePostRef {
  contentId: string;
  type: string;
  title: string;
  brief: string;
  caption?: string | null | undefined;
}

/**
 * The voice of a post from the stored series profile: its own family and category when it is in
 * the profile, else the place an undated post would take (the category guessed from its words).
 * Turned-off families never give the voice (contract `captionVoiceTarget`).
 */
export function captionVoiceForPost(
  stored: Pick<BrandSeriesProfile, "profile" | "settings">,
  post: CaptionVoicePostRef,
): CaptionVoiceTarget | null {
  const profile = stored.profile;
  if (!profile?.voice) return null;
  const own = profile.posts.find((p) => p.contentId === post.contentId);
  let familyId = own?.family ?? null;
  let category = own?.category ?? null;
  if (!own) {
    category = guessSeriesCategory(profile.categories, {
      text: `${post.title} ${post.brief} ${post.caption ?? ""}`,
    });
    if (isFeedType(post.type)) {
      const slot = resolveSeriesSlot(profile, stored.settings, {
        contentId: post.contentId,
        type: post.type,
        date: null,
        before: 0,
        category,
      });
      familyId = slot?.family?.id ?? null;
      category = slot?.category ?? category;
    }
  }
  return captionVoiceTarget(profile.voice, { familyId, category }, stored.settings);
}

/**
 * The stored voice of a post through the API (null: no profile / voice, or it could not be read).
 * Never throws but for aborts.
 */
export async function loadPostCaptionVoice(input: {
  api: Pick<StudioApi, "client">;
  brandId: string;
  contentId: string;
  signal?: AbortSignal | undefined;
}): Promise<CaptionVoiceTarget | null> {
  const init = input.signal ? { signal: input.signal } : undefined;
  try {
    const stored = await input.api.client.brandSeries.get(input.brandId, init);
    if (!stored.profile?.voice) return null;
    const content = await input.api.client.contents.get(input.contentId, init);
    return captionVoiceForPost(stored, {
      contentId: content.id,
      type: content.type,
      title: content.title,
      brief: content.brief,
      caption: content.caption,
    });
  } catch {
    input.signal?.throwIfAborted();
    return null;
  }
}

/** The tone breaks of a written caption, as lines for the engines' revise / fix passes. */
export function captionVoiceIssues(
  brand: Pick<BrandContext, "captionVoice">,
  caption: string | null | undefined,
): string[] {
  const target = brand.captionVoice;
  if (!target || !caption?.trim()) return [];
  return captionToneIssues(caption, target).map((i) => i.en);
}

/**
 * The caption as it is stored: too many hashtags trimmed to the brand's range, emoji removed when
 * the brand uses none; what still breaks the voice is said in `note` (Turkish, for the version).
 */
export function finishCaption(
  brand: Pick<BrandContext, "captionVoice">,
  caption: string,
): { caption: string; note: string | null; fixed: string[] } {
  const target = brand.captionVoice;
  if (!target || !caption.trim()) return { caption, note: null, fixed: [] };
  let out = caption;
  const fixed: string[] = [];
  const kinds = new Set(captionToneIssues(out, target).map((i) => i.kind));
  const range = hashtagRange(target.voice);
  if (kinds.has("hashtags") && range) {
    const trimmed = limitHashtags(out, range.max);
    if (trimmed !== out && captionToneIssues(trimmed, target).every((i) => i.kind !== "hashtags")) {
      out = trimmed;
      fixed.push("hashtag sayısı markanın aralığına indirildi");
    }
  }
  if (kinds.has("emoji") && target.voice.emoji.share < 0.1) {
    const { body, tail } = splitCaptionHashtags(out);
    const clean = stripEmoji(body);
    if (clean && clean !== body) {
      out = tail ? `${clean}\n\n${tail}` : clean;
      fixed.push("emojiler çıkarıldı (marka kullanmıyor)");
    }
  }
  const left = captionToneIssues(out, target);
  const parts: string[] = [];
  if (fixed.length) parts.push(`Açıklama tonuna göre düzeltildi: ${fixed.join(", ")}.`);
  if (left.length) parts.push(`Açıklama tonundan sapma: ${left.map((i) => i.tr).join("; ")}.`);
  return { caption: out, note: parts.length ? parts.join(" ") : null, fixed };
}

/** For the job's trace: which voice the caption followed. */
export function captionVoiceTrace(
  brand: Pick<BrandContext, "captionVoice">,
): Record<string, unknown> | null {
  const t = brand.captionVoice;
  if (!t) return null;
  return {
    scope: t.scope,
    family: t.familyId,
    category: t.category,
    captions: t.voice.captioned,
    exemplars: t.exemplars.map((e) => e.contentId),
    guidance: t.guidance.length > 0,
  };
}
