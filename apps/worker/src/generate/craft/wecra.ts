/**
 * Connects the shared design intelligence (`generate/craft/`) to the Wecra engine's optional
 * seam (`generate/wecra/craft-seam.ts`, `setWecraCraft`). Called once at worker start-up:
 *
 * - `prepare`: per design, `prepareCraft` as the other engines use it (docs/DENETIM-2026-11-25.md,
 *   D2): the brand's series as references, a direction within it, the measured series rules of
 *   its canvas posts, the canvas craft guide — on the job's own model route, with its spend
 *   attributed to the job and the test seam's switches — and a judge bound to all of it (D3, D7);
 * - `guidance` / `judge`: the generic craft guide and judge, used only when there is no plan.
 *
 * The judge runs on the canvas renders when the agent calls `finish_design`, on the loop's Claude
 * slot with the call's own signal; P0 issues are handed back to the agent to fix.
 */
import type { AgentSettings } from "../../agent.ts";
import type { AiPolicy } from "../../ai/policy.ts";
import type { AiUsageRecorder } from "../../ai/usage-recorder.ts";
import { geminiUsageSink } from "../../ai/usage-recorder.ts";
import type { ClaudeGate, GateSlot } from "../../claude/gate.ts";
import type { ClaudeHealth } from "../../claude/health.ts";
import {
  DESIGN_GEMINI_ALIAS,
  geminiAliasLabel,
  resolveStructuredRoute,
  type StructuredRoute,
} from "../../gemini/json-call.ts";
import type { Logger } from "../../log.ts";
import {
  setWecraCraft,
  type WecraCraftPlan,
  type WecraCraftSeam,
  type WecraJudgeInput,
  type WecraJudgeVerdict,
  type WecraPrepareInput,
} from "../wecra/craft-seam.ts";
import { brandCard } from "./brand-card.ts";
import { structuredCraftCaller } from "./caller.ts";
import { directionBlock } from "./directions.ts";
import { craftGuidance } from "./guide.ts";
import { type Judgement, judgeCounts, judgeDesign } from "./judge.ts";
import { seriesCategoryModel } from "./series-category.ts";
import { slideFromCanvasReview } from "./series-measure.ts";
import { craftSwitches, prepareCraft } from "./session.ts";
import { type CraftBrief, type CraftCaller, lowerEffort } from "./types.ts";

export interface WecraCraftDeps {
  gate: ClaudeGate;
  settings: AgentSettings;
  health: () => ClaudeHealth;
  logger: Logger;
  aiPolicy?: AiPolicy;
  aiUsage?: AiUsageRecorder;
  geminiFetch?: typeof globalThis.fetch;
  /** The shared Chromium renderer (the brand's HTML / SVG posts are measured for the series rules). */
  renderer?: () => unknown;
}

/** The judge's label (the loop's logs and tests look for it). */
const JUDGE_LABEL = "wecra-judge";

export function briefFromWecra(input: WecraJudgeInput["brief"]): CraftBrief {
  return {
    title: input.title,
    brief: input.brief,
    contentType: input.contentType,
    platforms: input.platforms,
    size: input.size,
    slides: input.slides,
    imageSlot: input.imageSlot,
    imageBrief: input.imageBrief,
    instructions: input.instructions,
    date: input.date,
    pillar: input.pillar,
    language: input.language,
    pictures: input.pictures.map((p) => p.label),
  };
}

/** A judgement as the loop's verdict: P0 notes go back to the agent, anything less passes. */
export function verdictOf(judgement: Judgement): WecraJudgeVerdict {
  if (judgeCounts(judgement).p0 === 0) return { verdict: "ok", issues: [] };
  return {
    verdict: "fix",
    issues: judgement.notes
      .filter((n) => n.priority === "P0")
      .map((n) => `${n.slide} · ${n.where}: ${n.problem} → ${n.change}`),
  };
}

function routeFor(
  deps: WecraCraftDeps,
  job: { requestedModel?: string | undefined; requestedEffort?: string | undefined } = {},
): StructuredRoute | null {
  try {
    return resolveStructuredRoute({
      requestedModel: job.requestedModel,
      requestedEffort: job.requestedEffort,
      defaultEffort: deps.settings.effortDesign,
      defaultGeminiAlias: DESIGN_GEMINI_ALIAS,
      settings: deps.settings,
      claudeHealth: deps.health(),
      limitChoice: deps.aiPolicy?.limitChoice(),
    });
  } catch {
    return null;
  }
}

