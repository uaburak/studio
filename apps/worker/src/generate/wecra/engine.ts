/**
 * The Wecra engine (docs/URETIM-RESIM.md §14, Faz 2; "Wecra tasarım döngüsü"): `content.generate`
 * with `engine: "wecra"` — the default engine for a post nobody named an engine for.
 *
 * Who does what:
 * - the worker (here) reads the brand (profile, rules, voice, facts, skills), the pictures it may
 *   place (logos and brand images by asset id, the chat's `@görsel`s, the named products' photos);
 * - the design loop (agent.ts) — when Claude designs and the Mac app's canvas runner keeps design
 *   sessions: the runner opens a blank Wecra document (one frame per slide: 1080×1350, a story
 *   1080×1920, 1080×1080 when a square post is asked for) and Claude designs on it with Wecra's own
 *   tools, one call at a time, reading back what it made (outline, design context, screenshots,
 *   Studio's review) until the concrete checks pass; the document is then stored as the post's
 *   `generated` version with its `editorDocument` — the post opens on the canvas, editable there;
 * - the one-shot plan (Gemini, or an older Mac app without sessions): the model returns the
 *   slides as Wecra's write operations on blank frames (`"frame:N"`), `canvas.create` runs them,
 *   then critique → fix passes (1 + `designFixPasses`, at most 3) as `canvas.apply` versions;
 * - the caption + hashtags go on the post; the generation checks run on the final version (as
 *   for HTML, no automatic HTML fix on a canvas version); a consented "AI görsel" area is filled
 *   through the product-image line (`queueSlotImageJobs`; approving places it on the canvas).
 */
import path from "node:path";
import {
  ApiError,
  CANVAS_SESSION_MAX_IDLE_MS,
  type CanvasOperation,
  type ContentCheckBrief,
  type ContentGenerateJobInput,
  canvasFormatFor,
  type Platform,
} from "@studio/contract";
import { type CanvasOutlineSlide, canvasOutline, readCanvas } from "@studio/design-kit/canvas";
import { isBudgetExceeded } from "../../ai/policy.ts";
import { geminiUsageSink } from "../../ai/usage-recorder.ts";
import {
  brandSkillsUsed,
  DESIGN_SKILLS_BUDGET,
  designSkillsBlock,
  loadEnabledBrandSkills,
  selectBrandSkills,
} from "../../brand/skills.ts";
import { ClaudeUsageLimitError, describeClaudeError, isClaudeError } from "../../claude/errors.ts";
import { abortableSleep } from "../../claude/gate.ts";
import { limitParkMessage } from "../../claude/limit-text.ts";
import type { ClaudeContentBlock } from "../../claude/runner.ts";
import { describeGeminiError, isGeminiError } from "../../gemini/errors.ts";
import {
  callStructuredAi,
  DESIGN_GEMINI_ALIAS,
  fallbackNote,
  geminiAliasLabel,
  hasGeminiApiKey,
  resolveStructuredRoute,
  type StructuredFallback,
} from "../../gemini/json-call.ts";
import { prepareModelImage } from "../../media.ts";
import { type JobContext, RetryableError } from "../../registry.ts";
import { type BrandContext, fileAssetMap, loadBrandContext } from "../brand.ts";
import { forgetCaption, rememberCaption, restoreCaption } from "../caption-ledger.ts";
import { captionVoiceIssues, finishCaption } from "../craft/caption-voice.ts";
import { type DeviceFrameRule, deviceFrameFailure, deviceFrameOutput } from "../device-request.ts";
import { assertDesignable } from "../guards.ts";
import type { ContentGenerateDeps } from "../handler.ts";
import { slideBounds } from "../pipeline.ts";
import { type EmptyImageSlot, queueEarlyStoryImage, queueSlotImageJobs } from "../slot-images.ts";
import {
  deviceFrameProblems,
  runWecraLoop,
  seriesProblems,
  type WecraLoopOutcome,
  wecraLoopLimits,
} from "./agent.ts";
import { type WecraCraftPlan, wecraCraft } from "./craft-seam.ts";
import { pictureIdIndex, resolvePictureIds } from "./picture-ids.ts";
import {
  captionWithHashtags,
  critiqueSchema,
  type DesignPlan,
  designSchema,
  readCritique,
  readDesign,
} from "./plan.ts";
import {
  buildTemplatePost,
  loadPostLayout,
  type PostTemplateInput,
  queueTemplatePicture,
  readPlanLedger,
  storeTemplateCaption,
  templatePictureOf,
  usesPostTemplate,
} from "./post-template.ts";
import {
  AI_PICTURE_LAYER,
  type WecraBrief,
  type WecraPicture,
  wecraCritiquePrompt,
  wecraDesignPrompt,
  wecraSystemPrompt,
} from "./prompt.ts";
import {
  CanvasRunnerJobError,
  type CanvasRunnerOptions,
  canvasApply,
  canvasCreate,
  isCanvasTimeout,
  requireCanvasRunner,
} from "./runner.ts";
import { CanvasSession, isCanvasBusy, isCanvasSessionLost } from "./session.ts";
import {
  buildTemplateStory,
  STORY_HEIGHT,
  STORY_WIDTH,
  type StoryTemplateInput,
  storyTemplateJob,
} from "./story-template.ts";

/** What the generation handler lends the engine (kept there: media aliases, the checks). */
export interface WecraHelpers {
  requestedModel?: string | undefined;
  requestedEffort?: string | undefined;
  resolveMedia(payload: {
    brief: string;
    imageBrief?: string | null | undefined;
    conversationId?: string | undefined;
  }): Promise<{
    files: { alias: string; path: string; width: number; height: number; bytes: Uint8Array }[];
    unresolved: string[];
  }>;
  check(input: {
    contentId: string;
    version: number | undefined;
    fix: boolean | "auto";
    brand?: BrandContext;
    unresolvedAliases?: readonly string[];
  }): Promise<{ brief: ContentCheckBrief } | null>;
  /** A device frame the design must (or must not) use (device-request.ts); null: none asked. */
  deviceFrame?: DeviceFrameRule | null;
}

const MAX_PASSES = 3;
const MAX_PICTURES_SHOWN = 4;
const MAX_PRODUCT_PHOTOS = 3;

export async function runWecraGenerate(
  ctx: JobContext,
  deps: ContentGenerateDeps,
  payload: ContentGenerateJobInput,
  helpers: WecraHelpers,
): Promise<Record<string, unknown>> {
  try {
    return await designOnCanvas(ctx, deps, payload, helpers);
  } catch (error) {
    throw describeWecraError(error, ctx, deps);
  }
}

async function existingVersionForJob(
  deps: ContentGenerateDeps,
  contentId: string,
  jobId: string,
  init: { signal: AbortSignal },
) {
  const items = (await deps.api.client.contents.versions.list(contentId, { limit: 20 }, init))
    .items;
  return items.filter((v) => v.jobId === jobId).sort((a, b) => b.version - a.version)[0];
}

