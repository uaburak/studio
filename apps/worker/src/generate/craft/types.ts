/**
 * Engine-neutral inputs of the design intelligence (directions, judge, references): what the
 * post is (`CraftBrief`), what the brand is (`BrandCard`) and how a model is called
 * (`CraftCaller`). Every engine (HTML, SVG, code; Wecra later) maps its own brief onto these.
 */
import type { SeriesConsistency } from "@studio/contract";
import type { Effort } from "../../claude/models.ts";
import type { ClaudeContentBlock, ClaudeUsage } from "../../claude/runner.ts";

export interface CraftBrief {
  title: string;
  brief: string;
  contentType: "post" | "carousel" | "story";
  slides: { min: number; max: number };
  platforms: readonly string[];
  size: { width: number; height: number };
  imageSlot: "none" | "user_upload" | "ai_generate";
  imageBrief: string | null;
  instructions: string | null;
  /** The pictures the design may use, one short line each ("Ürün fotoğrafı: Boro (kapak)"). */
  pictures: string[];
  language: string;
  pillar?: string | null;
  date?: string | null;
}

export interface BrandCard {
  name: string;
  mode: "approved" | "provisional" | "neutral";
  /**
   * Series consistency (the brand setting "Seri tutarlılığı"): `strict` keeps the series of the
   * brand's earlier posts, `loose` keeps colours and type but lets layouts roam.
   */
  series: SeriesConsistency;
  colors: { token: string; hex: string; use: string }[];
  /** Colour roles (token names): ground, text, accent, the second accent when there is one. */
  roles: { ground: string; text: string; accent: string; accent2: string | null; muted: string };
  fonts: { role: string; family: string }[];
  logos: string[];
  /** DESIGN.md, trimmed. */
  designRules: string;
}

export interface CraftCallRequest {
  label: string;
  system: string;
  content: ClaudeContentBlock[];
  schema: object;
  /** Lower than the design effort for the cheap calls (directions, judge). */
  effort?: Effort | undefined;
}

export interface CraftCallResult {
  output: unknown;
  provider?: string | null | undefined;
  model?: string | null | undefined;
  usage?: ClaudeUsage | undefined;
}

/** One structured model call (Claude, or Gemini when routed there). Throws like the engines' calls. */
export type CraftCaller = (request: CraftCallRequest) => Promise<CraftCallResult>;

const EFFORT_ORDER: readonly Effort[] = ["low", "medium", "high", "xhigh", "max"];

/** The lower of two efforts (an unknown one counts as `medium`). */
export function lowerEffort(a: string | undefined, b: Effort): Effort {
  const ia = EFFORT_ORDER.indexOf((a ?? "medium") as Effort);
  const ib = EFFORT_ORDER.indexOf(b);
  return EFFORT_ORDER[Math.min(ia < 0 ? 1 : ia, ib)] as Effort;
}
