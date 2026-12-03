/**
 * "Görselden okuma" (`visual.vision`): the checks read the rendered slides with a vision model —
 * cut / overflowing / illegible text, low contrast, a misspelt word in the picture (Turkish
 * letters included), a missing or broken logo, off-brand colours or fonts, the safe area.
 *
 * No second reviewer: this is the design engines' independent judge (`generate/craft/judge.ts`)
 * in its `check` mode — same criteria, same full-size + feed-size images, notes tagged with their
 * kind. Its notes become check results filed under the check they concern (`VISION_ISSUE_CHECKS`,
 * `evidence.rule: "vision"`), with the slide and, when it can be told, the layer ("Göster").
 *
 * Cost: one call per version. The reading is stored with the run (the `visual.vision` row's
 * `evidence`: the render hash and the findings) and reused while the pictures are the same; a
 * paid call (Gemini) first reserves its estimate on the budget (overall and the brand's cap) and
 * records its spend; a full budget makes the row `skipped`, never a blocker. Only certain errors
 * fail (text visibly cut, a word read misspelt); everything else is a warning.
 */
import { createHash } from "node:crypto";
import {
  aiCallCostUsd,
  type BrandCheckSettings,
  CHECK_CATALOG,
  type ContentCheckResult,
  type ContentCheckRun,
  isCheckEnabled,
  isVisionResult,
  VISION_CHECK_ID,
  VISION_ISSUE_CHECKS,
  VISION_ISSUE_LABELS,
  VISION_ISSUES,
} from "@studio/contract";
import { z } from "zod";
import type { AgentDeps } from "../agent.ts";
import { BrandBudgetExceededError, isBudgetExceeded } from "../ai/policy.ts";
import { geminiUsageSink, reserveSinkBudget } from "../ai/usage-recorder.ts";
import { callGeminiJson, getGeminiApiKey } from "../gemini/json-call.ts";
import { resolveGeminiModelId } from "../gemini/models.ts";
import type { Judgement } from "../generate/craft/judge.ts";
import type { CraftBrief, CraftCaller } from "../generate/craft/types.ts";
import type { SlideText } from "./deterministic.ts";
import { excerpt } from "./text.ts";

/** Bump when the reading changes (prompt, mapping): earlier readings are not reused then. */
export const VISION_PROMPT_VERSION = "1";
/** Slides read at most (a long carousel: the first ones). */
export const VISION_MAX_SLIDES = 10;
/** Rows a reading adds at most. */
const MAX_VISION_ROWS = 12;

// --- the model route ------------------------------------------------------------------------------

export interface VisionRoute {
  caller: CraftCaller;
  /** The model the estimate prices (a Gemini id) or names (Claude). */
  model: string;
  provider: "gemini" | "claude";
  /** A paid call: reserve its estimate on the budget first (throws `BudgetExceededError`). */
  reserve?: (estimatedUsd: number) => Promise<() => void>;
}

/**
 * Gemini Flash through the direct API when a key is set (paid: the budget is reserved and the
 * spend recorded, kind `check`), else Claude Haiku at low effort when Claude is signed in on this
 * Mac; null when neither can read. A Gemini error (not the budget) falls back to Claude.
 */
export function checkVisionRoute(
  deps: AgentDeps,
  jobId: string | null,
  signal: AbortSignal,
): VisionRoute | null {
  const { settings } = deps;
  const apiKey = getGeminiApiKey(settings);
  const claudeReady = () => settings.workerProfile !== "cloud" && deps.health().state === "ok";
  const timeoutMs = Math.min(settings.claudeTimeoutMs, 180_000);
  const viaClaude: CraftCaller = async (req) => {
    const res = await deps.gate.call(
      {
        label: req.label,
        system: req.system,
        content: req.content,
        schema: req.schema,
        model: "haiku",
        effort: req.effort ?? "low",
        timeoutMs,
        signal,
      },
      { priority: "light" },
    );
    return { output: res.output, provider: "claude", model: res.model ?? "haiku" };
  };
  if (apiKey) {
    const modelId = resolveGeminiModelId("gemini-flash", settings.geminiModels);
    const sink = geminiUsageSink(deps.aiUsage, { kind: "check", jobId: jobId ?? undefined });
    return {
      provider: "gemini",
      model: modelId,
      reserve: (usd) => reserveSinkBudget(sink, usd),
      caller: async (req) => {
        try {
          const res = await callGeminiJson({
            apiKey,
            modelId,
            system: req.system,
            content: req.content,
            schema: req.schema,
            effort: req.effort ?? "low",
            signal: AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]),
            ...(deps.geminiFetch ? { fetch: deps.geminiFetch } : {}),
            onUsage: sink,
          });
          return { output: res.output, provider: "gemini", model: res.model };
        } catch (error) {
          if (signal.aborted || isBudgetExceeded(error) || !claudeReady()) throw error;
          deps.logger.warn(
            `checks: vision on Gemini failed, using Claude: ${(error as Error).message}`,
          );
          return viaClaude(req);
        }
      },
    };
  }
  return claudeReady() ? { provider: "claude", model: "haiku", caller: viaClaude } : null;
}