async function designOnCanvas(
  ctx: JobContext,
  deps: ContentGenerateDeps,
  payload: ContentGenerateJobInput,
  helpers: WecraHelpers,
): Promise<Record<string, unknown>> {
  const { api, settings, logger } = deps;
  const signal = ctx.signal;
  const init = { signal };
  const { brandId, contentId } = payload;

  const content = await api.client.contents.get(contentId, init);
  if (content.brandId !== brandId)
    throw new Error("Bu post başka bir markaya ait; üretim yapılmadı.");
  const contentType = payload.type ?? content.type;
  if (contentType === "reel")
    throw new Error("Wecra motoru Reels üretmez; Reels için HTML motorunu seçin. Post üretilmedi.");
  assertDesignable(content);

  // Idempotency: if an earlier attempt of this job already stored a canvas version, reuse it.
  const existing = await existingVersionForJob(deps, contentId, ctx.jobId, init);
  if (existing) {
    logger.info(
      `[job ${ctx.jobId}] wecra version ${existing.version} already stored by an earlier attempt`,
    );
    // V-13: the caption that attempt writes after the design may be missing.
    await restoreCaption({
      api,
      stateDir: deps.stateDir,
      jobId: ctx.jobId,
      contentId,
      currentCaption: content.caption,
      signal,
    }).catch((error: unknown) => {
      signal.throwIfAborted();
      logger.warn(`could not restore the caption: ${(error as Error).message}`);
    });
    const read = await readVersion(deps, contentId, existing.version, signal, false);
    const slots = aiPictureSlots(read.outline);
    // A template post (post-template.ts): its `Picture` with the zone its layers leave.
    const template =
      slots.length === 0 && payload.slotImage?.consented === true
        ? await queueReusedTemplatePicture(deps, ctx, payload, read.outline)
        : undefined;
    const slotImages =
      template !== undefined
        ? template
        : await queueSlotImageJobs(deps, {
            jobId: ctx.jobId,
            payload,
            slides: [],
            slots,
            imageSlot: payload.imageSlot ?? "none",
            signal,
          });
    return {
      contentId,
      engine: "wecra",
      version: existing.version,
      versionId: read.versionId,
      contentHash: read.contentHash,
      renderedAssetIds: read.renderedAssetIds,
      reused: true,
      ...(slotImages ? { slotImages } : {}),
    };
  }

  const health = deps.health();
  if (
    (health.state === "unauthenticated" || health.state === "error") &&
    !hasGeminiApiKey(settings)
  )
    throw new Error(health.message);
  const runner: CanvasRunnerOptions = {
    api,
    signal,
    pollMs: deps.canvasPollMs ?? 1_500,
    timeoutMs: deps.canvasTimeoutMs ?? 10 * 60_000,
  };
  ctx.progress(0.02, "Tuval çalıştırıcısı aranıyor");
  const abilities = await requireCanvasRunner(runner);

  ctx.progress(0.05, "Marka profili okunuyor");
  const brand = await loadBrandContext({
    api,
    brandId,
    profileVersion: payload.brandProfileVersion,
    cacheDir: path.join(deps.stateDir, "cache", "assets"),
    fonts: deps.brandFonts,
    signal,
    contentId: payload.contentId,
  });
  const platforms = payload.targetPlatforms?.length
    ? payload.targetPlatforms
    : content.targetPlatforms.length
      ? content.targetPlatforms
      : ["instagram" as const];
  const title = payload.title ?? content.title;
  const briefText = payload.brief || content.brief;
  const skills = selectBrandSkills(await loadEnabledBrandSkills(api, brandId, signal), {
    budget: DESIGN_SKILLS_BUDGET,
    task: [title, briefText, payload.instructions ?? "", contentType, platforms.join(" ")].join(
      "\n",
    ),
  });
  brand.skillsBlock = designSkillsBlock(skills);
  const skillsUsed = brandSkillsUsed(skills);

  ctx.progress(0.1, "Görseller hazırlanıyor");
  const media = await helpers.resolveMedia(payload);
  const shown: { label: string; bytes: Uint8Array }[] = [];
  const pictures: WecraPicture[] = [...brandPictures(brand)];
  for (const f of media.files) {
    const assetId = assetIdOfMediaPath(f.path);
    if (!assetId) continue;
    pictures.push({
      assetId,
      kind: `@${f.alias}`,
      label: f.alias,
      width: f.width,
      height: f.height,
    });
    shown.push({ label: `@${f.alias} (assetId ${assetId})`, bytes: f.bytes });
  }
  const productIds = payload.productIds?.length
    ? payload.productIds
    : (payload.slotImage?.productIds ?? []);
  // A product post's picture is the AI scene (the product re-photographed in its setting by the
  // image line); its catalogue photos are never pictures of the design (2026-11-30, Harvest More:
  // the fix pass filled the "AI görsel" area with the catalogue photo).
  const productScene = isProductSceneRequest(payload, contentType, productIds);
  if (productScene && payload.slotImage?.consented !== true && payload.baseVersion === undefined) {
    throw new Error(PRODUCT_SCENE_NEEDS_IMAGE);
  }
  if (!productScene) {
    for (const p of await productPictures(deps, brandId, productIds, signal)) {
      pictures.push(p.picture);
      if (p.bytes)
        shown.push({ label: `${p.picture.label} (assetId ${p.picture.assetId})`, bytes: p.bytes });
    }
  }

  // A required device frame's app screenshots (device-request.ts): placed by place_device_frame.
  const deviceFrame = helpers.deviceFrame ?? null;
  for (const screen of deviceFrame?.screens ?? []) {
    pictures.push({
      assetId: screen.assetId,
      kind: `app screenshot ${screen.screen} (place_device_frame only)`,
      label: screen.alias,
      width: screen.width,
      height: screen.height,
    });
    shown.push({
      label: `app screenshot ${screen.screen} (assetId ${screen.assetId})`,
      bytes: screen.bytes,
    });
  }
  // The brand's own phone mockups of a series-driven frame (series-device.ts): one picture layer.
  for (const m of deviceFrame?.mockups ?? []) {
    pictures.push({
      assetId: m.assetId,
      kind: `the brand's phone mockup ${m.mockup} (the series' device frame; placed whole, scaleMode FIT)`,
      label: m.alias,
      width: m.width,
      height: m.height,
    });
    shown.push({
      label: `the brand's phone mockup ${m.mockup} (assetId ${m.assetId})`,
      bytes: m.bytes,
    });
  }

  const size = canvasFormatFor(contentType, `${briefText}\n${payload.instructions ?? ""}`);
  const brief: WecraBrief = {
    title,
    brief: briefText,
    contentType,
    platforms,
    size,
    slides: slideBounds(contentType, `${briefText}\n${payload.instructions ?? ""}`),
    imageSlot: payload.imageSlot ?? (media.files.length ? "user_upload" : "none"),
    imageBrief: payload.imageBrief ?? null,
    instructions: payload.instructions ?? null,
    date: payload.planItem?.date ?? null,
    pillar: payload.planItem?.pillar ?? null,
    language: brand.brand.defaultLanguage.split("-")[0] ?? "tr",
    pictures,
    deviceFrame,
    productScene,
  };

  // A story's full-frame AI photo starts now, beside the design (slot-images.ts).
  // A special-day story is built from one of the agency's four story templates (no design
  // loop, story-template.ts); its photo is asked with the template's text area.
  const storyJob = abilities.sessions
    ? storyTemplateJob(payload, {
        contentType,
        imageSlot: brief.imageSlot,
        productCount: productIds.length,
      })
    : null;
  await queueEarlyStoryImage(deps, {
    jobId: ctx.jobId,
    payload: storyJob?.payload ?? payload,
    imageSlot: brief.imageSlot,
    signal,
  });

  // The model: Claude (Gemini when Claude is out or a Gemini model was picked), with the web.
  const route = resolveStructuredRoute({
    requestedModel: helpers.requestedModel,
    requestedEffort: helpers.requestedEffort,
    defaultEffort: settings.effortDesign,
    defaultGeminiAlias: DESIGN_GEMINI_ALIAS,
    settings,
    claudeHealth: health,
    limitChoice: deps.aiPolicy?.limitChoice(),
  });
  const fallbackAlias = route.provider === "claude" ? route.fallbackAlias : route.alias;
  const hooks = {
    onPark: (info: Parameters<typeof limitParkMessage>[0]) =>
      ctx.progress(0.2, limitParkMessage(info)),
    onResume: () => ctx.progress(0.2, "Claude'a yeniden bağlanılıyor"),
  };
  let calls = 0;
  let fallback: StructuredFallback | undefined;
  let provider: string | null = null;
  let model: string | null = null;
  const system = wecraSystemPrompt(brand, brief);
  const ask = async (label: string, blocks: ClaudeContentBlock[], schema: object) => {
    calls += 1;
    const res = await callStructuredAi({
      label: `wecra-${label}-${contentId.slice(-8)}`,
      system,
      content: blocks,
      schema,
      route,
      gate: deps.gate,
      settings,
      timeoutMs: settings.claudeTimeoutMs,
      signal,
      hooks,
      webAccess: true,
      ...(deps.geminiFetch ? { geminiFetch: deps.geminiFetch } : {}),
      onGeminiUsage: geminiUsageSink(deps.aiUsage, { kind: "generate", jobId: ctx.jobId }),
      onFallback: (f) =>
        ctx.progress(
          0.22,
          f.reason === "claude_limit"
            ? `Claude sınırı doldu; ${geminiAliasLabel(fallbackAlias)} ile sürüyor`
            : `Claude kullanılamıyor; ${geminiAliasLabel(fallbackAlias)} ile sürüyor`,
        ),
    });
    fallback ??= res.fallback;
    provider = res.provider;
    model = res.model ?? null;
    return res.output;
  };

  // A new product post with its AI scene: built from the brand's post template, no design loop
  // (post-template.ts). An older Mac app without canvas sessions designs it the earlier way.
  const templatePost =
    productScene &&
    usesPostTemplate(payload, contentType, productIds) &&
    !(helpers.deviceFrame?.mode === "required" && helpers.deviceFrame.source === "owner");
  if (templatePost && !abilities.sessions)
    logger.warn(
      `[job ${ctx.jobId}] product post template needs canvas sessions (older Mac app); designing it the earlier way`,
    );
  if (templatePost && abilities.sessions) {
    const covers = (await productPictures(deps, brandId, productIds, signal)).filter(
      (p) => p.bytes,
    );
    const out = await designFromTemplate({
      ctx,
      deps,
      payload,
      content,
      brand,
      title,
      brief: briefText,
      productIds,
      platforms: platforms as Platform[],
      open: (input) => openWhenFree(ctx, runner, content, input),
      ask,
      productBlocks: await imageBlocks(
        covers.slice(0, 2).map((p) => ({ label: p.picture.label, bytes: p.bytes as Uint8Array })),
        settings.imageMaxEdge,
      ),
      check: helpers.check,
      unresolved: media.unresolved,
    });
    ctx.progress(1, "Tamamlandı");
    return {
      ...out,
      media: media.files.map((m) => `@${m.alias}`),
      unresolvedAliases: media.unresolved,
      brandSkills: skillsUsed,
      brandProfile: {
        mode: brand.mode,
        version: brand.profile?.version ?? null,
        ...(brand.fallbackReason ? { note: brand.fallbackReason } : {}),
      },
      calls,
      provider,
      model,
      ...(fallback
        ? {
            fallback: {
              reason: (fallback as StructuredFallback).reason,
              note: fallbackNote(fallback, fallbackAlias),
            },
          }
        : {}),
    };
  }

  if (storyJob) {
    const out = await designStoryFromTemplate({
      ctx,
      deps,
      payload: storyJob.payload,
      content,
      brand,
      template: storyJob.template,
      pictureAssetId: storyJob.pictureAssetId,
      title,
      brief: briefText,
      occasion: storyJob.payload.slotImage?.occasion?.name ?? title,
      platforms: platforms as Platform[],
      open: (input) => openWhenFree(ctx, runner, content, input),
      ask,
      check: helpers.check,
      unresolved: media.unresolved,
    });
    ctx.progress(1, "Tamamlandı");
    return {
      ...out,
      media: media.files.map((m) => `@${m.alias}`),
      unresolvedAliases: media.unresolved,
      brandSkills: skillsUsed,
      brandProfile: {
        mode: brand.mode,
        version: brand.profile?.version ?? null,
        ...(brand.fallbackReason ? { note: brand.fallbackReason } : {}),
      },
      calls,
      provider,
      model,
    };
  }

  const pictureBlocks = await imageBlocks(
    shown.slice(0, MAX_PICTURES_SHOWN),
    settings.imageMaxEdge,
  );

  // The design intelligence (generate/craft, through the seam): the brand's series as
  // references, a direction within it, the measured series rules, the judge (D2).
  ctx.progress(0.12, "Markanın serisi ve tasarım yönü hazırlanıyor");
  const craft = await prepareWecraCraft(ctx, deps, payload, {
    brief,
    brand,
    requestedModel: helpers.requestedModel,
    requestedEffort: helpers.requestedEffort,
  });
  const ctxDesign: DesignContext = {
    ctx,
    deps,
    payload,
    content,
    brand,
    brief,
    size,
    runner,
    pictureBlocks,
    ask,
    craft,
  };
  let design: CanvasDesign | null = null;
  if (abilities.sessions && route.provider === "claude") {
    try {
      design = await designWithLoop(ctxDesign, {
        model: route.model,
        effort: route.effort,
        hooks: {
          ...hooks,
          fallback: route.canFallbackToGemini && hasGeminiApiKey(settings),
        },
      });
      provider = "claude";
      model = design.model ?? route.model;
      calls += 1;
    } catch (error) {
      // At Claude's limit with nothing designed yet and the owner's choice "Gemini": the
      // one-shot plan goes on with Gemini (callStructuredAi takes the same choice).
      if (!(error instanceof ClaudeUsageLimitError) || error.details?.partial) throw error;
      logger.warn(`[job ${ctx.jobId}] wecra loop at Claude's limit; one-shot plan instead`);
    }
  }
  if (!design && deviceFrame?.mode === "required" && deviceFrame.source === "owner")
    // Only the design loop's canvas session has place_device_frame: a frame the owner asked for
    // is never skipped for the one-shot plan (the series' frame is the plan's to follow then).
    throw new Error(
      "İstenen cihaz çerçevesi için Wecra'nın tasarım döngüsü gerekir (Claude ve Mac'teki Studio'nun tuval oturumu); şu an kullanılamıyor. Post üretilmedi: biraz sonra yeniden deneyin ya da HTML / SVG / Kod motorunu seçin.",
    );
  design ??= await designOneShot(ctxDesign);
  const plan = design;
  const version = design.version;
  const problems = design.problems;
  const critiques = design.critique;
  const canvasJobIds = design.canvasJobIds;

  // 3. The caption, the checks, the consented AI picture.
  ctx.progress(0.9, "Açıklama yazılıyor");
  // I5: the caption's tone, fixed where it can be without a model; the rest is reported.
  const finished = finishCaption(brand, captionWithHashtags(plan.caption, plan.hashtags));
  const caption = finished.caption;
  if (finished.note) logger.info(`[job ${ctx.jobId}] ${finished.note}`);
  if (caption && caption !== content.caption) {
    await api.client.contents
      .update(contentId, { caption }, init)
      .then(() => forgetCaption(deps.stateDir, ctx.jobId))
      .catch((error: unknown) =>
        logger.warn(`could not store the caption: ${(error as Error).message}`),
      );
  }
  const final = await readVersion(deps, contentId, version, signal, false);
  const checks = await helpers.check({
    contentId,
    version,
    fix: false,
    brand,
    unresolvedAliases: media.unresolved,
  });
  const slots = aiPictureSlots(final.outline);
  if (brief.productScene && payload.slotImage?.consented === true && slots.length === 0) {
    // Cannot happen with the guards (the area is created full bleed, never filled or deleted).
    logger.warn(`[job ${ctx.jobId}] product post without an empty "${AI_PICTURE_LAYER}" area`);
  }
  const slotImages = await queueSlotImageJobs(deps, {
    jobId: ctx.jobId,
    payload,
    slides: [],
    slots,
    imageSlot: brief.imageSlot,
    signal,
  });

  ctx.progress(1, "Tamamlandı");
  return {
    contentId,
    engine: "wecra",
    version,
    generatedVersion: design.generatedVersion,
    versionId: final.versionId,
    contentHash: final.contentHash,
    renderedAssetIds: final.renderedAssetIds,
    checks: checks?.brief ?? null,
    slides: plan.slides,
    size,
    canvasJobIds,
    passes: design.passes,
    operations: design.operations,
    loop: design.loop,
    notApplied: problems.slice(0, 12),
    critique: critiques.slice(0, 12),
    rationale: plan.rationale,
    caption: caption || null,
    ...(finished.note ? { captionTone: finished.note } : {}),
    media: media.files.map((m) => `@${m.alias}`),
    ...(deviceFrame ? { deviceFrame: deviceFrameOutput(deviceFrame) } : {}),
    unresolvedAliases: media.unresolved,
    brandSkills: skillsUsed,
    brandProfile: {
      mode: brand.mode,
      version: brand.profile?.version ?? null,
      ...(brand.fallbackReason ? { note: brand.fallbackReason } : {}),
    },
    ...(slotImages ? { slotImages } : {}),
    calls: calls + (craft?.calls() ?? 0),
    ...(craft ? { design: craft.trace() } : {}),
    provider,
    model,
    ...(fallback
      ? { fallback: { reason: fallback.reason, note: fallbackNote(fallback, fallbackAlias) } }
      : {}),
  };
}

