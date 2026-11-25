// Marka → Seri (Faz S), the logic: what the page says about a profile (Turkish lines), the
// owner's corrections (a family switched off, the rhythm off / learned / the owner's own ground
// loop) as the settings the API takes.
import {
  SERIES_GROUND_LABEL,
  type SeriesGround,
  type SeriesProfileData,
  type SeriesSettings,
  type SeriesSlot,
} from "@studio/contract";

export const GROUND_SWATCH: Record<SeriesGround, string> = {
  dark: "#111111",
  light: "#F2F2F3",
  colour: "#3B82F6",
  photo: "linear-gradient(135deg, #8a9a6b, #c9a46b)",
};

export const GROUND_OPTIONS: SeriesGround[] = ["dark", "light", "colour", "photo"];

export function groundLabel(g: SeriesGround | null | undefined): string {
  return g ? SERIES_GROUND_LABEL[g] : "bilinmiyor";
}

/** "28 post · 27'si tasarımından, 1'i görselinden" */
export function profileSummary(profile: SeriesProfileData): string {
  const { posts, measured, vision } = profile.stats;
  const parts = [`${posts} post`];
  if (measured) parts.push(`${measured} tanesi tasarımından ölçüldü`);
  const fromImage = posts - measured;
  if (fromImage)
    parts.push(
      `${fromImage} tanesi görselinden okundu${vision ? ` (${vision} görü modeliyle)` : ""}`,
    );
  return parts.join(" · ");
}

/** The next post in one sentence ("Sıradaki post #29: açık zemin, Telefon çerçeveli …"). */
export function slotSentence(slot: SeriesSlot | null): string {
  if (!slot) return "Sıradaki post için güvenilir bir kural yok; tasarım serbest.";
  const bits: string[] = [];
  if (slot.ground) bits.push(`${groundLabel(slot.ground.value)} zemin`);
  if (slot.family) bits.push(`“${slot.family.name}” ailesi`);
  if (slot.family?.device) bits.push("telefon çerçeveli");
  return `Sıradaki post #${slot.position}: ${bits.length ? bits.join(", ") : "serbest"}.`;
}

export function toggleFamily(settings: SeriesSettings, familyId: string): SeriesSettings {
  const off = new Set(settings.disabledFamilies);
  if (off.has(familyId)) off.delete(familyId);
  else off.add(familyId);
  return { ...settings, disabledFamilies: [...off] };
}

export function setRhythmMode(
  settings: SeriesSettings,
  mode: SeriesSettings["rhythm"],
  profile: SeriesProfileData | null,
): SeriesSettings {
  if (mode !== "custom") return { ...settings, rhythm: mode };
  // Start the owner's loop from the learned ground rhythm, else dark / light.
  const learned = profile?.rhythm.find((r) => r.attribute === "ground" && r.kind !== "category");
  const grounds =
    settings.customGrounds.length >= 2
      ? settings.customGrounds
      : ((learned?.sequence.filter((g): g is SeriesGround =>
          GROUND_OPTIONS.includes(g as SeriesGround),
        ) ?? []) as SeriesGround[]);
  return {
    ...settings,
    rhythm: "custom",
    customGrounds: grounds.length >= 2 ? grounds : ["dark", "light"],
  };
}

/** The owner's ground loop: add a step (at most 4) or remove one (at least 2 stay). */
export function addCustomGround(settings: SeriesSettings, g: SeriesGround): SeriesSettings {
  if (settings.customGrounds.length >= 4) return settings;
  return { ...settings, customGrounds: [...settings.customGrounds, g] };
}

export function removeCustomGround(settings: SeriesSettings, index: number): SeriesSettings {
  if (settings.customGrounds.length <= 2) return settings;
  return { ...settings, customGrounds: settings.customGrounds.filter((_, i) => i !== index) };
}

/** Confidence as "%86". */
export function confidenceText(c: number): string {
  return `%${Math.round(c * 100)}`;
}

/** The newest posts of the feed (newest last) for the strip. */
export function recentPosts(profile: SeriesProfileData, n = 14) {
  return profile.posts.slice(-n);
}
