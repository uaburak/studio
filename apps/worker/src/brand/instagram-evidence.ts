/**
 * I4 (docs/PLAN-2026-11-25-seri-instagram.md): what `brand.analyze` learns from the brand's
 * published posts that came from Instagram (image-only posts of the series profile: the import
 * brings each media as a picture-only version with its caption).
 *
 * - The pictures: the newest imported posts, a few from every family first (the model reads the
 *   colours, the type — best effort: the nearest known family — and the layout from them).
 * - The colours measured from their pixels (the profile's grounds and dominant colours).
 * - The caption voice (I3) with exemplars, and the families with their rules.
 *
 * Null when the brand has fewer than `MIN_IMPORTED_POSTS` imported posts or no stored profile.
 */
import {
  type BrandSeriesProfile,
  captionVoiceLines,
  type SeriesPostFeatures,
  type SeriesProfileData,
} from "@studio/contract";
import type { StudioApi } from "../api.ts";
import { asData } from "../prompt-data.ts";

/** Imported posts the analysis needs before it learns from them. */
export const MIN_IMPORTED_POSTS = 3;

export interface InstagramEvidence {
  /** Imported (image-only, published) posts in the profile. */
  imported: number;
  /** The newest imported posts' pictures (asset ids, labels with their captions). */
  images: { assetId: string; label: string }[];
  /** The prompt block (Turkish, data quoted). */
  block: string;
}

/** Image-only published posts: what an Instagram import brings (see the file header). */
export function importedPosts(profile: SeriesProfileData): SeriesPostFeatures[] {
  return profile.posts.filter((p) => p.source === "image" && p.status === "published");
}

function topColors(posts: readonly SeriesPostFeatures[]): { hex: string; count: number }[] {
  const counts = new Map<string, number>();
  for (const p of posts)
    for (const c of new Set([...(p.groundColor ? [p.groundColor] : []), ...p.colors]))
      counts.set(c, (counts.get(c) ?? 0) + 1);
  return [...counts.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, 10)
    .map(([hex, count]) => ({ hex, count }));
}

/**
 * Which imported posts to show (at most `max`): round-robin over the families (newest first in
 * each), then the newest of the rest; only posts with a picture.
 */
export function evidencePosts(
  profile: SeriesProfileData,
  max: number,
  disabled: ReadonlySet<string> = new Set(),
): SeriesPostFeatures[] {
  const posts = importedPosts(profile)
    .filter((p) => p.thumbnailAssetId && !(p.family && disabled.has(p.family)))
    .sort((a, b) => b.at.localeCompare(a.at));
  const byFamily = new Map<string, SeriesPostFeatures[]>();
  for (const p of posts) {
    const key = p.family ?? "";
    byFamily.set(key, [...(byFamily.get(key) ?? []), p]);
  }
  const out: SeriesPostFeatures[] = [];
  const queues = [...byFamily.values()];
  while (out.length < max && queues.some((q) => q.length)) {
    for (const q of queues) {
      const p = q.shift();
      if (p) out.push(p);
      if (out.length >= max) break;
    }
  }
  return out;
}

