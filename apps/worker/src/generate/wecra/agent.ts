/**
 * The Wecra engine's design loop: Claude designs the post on Wecra's canvas the way Wecra's own
 * design agent works — a real tool-calling loop, not a one-shot plan.
 *
 * Why this shape (docs/URETIM-RESIM.md, "Wecra tasarım döngüsü"): Claude Code on the owner's
 * subscription is the transport every Studio agent already uses (the chat agent runs the same
 * way): `claude -p` with no built-in tools but the web, and Studio's own MCP server (mcp/server.ts)
 * with a grant for this one run. The grant lists Wecra's tools exactly as the Mac app's vendored
 * Wecra defines them (fetched from the canvas session at run time: the schemas never live in this
 * repository) plus `finish_design`, and proxies each call to the canvas session (session.ts), where
 * Wecra's own `runTool` runs it on the live document. Claude Code drives the turns, parallel calls,
 * images in tool results and the usage limits as it does for the chat; the worker only counts,
 * bounds and checks.
 *
 * The loop's bounds: tool calls, screenshots and minutes (`wecraLoopLimits`; env
 * STUDIO_WECRA_MAX_TOOL_CALLS / _MAX_SCREENSHOTS / _MAX_MINUTES). Past one, a call is answered
 * "budget spent: finish now" and the run is stopped shortly after if it goes on.
 *
 * Done is not the model's "ok": `finish_design` runs the concrete checks of the live document
 * (check_design's blocking problems, the picture area the brief needs) and the craft module's
 * independent judge when there is one (craft-seam.ts); problems go back to the model to fix, at
 * most `finishRefusals` times.
 *
 * A lost canvas session (the Mac app's canvas page restarted mid-design) does not waste the run:
 * a fresh blank session is opened and the model, which still has every call it made in its
 * context, builds the design again (at most `MAX_REOPENS` times; then the run stops and the job
 * is retried).
 */
import { mkdir, rm } from "node:fs/promises";
import path from "node:path";
import type {
  CanvasReviewProblem,
  CanvasSessionCheckOutput,
  CanvasSessionToolsOutput,
} from "@studio/contract";
import { z } from "zod";
import type { AgentStreamEvent } from "../../claude/events.ts";
import { type GateHooks, GateSlot } from "../../claude/gate.ts";
import type { ClaudeCallResult, ClaudeContentBlock } from "../../claude/runner.ts";
import {
  type McpContent,
  type McpGrant,
  type McpToolDescriptor,
  type McpToolResult,
  StudioMcpServer,
  writeMcpConfig,
} from "../../mcp/server.ts";
import { prepareModelImage } from "../../media.ts";
import type { JobContext } from "../../registry.ts";
import type { BrandContext } from "../brand.ts";
import { captionVoiceIssues } from "../craft/caption-voice.ts";
import { deviceFrameIssues, wecraReviewDevices } from "../device-request.ts";
import type { ContentGenerateDeps } from "../handler.ts";
import { type WecraCraftPlan, wecraCraft } from "./craft-seam.ts";
import { DEVICE_FRAME_TOOL, prepareDeviceFrameCall } from "./device-frame.ts";
import { pictureIdIndex, resolveOperationPictures } from "./picture-ids.ts";
import { captionWithHashtags, normalizeHashtags } from "./plan.ts";
import {
  AI_PICTURE_LAYER,
  isProductScenePost,
  USER_PICTURE_LAYER,
  type WecraBrief,
  wecraAgentBriefPrompt,
  wecraAgentSystemPrompt,
} from "./prompt.ts";
import { type CanvasSession, isCanvasSessionLost } from "./session.ts";

export interface WecraLoopLimits {
  maxToolCalls: number;
  maxScreenshots: number;
  maxMinutes: number;
  /** How often finish_design may send the agent back to fix (then the design is taken as is). */
  finishRefusals: number;
}

const Limit = (min: number, max: number, fallback: number) =>
  z.coerce.number().int().min(min).max(max).catch(fallback).default(fallback);

