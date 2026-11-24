/**
 * A `CraftCaller` on an engine's structured route (Claude, Gemini when routed or as the
 * fallback): the directions and the judge run on the same model as the design, at their own
 * (lower) effort, read-only (no web).
 */
import type { AgentSettings } from "../../agent.ts";
import type { ClaudeGate, GateHooks } from "../../claude/gate.ts";
import {
  callStructuredAi,
  type StructuredFallback,
  type StructuredRoute,
} from "../../gemini/json-call.ts";
import type { GeminiUsageSample } from "../../gemini/pricing.ts";
import type { CraftCaller } from "./types.ts";

export function structuredCraftCaller(input: {
  route: StructuredRoute;
  gate: ClaudeGate;
  settings: AgentSettings;
  timeoutMs: number;
  signal: AbortSignal;
  hooks?: GateHooks;
  geminiFetch?: typeof globalThis.fetch;
  onGeminiUsage?: ((sample: GeminiUsageSample) => void) | undefined;
  onFallback?: (fallback: StructuredFallback) => void | Promise<void>;
}): CraftCaller {
  return async (req) => {
    const route: StructuredRoute = req.effort
      ? { ...input.route, effort: req.effort }
      : input.route;
    const res = await callStructuredAi({
      label: req.label,
      system: req.system,
      content: req.content,
      schema: req.schema,
      route,
      gate: input.gate,
      settings: input.settings,
      timeoutMs: input.timeoutMs,
      signal: input.signal,
      ...(input.hooks ? { hooks: input.hooks } : {}),
      ...(input.geminiFetch ? { geminiFetch: input.geminiFetch } : {}),
      ...(input.onGeminiUsage ? { onGeminiUsage: input.onGeminiUsage } : {}),
      ...(input.onFallback ? { onFallback: input.onFallback } : {}),
    });
    return { output: res.output, provider: res.provider, model: res.model, usage: res.usage };
  };
}