function callerFor(
  deps: WecraCraftDeps,
  route: StructuredRoute,
  signal: AbortSignal,
  options: { slot?: GateSlot; jobId?: string; onFallback?: (note: string) => void } = {},
): CraftCaller {
  const fallbackAlias = route.provider === "claude" ? route.fallbackAlias : route.alias;
  return structuredCraftCaller({
    route,
    gate: deps.gate,
    settings: deps.settings,
    timeoutMs: deps.settings.claudeTimeoutMs,
    signal,
    // On the loop's slot (it waits for this answer): never a second slot.
    ...(options.slot ? { hooks: { within: options.slot } } : {}),
    ...(deps.geminiFetch ? { geminiFetch: deps.geminiFetch } : {}),
    onGeminiUsage: geminiUsageSink(deps.aiUsage, {
      kind: "generate",
      ...(options.jobId ? { jobId: options.jobId } : {}),
    }),
    ...(options.onFallback
      ? {
          onFallback: (f) =>
            options.onFallback?.(
              f.reason === "claude_limit"
                ? `Claude sınırı doldu; tasarım değerlendirmesi ${geminiAliasLabel(fallbackAlias)} ile`
                : `Claude kullanılamıyor; tasarım değerlendirmesi ${geminiAliasLabel(fallbackAlias)} ile`,
            ),
        }
      : {}),
  });
}

async function prepareWecra(
  deps: WecraCraftDeps,
  input: WecraPrepareInput,
): Promise<WecraCraftPlan | null> {
  const switches = craftSwitches(input.switches, deps.settings.parentEnv);
  const route = routeFor(deps, input);
  if (!route) return null;
  const craftBrief = briefFromWecra(input.brief);
  const session = await prepareCraft({
    switches,
    caller: callerFor(deps, route, input.signal, {
      jobId: input.jobId,
      ...(input.onFallback ? { onFallback: input.onFallback } : {}),
    }),
    designEffort: route.effort,
    api: input.api,
    stateDir: input.stateDir,
    env: deps.settings.parentEnv,
    imageMaxEdge: deps.settings.imageMaxEdge,
    imageMaxBytes: deps.settings.imageMaxBytes,
    jobId: input.jobId,
    brandId: input.brandId,
    contentId: input.contentId,
    label: `wecra-${input.contentId.slice(-8)}`,
    brief: craftBrief,
    brand: input.brand,
    revision: false,
    variants: input.variants,
    variantIndex: input.variantIndex,
    variantGroup: input.variantGroup,
    groupParts: [input.brief.title, input.brief.brief, input.brief.instructions, "wecra"],
    renderer: deps.renderer,
    planId: input.planId ?? null,
    categoryModel: seriesCategoryModel(deps, input.jobId),
    signal: input.signal,
    log: (line) => deps.logger.info(`[job ${input.jobId}] wecra-craft: ${line}`),
  });
  const judged: (Judgement | null)[] = [];
  const briefBlock = [
    session.direction
      ? `${directionBlock(session.direction)}\nOn the canvas: build it with frames and layers; the direction's sizes are px of the slide.`
      : "",
    session.seriesRules ?? "",
  ]
    .filter(Boolean)
    .join("\n\n");
  return {
    guidance: craftGuidance("canvas"),
    briefBlock,
    references: session.referenceImageBlocks,
    judge: session.judgeEnabled
      ? async (judgeInput, signal, options) => {
          if (judgeInput.renders.length === 0) return null;
          const judgement = await session.judge(
            `finish-${judged.length + 1}`,
            judgeInput.renders.map((r) => ({ id: `slide-${r.slide}`, image: r.bytes })),
            judgeInput.notes ?? [],
            {
              caller: callerFor(deps, route, signal, {
                jobId: input.jobId,
                ...(options?.slot ? { slot: options.slot } : {}),
              }),
              signal,
              label: JUDGE_LABEL,
            },
          );
          judged.push(judgement);
          return judgement ? verdictOf(judgement) : null;
        }
      : null,
    design: session.versionDesign(),
    seriesCheck: (review) => {
      const cover = review.slides[0];
      return session.seriesCheck(cover ? slideFromCanvasReview(cover) : null);
    },
    calls: () => session.calls(),
    trace: () => session.trace({ judgement: judged.at(-1) ?? null, judged }),
  };
}

export function createWecraCraftSeam(deps: WecraCraftDeps): WecraCraftSeam {
  return {
    prepare: (input) => prepareWecra(deps, input),
    guidance: async () => craftGuidance("canvas"),
    judge: async (input, signal, options) => {
      if (!craftSwitches(undefined, deps.settings.parentEnv).judge) return null;
      if (input.renders.length === 0) return null;
      const route = routeFor(deps);
      if (!route) return null;
      const judgement = await judgeDesign({
        caller: callerFor(deps, route, signal, options?.slot ? { slot: options.slot } : {}),
        label: JUDGE_LABEL,
        brief: briefFromWecra(input.brief),
        brand: brandCard(input.brand),
        direction: null,
        slides: input.renders.map((r) => ({ id: `slide-${r.slide}`, image: r.bytes })),
        maxEdge: deps.settings.imageMaxEdge,
        ...(input.notes?.length ? { notes: input.notes } : {}),
        effort: lowerEffort(deps.settings.effortDesign, "medium"),
        signal,
        log: (line) => deps.logger.info(`wecra-craft: ${line}`),
      });
      return judgement ? verdictOf(judgement) : null;
    },
  };
}

/** Register the shared craft on the Wecra engine (call once at worker start-up). */
export function registerWecraCraft(deps: WecraCraftDeps): void {
  setWecraCraft(createWecraCraftSeam(deps));
}