const LimitsEnv = z.object({
  STUDIO_WECRA_MAX_TOOL_CALLS: Limit(5, 200, 40),
  STUDIO_WECRA_MAX_SCREENSHOTS: Limit(0, 30, 6),
  STUDIO_WECRA_MAX_MINUTES: Limit(2, 60, 20),
  STUDIO_WECRA_FINISH_REFUSALS: Limit(0, 5, 2),
});

/** The loop's bounds (defaults: 40 tool calls, 6 screenshots, 20 minutes, 2 send-backs). */
export function wecraLoopLimits(env: NodeJS.ProcessEnv = process.env): WecraLoopLimits {
  const e = LimitsEnv.parse(env);
  return {
    maxToolCalls: e.STUDIO_WECRA_MAX_TOOL_CALLS,
    maxScreenshots: e.STUDIO_WECRA_MAX_SCREENSHOTS,
    maxMinutes: e.STUDIO_WECRA_MAX_MINUTES,
    finishRefusals: e.STUDIO_WECRA_FINISH_REFUSALS,
  };
}

/**
 * The caption's tone breaks at finish_design (the brand's caption voice, U-05): lines for the
 * answer, and whether they alone send the design back — only the first time (`alreadySent`
 * false); after that they never block (the stored caption is finished and noted as usual).
 */
export function captionVoiceFeedback(
  brand: Pick<BrandContext, "captionVoice">,
  finish: Pick<WecraFinish, "caption" | "hashtags">,
  alreadySent: boolean,
): { lines: string[]; sendsBack: boolean } {
  const lines = captionVoiceIssues(brand, captionWithHashtags(finish.caption, finish.hashtags)).map(
    (v) => `caption: ${v}`,
  );
  return { lines, sendsBack: lines.length > 0 && !alreadySent };
}

/** finish_design send-backs a device frame problem gets beyond `finishRefusals`. */
const DEVICE_EXTRA_REFUSALS = 2;

/** Times a lost canvas session is opened again in one run. */
const MAX_REOPENS = 2;
/** Calls past the budget the model may still make before the run is stopped. */
const OVERRUN = 6;
/** Text of one tool result handed to the model. */
const MAX_TEXT = 60_000;
/** Wecra's MCP tool timeout for the CLI (a screenshot waits for pictures; a big create). */
const MCP_TOOL_TIMEOUT_MS = 180_000;

const FINISH_TOOL: McpToolDescriptor = {
  name: "finish_design",
  title: "Finish design",
  description:
    "Studio: says the design is done and gives the post's caption. Studio first checks the slides (check_design's blocking problems, the picture area the brief asks for) and may have an independent reviewer look at them: if anything must be fixed, this answers with the problems (fix them, then call it again). When it accepts, end your turn with one short sentence; the canvas is saved as the post's version.",
  inputSchema: {
    type: "object",
    properties: {
      caption: {
        type: "string",
        description: "The post's caption in the brand voice, without hashtags.",
      },
      hashtags: { type: "array", items: { type: "string" } },
      rationale: {
        type: "string",
        description: "The idea, the grid, the type scale, the effects used (short).",
      },
    },
    required: ["caption", "hashtags", "rationale"],
  },
};

export interface WecraFinish {
  caption: string;
  hashtags: string[];
  rationale: string;
}

export interface WecraLoopOutcome {
  finished: WecraFinish | null;
  toolCalls: number;
  screenshots: number;
  /** finish_design calls sent back to fix. */
  finishRefusals: number;
  /** The problems a finish was sent back for, and the judge's issues (short). */
  critique: string[];
  /** Calls the canvas refused (said back to the model as they happened). */
  refused: string[];
  /** Tool names in call order (logs, tests). */
  tools: string[];
  judge: { verdict: "ok" | "fix"; score?: number } | null;
  /** The run stopped on the budget. */
  stopped: boolean;
  /** Times the canvas session was lost and opened again. */
  reopened: number;
  /** The canvas session was lost and could not be opened again (the job is retried). */
  lost: boolean;
  result: ClaudeCallResult | null;
  /** Why the run ended without its own answer (an error after the design had begun). */
  error: unknown;
}