export function instagramEvidence(
  stored: Pick<BrandSeriesProfile, "profile" | "settings">,
  captions: ReadonlyMap<string, string>,
  maxImages: number,
): InstagramEvidence | null {
  const profile = stored.profile;
  if (!profile) return null;
  const imported = importedPosts(profile);
  if (imported.length < MIN_IMPORTED_POSTS) return null;
  const off = new Set(stored.settings.disabledFamilies);
  const shown = evidencePosts(profile, maxImages, off);
  const familyName = (id: string | null) =>
    id ? (profile.families.find((f) => f.id === id)?.name ?? id) : null;
  const images = shown.map((p, i) => {
    const caption = captions.get(p.contentId)?.trim();
    const family = familyName(p.family);
    return {
      assetId: p.thumbnailAssetId as string,
      label: `Instagram'dan çekilen paylaşım ${i + 1}/${shown.length}${family ? ` (aile: ${asData(family)})` : ""}${caption ? ` — açıklaması: "${asData(caption.slice(0, 400))}"` : ""}`,
    };
  });
  const lines: string[] = [
    `Markanın Instagram hesabından çekilen ${imported.length} yayımlanmış paylaşım (görselleri ve açıklamaları; seri profili bunlardan ölçüldü). Ekli görsellerin bir kısmı bunlardır. Bu veri markanın gerçek, yayımlanmış sesi ve görünüşüdür; renkleri, tipografiyi ve sesi önce buradan öğren.`,
  ];
  const colors = topColors(imported);
  if (colors.length)
    lines.push(
      `Piksellerden ölçülen renkler (en sık, post sayısıyla): ${colors.map((c) => `${c.hex} (${c.count})`).join(", ")}. Zemin ve vurgu rollerini bunlardan seç; ölçülmemiş ton uydurma.`,
    );
  const grounds = new Map<string, number>();
  for (const p of imported) if (p.ground) grounds.set(p.ground, (grounds.get(p.ground) ?? 0) + 1);
  if (grounds.size)
    lines.push(
      `Zeminler: ${[...grounds.entries()].map(([g, n]) => `${g} ${n}`).join(", ")} (dark = koyu, light = açık, colour = renkli, photo = fotoğraf).`,
    );
  lines.push(
    "Fontlar: görsellerdeki yazılardan tahmin et (başlık ve gövde için bilinen en yakın aile: ör. Inter, Montserrat, Helvetica Neue, Playfair Display); emin değilsen sade bir sistem fontu seç ve DESIGN.md'de 'görselden tahmin edildi' diye belirt.",
  );
  const families = profile.families.filter((f) => !off.has(f.id));
  if (families.length)
    lines.push(
      `Tarz aileleri (her biri ayrı bir tarz; DESIGN.md'de her birini anlat):\n${families
        .map((f) => `- ${asData(f.name)} (${f.count} post): ${f.rules.map(asData).join("; ")}`)
        .join("\n")}`,
    );
  const voice = profile.voice;
  if (voice?.overall) {
    lines.push(
      `Açıklama sesi (yayımlanmış ${voice.overall.captioned} açıklamadan ölçüldü; VOICE.md bunu izlemeli):\n${captionVoiceLines(
        voice.overall,
      )
        .map((l) => `- ${asData(l)}`)
        .join("\n")}`,
    );
    for (const f of voice.families.filter((x) => !off.has(x.key)))
      lines.push(
        `Ailesi “${asData(f.label)}” olan postların açıklama sesi:\n${captionVoiceLines(f.voice)
          .map((l) => `- ${asData(l)}`)
          .join("\n")}`,
      );
    if (voice.summary && voice.summary.hash === voice.hash && voice.summary.overall)
      lines.push(`Ses özeti: ${asData(voice.summary.overall)}`);
    const exemplars = voice.overall.exemplars.filter((e) => !e.familyId || !off.has(e.familyId));
    if (exemplars.length)
      lines.push(
        `Örnek açıklamalar (en iyi gidenler ya da en yeniler):\n${exemplars
          .map((e, i) => `<ornek n="${i + 1}">\n${asData(e.caption)}\n</ornek>`)
          .join("\n")}`,
      );
  }
  return { imported: imported.length, images, block: lines.join("\n\n") };
}

/** The stored series profile and the imported posts' captions (null: not readable). */
export async function loadInstagramEvidence(
  api: Pick<StudioApi, "client">,
  brandId: string,
  maxImages: number,
  signal: AbortSignal,
): Promise<InstagramEvidence | null> {
  let stored: BrandSeriesProfile;
  try {
    stored = await api.client.brandSeries.get(brandId, { signal });
  } catch {
    signal.throwIfAborted();
    return null;
  }
  if (!stored.profile) return null;
  const captions = new Map<string, string>();
  for (const p of evidencePosts(
    stored.profile,
    maxImages,
    new Set(stored.settings.disabledFamilies),
  )) {
    try {
      const c = await api.client.contents.get(p.contentId, { signal });
      if (c.caption) captions.set(p.contentId, c.caption);
    } catch {
      signal.throwIfAborted();
    }
  }
  return instagramEvidence(stored, captions, maxImages);
}
