/**
 * Design pipeline of one content item (the F0-2 spike's loop on design-kit v1):
 *
 *   brief (+ design direction, references) -> Claude (slides HTML, caption) -> sanitize
 *         -> render + lint (+ carousel, caption numbers) -> independent judge (generate/craft)
 *         -> Claude critique-and-revise with the renders, the lint report and the judge's notes
 *         -> render + lint + judge -> [fix passes while lint errors or P0 notes remain]
 *         -> the best version (lint gate first, then the judge) -> upload JPEGs
 *         -> content version (origin "generated").
 */
import type { Content, ContentVersion } from "@studio/contract";
import { detectDeviceFramesInMarkup } from "@studio/design-kit/device-frames";
import {
  type CarouselLintReport,
  findUnverifiedNumbers,
  type LintReport,
  lintCarousel,
  lintForPrompt,
  unfixableErrorCount,
} from "@studio/design-kit/lint";
import { applyPatch } from "@studio/design-kit/patch";
import { getPreset, type PlatformPreset, validateExport } from "@studio/design-kit/presets";
import type {
  AssetResolver,
  RenderAndLintRequest,
  RenderAndLintResult,
} from "@studio/design-kit/render";
import { combineResolvers, createMemoryResolver } from "@studio/design-kit/render";
import { SanitizeError, sanitizeSlideHtml } from "@studio/design-kit/sanitize";
import { ClaudeError } from "../claude/errors.ts";
import type { ClaudeGate, GateHooks } from "../claude/gate.ts";
import { addUsage, type ClaudeContentBlock, type ClaudeUsage } from "../claude/runner.ts";
import { GeminiError } from "../gemini/errors.ts";
import type { StructuredFallback } from "../gemini/json-call.ts";
import type { Logger } from "../log.ts";
import { prepareModelImage } from "../media.ts";
import { asData } from "../prompt-data.ts";
import type { BrandContext } from "./brand.ts";
import { captionVoiceIssues } from "./craft/caption-voice.ts";
import type { Judgement } from "./craft/judge.ts";
import { runCraftLoop } from "./craft/loop.ts";
import { slideFromLintReport } from "./craft/series-measure.ts";
import type { CraftSession } from "./craft/session.ts";
import { type DeviceFrameRule, deviceFrameIssues, foundFromFrameId } from "./device-request.ts";
import {
  buildDesignSystemPrompt,
  buildEditPrompt,
  buildFixPrompt,
  buildGeneratePrompt,
  buildRevisePrompt,
  type DesignBrief,
  type MediaImage,
} from "./prompt.ts";
import { DesignOutput, designJsonSchema } from "./schema.ts";
import { renameAiSlot } from "./slot-images.ts";

/** What the pipeline needs from the renderer (the design-kit Renderer satisfies it). */
export interface SlideRenderer {
  renderAndLint(request: RenderAndLintRequest): Promise<RenderAndLintResult>;
}

export interface CheckedSlide {
  id: string;
  /** Sanitized HTML (what is stored and rendered). */
  html: string;
  jpeg: Uint8Array | null;
  report: LintReport | null;
  /** Render or sanitize failure (English: it goes back to the model; logs). */
  failure: string | null;
  /** What failed, for the owner's (Turkish) message. */
  failureKind?: "sanitize" | "render" | null;
  sanitizeFindings: number;
  renderMs: number;
}

export interface CheckedVersion {
  label: string;
  output: DesignOutput;
  slides: CheckedSlide[];
  carousel: CarouselLintReport | null;
  captionNumbers: string[];
  /** A device frame rule the design breaks (blocking; counted in `errors`). */
  deviceIssues: string[];
  errors: number;
  warnings: number;
}

export interface MediaFile extends MediaImage {
  bytes: Uint8Array;
}

export interface ModelCallerInput {
  label: string;
  system: string;
  content: ClaudeContentBlock[];
  schema: object;
  signal: AbortSignal;
}

export interface ModelCallerResult {
  output: unknown;
  model?: string | undefined;
  provider?: "claude" | "gemini";
  usage: ClaudeUsage;
  /** Claude was meant and Gemini answered (S7). */
  fallback?: StructuredFallback | undefined;
}