/** What either way of designing hands back (the version on the canvas, the caption …). */
interface CanvasDesign {
  slides: number;
  version: number;
  generatedVersion: number;
  canvasJobIds: string[];
  rationale: string;
  caption: string;
  hashtags: string[];
  /** What the canvas refused or did not apply (said to the owner in the output). */
  problems: string[];
  critique: string[];
  passes: number;
  operations: number;
  model?: string | undefined;
  loop: Record<string, unknown> | null;
}

interface DesignContext {
  ctx: JobContext;
  deps: ContentGenerateDeps;
  payload: ContentGenerateJobInput;
  content: Awaited<ReturnType<ContentGenerateDeps["api"]["client"]["contents"]["get"]>>;
  brand: BrandContext;
  brief: WecraBrief;
  size: { width: number; height: number };
  runner: CanvasRunnerOptions;
  pictureBlocks: ClaudeContentBlock[];
  ask: (label: string, blocks: ClaudeContentBlock[], schema: object) => Promise<unknown>;
  /** The craft module's plan (null: none). */
  craft: WecraCraftPlan | null;
}

/**
 * The craft plan of this design (craft-seam.ts `prepare`), or null: no craft module, or it
 * failed (the design goes on without it; the budget and an abort still stop the job).
 */
async function prepareWecraCraft(
  ctx: JobContext,
  deps: ContentGenerateDeps,
  payload: ContentGenerateJobInput,
  input: {
    brief: WecraBrief;
    brand: BrandContext;
    requestedModel: string | undefined;
    requestedEffort: string | undefined;
  },
): Promise<WecraCraftPlan | null> {
  const prepare = wecraCraft().prepare;
  if (!prepare) return null;
  try {
    return await prepare({
      api: deps.api,
      stateDir: deps.stateDir,
      brief: input.brief,
      brand: input.brand,
      jobId: ctx.jobId,
      brandId: payload.brandId,
      contentId: payload.contentId,
      requestedModel: input.requestedModel,
      requestedEffort: input.requestedEffort,
      switches: deps.designCraft,
      variants: payload.variants,
      variantIndex: payload.variantIndex,
      variantGroup: ctx.job.payload.variantGroup,
      planId: payload.planItem?.planId ?? null,
      onFallback: (note) => ctx.progress(0.12, note),
      signal: ctx.signal,
    });
  } catch (error) {
    ctx.signal.throwIfAborted();
    if (isBudgetExceeded(error)) throw error;
    deps.logger.warn(
      `[job ${ctx.jobId}] wecra craft plan failed (${(error as Error).message}); designing without it`,
    );
    return null;
  }
}

