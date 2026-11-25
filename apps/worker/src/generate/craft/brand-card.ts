/**
 * A compact brand card for the calls that must not carry the whole design system prompt (the
 * directions call, the independent judge): colours with their use, font roles, logos and the
 * first part of DESIGN.md.
 */
import { DEFAULT_SERIES_CONSISTENCY } from "@studio/contract";
import { colorValue, resolveUsage } from "@studio/design-kit/brand";
import { asData } from "../../prompt-data.ts";
import type { BrandContext } from "../brand.ts";
import type { BrandCard, CraftBrief } from "./types.ts";

const DESIGN_RULES_CHARS = 1_800;

export function brandCard(brand: BrandContext): BrandCard {
  const usage = resolveUsage(brand.tokens);
  return {
    name: brand.brand.name,
    mode: brand.mode,
    series: brand.brand.seriesConsistency ?? DEFAULT_SERIES_CONSISTENCY,
    roles: {
      ground: usage.background,
      text: usage.text,
      accent: usage.accent,
      accent2: usage.accentSecondary ?? null,
      muted: usage.muted,
    },
    colors: Object.entries(brand.tokens.color).map(([token, value]) => ({
      token,
      hex: colorValue(value).toUpperCase(),
      use: typeof value === "object" && typeof value.use === "string" ? value.use : "",
    })),
    fonts: Object.entries(brand.tokens.font).map(([role, f]) => ({ role, family: f.family })),
    logos: brand.logos.map((l) => `${l.name}${l.on ? ` (${l.on} zemin)` : ""}`),
    designRules: brand.designRules.slice(0, DESIGN_RULES_CHARS),
  };
}

export function brandCardText(card: BrandCard): string {
  return [
    `Brand: ${asData(card.name)} (profile: ${card.mode})`,
    "Colour tokens (only these exist; tints of them are fine):",
    ...card.colors.map((c) => `- ${asData(c.token)} ${c.hex}${c.use ? ` — ${asData(c.use)}` : ""}`),
    `Colour roles: ground = ${asData(card.roles.ground)}; text = ${asData(card.roles.text)}; accent = ${asData(card.roles.accent)}${card.roles.accent2 ? `; accent-2 = ${asData(card.roles.accent2)} (the second accent, used sparingly)` : ""}; muted text = ${asData(card.roles.muted)}`,
    `Fonts: ${card.fonts.map((f) => `${asData(f.role)} = ${asData(f.family)}`).join("; ") || "(none)"}`,
    `Logos: ${card.logos.length ? card.logos.map(asData).join(", ") : "none (no logo may appear)"}`,
    `DESIGN.md (start):\n${asData(card.designRules || "(none)")}`,
  ].join("\n");
}

export function craftBriefText(brief: CraftBrief): string {
  const field = (t: string) => asData(t).replace(/\s*\n\s*/g, " ");
  const slides =
    brief.slides.min === brief.slides.max
      ? `${brief.slides.min} slide(s)`
      : `${brief.slides.min}–${brief.slides.max} slides`;
  const image =
    brief.imageSlot === "ai_generate"
      ? "an AI picture fills one photo slot"
      : brief.imageSlot === "user_upload"
        ? "the user's photo"
        : "no photo slot";
  return [
    `- Title: ${field(brief.title)}`,
    `- Type: ${brief.contentType}, ${slides}, ${brief.size.width}x${brief.size.height}, ${brief.platforms.join(", ") || "instagram"}`,
    `- Brief: ${brief.brief ? field(brief.brief) : "(empty: derive it from the title)"}`,
    brief.instructions ? `- Extra instructions: ${field(brief.instructions)}` : "",
    brief.pillar ? `- Content pillar: ${field(brief.pillar)}` : "",
    brief.date ? `- Planned date: ${brief.date}` : "",
    `- Imagery: ${image}${brief.imageBrief ? ` (${field(brief.imageBrief)})` : ""}`,
    brief.pictures.length
      ? `- Pictures available: ${brief.pictures.map(field).join("; ")}`
      : "- Pictures available: none",
    `- Copy language: ${brief.language}`,
  ]
    .filter(Boolean)
    .join("\n");
}