export type DesignModelCaller = (input: ModelCallerInput) => Promise<ModelCallerResult>;

/**
 * A version's errors the model can fix: its `errors` less the lint errors no design change fixes
 * (a brand font file that does not load, design-kit `unfixableErrorCount`). They stay in the
 * report and the checks; they never start a fix pass (and the judge with it) on their own.
 */
export function fixableErrors(v: {
  errors: number;
  slides: readonly { report: LintReport | null; failure: string | null }[];
}): number {
  const unfixable = v.slides.reduce(
    (n, s) => n + (!s.failure && s.report ? unfixableErrorCount(s.report) : 0),
    0,
  );
  return Math.max(0, v.errors - unfixable);
}

/** Critique / fix passes after the first design: 1 + fix passes, at most 3 (as every engine). */
export const MAX_DESIGN_PASSES = 3;
export function designPasses(fixPasses: number): number {
  return Math.min(MAX_DESIGN_PASSES, 1 + Math.max(0, fixPasses));
}

export interface PipelineInput {
  brand: BrandContext;
  brief: DesignBrief;
  media: MediaFile[];
  gate: ClaudeGate;
  /** Optional provider-agnostic caller (used for Gemini or Claude->Gemini fallback). */
  modelCaller?: DesignModelCaller;
  renderer: SlideRenderer;
  model: string;
  effort?: string | undefined;
  timeoutMs: number;
  fixPasses: number;
  imageMaxEdge: number;
  signal: AbortSignal;
  logger: Logger;
  progress: (value: number, message: string) => void;
  hooks?: GateHooks;
  /** Label prefix for Claude logs. */
  label: string;
  /**
   * Revise an existing design with one instruction (one model call, plus fix passes
   * only when a slide could not be sanitised or rendered) instead of designing anew.
   */
  revision?: DesignRevision;
  /** Serves asset paths the existing design references (e.g. `/media/<assetId>.jpg`). */
  extraResolver?: AssetResolver;
  /** Asset path prefixes the sanitiser keeps (default `/brand/`, `/media/`). */
  assetPrefixes?: readonly string[];
  /** Claude may search the web and fetch pages (design trends, references; read-only). */
  webAccess?: boolean;
  /**
   * The design intelligence of this job (generate/craft): the chosen direction is in
   * `brief.direction`; its references are attached to the generate call and its judge drives
   * the fix passes and the choice of the version kept. Absent: the lint-only loop of before.
   */
  craft?: CraftSession | null;
  /**
   * Photo-first: slot id → picture path. The checks (lint, judge) render these empty slots
   * filled with the picture; the stored version keeps them empty (the approval fills them).
   */
  previewFills?: Record<string, string>;
  /** Photo-first: the picture shown to the generate call (with its label). */
  previewImages?: ClaudeContentBlock[];
  /** Photo-first: the id the design's one empty AI slot must have (renamed when it differs). */
  aiSlotId?: string;
  /**
   * A device frame the design must (or must not) use (device-request.ts): a design that breaks
   * it fails the checks (blocking) until a pass fixes it.
   */
  deviceFrame?: DeviceFrameRule | null;
}

export interface DesignRevision {
  baseVersion: number;
  instruction: string;
  caption: string;
  /** Sanitised HTML of each slide of the base version. */
  html: string[];
  /** Renders of the base version (JPEG/PNG), in slide order; may be empty. */
  images: Uint8Array[];
}

export interface PipelineResult {
  final: CheckedVersion;
  versions: CheckedVersion[];
  calls: number;
  usage: ClaudeUsage | undefined;
  timings: { claudeMs: number; renderMs: number; totalMs: number };
  model: string | undefined;
  provider?: "claude" | "gemini";
  /** Set when Gemini answered instead of Claude (S7): the version's note says so. */
  fallback?: StructuredFallback;
  /** Malformed answers asked again (U5). */
  reasked?: number;
  /** The judge's view of each version (same order as `versions`; null: not judged). */
  judgements?: (Judgement | null)[];
  /** The judge's view of the kept version. */
  finalJudgement?: Judgement | null;
}