/**
 * The design loop (agent.ts): a canvas session, Claude on Wecra's tools, the document stored as
 * the post's `generated` version when the agent is done — or, should the run end early, when
 * every slide has something on it (a design that is there is still a design; the checks say the
 * rest). A session that makes no version is closed.
 */
async function designWithLoop(
  d: DesignContext,
  route: { model: string; effort: string; hooks: Parameters<typeof runWecraLoop>[0]["hooks"] },
): Promise<CanvasDesign> {
  const { ctx, deps, payload, content, brand, brief, size, runner } = d;
  ctx.progress(0.15, "Wecra tuvali açılıyor");
  const limits = wecraLoopLimits(deps.settings.parentEnv);
  const session = await openWhenFree(ctx, runner, content, {
    baseVersion: content.currentVersion?.version ?? null,
    slides: brief.slides.min,
    minSlides: brief.slides.min,
    maxSlides: brief.slides.max,
    width: size.width,
    height: size.height,
    platforms: brief.platforms as Platform[],
    generateJobId: ctx.jobId,
    // The model may think for minutes between two calls: the session waits as long as the loop
    // may run (and its last answer), never less.
    idleMs: Math.min((limits.maxMinutes + 5) * 60_000, CANVAS_SESSION_MAX_IDLE_MS),
  });
  try {
    const surface = await session.tools();
    ctx.progress(0.2, "Wecra'da tasarlanıyor");
    const outcome = await runWecraLoop({
      ctx,
      deps,
      session,
      surface,
      brand,
      brief,
      pictureBlocks: d.pictureBlocks,
      craft: d.craft,
      model: route.model,
      effort: route.effort,
      limits,
      hooks: route.hooks,
    });
    // The canvas was lost and could not be opened again: nothing to store (the job is retried).
    if (outcome.lost) throw outcome.error;
    if (!outcome.finished) {
      const review = await session.check();
      const empty = review.problems.some((p) => p.kind === "empty_slide");
      if (empty || outcome.toolCalls === 0) {
        if (outcome.error) throw outcome.error;
        throw new Error(
          "Tasarım modeli Wecra tuvalinde tasarımı bitirmedi (boş kare kaldı); post üretilmedi. Yeniden deneyin.",
        );
      }
      deps.logger.warn(
        `[job ${ctx.jobId}] wecra loop ended without finish_design (${outcome.stopped ? "budget" : ((outcome.error as Error | null)?.message ?? "no finish")}); saving the canvas as it is`,
      );
    }
    // A device frame the owner asked for (or asked to remove) is a hard gate: never stored without.
    if (brief.deviceFrame) {
      const issues = deviceFrameProblems(brief, await session.check());
      if (issues.length) {
        deps.logger.warn(`[job ${ctx.jobId}] wecra device frame: ${issues.join(" | ")}`);
        throw new Error(deviceFrameFailure(brief.deviceFrame));
      }
    }
    // The series family the post's place requires (P0 in finish_design): what still breaks it
    // after the fix passes is stored with the version's problems for the owner (never silently).
    const familyIssues = d.craft?.seriesCheck ? seriesProblems(d.craft, await session.check()) : [];
    if (familyIssues.length)
      deps.logger.warn(`[job ${ctx.jobId}] wecra series family: ${familyIssues.join(" | ")}`);
    ctx.progress(0.88, "Tasarım kaydediliyor");
    if (outcome.finished) await keepCaption(d, outcome.finished.caption, outcome.finished.hashtags);
    const note = `Wecra ile üretildi (${brand.label}).`;
    const committed = await session.commit({
      note,
      ...(payload.conversationId ? { conversationId: payload.conversationId } : {}),
    });
    return {
      slides: committed.slides,
      version: committed.version,
      generatedVersion: committed.version,
      canvasJobIds: [session.openJobId],
      rationale: outcome.finished?.rationale ?? "",
      caption: outcome.finished?.caption ?? "",
      hashtags: outcome.finished?.hashtags ?? [],
      problems: [
        ...outcome.refused,
        ...(outcome.finished
          ? []
          : ["Tasarım ajanı finish_design demeden durdu; tuval olduğu gibi kaydedildi."]),
        ...(familyIssues.length
          ? [
              "Kapak, serideki yerinin istediği tarz ailesine uymuyor (düzeltme turlarından sonra da); yeniden üretmek gerekebilir.",
            ]
          : []),
      ],
      critique: outcome.critique,
      passes: outcome.finishRefusals + (outcome.finished ? 1 : 0),
      operations: outcome.toolCalls,
      model: outcome.result?.model,
      loop: loopSummary(outcome, limits, session.direct),
    };
  } finally {
    await session.close();
  }
}

