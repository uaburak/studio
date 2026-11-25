/**
 * Where the shared craft guide and the independent vision judge plug into the Wecra engine
 * (generate/craft/, built separately): two seams, both optional.
 *
 * - `guidance`: extra design guidance for this post (composition, type, colour craft …) — added
 *   to the design agent's system prompt after Wecra's own instructions and Studio's rules;
 * - `judge`: a judge that did not make the design looks at the slides' renders when the agent
 *   says it is done (`finish_design`): its issues are handed back to the agent to fix (bounded by
 *   the loop's limits), just like the concrete checks' blocking problems.
 *
 * Until the craft module registers itself (`setWecraCraft`), neither runs: the concrete checks
 * alone gate the finish.
 */
import type { CanvasSessionCheckOutput } from "@studio/contract";
import type { GateSlot } from "../../claude/gate.ts";
import type { BrandContext } from "../brand.ts";
import type { WecraBrief } from "./prompt.ts";

export interface WecraJudgeInput {
  brief: WecraBrief;
  brand: BrandContext;
  /** Each slide's render as the agent left it (JPEG / PNG bytes). */
  renders: { slide: number; bytes: Uint8Array; mimeType: string }[];
  /** The review of the same moment (layers, problems). */
  review: CanvasSessionCheckOutput;
}

export interface WecraJudgeVerdict {
  verdict: "ok" | "fix";
  /** Concrete, short: what to change (handed to the agent as they are). */
  issues: string[];
  /** Optional score (the judge's own scale), kept in the job's output. */
  score?: number;
}

export interface WecraCraftSeam {
  /** Extra design guidance for this brief (null: none). */
  guidance?(input: { brief: WecraBrief; brand: BrandContext }): Promise<string | null>;
  /**
   * An independent judge of the renders (null: no verdict this time). `signal`: the
   * `finish_design` call's own; `slot`: the loop's Claude slot, which the judge runs on while the
   * loop waits for its answer (it must not wait for a second one).
   */
  judge?(
    input: WecraJudgeInput,
    signal: AbortSignal,
    options?: { slot?: GateSlot },
  ): Promise<WecraJudgeVerdict | null>;
}

let craft: WecraCraftSeam = {};

/** The craft module's seams (call once at start-up; tests set and reset it). */
export function setWecraCraft(seam: WecraCraftSeam | null): void {
  craft = seam ?? {};
}

export function wecraCraft(): WecraCraftSeam {
  return craft;
}