export interface WecraLoopInput {
  ctx: JobContext;
  deps: ContentGenerateDeps;
  session: CanvasSession;
  surface: CanvasSessionToolsOutput;
  brand: BrandContext;
  brief: WecraBrief;
  pictureBlocks: ClaudeContentBlock[];
  model: string;
  effort: string;
  limits: WecraLoopLimits;
  hooks: Pick<GateHooks, "onPark" | "onResume" | "fallback">;
  /**
   * The craft module's plan for this design (craft-seam.ts `prepare`): its guidance, direction,
   * series rules, references and judge. Without one, the seam's generic guidance and judge run.
   */
  craft?: WecraCraftPlan | null;
}

const text = (t: string): McpContent => ({ type: "text", text: t.slice(0, MAX_TEXT) });
const fail = (t: string): McpToolResult => ({ content: [text(t)], isError: true });

/** What the judge must know about the brief: a quiet picture area is a photo filled later. */
export function pictureAreaNotes(brief: WecraBrief): string[] {
  if (isProductScenePost(brief)) {
    return [
      `Product post: the "${AI_PICTURE_LAYER}" rectangle is the full-bleed AI scene photo (the product in its setting, calm space on top) filled later; the headline block over its top and the logo strip over its bottom are intended. Judge it as the brand's photo posts, never as an empty block; a placed product cut-out, a white background or panels over the picture are problems.`,
    ];
  }
  if (brief.contentType === "story" && brief.imageSlot === "ai_generate") {
    return [
      `Story: the "${AI_PICTURE_LAYER}" rectangle is the full-bleed AI photo of the day, filled later (calm in the top ~40 %). The logo and the light text over it are intended. Never report the photo as missing or the canvas as a flat / empty background, and never ask for panels, colour blocks or coloured gradients: judge only the type, its placement and legibility as if a photo were behind it.`,
    ];
  }
  const own = brief.pictures.some((p) => p.kind.startsWith("@") || p.kind.startsWith("ürün"));
  return brief.imageSlot === "ai_generate" || (brief.imageSlot === "user_upload" && !own)
    ? [
        `The quiet picture-area rectangle ("${brief.imageSlot === "ai_generate" ? AI_PICTURE_LAYER : USER_PICTURE_LAYER}") is a photo filled later: judge the layout as if a busy photo were there, never as an empty block.`,
      ]
    : [];
}

/** The problems the brief adds to the review: the picture area it asks for. */
export function pictureAreaProblems(
  brief: WecraBrief,
  review: CanvasSessionCheckOutput,
): CanvasReviewProblem[] {
  const own = brief.pictures.some((p) => p.kind.startsWith("@") || p.kind.startsWith("ürün"));
  const wanted =
    brief.imageSlot === "ai_generate"
      ? AI_PICTURE_LAYER
      : brief.imageSlot === "user_upload" && !own
        ? USER_PICTURE_LAYER
        : null;
  if (!wanted) return [];
  const lower = wanted.toLocaleLowerCase("tr");
  let count = 0;
  for (const s of review.slides) {
    for (const l of (s.layers as { name?: unknown; hidden?: unknown }[] | undefined) ?? []) {
      if (l.hidden) continue;
      if (typeof l.name === "string" && l.name.trim().toLocaleLowerCase("tr") === lower) count++;
    }
  }
  if (brief.imageSlot === "ai_generate" ? count === 1 : count >= 1) return [];
  return [
    {
      slide: 1,
      kind: "picture_area",
      blocking: true,
      detail:
        count === 0
          ? `The brief needs a picture area: a RECTANGLE named exactly "${wanted}" (a quiet brand tint, the size and ratio the layout needs), with no text over it.`
          : `Exactly one layer named "${wanted}" (found ${count}): the picture fills one area.`,
    },
  ];
}