/**
 * A product post built from the brand's post template (post-template.ts): the plan, the layers,
 * the version, the caption, the checks and the consented picture with its zone.
 */
async function designFromTemplate(
  input: PostTemplateInput & {
    check: WecraHelpers["check"];
    unresolved: readonly string[];
  },
): Promise<Record<string, unknown>> {
  const { ctx, deps, payload, content, brand } = input;
  const signal = ctx.signal;
  const built = await buildTemplatePost(input);
  ctx.progress(0.9, "Açıklama yazılıyor");
  const caption = await storeTemplateCaption(deps, {
    jobId: ctx.jobId,
    content,
    brand,
    plan: built.plan,
    signal,
  });
  if (caption.note) deps.logger.info(`[job ${ctx.jobId}] ${caption.note}`);
  const final = await readVersion(deps, content.id, built.version, signal, false);
  const checks = await input.check({
    contentId: content.id,
    version: built.version,
    fix: false,
    brand,
    unresolvedAliases: input.unresolved,
  });
  const layout = await loadPostLayout(deps, payload.brandId, signal);
  const slotImages = await queueTemplatePicture(deps, {
    jobId: ctx.jobId,
    payload,
    layout,
    slot: {
      slide: 0,
      slotId: built.pictureId,
      ratio: { w: layout.width, h: layout.height },
      label: "Picture",
    },
    zone: built.zone,
    plan: built.plan,
    theme: built.plan.theme,
    signal,
  });
  return {
    contentId: content.id,
    engine: "wecra",
    version: built.version,
    generatedVersion: built.version,
    versionId: final.versionId,
    contentHash: final.contentHash,
    renderedAssetIds: final.renderedAssetIds,
    checks: checks?.brief ?? null,
    slides: 1,
    size: { width: layout.width, height: layout.height },
    canvasJobIds: [built.canvasJobId],
    passes: 0,
    loop: { mode: "template" },
    template: {
      layout: built.plan.layout,
      theme: built.plan.theme,
      texts: built.plan.texts,
      logos: built.plan.logos,
      ...(built.plan.topLogo ? { topLogo: built.plan.topLogo } : {}),
      zone: built.zone,
      ...(built.fitted.length ? { fitted: built.fitted } : {}),
    },
    notApplied: built.problems.slice(0, 12),
    critique: [],
    ...(built.warnings.length ? { warnings: built.warnings } : {}),
    rationale: [built.plan.rationale, ...built.warnings.map((w) => `Uyarı: ${w}`)]
      .filter(Boolean)
      .join(" "),
    caption: caption.caption || null,
    ...(caption.note ? { captionTone: caption.note } : {}),
    ...(slotImages ? { slotImages } : {}),
  };
}

/** A special-day story from its template: the layers, the caption, the checks, the photo. */
async function designStoryFromTemplate(
  input: StoryTemplateInput & {
    check: WecraHelpers["check"];
    unresolved: readonly string[];
  },
): Promise<Record<string, unknown>> {
  const { ctx, deps, payload, content, brand, template } = input;
  const signal = ctx.signal;
  const built = await buildTemplateStory(input);
  const finished = finishCaption(
    brand,
    captionWithHashtags(built.copy.caption, built.copy.hashtags),
  );
  if (finished.caption && finished.caption !== content.caption) {
    await deps.api.client.contents
      .update(content.id, { caption: finished.caption }, { signal })
      .then(() => forgetCaption(deps.stateDir, ctx.jobId))
      .catch((error: unknown) =>
        deps.logger.warn(`could not store the caption: ${(error as Error).message}`),
      );
  }
  const final = await readVersion(deps, content.id, built.version, signal, false);
  const checks = await input.check({
    contentId: content.id,
    version: built.version,
    fix: false,
    brand,
    unresolvedAliases: input.unresolved,
  });
  const slotImages = input.pictureAssetId
    ? undefined
    : await queueSlotImageJobs(deps, {
        jobId: ctx.jobId,
        payload,
        slides: [],
        slots: aiPictureSlots(final.outline),
        imageSlot: "ai_generate",
        signal,
      });
  return {
    contentId: content.id,
    engine: "wecra",
    version: built.version,
    generatedVersion: built.version,
    versionId: final.versionId,
    contentHash: final.contentHash,
    renderedAssetIds: final.renderedAssetIds,
    checks: checks?.brief ?? null,
    slides: 1,
    size: { width: STORY_WIDTH, height: STORY_HEIGHT },
    canvasJobIds: [built.canvasJobId],
    passes: 0,
    loop: { mode: "template" },
    template: {
      story: template.id,
      label: template.label,
      texts: { headline: built.copy.headline, message: built.copy.message },
    },
    notApplied: built.problems.slice(0, 12),
    critique: [],
    rationale: `Story şablonu: ${template.label}.`,
    caption: finished.caption || null,
    ...(slotImages ? { slotImages } : {}),
  };
}

