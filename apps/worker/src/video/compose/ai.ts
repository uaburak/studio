/**
 * Structured model calls of the composition engine (A5): Claude on the subscription, Gemini Pro
 * (DESIGN_GEMINI_ALIAS, like the design engines) as the fallback, not Flash. Effort defaults to `high` for planning and
 * authoring (`STUDIO_REEL_EFFORT` or the job's effort override it).
 */
import type { AgentDeps } from "../../agent.ts";
import { geminiUsageSink } from "../../ai/usage-recorder.ts";
import type { ClaudeContentBlock } from "../../claude/runner.ts";
import {
  callStructuredAi,
  DESIGN_GEMINI_ALIAS,
  resolveStructuredRoute,
} from "../../gemini/json-call.ts";

export type ReelAiRole = "storyboard" | "author" | "review";

export interface ReelAiCall {
  label: string;
  role: ReelAiRole;
  system: string;
  content: ClaudeContentBlock[];
  schema: object;
  requestedModel?: string | undefined;
  requestedEffort?: string | undefined;
  /** The job the spend is recorded on (the generation estimate measures it per Reel). */
  jobId?: string | undefined;
  signal: AbortSignal;
}

export interface ReelAiResult {
  output: unknown;
  provider: "claude" | "gemini";
  model: string;
}

const EFFORTS = new Set(["low", "medium", "high", "xhigh", "max"]);

/** Default effort per role: planning and authoring high, the frame review medium. */
export function reelEffort(deps: AgentDeps, role: ReelAiRole): string {
  const env = deps.settings.parentEnv.STUDIO_REEL_EFFORT?.trim();
  if (env && EFFORTS.has(env)) return env;
  return role === "review" ? "medium" : "high";
}

export async function callReelAi(deps: AgentDeps, call: ReelAiCall): Promise<ReelAiResult> {
  const route = resolveStructuredRoute({
    requestedModel: call.requestedModel,
    requestedEffort: call.requestedEffort,
    defaultEffort: reelEffort(deps, call.role),
    defaultGeminiAlias: DESIGN_GEMINI_ALIAS,
    settings: deps.settings,
    claudeHealth: deps.health(),
    limitChoice: deps.aiPolicy?.limitChoice(),
  });
  const res = await callStructuredAi({
    label: call.label,
    system: call.system,
    content: call.content,
    schema: call.schema,
    route,
    gate: deps.gate,
    settings: deps.settings,
    timeoutMs: deps.settings.claudeTimeoutMs,
    signal: call.signal,
    ...(deps.geminiFetch ? { geminiFetch: deps.geminiFetch } : {}),
    onGeminiUsage: geminiUsageSink(deps.aiUsage, { kind: "reel", jobId: call.jobId }),
  });
  return { output: res.output, provider: res.provider, model: res.model };
}
