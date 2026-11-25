/**
 * Connects the shared design intelligence (`generate/craft/`) to the Wecra engine's optional
 * seam (`generate/wecra/craft-seam.ts`, `setWecraCraft`). Called once at worker start-up:
 *
 * - `guidance`: appends the craft guide (`craftGuidance("canvas")`) to the Wecra design agent's
 *   system prompt.
 * - `judge`: runs the independent vision judge (`judgeDesign`) on the canvas renders when the
 *   agent calls `finish_design`; P0 issues are handed back to the agent to fix.
 */
import type { AgentSettings } from "../../agent.ts";
import type { AiPolicy } from "../../ai/policy.ts";
import type { AiUsageRecorder } from "../../ai/usage-recorder.ts";
import { geminiUsageSink } from "../../ai/usage-recorder.ts";
import type { ClaudeGate } from "../../claude/gate.ts";
import type { ClaudeHealth } from "../../claude/health.ts";
import { DESIGN_GEMINI_ALIAS, resolveStructuredRoute } from "../../gemini/json-call.ts";
import type { Logger } from "../../log.ts";
import { setWecraCraft, type WecraCraftSeam, type WecraJudgeInput } from "../wecra/craft-seam.ts";
import { brandCard } from "./brand-card.ts";
import { structuredCraftCaller } from "./caller.ts";
import { craftGuidance } from "./guide.ts";
import { judgeCounts, judgeDesign } from "./judge.ts";
import { craftSwitches } from "./session.ts";
import { type CraftBrief, lowerEffort } from "./types.ts";

export interface WecraCraftDeps {
  gate: ClaudeGate;
  settings: AgentSettings;
  health: () => ClaudeHealth;
  logger: Logger;
  aiPolicy?: AiPolicy;
  aiUsage?: AiUsageRecorder;
  geminiFetch?: typeof globalThis.fetch;
}

function briefFromWecra(input: WecraJudgeInput["brief"]): CraftBrief {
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

export function createWecraCraftSeam(deps: WecraCraftDeps): WecraCraftSeam {
  return {
    guidance: async () => craftGuidance("canvas"),
    judge: async (input, signal, options) => {
      if (!craftSwitches(undefined, deps.settings.parentEnv).judge) return null;
      if (input.renders.length === 0) return null;
      let route: ReturnType<typeof resolveStructuredRoute>;
      try {
        route = resolveStructuredRoute({
          defaultEffort: deps.settings.effortDesign,
          defaultGeminiAlias: DESIGN_GEMINI_ALIAS,
          settings: deps.settings,
          claudeHealth: deps.health(),
          limitChoice: deps.aiPolicy?.limitChoice(),
        });
      } catch {
        return null;
      }
      const caller = structuredCraftCaller({
        route,
        gate: deps.gate,
        settings: deps.settings,
        timeoutMs: deps.settings.claudeTimeoutMs,
        signal,
        // On the loop's slot (it waits for this answer): never a second slot.
        ...(options?.slot ? { hooks: { within: options.slot } } : {}),
        ...(deps.geminiFetch ? { geminiFetch: deps.geminiFetch } : {}),
        onGeminiUsage: geminiUsageSink(deps.aiUsage, { kind: "generate" }),
      });
      const judgement = await judgeDesign({
        caller,
        label: "wecra-judge",
        brief: briefFromWecra(input.brief),
        brand: brandCard(input.brand),
        direction: null,
        slides: input.renders.map((r) => ({ id: `slide-${r.slide}`, image: r.bytes })),
        maxEdge: deps.settings.imageMaxEdge,
        effort: lowerEffort(deps.settings.effortDesign, "medium"),
        signal,
        log: (line) => deps.logger.info(`wecra-craft: ${line}`),
      });
      if (!judgement) return null;
      const counts = judgeCounts(judgement);
      if (counts.p0 === 0) {
        return { verdict: "ok", issues: [] };
      }
      const issues = judgement.notes
        .filter((n) => n.priority === "P0")
        .map((n) => `${n.slide} · ${n.where}: ${n.problem} → ${n.change}`);
      return {
        verdict: "fix",
        issues:
          issues.length > 0
            ? issues
            : Object.entries(judgement.criteria)
                .filter(([, c]) => !c.pass)
                .map(([k, c]) => `${k}: ${c.note}`),
      };
    },
  };
}

/** Register the shared craft guide and judge on the Wecra engine (call once at worker start-up). */
export function registerWecraCraft(deps: WecraCraftDeps): void {
  setWecraCraft(createWecraCraftSeam(deps));
}