/**
 * A retried template post's picture (its version is stored already): queued for its `Picture`
 * with the zone its layers leave and the plan's scene. Undefined: not a template post.
 */
async function queueReusedTemplatePicture(
  deps: ContentGenerateDeps,
  ctx: JobContext,
  payload: ContentGenerateJobInput,
  outline: readonly CanvasOutlineSlide[],
): Promise<Awaited<ReturnType<typeof queueTemplatePicture>> | undefined> {
  const layout = await loadPostLayout(deps, payload.brandId, ctx.signal);
  const found = templatePictureOf(layout, outline);
  if (!found) return undefined;
  return queueTemplatePicture(deps, {
    jobId: ctx.jobId,
    payload,
    layout,
    slot: found.slot,
    zone: found.zone,
    plan: await readPlanLedger(deps.stateDir, ctx.jobId),
    theme: found.theme,
    signal: ctx.signal,
  });
}

/** V-13: the design's finished caption, kept until it is on the post (caption-ledger.ts). */
async function keepCaption(d: DesignContext, caption: string, hashtags: string[]): Promise<void> {
  const finished = finishCaption(d.brand, captionWithHashtags(caption, hashtags)).caption;
  if (finished && finished !== d.content.caption)
    await rememberCaption(d.deps.stateDir, d.ctx.jobId, finished);
}

/** The one-shot design prompt with the craft plan's direction and series rules. */
function withCraft(prompt: string, craft: WecraCraftPlan | null): string {
  if (!craft) return prompt;
  return [
    prompt,
    craft.briefBlock.trim(),
    craft.references.length
      ? "After the pictures come the brand's earlier posts (its series, newest first, labelled reference-N): this post continues that series; never repeat their copy."
      : "",
  ]
    .filter(Boolean)
    .join("\n\n");
}

/** How long a design waits for a place on the Mac app's canvas (it holds a few at once). */
const CANVAS_BUSY_WAIT_MS = 15 * 60_000;
const CANVAS_BUSY_POLL_MS = 20_000;

/**
 * Opens the session; while the Mac app's canvas holds as many designs as it may, waits for one to
 * end (no attempt spent, no Claude call made yet). The Mac app keeps the one open job waiting for
 * a place itself (its progress is said here), so the wait makes no failed jobs; the retry below
 * is the fallback for an app that refuses at once (older), and ends when the budget is spent.
 */
async function openWhenFree(
  ctx: JobContext,
  runner: Parameters<typeof CanvasSession.open>[0],
  content: Parameters<typeof CanvasSession.open>[1],
  input: Parameters<typeof CanvasSession.open>[2],
): Promise<CanvasSession> {
  const until = Date.now() + CANVAS_BUSY_WAIT_MS;
  const waiting = { ...input, onProgress: (message: string) => ctx.progress(0.15, message) };
  for (;;) {
    try {
      return await CanvasSession.open(runner, content, waiting);
    } catch (error) {
      if (!isCanvasBusy(error) || Date.now() + CANVAS_BUSY_POLL_MS > until) throw error;
      ctx.progress(0.15, "Mac'teki tuvalde başka tasarımlar sürüyor; sıra bekleniyor");
      // A poll well apart (tests shorten the runner's poll, and with it this one).
      await abortableSleep(
        Math.min(CANVAS_BUSY_POLL_MS, (runner.pollMs ?? 1_500) * 10),
        ctx.signal,
      );
    }
  }
}

function loopSummary(
  o: WecraLoopOutcome,
  limits: ReturnType<typeof wecraLoopLimits>,
  direct: boolean,
): Record<string, unknown> {
  return {
    mode: "agent",
    finished: Boolean(o.finished),
    toolCalls: o.toolCalls,
    screenshots: o.screenshots,
    finishRefusals: o.finishRefusals,
    stopped: o.stopped,
    ...(o.reopened ? { reopened: o.reopened } : {}),
    tools: o.tools.slice(0, 80),
    ...(o.judge ? { judge: o.judge } : {}),
    limits,
    transport: direct ? "direct" : "hub",
  };
}