/**
 * On a story with the full-frame AI photo: the filled shapes laid over the photo (panels, white
 * or coloured blocks, gradients), by node id. Text, pictures (the logo), the photo's own area
 * and small marks (under 2 % of the frame: an accent rule) stay. 2026-12-10, Burak: "metinlerin
 * altına beyaz alanlar ekliyor, yapmasın; metinler görselin üstüne".
 */
export function storyOverlayIds(
  brief: WecraBrief,
  review: CanvasSessionCheckOutput,
): { id: string; holds: boolean }[] {
  if (brief.contentType !== "story" || brief.imageSlot !== "ai_generate") return [];
  const photo = AI_PICTURE_LAYER.toLocaleLowerCase("tr");
  const ids: { id: string; holds: boolean }[] = [];
  for (const s of review.slides) {
    const slide = s as { width?: number; height?: number; layers?: unknown };
    const frame = (slide.width ?? 0) * (slide.height ?? 0);
    if (!frame) continue;
    type Layer = {
      id?: string;
      name?: string;
      parent?: string | null;
      hidden?: boolean;
      text?: unknown;
      fills?: string[];
      box?: number[];
    };
    const layers = (slide.layers as Layer[] | undefined) ?? [];
    const parents = new Set(layers.map((l) => l.parent).filter(Boolean));
    for (const l of layers) {
      if (!l.id || l.hidden || l.text || !l.fills?.length) continue;
      if (l.fills.some((f) => f.startsWith("image"))) continue;
      if ((l.name ?? "").trim().toLocaleLowerCase("tr") === photo) continue;
      const area = Math.max(0, l.box?.[2] ?? 0) * Math.max(0, l.box?.[3] ?? 0);
      if (area >= 0.02 * frame) ids.push({ id: l.id, holds: parents.has(l.id) });
    }
  }
  return ids;
}

/** The judge's note on a device frame the owner asked for (or asked to remove). */
export function deviceFrameNotes(brief: WecraBrief): string[] {
  const rule = brief.deviceFrame;
  if (!rule) return [];
  return rule.mode === "required"
    ? [
        `The ${rule.source === "series" ? "brand's series requires" : "owner asked for"} Apple's ${rule.frame?.model ?? "device"} bezel (${rule.colour ?? rule.frame?.colour ?? ""}) with the app screenshot in it: a missing or replaced device frame is P0; the bezel is used unaltered (judge the layout around it, not the bezel itself).`,
      ]
    : ["The owner asked for no device frame: a phone / tablet bezel or mockup on a slide is P0."];
}

/**
 * The series family's blocking problems in a review (the craft plan's `seriesCheck`: the cover
 * measured and assigned to the brand's families; empty without a plan or a required family).
 */
export function seriesProblems(
  craft: WecraCraftPlan | null | undefined,
  review: CanvasSessionCheckOutput,
): string[] {
  try {
    return craft?.seriesCheck?.(review) ?? [];
  } catch {
    // A review the check cannot read never blocks the design.
    return [];
  }
}

/** The device frame rule's blocking problems in a review (device-request.ts). */
export function deviceFrameProblems(brief: WecraBrief, review: CanvasSessionCheckOutput): string[] {
  return deviceFrameIssues(brief.deviceFrame, wecraReviewDevices(review.slides), "wecra");
}

const summary = (p: CanvasReviewProblem) =>
  `slide ${p.slide}${p.nodeId ? `, ${p.nodeId}` : ""}${p.name ? ` (${p.name})` : ""}: ${p.kind} — ${p.detail}`;

/** A tool result for the model: texts clipped, pictures as JPEG at the model's size. */
async function forModel(
  content: readonly { type: string; text?: string; data?: string; mimeType?: string }[],
  maxEdge: number,
): Promise<McpContent[]> {
  const out: McpContent[] = [];
  for (const c of content) {
    if (c.type === "text" && typeof c.text === "string") out.push(text(c.text));
    else if (c.type === "image" && typeof c.data === "string") {
      const img = await prepareModelImage(Buffer.from(c.data, "base64"), {
        maxEdge,
        quality: 85,
      }).catch(() => null);
      if (img)
        out.push({
          type: "image",
          data: Buffer.from(img.data).toString("base64"),
          mimeType: img.mediaType,
        });
    }
  }
  return out.length ? out : [text("(no output)")];
}