/** Prompt + brand card + brief, and the answer (notes; Flash thinks little at low effort). */
const PROMPT_TOKENS = 3_000;
/** One slide: the full-size render (up to 6 tiles of 258 tokens) and its 360 px feed copy. */
const TOKENS_PER_SLIDE = 1_600;
const OUTPUT_TOKENS = 1_500;

/** USD one reading of `slides` slides is expected to cost on `model` (0 for Claude). */
export function visionEstimateUsd(route: Pick<VisionRoute, "provider" | "model">, slides: number) {
  if (route.provider !== "gemini") return 0;
  return (
    aiCallCostUsd({
      provider: "gemini",
      model: route.model,
      inputTokens: PROMPT_TOKENS + Math.max(1, slides) * TOKENS_PER_SLIDE,
      outputTokens: OUTPUT_TOKENS,
    }) ?? 0.02
  );
}

// --- the reading ---------------------------------------------------------------------------------

export const VisionFinding = z.object({
  /** 0-based; null: the whole post. */
  slide: z.number().int().min(0).max(19).nullable(),
  priority: z.enum(["P0", "P1", "P2"]),
  issue: z.enum(VISION_ISSUES),
  where: z.string().max(200).default(""),
  problem: z.string().min(1).max(400),
  change: z.string().max(500).default(""),
  quote: z.string().max(200).default(""),
});
export type VisionFinding = z.infer<typeof VisionFinding>;

/** The judge's notes as findings (issues it could not name are left out). */
export function findingsOf(judgement: Judgement, slideCount: number): VisionFinding[] {
  const out: VisionFinding[] = [];
  for (const n of judgement.notes) {
    const issue = n.issue ?? "other";
    if (issue === "other") continue;
    const m = /(\d+)/.exec(n.slide);
    const index = m ? Number(m[1]) - 1 : null;
    out.push({
      slide: index !== null && index >= 0 && index < slideCount ? index : null,
      priority: n.priority,
      issue,
      where: n.where,
      problem: n.problem,
      change: n.change,
      quote: n.quote ?? "",
    });
    if (out.length >= MAX_VISION_ROWS) break;
  }
  return out;
}

/** The brief the judge reads in check mode (what the post is; the brief is context, not graded). */
export function checkBrief(input: {
  title: string;
  brief: string;
  type: string;
  platforms: readonly string[];
  slides: number;
  size: { width: number; height: number };
  language: string;
}): CraftBrief {
  return {
    title: input.title,
    brief: input.brief.slice(0, 1_500),
    contentType: input.type === "carousel" ? "carousel" : input.type === "story" ? "story" : "post",
    slides: { min: input.slides, max: input.slides },
    platforms: input.platforms.length ? input.platforms : ["instagram"],
    size: input.size,
    imageSlot: "none",
    imageBrief: null,
    instructions: null,
    pictures: [],
    language: input.language,
  };
}

/** Hash of what a reading saw: the pictures (in order) and what they were judged against. */
export function visionHash(
  images: readonly { index: number; bytes: Uint8Array }[],
  context: string,
): string {
  const h = createHash("sha256");
  h.update(`${VISION_PROMPT_VERSION}\u0000${context}`);
  for (const i of images) {
    h.update(`\u0000${i.index}\u0001`);
    h.update(i.bytes);
  }
  return h.digest("hex").slice(0, 32);
}

export interface CachedVision {
  findings: VisionFinding[];
  model: string | null;
  slides: number;
}

/** A stored reading of the same pictures (the `visual.vision` row of an earlier run). */
export function cachedVision(
  runs: readonly Pick<ContentCheckRun, "results">[],
  hash: string,
): CachedVision | null {
  for (const run of runs)
    for (const r of run.results) {
      if (r.checkId !== VISION_CHECK_ID || r.status !== "pass") continue;
      const e = r.evidence ?? {};
      if (e.renderHash !== hash) continue;
      const parsed = z.array(VisionFinding).safeParse(e.findings ?? []);
      if (!parsed.success) continue;
      return {
        findings: parsed.data,
        model: typeof e.model === "string" ? e.model : null,
        slides: typeof e.slides === "number" ? e.slides : 0,
      };
    }
  return null;
}