/** The one-shot plan (see the top): Wecra's operations at once, then critique → fix passes. */
async function designOneShot(d: DesignContext): Promise<CanvasDesign> {
  const { ctx, deps, payload, content, brand, brief, size, runner, pictureBlocks, ask } = d;
  const { settings, logger } = deps;
  const contentId = content.id;
  const signal = ctx.signal;
  // 1. The design on blank frames.
  ctx.progress(0.15, "Wecra'da tasarlanıyor");
  let plan: DesignPlan = readDesign(
    await ask(
      "design",
      [
        { type: "text", text: withCraft(wecraDesignPrompt(brief), d.craft) },
        ...pictureBlocks,
        ...(d.craft?.references ?? []),
      ],
      designSchema,
    ),
    brief.slides,
  );
  if (plan.operations.length === 0) {
    // Once more, told why (a design that names no valid operation draws nothing).
    plan = readDesign(
      await ask(
        "design-retry",
        [
          {
            type: "text",
            text: `${withCraft(wecraDesignPrompt(brief), d.craft)}\n\nYour previous answer had no usable operation (${plan.problems.slice(0, 5).join(" ") || "empty"}). Return the design again with valid operations.`,
          },
          ...pictureBlocks,
          // The brand's series references, as in the first call (U-10).
          ...(d.craft?.references ?? []),
        ],
        designSchema,
      ),
      brief.slides,
    );
    if (plan.operations.length === 0)
      throw new Error(
        "Tasarım modeli uygulanabilir bir Wecra işlemi döndürmedi; post üretilmedi. Yeniden deneyin.",
      );
  }

  ctx.progress(0.35, "Tuvalde kuruluyor");
  await keepCaption(d, plan.caption, plan.hashtags);
  // Pictures by their real asset ids only (picture-ids.ts): a logo name or path is a 404.
  const pictureIds = pictureIdIndex(brief.pictures, brand);
  const firstOps = resolvePictureIds(
    brief.productScene || (brief.contentType === "story" && brief.imageSlot === "ai_generate")
      ? withSceneArea(plan.operations, size)
      : plan.operations,
    pictureIds,
  );
  if (firstOps.problems.length)
    logger.warn(`[job ${ctx.jobId}] wecra pictures: ${firstOps.problems.join(" | ")}`);
  const created = await canvasCreate(runner, content, {
    baseVersion: content.currentVersion?.version ?? null,
    slides: plan.slides,
    width: size.width,
    height: size.height,
    operations: firstOps.operations,
    origin: "generated",
    note: `Wecra ile üretildi (${brand.label}).`.slice(0, 500),
    generateJobId: ctx.jobId,
    ...(payload.conversationId ? { conversationId: payload.conversationId } : {}),
  });
  const canvasJobIds = [created.jobId];
  let version = created.output.version;
  let problems = [
    ...plan.problems,
    ...firstOps.problems,
    ...created.output.results.filter((r) => !r.ok).map((r) => `${r.tool}: ${r.summary}`),
  ];

  // 2. Critique → fix, bounded.
  const passes = Math.min(MAX_PASSES, 1 + settings.designFixPasses);
  const critiques: string[] = [];
  let passesRun = 0;
  for (let pass = 1; pass <= passes; pass++) {
    ctx.progress(0.4 + (pass / passes) * 0.4, `Tasarım değerlendiriliyor (${pass}/${passes})`);
    const seen = await readVersion(deps, contentId, version, signal);
    // The caption's tone breaks ride along with the critique (as in the other engines' passes).
    const voice = captionVoiceIssues(brand, captionWithHashtags(plan.caption, plan.hashtags));
    const critique = readCritique(
      await ask(
        `critique-${pass}`,
        [
          ...seen.images,
          {
            type: "text",
            text: wecraCritiquePrompt({
              brief,
              outline: seen.outline,
              pass,
              passes,
              problems,
              ...(voice.length ? { caption: { text: plan.caption, issues: voice } } : {}),
            }),
          },
        ],
        critiqueSchema,
      ),
    );
    passesRun = pass;
    critiques.push(...critique.issues);
    if (voice.length && critique.caption) {
      plan = { ...plan, caption: critique.caption.caption, hashtags: critique.caption.hashtags };
      await keepCaption(d, plan.caption, plan.hashtags);
    }
    if (critique.ok) break;
    const fixOps = resolvePictureIds(
      critique.operations as CanvasOperation[],
      pictureIds,
      new Set(aiPictureLayerIds(seen.outline)),
    );
    if (fixOps.problems.length)
      logger.warn(`[job ${ctx.jobId}] wecra fix pictures: ${fixOps.problems.join(" | ")}`);
    if (fixOps.operations.length === 0) {
      problems = [...critique.problems, ...fixOps.problems];
      continue;
    }
    try {
      const fixed = await canvasApply(runner, content, {
        version,
        operations: fixOps.operations,
        note: `AI düzeltmesi (${pass}/${passes}): ${critique.issues.slice(0, 3).join("; ")}`.slice(
          0,
          500,
        ),
        ...(payload.conversationId ? { conversationId: payload.conversationId } : {}),
      });
      canvasJobIds.push(fixed.jobId);
      version = fixed.output.version;
      problems = [
        ...critique.problems,
        ...fixOps.problems,
        ...fixed.output.results.filter((r) => !r.ok).map((r) => `${r.tool}: ${r.summary}`),
      ];
    } catch (error) {
      // A fix that could not be made leaves the design as it was (it is still a design).
      if (!(error instanceof CanvasRunnerJobError)) throw error;
      logger.warn(`[job ${ctx.jobId}] wecra fix pass ${pass} not applied: ${error.message}`);
      problems = [...critique.problems, error.message.slice(0, 600)];
      canvasJobIds.push(error.jobId);
    }
  }

  return {
    slides: plan.slides,
    version,
    generatedVersion: created.output.version,
    canvasJobIds,
    rationale: plan.rationale,
    caption: plan.caption,
    hashtags: plan.hashtags,
    problems,
    critique: critiques,
    passes: passesRun,
    operations: plan.operations.length,
    loop: { mode: "one-shot", passes: passesRun },
  };
}

