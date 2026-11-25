/**
 * Where the shared design intelligence (generate/craft/, built separately) plugs into the Wecra
 * engine. All seams are optional:
 *
 * - `prepare`: once per design, before the agent starts — the same inputs every other engine
 *   gets from `prepareCraft` (docs/DENETIM-2026-11-25.md, D2): the brand's series as reference
 *   images, a design direction within the series, the measured series rules of the brand's
 *   approved canvas posts, the craft guide, and a judge bound to this job (its model choice, its
 *   spend, its switches, the references to compare with). The plan's parts go into the agent's
 *   system prompt and brief; its judge replaces the generic `judge` below;
 * - `guidance`: extra design guidance for this post (composition, type, colour craft …) — added
 *   to the design agent's system prompt after Wecra's own instructions and Studio's rules (when
 *   there is no plan);
 * - `judge`: a judge that did not make the design looks at the slides' renders when the agent
 *   says it is done (`finish_design`): its issues are handed back to the agent to fix (bounded by
 *   the loop's limits), just like the concrete checks' blocking problems (when there is no plan).
 *
 * Until the craft module registers itself (`setWecraCraft`), none runs: the concrete checks
 * alone gate the finish.
 */
import type { CanvasSessionCheckOutput, VersionDesign } from "@studio/contract";
import type { StudioApi } from "../../api.ts";
import type { GateSlot } from "../../claude/gate.ts";
import type { ClaudeContentBlock } from "../../claude/runner.ts";
import type { BrandContext } from "../brand.ts";
import type { WecraBrief } from "./prompt.ts";

export interface WecraJudgeInput {
  brief: WecraBrief;
  brand: BrandContext;
  /** Each slide's render as the agent left it (JPEG / PNG bytes). */
  renders: { slide: number; bytes: Uint8Array; mimeType: string }[];
  /** The review of the same moment (layers, problems). */
  review: CanvasSessionCheckOutput;
  /** Facts the judge should know ("the quiet picture area is a photo filled later"). */
  notes?: string[];
}

export interface WecraJudgeVerdict {
  verdict: "ok" | "fix";
  /** Concrete, short: what to change (handed to the agent as they are). */
  issues: string[];
  /** Optional score (the judge's own scale), kept in the job's output. */
  score?: number;
}

export type WecraJudge = (
  input: WecraJudgeInput,
  signal: AbortSignal,
  options?: { slot?: GateSlot },
) => Promise<WecraJudgeVerdict | null>;

/** What the engine knows of the job when it asks for a plan. */
export interface WecraPrepareInput {
  api: StudioApi;
  /** The worker's state folder (the shared direction sets). */
  stateDir: string;
  brief: WecraBrief;
  brand: BrandContext;
  jobId: string;
  brandId: string;
  contentId: string;
  /** The job's own model / effort choice (the judge and the directions run on that route). */
  requestedModel?: string | undefined;
  requestedEffort?: string | undefined;
  /** The test seam `ContentGenerateDeps.designCraft` (directions, judge, references). */
  switches?: Partial<{ directions: boolean; judge: boolean; references: boolean }> | undefined;
  variants?: number | undefined;
  variantIndex?: number | undefined;
  variantGroup?: unknown;
  /** The plan the post comes from (the series slot's batch, S5). */
  planId?: string | null | undefined;
  /** Progress note when Claude is out and Gemini takes the cheap calls. */
  onFallback?: ((note: string) => void) | undefined;
  signal: AbortSignal;
}

/** The craft module's plan for one Wecra design (see the top). */
export interface WecraCraftPlan {
  /** The craft guide for the system prompt (null: none). */
  guidance: string | null;
  /** Added to the design brief: the direction to build and the series rules ("" = none). */
  briefBlock: string;
  /** The brand's series as label + image blocks, after the brief's pictures. */
  references: ClaudeContentBlock[];
  /** This job's judge (null: switched off). */
  judge: WecraJudge | null;
  /** What the version stores of the chosen direction (null: none). */
  design: VersionDesign | null;
  /**
   * The series family the post's place requires, checked on a review's cover (P0 lines; empty:
   * it complies, or no family is required). Absent: no check.
   */
  seriesCheck?: ((review: CanvasSessionCheckOutput) => string[]) | undefined;
  /** Model calls made by the plan and its judge. */
  calls(): number;
  /** The trace for the job result (directions, references, series, judge). */
  trace(): Record<string, unknown>;
}

export interface WecraCraftSeam {
  /** The plan for one design (null: none this time). */
  prepare?(input: WecraPrepareInput): Promise<WecraCraftPlan | null>;
  /** Extra design guidance for this brief (null: none). */
  guidance?(input: { brief: WecraBrief; brand: BrandContext }): Promise<string | null>;
  /**
   * An independent judge of the renders (null: no verdict this time). `signal`: the
   * `finish_design` call's own; `slot`: the loop's Claude slot, which the judge runs on while the
   * loop waits for its answer (it must not wait for a second one).
   */
  judge?: WecraJudge;
}

let craft: WecraCraftSeam = {};

/** The craft module's seams (call once at start-up; tests set and reset it). */
export function setWecraCraft(seam: WecraCraftSeam | null): void {
  craft = seam ?? {};
}

export function wecraCraft(): WecraCraftSeam {
  return craft;
}