// --- findings → check results ---------------------------------------------------------------------

export interface VisionSlide {
  index: number;
  texts: readonly SlideText[];
  /** Layers the render measured (ids, types, roles). */
  layers: readonly { id: string; type: string; role: string | null }[];
}

export interface VisionMapInput {
  findings: readonly VisionFinding[];
  slides: readonly VisionSlide[];
  settings: Pick<BrandCheckSettings, "disabledChecks" | "strictness">;
  model: string | null;
  /** Rows found by the other checks (a typo the text pass already quotes is not repeated). */
  existing?: readonly ContentCheckResult[];
  /** Brand and product names: never a typo. */
  names?: readonly string[];
}

const norm = (s: string) =>
  s
    .toLocaleLowerCase("tr-TR")
    .replace(/[“”"'’‘«»]/g, "")
    .replace(/\s+/g, " ")
    .trim();

const words = (s: string) =>
  norm(s)
    .split(/[^\p{L}\p{N}]+/u)
    .filter((w) => w.length >= 3);

/** Role words in a Turkish (or English) place description → layer roles / ids. */
const ROLE_WORDS: readonly [RegExp, readonly string[]][] = [
  [/alt ?başlık|subtitle|subhead/, ["subtitle", "subhead", "subheadline", "sub"]],
  [/başlık|headline|title/, ["headline", "title"]],
  [/üst satır|eyebrow|kicker/, ["eyebrow", "kicker"]],
  [/çağrı|cta|buton|düğme/, ["cta", "button"]],
  [/web|site|adres|url/, ["web", "url", "website"]],
  [/gövde|paragraf|body/, ["body", "text", "copy"]],
];

/** The layer a finding is about on its slide, when it can be told (else null: the slide). */
export function layerOf(finding: VisionFinding, slide: VisionSlide | undefined): string | null {
  if (!slide) return null;
  // The text it quotes.
  if (finding.quote) {
    const q = norm(finding.quote);
    const exact = slide.texts.find((t) => norm(t.text).includes(q));
    if (exact) return exact.layer;
    const qw = new Set(words(finding.quote));
    if (qw.size > 0) {
      let best: { layer: string; hits: number } | null = null;
      for (const t of slide.texts) {
        const hits = words(t.text).filter((w) => qw.has(w)).length;
        if (hits > 0 && (!best || hits > best.hits)) best = { layer: t.layer, hits };
      }
      if (best && best.hits >= Math.ceil(qw.size / 2)) return best.layer;
    }
  }
  const where = norm(finding.where);
  const ids = [
    ...new Set([...slide.texts.map((t) => t.layer), ...slide.layers.map((l) => l.id)]),
  ].filter((id) => id.length >= 3);
  const named = ids.filter((id) => where.includes(id.toLocaleLowerCase("tr-TR")));
  if (named.length === 1) return named[0] ?? null;
  if (finding.issue === "logo" || /logo/.test(where)) {
    const logos = slide.layers.filter((l) => l.type === "logo");
    if (logos.length === 1) return logos[0]?.id ?? null;
  }
  for (const [re, roles] of ROLE_WORDS) {
    if (!re.test(where)) continue;
    const hits = new Set<string>();
    for (const t of slide.texts)
      if (roles.includes((t.role ?? "").toLowerCase()) || roles.includes(t.layer.toLowerCase()))
        hits.add(t.layer);
    for (const l of slide.layers)
      if (roles.includes((l.role ?? "").toLowerCase()) || roles.includes(l.id.toLowerCase()))
        hits.add(l.id);
    if (hits.size === 1) return [...hits][0] ?? null;
    break;
  }
  return null;
}

/**
 * Findings as check results. Status: P0 cut text and P0 misspellings are `fail` (a misspelling
 * only when it is sure: the quoted words are in the slide's own text, or the slide has no text
 * layers and the word is part of the picture); everything else is a warning; P2 (polish) and
 * findings of switched-off checks are left out; with the relaxed strictness all are warnings.
 */
export function visionResults(input: VisionMapInput): ContentCheckResult[] {
  const out: ContentCheckResult[] = [];
  const seen = new Set<string>();
  const names = (input.names ?? []).map(norm).filter((n) => n.length >= 2);
  const quoted = (input.existing ?? [])
    .filter((r) => r.checkId === "text.language" && !isVisionResult(r))
    .map((r) => (typeof r.evidence?.quote === "string" ? norm(r.evidence.quote) : ""))
    .filter(Boolean);
  for (const f of input.findings) {
    if (f.priority === "P2") continue;
    const checkId = VISION_ISSUE_CHECKS[f.issue];
    if (!checkId || !isCheckEnabled(input.settings, checkId)) continue;
    const slide = f.slide === null ? undefined : input.slides.find((s) => s.index === f.slide);
    const q = norm(f.quote);
    if (f.issue === "typo") {
      if (!q) continue;
      // A name of the brand / a product is never a typo; one the text pass found is not repeated.
      if (names.some((n) => q.includes(n) || n.includes(q))) continue;
      if (quoted.some((x) => x.includes(q) || q.includes(x))) continue;
    }
    let status: "warn" | "fail" = "warn";
    if (f.priority === "P0" && f.issue === "text-cut") status = "fail";
    if (f.priority === "P0" && f.issue === "typo") {
      const texts = slide?.texts ?? [];
      const inSource = texts.some((t) => norm(t.text).includes(q));
      if (inSource || (slide && texts.length === 0)) status = "fail";
    }
    if (input.settings.strictness === "relaxed") status = "warn";
    const layer = layerOf(f, slide);
    const key = `${checkId}|${f.slide ?? ""}|${layer ?? ""}|${q || norm(f.problem).slice(0, 60)}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const change = f.change.trim() ? ` Öneri: ${excerpt(f.change, 200)}` : "";
    const label = VISION_ISSUE_LABELS[f.issue];
    out.push({
      checkId,
      category: CHECK_CATALOG[checkId].category,
      status,
      message:
        `Görselde ${label}: ${excerpt(f.problem, 300)}${f.quote ? ` (“${excerpt(f.quote, 80)}”)` : ""}${change}`.slice(
          0,
          600,
        ),
      refs: f.slide === null ? [] : [{ slide: f.slide, layer: layer ? layer.slice(0, 64) : null }],
      evidence: {
        rule: "vision",
        issue: f.issue,
        priority: f.priority,
        ...(f.where ? { where: excerpt(f.where, 120) } : {}),
        ...(f.quote ? { quote: excerpt(f.quote, 200) } : {}),
        ...(f.change ? { suggestion: excerpt(f.change, 300) } : {}),
        ...(input.model ? { model: input.model } : {}),
      },
      source: "model",
      fixable: false,
    });
    if (out.length >= MAX_VISION_ROWS) break;
  }
  return out;
}

/** The `visual.vision` row of a reading that ran: what it read, kept for the next run. */
export function visionPassRow(input: {
  hash: string;
  model: string | null;
  slides: number;
  totalSlides: number;
  findings: readonly VisionFinding[];
  reported: number;
  cached: boolean;
}): ContentCheckResult {
  const read =
    input.totalSlides > input.slides
      ? `ilk ${input.slides} / ${input.totalSlides} slayt`
      : `${input.slides} slayt`;
  const what =
    input.reported > 0
      ? `${input.reported} bulgu ilgili kontrollerde listelendi.`
      : "görünür bir sorun bulunmadı.";
  return {
    checkId: VISION_CHECK_ID,
    category: CHECK_CATALOG[VISION_CHECK_ID].category,
    status: "pass",
    message: `Görsel okundu (${read}${input.cached ? ", önceki okuma" : ""}): ${what}`,
    refs: [],
    evidence: {
      rule: "vision",
      renderHash: input.hash,
      promptVersion: VISION_PROMPT_VERSION,
      model: input.model,
      slides: input.slides,
      findings: input.findings,
      ...(input.cached ? { cached: true } : {}),
    },
    source: "model",
    fixable: false,
  };
}

/** A `visual.vision` row that did not read (`reason`: budget, no model, failed, reel …). */
export function visionSkipRow(message: string, reason: string): ContentCheckResult {
  return {
    checkId: VISION_CHECK_ID,
    category: CHECK_CATALOG[VISION_CHECK_ID].category,
    status: "skipped",
    message: message.slice(0, 600),
    refs: [],
    evidence: { rule: "vision", reason },
    source: "model",
    fixable: false,
  };
}

/** Turkish reason for a budget refusal (the brand's cap or the overall budget). */
export function budgetSkipMessage(error: unknown): string {
  return error instanceof BrandBudgetExceededError
    ? "Bu markanın aylık yapay zekâ tavanı dolu; görsel okuma atlandı (onayı engellemez)."
    : "Aylık yapay zekâ bütçesi dolu; görsel okuma atlandı (onayı engellemez).";
}