/** The brand's logos and pictures with their asset ids (Wecra places them by id). */
export function brandPictures(brand: BrandContext): WecraPicture[] {
  const files = brand.fileAssets ?? (brand.profile ? fileAssetMap(brand.profile.tokens) : {});
  const idOf = (p: string) => files[p.replace(/^\/brand\//, "")];
  const out: WecraPicture[] = [];
  for (const l of brand.logos) {
    const assetId = idOf(l.path);
    if (!assetId) continue;
    out.push({
      assetId,
      kind: "logo",
      label: l.name,
      ...(/\.svg$/i.test(l.path) ? { svg: true } : {}),
      width: l.width,
      height: l.height,
      ...(l.on ? { note: `${l.on} zeminler için` } : {}),
    });
  }
  for (const a of brand.images) {
    const assetId = idOf(a.path);
    if (!assetId) continue;
    out.push({
      assetId,
      kind: "marka görseli",
      label: a.name,
      ...(/\.svg$/i.test(a.path) ? { svg: true } : {}),
      ...(a.note ? { note: a.note } : {}),
    });
  }
  return out;
}

/** The named products' photos (the first few each; the cover is shown to the model). */
export async function productPictures(
  deps: ContentGenerateDeps,
  brandId: string,
  productIds: readonly string[],
  signal: AbortSignal,
): Promise<{ picture: WecraPicture; bytes: Uint8Array | null }[]> {
  const out: { picture: WecraPicture; bytes: Uint8Array | null }[] = [];
  for (const id of productIds.slice(0, 4)) {
    let product: Awaited<ReturnType<ContentGenerateDeps["api"]["client"]["brandProducts"]["get"]>>;
    try {
      product = await deps.api.client.brandProducts.get(brandId, id, { signal });
    } catch (error) {
      signal.throwIfAborted();
      if (error instanceof ApiError && error.status === 404) continue;
      throw error;
    }
    for (const [i, assetId] of product.imageAssetIds.slice(0, MAX_PRODUCT_PHOTOS).entries()) {
      let bytes: Uint8Array | null = null;
      if (i === 0) {
        bytes = await deps.api
          .downloadAsset(assetId, { maxBytes: deps.settings.imageMaxBytes, signal })
          .then((r) => r.bytes)
          .catch(() => null);
      }
      out.push({
        picture: {
          assetId,
          kind: `ürün: ${product.name}`,
          label: `${product.name}${i === 0 ? " (kapak)" : ` (${i + 1}. fotoğraf)`}`,
        },
        bytes,
      });
    }
  }
  return out;
}

async function imageBlocks(
  pictures: readonly { label: string; bytes: Uint8Array }[],
  maxEdge: number,
): Promise<ClaudeContentBlock[]> {
  const blocks: ClaudeContentBlock[] = [];
  for (const p of pictures) {
    const img = await prepareModelImage(p.bytes, { maxEdge, quality: 85 });
    if (!img) continue;
    blocks.push({ type: "text", text: `${p.label}:` });
    blocks.push({ type: "image", mediaType: img.mediaType, data: img.data });
  }
  return blocks;
}

/** A canvas version as the model sees it: its renders and its outline (from the slide facts). */
async function readVersion(
  deps: ContentGenerateDeps,
  contentId: string,
  number: number,
  signal: AbortSignal,
  withImages = true,
): Promise<{
  outline: CanvasOutlineSlide[];
  images: ClaudeContentBlock[];
  versionId: string;
  contentHash: string;
  renderedAssetIds: (string | null)[];
}> {
  const v = await deps.api.client.contents.versions.get(contentId, number, { signal });
  const outline: CanvasOutlineSlide[] = [];
  const images: ClaudeContentBlock[] = [];
  for (const [i, s] of v.slides.entries()) {
    const c = readCanvas(s.html);
    if (c.kind === "facts") outline.push(canvasOutline(c.facts, i + 1));
    if (!withImages || !s.renderedAssetId) continue;
    try {
      const { bytes } = await deps.api.downloadAsset(s.renderedAssetId, {
        maxBytes: deps.settings.imageMaxBytes,
        signal,
      });
      const img = await prepareModelImage(bytes, {
        maxEdge: deps.settings.imageMaxEdge,
        quality: 85,
      });
      if (!img) continue;
      images.push({ type: "text", text: `Slide ${i + 1} (v${v.version} render):` });
      images.push({ type: "image", mediaType: img.mediaType, data: img.data });
    } catch (error) {
      signal.throwIfAborted();
      deps.logger.warn(`could not load the render of v${v.version}: ${(error as Error).message}`);
    }
  }
  return {
    outline,
    images,
    versionId: v.id,
    contentHash: v.contentHash,
    renderedAssetIds: v.slides.map((s) => s.renderedAssetId),
  };
}

/** The design's "AI görsel" areas still without a picture (the slot-image line fills them). */
/** Whether a generation is a product post with the AI scene picture (see `productScene`). */
export function isProductSceneRequest(
  payload: { imageSlot?: string | undefined },
  contentType: string,
  productIds: readonly string[],
): boolean {
  return (
    payload.imageSlot === "ai_generate" &&
    productIds.length > 0 &&
    contentType !== "carousel" &&
    contentType !== "reel"
  );
}

export const PRODUCT_SCENE_NEEDS_IMAGE =
  "Ürün postu yalnızca yapay zekâ sahne görseliyle (ürün sahnede yeniden fotoğraflanır) yapılır; bu üretim için görsel izni verilmedi, post üretilmedi. Görsel iznini verip yeniden deneyin.";

/**
 * A product post's first operations with its scene area made sure of: the "AI görsel" rectangle
 * full bleed (x 0, y 0, the frame's size), created first (the bottom layer) when the model left
 * it out. The AI scene picture fills it after approval.
 */
export function withSceneArea<T extends { tool: string; args: Record<string, unknown> }>(
  operations: readonly T[],
  size: { width: number; height: number },
): T[] {
  const name = AI_PICTURE_LAYER.toLocaleLowerCase("tr");
  let found = false;
  const full = (node: Record<string, unknown>) => ({
    ...node,
    type: "RECTANGLE",
    x: 0,
    y: 0,
    width: size.width,
    height: size.height,
  });
  const visit = (value: unknown): unknown => {
    if (Array.isArray(value)) return value.map(visit);
    if (typeof value !== "object" || value === null) return value;
    const node = value as Record<string, unknown>;
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(node)) out[k] = visit(v);
    if (typeof node.name === "string" && node.name.trim().toLocaleLowerCase("tr") === name) {
      found = true;
      return full(out);
    }
    return out;
  };
  const next = operations.map((op) =>
    op.tool === "create_nodes" ? { ...op, args: visit(op.args) as Record<string, unknown> } : op,
  );
  if (found) return next;
  const area = {
    tool: "create_nodes",
    args: {
      parentId: "frame:1",
      nodes: [full({ name: AI_PICTURE_LAYER, fills: "#E6E6E1" })],
    },
  } as unknown as T;
  // After a frame fill (update_nodes on frame:1), before every created layer.
  const at = next.findIndex((op) => op.tool !== "update_nodes");
  return at < 0 ? [...next, area] : [...next.slice(0, at), area, ...next.slice(at)];
}

/** The canvas ids of every "AI görsel" layer (filled or not). */
export function aiPictureLayerIds(outline: readonly CanvasOutlineSlide[]): string[] {
  const name = AI_PICTURE_LAYER.toLocaleLowerCase("tr");
  return outline.flatMap((s) =>
    s.layers.filter((l) => l.name.trim().toLocaleLowerCase("tr") === name).map((l) => l.id),
  );
}

export function aiPictureSlots(outline: readonly CanvasOutlineSlide[]): EmptyImageSlot[] {
  const out: EmptyImageSlot[] = [];
  for (const s of outline) {
    for (const l of s.layers) {
      if (l.name.trim().toLocaleLowerCase("tr") !== AI_PICTURE_LAYER.toLocaleLowerCase("tr"))
        continue;
      if (l.fills?.some((f) => f.startsWith("image"))) continue;
      const [, , w, h] = l.box;
      out.push({
        slide: s.slide - 1,
        slotId: l.id,
        ratio: w > 0 && h > 0 ? { w: Math.round(w), h: Math.round(h) } : null,
        label: AI_PICTURE_LAYER,
      });
    }
  }
  return out;
}

/** `/media/<assetId>.<ext>` → the asset id. */
function assetIdOfMediaPath(mediaPath: string): string | undefined {
  const name = mediaPath.split("/").pop() ?? "";
  return decodeURIComponent(name.replace(/\.[a-z0-9]+$/i, "")) || undefined;
}

/** A failure as the owner reads it (Turkish, what to do); transient ones are retried (U12). */
function describeWecraError(error: unknown, ctx: JobContext, deps: ContentGenerateDeps): unknown {
  if (ctx.signal.aborted) return ctx.signal.reason ?? error;
  deps.logger.warn(`[job ${ctx.jobId}] wecra engine failed: ${(error as Error).message}`);
  if (isBudgetExceeded(error)) return error;
  if (isClaudeError(error)) {
    const message = describeClaudeError(error);
    return error.code === "transient" || error.code === "timeout"
      ? new RetryableError(message)
      : new Error(message);
  }
  if (isGeminiError(error)) {
    const message = describeGeminiError(error);
    return error.code === "transient" || error.code === "timeout"
      ? new RetryableError(message)
      : new Error(message);
  }
  if (error instanceof ApiError) {
    if (error.status === undefined || error.status >= 500)
      return new RetryableError(
        "Studio sunucusuna ulaşılamadı ya da sunucu hata verdi; üretim yeniden denenecek.",
      );
    if (error.status === 404)
      return new Error("Post ya da markası bulunamadı (silinmiş olabilir); üretim yapılmadı.");
    return new Error(
      "Studio sunucusu üretim sonucunu kabul etmedi. Postu yeniden üretmeyi deneyin.",
    );
  }
  // The Mac app's canvas lost the design (its page restarted) or holds as many designs as it may:
  // a later attempt starts over (the attempt counts).
  if (isCanvasSessionLost(error))
    return new RetryableError(
      `Mac'teki tuval oturumu kayboldu (${(error as Error).message}); üretim yeniden denenecek.`.slice(
        0,
        1_000,
      ),
    );
  if (isCanvasBusy(error))
    return new RetryableError(
      `${(error as Error).message.slice(0, 600)} Üretim yeniden denenecek.`,
    );
  // The canvas job did not end in time (the Mac's canvas was busy with a long job, or asleep): no
  // design was lost, a later attempt sets it up again.
  if (error instanceof CanvasRunnerJobError && isCanvasTimeout(error))
    return new RetryableError(
      `Wecra tuvali zamanında kurulamadı (${error.message}); üretim yeniden denenecek.`.slice(
        0,
        1_000,
      ),
    );
  if (error instanceof CanvasRunnerJobError)
    return new Error(`Wecra tuvali kurulamadı: ${error.message}`.slice(0, 1_000));
  const message = error instanceof Error ? error.message : String(error);
  return new Error(
    /[çğıİöşüÇĞÖŞÜ]/.test(message)
      ? message.slice(0, 1_000)
      : "Post Wecra ile üretilemedi. Yeniden deneyin; sürerse günlüklere bakın.",
  );
}