/** Runs the loop (see the top) until the agent finishes, the budget ends or the run fails. */
export async function runWecraLoop(input: WecraLoopInput): Promise<WecraLoopOutcome> {
  const { ctx, deps, session, surface, brand, brief, limits } = input;
  const { settings, logger } = deps;
  const signal = ctx.signal;
  const started = Date.now();
  const deadline = started + limits.maxMinutes * 60_000;
  const outcome: WecraLoopOutcome = {
    finished: null,
    toolCalls: 0,
    screenshots: 0,
    finishRefusals: 0,
    critique: [],
    refused: [],
    tools: [],
    judge: null,
    stopped: false,
    reopened: 0,
    lost: false,
    result: null,
    error: null,
  };
  const stop = new AbortController();
  const runSignal = AbortSignal.any([signal, stop.signal]);
  // The loop's Claude slot: the judge in finish_design runs on it while the loop waits for the
  // answer (a second slot would never come with one slot, or with two loops finishing at once).
  const slot = new GateSlot();
  // The owner's screens framed so far (place_device_frame takes the next one: device-frame.ts).
  const screensUsed = new Set<string>();
  // The pictures the brief allows, by asset id and by the names the model may use instead.
  const pictureIds = pictureIdIndex(brief.pictures, brand);
  let finishes = 0;
  let overrun = 0;
  // A rebuild after a lost session gets back the calls the lost design took.
  let extraCalls = 0;
  const maxCalls = () => limits.maxToolCalls + extraCalls;
  const overBudget = (): string | null => {
    if (outcome.toolCalls >= maxCalls()) return `The budget of ${maxCalls()} tool calls is spent.`;
    if (Date.now() > deadline) return `The time budget (${limits.maxMinutes} min) is spent.`;
    return null;
  };
  const spent = (why: string): McpToolResult => {
    overrun++;
    if (overrun > OVERRUN) {
      outcome.stopped = true;
      stop.abort(new Error("budget"));
    }
    return fail(
      `${why} Don't call more design tools: call finish_design now with the caption, the hashtags and your rationale.`,
    );
  };

  /**
   * A canvas call failed. A lost session (see the top) is opened again and the model told to
   * build the design again; any other failure goes back as it was (the MCP server answers it).
   */
  const lostSession = async (error: unknown): Promise<McpToolResult> => {
    if (!isCanvasSessionLost(error) || signal.aborted) throw error;
    logger.warn(
      `[job ${ctx.jobId}] wecra canvas session lost (${(error as Error).message}); ${outcome.reopened < MAX_REOPENS ? "opening a new one" : "giving up"}`,
    );
    if (outcome.reopened < MAX_REOPENS && !outcome.finished) {
      try {
        await session.reopen();
        outcome.reopened++;
        extraCalls += Math.min(outcome.toolCalls, limits.maxToolCalls);
        return fail(
          [
            "The canvas was lost (the Mac app's canvas page restarted): everything on it is gone and the slides are blank again.",
            `The new slide frames: ${session.frameIds.map((id, i) => `${id} ("frame:${i + 1}")`).join(", ")}.`,
            "Build the design again from your earlier calls (the same layers and values; use the new frame ids or frame:N), check it, then call finish_design.",
          ].join("\n"),
        );
      } catch (again) {
        signal.throwIfAborted();
        outcome.error = again;
      }
    } else outcome.error = error;
    // Nothing to design on: the run stops; the job is retried.
    outcome.lost = true;
    stop.abort(new Error("canvas session lost"));
    return fail("The canvas is lost and could not be opened again: stop now.");
  };

  // The caption's tone breaks sent the design back once already (they never block twice).
  let voiceSentBack = false;
  const finish = async (
    args: Record<string, unknown>,
    callSignal: AbortSignal,
  ): Promise<McpToolResult> => {
    const turn = ++finishes;
    const startedAt = Date.now();
    // An answer nobody waits for any more (the CLI's tool timeout, a newer finish_design) changes
    // nothing: the model has moved on.
    const stale = () => callSignal.aborted || turn !== finishes;
    const late = () => fail("finish_design: this call was cancelled or superseded; call it again.");
    const caption = typeof args.caption === "string" ? args.caption.trim() : "";
    if (!caption) return fail("finish_design: give the caption (without hashtags).");
    const candidate: WecraFinish = {
      caption,
      hashtags: normalizeHashtags(args.hashtags),
      rationale: typeof args.rationale === "string" ? args.rationale.slice(0, 2_000) : "",
    };
    // The plan's judge (this job's route, references and switches), else the seam's generic one;
    // no judge, no renders.
    const judge = input.craft ? input.craft.judge : wecraCraft().judge;
    let review: CanvasSessionCheckOutput;
    try {
      review = await session.check({ renders: Boolean(judge), renderMaxEdge: 1024 });
    } catch (error) {
      return lostSession(error);
    }
    if (stale()) return late();
    // A story's photo carries only type and the logo: panels, colour blocks and gradients the
    // agent still put over it are taken off here, whatever the prompt achieved.
    const overlays = storyOverlayIds(brief, review);
    if (overlays.length) {
      logger.warn(`[job ${ctx.jobId}] story: removing ${overlays.length} layer(s) over the photo`);
      try {
        // A shape that holds other layers (a card with its text) only loses its fill.
        const emptied = overlays.filter((o) => o.holds).map((o) => ({ nodeId: o.id, fills: [] }));
        const removed = overlays.filter((o) => !o.holds).map((o) => o.id);
        if (emptied.length) await session.call("update_nodes", { updates: emptied });
        if (removed.length) await session.call("delete_nodes", { nodeIds: removed });
        review = await session.check({ renders: Boolean(judge), renderMaxEdge: 1024 });
      } catch (error) {
        return lostSession(error);
      }
      if (stale()) return late();
    }
    const problems = [...review.problems, ...pictureAreaProblems(brief, review)].filter(
      (p) => p.blocking,
    );
    // A device frame the owner asked for (or asked to remove) comes first: P0; then the series
    // family the post's place requires, measured on the cover (craft-seam.ts `seriesCheck`).
    const deviceIssues = [
      ...deviceFrameProblems(brief, review),
      ...seriesProblems(input.craft, review),
    ];
    const issues = [...deviceIssues, ...problems.map(summary)];
    if (judge && review.renders?.length) {
      try {
        const notes = [...pictureAreaNotes(brief), ...deviceFrameNotes(brief)];
        const verdict = await judge(
          {
            brief,
            brand,
            review,
            ...(notes.length ? { notes } : {}),
            renders: review.renders.map((r) => ({
              slide: r.slide,
              bytes: new Uint8Array(Buffer.from(r.data, "base64")),
              mimeType: r.mimeType,
            })),
          },
          // The call's own signal, ended before the CLI gives up on the tool.
          AbortSignal.any([
            callSignal,
            AbortSignal.timeout(
              Math.max(1_000, MCP_TOOL_TIMEOUT_MS - 15_000 - (Date.now() - startedAt)),
            ),
          ]),
          { slot },
        );
        if (stale()) return late();
        if (verdict) {
          outcome.judge = {
            verdict: verdict.verdict,
            ...(verdict.score !== undefined ? { score: verdict.score } : {}),
          };
          if (verdict.verdict === "fix")
            issues.push(...verdict.issues.slice(0, 8).map((i) => `reviewer: ${i}`));
        }
      } catch (error) {
        signal.throwIfAborted();
        if (stale()) return late();
        logger.warn(`[job ${ctx.jobId}] wecra judge failed: ${(error as Error).message}`);
      }
    }
    const budgetLeft = outcome.toolCalls < maxCalls() && Date.now() < deadline - 60_000;
    // The caption's tone breaks (the brand's caption voice, like the other engines' fix passes):
    // they ride along with any send-back, and alone send the design back once — never blocking.
    const { lines: voice, sendsBack: voiceSendsBack } = captionVoiceFeedback(
      brand,
      candidate,
      voiceSentBack,
    );
    // A device frame problem is sent back a few more times than the rest (never taken as is
    // while the budget lasts; the engine refuses to store it after).
    const refusals = limits.finishRefusals + (deviceIssues.length ? DEVICE_EXTRA_REFUSALS : 0);
    if ((issues.length || voiceSendsBack) && outcome.finishRefusals < refusals && budgetLeft) {
      outcome.finishRefusals++;
      outcome.critique.push(...issues.slice(0, 12));
      if (voice.length) voiceSentBack = true;
      return fail(
        [
          `Not done yet (${outcome.finishRefusals}/${refusals}): fix these${issues.length ? " on the canvas, check again," : " in the caption,"} then call finish_design again.`,
          ...issues.slice(0, 20).map((i) => `- ${i}`),
          ...voice.map((i) => `- ${i}`),
        ].join("\n"),
      );
    }
    if (issues.length) outcome.critique.push(...issues.slice(0, 12));
    outcome.finished = candidate;
    return {
      content: [
        text(
          issues.length
            ? "Accepted as it is (the remaining problems are noted for the owner). End your turn with one short sentence."
            : "Accepted: the design is saved as the post's version. End your turn with one short sentence.",
        ),
      ],
    };
  };

  const descriptors: McpToolDescriptor[] = [
    ...surface.tools.map((t) => ({
      name: t.name,
      description: t.description,
      inputSchema: t.inputSchema,
      ...(t.title ? { title: t.title } : {}),
    })),
    FINISH_TOOL,
  ];
  const grant: McpGrant = {
    label: `wecra-${ctx.jobId}`,
    tools: () => descriptors,
    call: async (name, args, { signal: callSignal }) => {
      callSignal.throwIfAborted();
      if (name === "finish_design") return finish(args, callSignal);
      if (outcome.finished) return fail("The design is already finished and saved: end your turn.");
      const over = overBudget();
      if (over) return spent(over);
      if (name === "get_screenshot" && outcome.screenshots >= limits.maxScreenshots)
        return fail(
          `The budget of ${limits.maxScreenshots} screenshots is spent: use check_design and get_metadata to read the slides, or finish.`,
        );
      outcome.toolCalls++;
      outcome.tools.push(name);
      if (name === "get_screenshot") outcome.screenshots++;
      ctx.progress(
        Math.min(0.85, 0.25 + (outcome.toolCalls / maxCalls()) * 0.6),
        `Wecra'da tasarlanıyor: ${name} (${outcome.toolCalls}/${maxCalls()})`,
      );
      let callArgs = args;
      if (name === DEVICE_FRAME_TOOL) {
        // The frame, the screenshot and the bezel as the brand's media (device-frame.ts).
        const prepared = await prepareDeviceFrameCall(args, {
          api: deps.api,
          brandId: brand.brand.id,
          signal: callSignal,
          rule: brief.deviceFrame ?? null,
          used: screensUsed,
          ...(deps.deviceFrameLibrary ? { library: deps.deviceFrameLibrary } : {}),
        }).catch((error: unknown) => ({
          refusal: `${DEVICE_FRAME_TOOL}: ${(error as Error).message.slice(0, 300)}`,
        }));
        if ("refusal" in prepared) {
          outcome.refused.push(`${name}: ${prepared.refusal.slice(0, 300)}`);
          return fail(prepared.refusal);
        }
        callArgs = prepared.args;
      }
      // Pictures by their real asset ids only (picture-ids.ts): a logo name or path is a 404.
      const pictures = resolveOperationPictures(name, callArgs, pictureIds);
      if (pictures.drop) {
        outcome.refused.push(pictures.problems.join(" ").slice(0, 300));
        return fail(pictures.problems.join(" "));
      }
      callArgs = pictures.args;
      let out: Awaited<ReturnType<CanvasSession["call"]>>;
      try {
        out = await session.call(name, callArgs);
      } catch (error) {
        return lostSession(error);
      }
      if (!out.ok) {
        const first = out.content.find((c) => c.type === "text");
        outcome.refused.push(
          `${name}: ${first && "text" in first ? first.text.slice(0, 300) : "refused"}`,
        );
      }
      const content = await forModel(out.content, settings.imageMaxEdge);
      return { content, ...(out.ok ? {} : { isError: true }) };
    },
  };

  const guidance = input.craft
    ? input.craft.guidance
    : await wecraCraft()
        .guidance?.({ brief, brand })
        .catch((error: unknown) => {
          logger.warn(
            `[job ${ctx.jobId}] wecra craft guidance failed: ${(error as Error).message}`,
          );
          return null;
        });
  const system = wecraAgentSystemPrompt({
    brand,
    brief,
    wecraInstructions: surface.instructions,
    skills: surface.skills,
    limits,
    guidance: guidance ?? null,
  });
  const content: ClaudeContentBlock[] = [
    {
      type: "text",
      text: wecraAgentBriefPrompt(brief, session.frameIds, {
        craft: input.craft?.briefBlock ?? "",
        references: Boolean(input.craft?.references.length),
      }),
    },
    ...input.pictureBlocks,
    ...(input.craft?.references ?? []),
  ];

  const ownServer = deps.mcpServer ? undefined : new StudioMcpServer({ logger });
  const mcp = deps.mcpServer ?? (ownServer as StudioMcpServer);
  const url = await mcp.start();
  const token = mcp.grant(grant);
  const cwd = path.join(deps.stateDir, "wecra-runs", ctx.jobId.replace(/[^A-Za-z0-9_-]/g, "_"));
  const mcpConfigFile = path.join(cwd, "mcp.json");
  const onAbort = () => mcp.revoke(token);
  runSignal.addEventListener("abort", onAbort, { once: true });
  try {
    await mkdir(cwd, { recursive: true });
    await writeMcpConfig(mcpConfigFile, url, token);
    const onEvent = (event: AgentStreamEvent) => {
      if (event.type === "session" && event.mcpProblem)
        logger.warn(`[job ${ctx.jobId}] wecra MCP server not connected: ${event.mcpProblem}`);
    };
    try {
      outcome.result = await deps.gate.call(
        {
          label: `wecra-loop-${ctx.jobId.slice(-8)}`,
          system,
          content,
          model: input.model,
          effort: input.effort,
          // The loop's own minutes, and a little for the last answer.
          timeoutMs: Math.max(settings.claudeTimeoutMs, limits.maxMinutes * 60_000 + 180_000),
          signal: runSignal,
          webAccess: true,
          agent: {
            cwd,
            mcpConfigFile,
            ephemeral: true,
            extraEnv: { MCP_TOOL_TIMEOUT: String(MCP_TOOL_TIMEOUT_MS) },
            onEvent,
          },
        },
        { ...input.hooks, slot },
      );
    } catch (error) {
      if (signal.aborted) throw signal.reason ?? error;
      // Stopped on a lost canvas (`outcome.error` says why), on the budget, or failed after the
      // design had begun: what is on the canvas is judged by the caller (a design that is there
      // is still a design).
      if (outcome.lost) return outcome;
      if (outcome.stopped || outcome.toolCalls > 0) outcome.error = error;
      else throw error;
    }
    return outcome;
  } finally {
    runSignal.removeEventListener("abort", onAbort);
    mcp.revoke(token);
    await rm(cwd, { recursive: true, force: true }).catch(() => undefined);
    await ownServer?.stop();
  }
}