/** A design answer that is missing or does not match the schema (worth asking again once). */
export function isMalformedDesignOutput(error: unknown): boolean {
  return (
    (error instanceof ClaudeError && error.code === "output") ||
    (error instanceof GeminiError && error.code === "output")
  );
}

/** Appended to the prompt when the previous answer was malformed (U5). */
export function reaskNote(problem: string): string {
  return [
    "",
    "IMPORTANT — YOUR PREVIOUS ANSWER WAS REJECTED:",
    problem.slice(0, 1_500),
    "Answer again with exactly one object that matches the output schema (every required field, the slide ids and the slide count asked for). Do not explain; return only the structured output.",
  ].join("\n");
}

/**
 * Preset for a content type and platform list (Instagram 4:5 feed by default). `square`: the
 * brief asked for the square format (`canvasFormatFor`, as the other engines read it) — the
 * platform's 1:1 feed preset; stories stay vertical.
 */
export function presetFor(
  contentType: string,
  platforms: readonly string[],
  options: { square?: boolean } = {},
): PlatformPreset {
  const platform = platforms.includes("instagram")
    ? "instagram"
    : (platforms.find((p) => p === "facebook" || p === "linkedin") ?? "instagram");
  const id =
    contentType === "story"
      ? platform === "facebook"
        ? "facebook-story"
        : "instagram-story"
      : `${platform}-feed-${options.square && contentType !== "reel" ? "square" : "portrait"}`;
  return getPreset(id) ?? (getPreset("instagram-feed-portrait") as PlatformPreset);
}

/**
 * "<n> <unit>[suffix]": slayt / slide / sayfa / kart / görsel with an optional "tane"/"adet",
 * hyphen ("7-slide") and suffix (-lık/-lı measure, -s plural, -ta/-da, -tan/-dan).
 */
const SLIDE_COUNT =
  /(?<![\p{L}\p{N}.,])(\d{1,2})\s*(?:-\s*)?(?:(?:tane|adet)\s+)?(slayt|slide|sayfa|kart|görsel)(?:['’]?(l[ıiuü]k|l[ıiuü]|s|[dt][ae]n|[dt][ae]))?(?![\p{L}\p{N}])/gu;
/** A count followed by one of these is about files handed over, not slides. */
const HANDED_OVER =
  /^(?:yükl[eüi]|ekl[eiı]|gönder|yolla|ilet|paylaş|at(?:$|t[ıiuü]|ar|ac|ay|ıyor|ıca|ın)|upload|attach|sen[dt]|fotoğraf|foto|resim|image|photo|pic)/;
const FILLER = /^(?:daha|tane|adet|kadar|bir|de|da)$/;

/**
 * The slide count a brief asks for, or null. Only a slide-count request counts ("10 slaytlık
 * carousel", "5 slayt", "7 sayfalık", "6 kartlık", "a 7-slide carousel", "8 görsellik carousel");
 * a number of images being uploaded or attached does not ("10 görsel yükleyeceğim",
 * "5 görsel gönderdim", "3 fotoğraf ekledim"). "görsel" counts only with -lik/-li, before
 * "carousel", in "-den oluşan" or before "olsun".
 */
export function askedSlideCount(brief: string): number | null {
  const text = brief.replace(/İ/g, "i").toLowerCase();
  for (const m of text.matchAll(SLIDE_COUNT)) {
    const [whole, num, unit, rawSuffix] = m;
    const suffix = rawSuffix ?? "";
    // The words right after the count, up to the next number or punctuation mark.
    const rest = /^[^.,;:!?\n\d]*/u.exec(text.slice((m.index ?? 0) + whole.length))?.[0] ?? "";
    const next =
      rest
        .split(/[^\p{L}]+/u)
        .filter(Boolean)
        .slice(0, 3)
        .find((w) => !FILLER.test(w)) ?? "";
    const measure = /^l[ıiuü]k?$/.test(suffix); // "10 slaytlık", "5 görselli": an adjective
    if (unit === "görsel") {
      const aboutSlides =
        measure ||
        (suffix === "" && /^(?:carousel|karusel|karosel|kaydırmalı|slayt|olsun)/.test(next)) ||
        (/^[dt][ae]n$/.test(suffix) && next.startsWith("oluş"));
      if (!aboutSlides) continue;
    } else if (!measure && HANDED_OVER.test(next)) {
      continue;
    }
    return Number(num);
  }
  return null;
}

/** Slide count bounds: posts and stories 1; carousels what the brief says, else 3–6. */
export function slideBounds(contentType: string, brief: string): { min: number; max: number } {
  if (contentType !== "carousel") return { min: 1, max: 1 };
  const asked = askedSlideCount(brief);
  if (asked !== null) {
    const n = Math.min(10, Math.max(2, asked));
    return { min: n, max: n };
  }
  return { min: 3, max: 6 };
}

export async function runDesignPipeline(input: PipelineInput): Promise<PipelineResult> {
  const t0 = Date.now();
  const { brand, brief, gate, signal, logger } = input;
  const system = buildDesignSystemPrompt(brand);
  const resolver: AssetResolver = combineResolvers(
    brand.resolver,
    createMemoryResolver(Object.fromEntries(input.media.map((m) => [m.path, m.bytes]))),
    ...(input.extraResolver ? [input.extraResolver] : []),
  );
  let usage: ClaudeUsage | undefined;
  let calls = 0;
  let claudeMs = 0;
  let renderMs = 0;
  let model: string | undefined;
  let provider: "claude" | "gemini" | undefined;
  let fallback: StructuredFallback | undefined;
  let reasked = 0;

  const call = async (
    step: string,
    text: string,
    images: ClaudeContentBlock[],
  ): Promise<DesignOutput> => {
    const schema = designJsonSchema({
      minSlides: brief.slides.min,
      maxSlides: brief.slides.max,
      critique: true,
    });
    const invoke = async (attemptLabel: string, promptText: string) => {
      const started = Date.now();
      const content: ClaudeContentBlock[] = [{ type: "text", text: promptText }, ...images];
      const result: ModelCallerResult = input.modelCaller
        ? await input.modelCaller({ label: attemptLabel, system, content, schema, signal })
        : await gate.call(
            {
              label: attemptLabel,
              system,
              content,
              // One schema for every pass of a post: the StructuredOutput tool definition is part
              // of the prompt-cache prefix, so an identical schema lets later passes read the
              // ~20K-token system prompt from the cache instead of writing it again.
              schema,
              model: input.model,
              ...(input.effort ? { effort: input.effort } : {}),
              timeoutMs: input.timeoutMs,
              signal,
              ...(input.webAccess ? { webAccess: true } : {}),
            },
            input.hooks ?? {},
          );
      claudeMs += Date.now() - started;
      calls++;
      usage = addUsage(usage, result.usage);
      model ??= result.model;
      provider ??= result.provider ?? "claude";
      fallback ??= result.fallback;
      return result;
    };
    const label = `${input.label}-${step}`;
    // One malformed answer (no structured output, schema mismatch) is asked again once with the
    // problem attached instead of failing the post (U5).
    let result: ModelCallerResult;
    let retried = false;
    try {
      result = await invoke(label, text);
    } catch (error) {
      if (!isMalformedDesignOutput(error)) throw error;
      retried = true;
      reasked++;
      logger.warn(
        `[${input.label}] ${step}: malformed answer, asking again: ${(error as Error).message}`,
      );
      result = await invoke(`${label}-reask`, `${text}\n${reaskNote((error as Error).message)}`);
    }
    let parsed = DesignOutput.safeParse(result.output);
    if (!parsed.success && !retried) {
      reasked++;
      const problem = `The answer did not match the output schema: ${parsed.error.message.slice(0, 1_200)}`;
      logger.warn(`[${input.label}] ${step}: design output does not match, asking again`);
      result = await invoke(`${label}-reask`, `${text}\n${reaskNote(problem)}`);
      parsed = DesignOutput.safeParse(result.output);
    }
    if (!parsed.success) {
      throw new ClaudeError(
        "output",
        `${step}: design output does not match: ${parsed.error.message.slice(0, 300)}`,
      );
    }
    logger.info(
      `[${input.label}] ${step}: ${parsed.data.slides.length} slide(s), ${result.usage.outputTokens} output tokens, ${Math.round(result.usage.wallMs / 1000)} s`,
    );
    return normalizeSlides(parsed.data, brief.slides.max);
  };

  const allowedNumbers = (count: number) => [
    ...new Set([
      ...brand.allowedNumbers,
      ...(brief.contentType === "carousel"
        ? Array.from({ length: count }, (_, i) => String(i + 1))
        : []),
    ]),
  ];

  const fills = Object.entries(input.previewFills ?? {});
  /** The HTML the checks render: photo-first slots filled with their picture. */
  const previewHtml = (html: string, preview: boolean): string => {
    if (!preview || fills.length === 0) return html;
    let out = html;
    for (const [slot, src] of fills) {
      try {
        out = applyPatch(out, { op: "fillSlot", layer: slot, src }).html;
      } catch {
        // the slot is not on this slide (or not a slot): render as it is
      }
    }
    return out;
  };

  const check = async (
    label: string,
    output: DesignOutput,
    preview = true,
  ): Promise<CheckedVersion> => {
    const allowed = allowedNumbers(output.slides.length);
    const slides: CheckedSlide[] = [];
    const renamed = input.aiSlotId
      ? renameAiSlot(
          output.slides.map((x) => x.html),
          input.aiSlotId,
        )
      : null;
    for (const [index, raw] of output.slides.entries()) {
      const s = renamed ? { ...raw, html: renamed[index] ?? raw.html } : raw;
      signal.throwIfAborted();
      const slide: CheckedSlide = {
        id: s.id,
        html: s.html,
        jpeg: null,
        report: null,
        failure: null,
        sanitizeFindings: 0,
        renderMs: 0,
      };
      try {
        const clean = sanitizeSlideHtml(
          s.html,
          input.assetPrefixes ? { assetPrefixes: input.assetPrefixes } : {},
        );
        slide.html = clean.html;
        slide.sanitizeFindings = clean.findings.length;
      } catch (error) {
        slide.failure =
          error instanceof SanitizeError
            ? `the HTML could not be sanitised: ${error.message}`
            : `sanitiser failed: ${(error as Error).message}`;
        slide.failureKind = "sanitize";
        slides.push(slide);
        continue;
      }
      const started = Date.now();
      try {
        const res = await input.renderer.renderAndLint({
          html: previewHtml(slide.html, preview),
          width: brief.preset.width,
          height: brief.preset.height,
          formats: ["jpeg"],
          jpegQuality: 92,
          resolver,
          signal,
          lint: {
            safeArea: brief.preset.safeArea,
            brandFonts: brand.fontFamilies,
            systemFonts: brand.manifest.systemFontFamilies,
            allowedNumbers: allowed,
            lang: brief.language,
            logoClearSpaceByPath: brand.logoClearSpaceByPath,
          },
        });
        slide.jpeg = res.jpeg ?? null;
        slide.report = res.report;
      } catch (error) {
        signal.throwIfAborted();
        slide.failure = `render failed: ${(error as Error).message.slice(0, 300)}`;
        slide.failureKind = "render";
      }
      slide.renderMs = Date.now() - started;
      renderMs += slide.renderMs;
      slides.push(slide);
    }
    const reports = slides.map((s) => s.report).filter((r): r is LintReport => r !== null);
    const carousel =
      brief.contentType === "carousel" && reports.length === slides.length && reports.length > 1
        ? lintCarousel(reports)
        : null;
    const captionNumbers = findUnverifiedNumbers(output.caption, allowed).map((n) => n.text);
    const cover = slides[0]?.report;
    const deviceIssues = [
      ...deviceFrameIssues(
        input.deviceFrame,
        slides.map((s) => ({
          slide: s.id,
          devices: detectDeviceFramesInMarkup(s.html).map((d) => foundFromFrameId(d.frameId)),
          text: s.html,
        })),
        "html",
      ),
      // The series family the post's place requires, measured on the cover (craft session).
      ...(brief.seriesCheck && cover ? brief.seriesCheck(slideFromLintReport(cover, "html")) : []),
    ];
    const errors =
      slides.reduce((n, s) => n + (s.failure ? 1 : (s.report?.summary.errors ?? 0)), 0) +
      (carousel?.issues.filter((i) => i.severity === "error").length ?? 0) +
      captionNumbers.length +
      deviceIssues.length;
    const warnings =
      slides.reduce((n, s) => n + (s.report?.summary.warnings ?? 0), 0) +
      (carousel?.issues.filter((i) => i.severity === "warning").length ?? 0);
    logger.info(
      `[${input.label}] ${label}: ${errors} error(s), ${warnings} warning(s)${slides.map((s) => ` | ${s.id}: ${s.failure ?? `${s.report?.summary.errors ?? "?"}e/${s.report?.summary.warnings ?? "?"}w`}`).join("")}`,
    );
    return {
      label,
      output: {
        ...output,
        slides: output.slides.map((s, i) => ({ ...s, html: slides[i]?.html ?? s.html })),
      },
      slides,
      carousel,
      captionNumbers,
      deviceIssues,
      errors,
      warnings,
    };
  };

  const lintPayload = (v: CheckedVersion) => ({
    slides: v.slides.map((s) =>
      s.report
        ? { slide: s.id, ...lintForPrompt(s.report) }
        : { slide: s.id, ok: false, failure: s.failure },
    ),
    ...(v.carousel
      ? {
          carousel: v.carousel.issues.map(({ rule, severity, layer, message }) => ({
            rule,
            severity,
            layer,
            message,
          })),
        }
      : {}),
  });
  const extraIssues = (v: CheckedVersion) => [
    ...v.deviceIssues,
    ...v.captionNumbers.map(
      (n) =>
        `caption: the number "${n}" is not in FACTS.allowedNumbers; remove it or rephrase without it`,
    ),
    // The caption's tone breaks (I5): fixed in the passes that run anyway, never a pass of their own.
    ...captionVoiceIssues(input.brand, v.output.caption),
    ...v.slides.filter((s) => s.failure).map((s) => `${s.id}: ${s.failure}`),
  ];
  const renders = async (
    v: CheckedVersion,
  ): Promise<{ blocks: ClaudeContentBlock[]; names: string[] }> => {
    const blocks: ClaudeContentBlock[] = [];
    const names: string[] = [];
    for (const s of v.slides) {
      if (!s.jpeg) continue;
      const img = await prepareModelImage(s.jpeg, { maxEdge: input.imageMaxEdge, quality: 85 });
      if (!img) continue;
      blocks.push({ type: "text", text: `${s.id}.jpg (${v.label} render):` });
      blocks.push({ type: "image", mediaType: img.mediaType, data: img.data });
      names.push(`${s.id}.jpg`);
    }
    return { blocks, names };
  };
  const htmlOf = (v: CheckedVersion) =>
    v.output.slides.map((s) => `<!-- ${s.id} -->\n${s.html}`).join("\n\n");

  const ids =
    brief.slides.max === 1
      ? " (slide-1)"
      : ` (slide-1 … slide-N, N between ${brief.slides.min} and ${brief.slides.max})`;

  // Revision of an existing design: one edit call, then fix passes only for hard failures.
  if (input.revision) {
    const rev = input.revision;
    input.progress(0.2, "İstenen değişiklik uygulanıyor");
    const blocks: ClaudeContentBlock[] = [];
    const names: string[] = [];
    for (const [i, bytes] of rev.images.entries()) {
      const img = await prepareModelImage(bytes, { maxEdge: input.imageMaxEdge, quality: 85 });
      if (!img) continue;
      blocks.push({ type: "text", text: `slide-${i + 1}.jpg (v${rev.baseVersion} render):` });
      blocks.push({ type: "image", mediaType: img.mediaType, data: img.data });
      names.push(`slide-${i + 1}.jpg`);
    }
    const edited = await check(
      "edit",
      await call(
        "edit",
        buildEditPrompt({
          brief,
          instruction: rev.instruction,
          baseVersion: rev.baseVersion,
          caption: rev.caption,
          imageNames: names,
          html: rev.html.map((h, i) => `<!-- slide-${i + 1} -->\n${h}`).join("\n\n"),
          slideIds: ids,
        }),
        blocks,
      ),
    );
    const versions = [edited];
    let final = edited;
    const hardFailures = (v: CheckedVersion) => v.slides.filter((s) => s.failure).length;
    // Fix passes for slides not made, and for a device frame rule the edit still breaks.
    const mustFix = (v: CheckedVersion) => hardFailures(v) > 0 || v.deviceIssues.length > 0;
    const revisionPasses = Math.max(input.fixPasses, input.deviceFrame ? 1 : 0);
    for (let pass = 1; pass <= revisionPasses && mustFix(final); pass++) {
      input.progress(0.75, "Render hataları düzeltiliyor");
      const r = await renders(final);
      const fixed = await check(
        `fix${pass}`,
        await call(
          `fix${pass}`,
          buildFixPrompt({
            brief,
            lint: lintPayload(final),
            extraIssues: extraIssues(final),
            html: htmlOf(final),
          }),
          r.blocks,
        ),
      );
      versions.push(fixed);
      if (
        hardFailures(fixed) < hardFailures(final) ||
        (hardFailures(fixed) === hardFailures(final) &&
          fixed.deviceIssues.length <= final.deviceIssues.length)
      )
        final = fixed;
    }
    return {
      final,
      versions,
      calls,
      usage,
      timings: { claudeMs, renderMs, totalMs: Date.now() - t0 },
      model,
      ...(provider ? { provider } : {}),
      ...(fallback ? { fallback } : {}),
      ...(reasked ? { reasked } : {}),
    };
  }

  // 1. First pass, with the user's images (and the references, the photo-first picture)
  // attached so the model sees what they show.
  input.progress(0.2, "Tasarım yazılıyor (1/2)");
  const mediaBlocks: ClaudeContentBlock[] = [];
  for (const m of input.media.filter((x) => x.attached)) {
    const img = await prepareModelImage(m.bytes, { maxEdge: input.imageMaxEdge });
    if (!img) continue;
    mediaBlocks.push({
      type: "text",
      text: m.screen
        ? `App screenshot ${m.screen} for the device frame = ${m.path} (${m.width}x${m.height}):`
        : m.mockup
          ? `The brand's own phone mockup ${m.mockup} (the device frame of its series) = ${m.path} (${m.width}x${m.height}):`
          : m.product
            ? `Product photo "${asData(m.product.label)}" = ${m.path} (${m.width}x${m.height}):`
            : `User image @${m.alias} = ${m.path} (${m.width}x${m.height}):`,
    });
    mediaBlocks.push({ type: "image", mediaType: img.mediaType, data: img.data });
  }
  const craft = input.craft ?? null;
  const v1 = await check(
    "v1",
    await call("generate", buildGeneratePrompt(brief, ids), [
      ...mediaBlocks,
      ...(input.previewImages ?? []),
      ...(craft?.referenceImageBlocks ?? []),
    ]),
  );

  // 2. The independent judge looks at each version; one critique pass with its notes, then
  // fix passes while lint errors or P0 notes remain (at most `fixPasses`); the best is kept.
  const laterPhoto =
    brief.imageSlot === "ai_generate" ||
    (brief.imageSlot === "user_upload" && !brief.media.some((m) => !m.product && !m.mockup));
  const judgeNotes =
    fills.length > 0
      ? [
          "The AI photo is shown in its slot here; in the stored post the slot fills once the owner approves the picture.",
        ]
      : laterPhoto
        ? [
            "The quiet placeholder is a photo slot filled later: judge the layout as if a busy photo were there, not the placeholder's look.",
          ]
        : [];
  const loop = await runCraftLoop<CheckedVersion>({
    first: v1,
    stats: (v) => ({
      hardFailures: v.slides.filter((s) => s.failure).length,
      errors: fixableErrors(v),
    }),
    judge: async (v) => {
      if (!craft?.judgeEnabled) return null;
      input.progress(0.45, "Tasarım bağımsız gözle değerlendiriliyor");
      return craft.judge(
        v.label,
        v.slides.flatMap((s) => (s.jpeg ? [{ id: s.id, image: s.jpeg }] : [])),
        judgeNotes,
      );
    },
    revise: async (base, judgement, pass, kind) => {
      const r = await renders(base);
      if (kind === "revise") {
        input.progress(0.5, "Eleştiri ve düzeltme (2/2)");
        return check(
          "v2",
          await call(
            "revise",
            buildRevisePrompt({
              brief,
              imageNames: r.names,
              lint: lintPayload(base),
              extraIssues: extraIssues(base),
              html: htmlOf(base),
              judge: judgement,
            }),
            r.blocks,
          ),
        );
      }
      const n = pass - 1;
      input.progress(
        0.75,
        base.errors > 0
          ? `Denetim hataları düzeltiliyor (${base.errors})`
          : "Değerlendirme notları düzeltiliyor",
      );
      return check(
        `fix${n}`,
        await call(
          `fix${n}`,
          buildFixPrompt({
            brief,
            lint: lintPayload(base),
            extraIssues: extraIssues(base),
            html: htmlOf(base),
            judge: judgement,
          }),
          r.blocks,
        ),
      );
    },
    passes: designPasses(input.fixPasses),
  });
  let final = loop.final;
  // Photo-first: the stored version keeps its slot empty, so its render and report are of that.
  if (fills.length > 0) {
    const stored = await check(final.label, final.output, false);
    final = stored;
  }

  return {
    final,
    versions: loop.versions,
    calls,
    usage,
    timings: { claudeMs, renderMs, totalMs: Date.now() - t0 },
    model,
    ...(provider ? { provider } : {}),
    ...(fallback ? { fallback } : {}),
    ...(reasked ? { reasked } : {}),
    judgements: loop.judgements,
    finalJudgement: loop.finalJudgement,
  };
}

/** Ids `slide-1..N` in order, at most `max` slides. */
function normalizeSlides(output: DesignOutput, max: number): DesignOutput {
  const slides = output.slides
    .slice(0, max)
    .map((s, i) => ({ id: `slide-${i + 1}`, html: s.html }));
  return { ...output, slides };
}

/**
 * The owner's (Turkish) words for slides that could not be made into pictures (U12); the
 * technical reason stays in `failure` (logs, the model's fix prompt).
 */
export function slideFailureMessage(slides: readonly CheckedSlide[]): string {
  const failed = slides
    .map((s, i) => ({
      n: i + 1,
      kind: s.failureKind ?? (s.failure ? "render" : null),
      jpeg: s.jpeg,
    }))
    .filter((s) => !s.jpeg);
  const parts = failed.map((s) =>
    s.kind === "sanitize"
      ? `${s.n}. slaytın kodu güvenlik denetiminden geçmedi`
      : `${s.n}. slayt görsele dönüştürülemedi`,
  );
  return `Tasarım tamamlanamadı: ${parts.join("; ")}. Yeniden üretmeyi deneyin; sürerse talimatı sadeleştirin.`;
}

/** Export check of the final JPEGs against the preset (size, format, aspect). */
export function exportIssues(preset: PlatformPreset, slides: readonly CheckedSlide[]): string[] {
  const out: string[] = [];
  for (const s of slides) {
    if (!s.jpeg) continue;
    const res = validateExport(preset, {
      format: "jpeg",
      width: preset.width,
      height: preset.height,
      bytes: s.jpeg.byteLength,
    });
    for (const issue of res.issues) out.push(`${s.id}: ${issue.message}`);
  }
  return out;
}

export interface StoredVersion {
  version: ContentVersion;
  renderedAssetIds: string[];
  reused: boolean;
}

export type { Content };
