/**
 * The Reels composition engine (A5):
 *
 *   storyboard (high effort) → checked against the brief, revised once
 *   → reel data (hook, scenes, cta, narration: what the editors show)
 *   → voice-over (narration; scenes anchored to the words) → music bed + beat grid
 *   → composition (the model writes HTML + CSS + a GSAP timeline) → sanitised
 *   → locked Chromium: build, measured checks, contact sheets → fresh-context vision review
 *   → fix passes only while P0 notes remain (at most 2) → the best candidate
 *   → stored in the spec (`composition`), rendered frame by frame by `renderComposition`.
 *
 * Anything that fails after the storyboard leaves the composition null: the recipe template
 * renders the same reel data (the legacy path), with a note saying why.
 */
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import {
  ApiError,
  MUSIC_LIBRARY_EMPTY_NOTE,
  type ReelComposition,
  type ReelMusic,
  type ReelRecipe,
  type ReelSpec,
} from "@studio/contract";
import type { AssetResolver } from "@studio/design-kit/render";
import type { AgentDeps } from "../../agent.ts";
import type { ClaudeContentBlock } from "../../claude/runner.ts";
import type { BrandContext } from "../../generate/brand.ts";
import { prepareModelImage } from "../../media.ts";
import { type BeatAnalysis, reelBeats } from "../beats.ts";
import type { FfmpegRunner } from "../ffmpeg.ts";
import {
  analyzeTrack,
  type CloudMusic,
  cachedTrackFile,
  chooseTrack,
  libraryCandidate,
  listBrandMusic,
  listCloudMusic,
  listMusicLibrary,
  type MusicTrack,
  mergeCandidates,
  sha256File,
} from "../music.ts";
import { elevenLabsKey, generateLibraryTrack, type MusicSeams } from "../music-library.ts";
import { CTA_MS, normalizeSpec } from "../recipes.ts";
import { callReelAi } from "./ai.ts";
import {
  authorPrompt,
  authorSystem,
  COMPOSITION_JSON_SCHEMA,
  fixPrompt,
  ModelCompositionSchema,
} from "./author.ts";
import {
  countByPriority,
  formatNote,
  probeTimes,
  type ReelNote,
  runAutomatedChecks,
  sortNotes,
} from "./checks.ts";
import { gsapSource } from "./gsap-source.ts";
import { type BrandVars, brandVars, buildCompositionPage, type CaptionStyle } from "./page.ts";
import {
  REVIEW_JSON_SCHEMA,
  REVIEW_SYSTEM,
  ReviewSchema,
  renderSheet,
  reviewIntro,
  reviewNotes,
  reviewSheetPlans,
} from "./review.ts";
import {
  type CompositionFinding,
  type ModelComposition,
  type SanitizedComposition,
  sanitizeComposition,
} from "./sanitize.ts";
import type { BuildResult, CompositionSession, CompositionSessionFactory } from "./session.ts";
import {
  checkStoryboard,
  STORYBOARD_JSON_SCHEMA,
  type Storyboard,
  StoryboardSchema,
  storyboardBrief,
  storyboardPrompt,
  storyboardRevisePrompt,
  storyboardSystem,
  storyboardToSpec,
} from "./storyboard.ts";
import {
  anchorScenesToVoice,
  type ReelTiming,
  reelTiming,
  snapDurationsToBeats,
} from "./timing.ts";

export interface ComposeContext {
  deps: AgentDeps;
  brand: BrandContext;
  ffmpeg: FfmpegRunner;
  workDir: string;
  signal: AbortSignal;
  progress: (value: number, message: string) => void;
  warnings: string[];
  sessions: CompositionSessionFactory;
  resolver: AssetResolver;
  /** The job whose AI spend the model calls are recorded on. */
  jobId?: string | undefined;
  /** Test seams of music generation (ElevenLabs fake server). */
  musicSeams?: MusicSeams | undefined;
}

export interface PreparedVoice {
  path: string;
  provider: string | null;
  newVoice: boolean;
}

export interface PreparedMusic {
  path: string;
  startSec: number;
  meta: ReelMusic;
  analysis: BeatAnalysis | null;
}

/** Maximum fix passes after the first composition (only while P0 notes remain). */
export const MAX_FIX_PASSES = 2;

export class StoryboardError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "StoryboardError";
  }
}

/** `STUDIO_REEL_ENGINE=legacy` turns the composition engine off (the recipe templates only). */
export function composeEngineEnabled(deps: AgentDeps): boolean {
  return (deps.settings.parentEnv.STUDIO_REEL_ENGINE ?? "").trim().toLowerCase() !== "legacy";
}

/** Recipes the composition engine draws (footage keeps the overlay template). */
export function composeSupports(recipe: ReelRecipe): boolean {
  return recipe === "motion_graphics" || recipe === "narration";
}

/** Whether a stored composition still fits the spec (an edit may have changed the scenes). */
export function compositionFits(spec: ReelSpec): boolean {
  const c = spec.composition;
  return Boolean(c && composeSupports(spec.recipe) && c.sceneCount === spec.scenes.length);
}

// --- assets ---------------------------------------------------------------------------------

export function compositionAssets(
  brand: BrandContext,
  heroAssetId: string | null,
): { path: string; note: string }[] {
  const out: { path: string; note: string }[] = [];
  if (heroAssetId) {
    out.push({
      path: `/media/${encodeURIComponent(heroAssetId)}.jpg`,
      note: "the product / subject photo the owner chose (use it as the hero)",
    });
  }
  for (const img of brand.images.slice(0, 12))
    out.push({ path: img.path, note: img.note || img.name });
  for (const logo of brand.logos.slice(0, 4)) {
    out.push({
      path: logo.path,
      note: `logo "${logo.name}"${logo.on ? ` for ${logo.on} grounds` : ""}${logo.aspect ? `, aspect ${logo.aspect.toFixed(2)}` : ""}`,
    });
  }
  return out;
}

// --- music ----------------------------------------------------------------------------------

/** The file of a track: the Mac folder's path, or the media file (cached by SHA-256). */
async function trackFile(
  ctx: ComposeContext,
  track: MusicTrack,
): Promise<{ path: string; sha256: string | null }> {
  if (track.path) return { path: track.path, sha256: track.sha256 };
  const got = await cachedTrackFile({
    api: ctx.deps.api,
    stateDir: ctx.deps.stateDir,
    track,
    signal: ctx.signal,
  });
  return { path: got.path, sha256: got.sha256 };
}

async function analysisFor(ctx: ComposeContext, file: string, sha: string, needSec: number) {
  return analyzeTrack({
    ffmpeg: ctx.ffmpeg,
    file,
    sha256: sha,
    cacheDir: path.join(ctx.deps.stateDir, "cache", "music"),
    needSec,
    signal: ctx.signal,
  }).catch((error: unknown) => {
    ctx.deps.logger.warn(`music analysis failed: ${(error as Error).message}`);
    return null;
  });
}

/** Download (cached) and measure one track: the music bed a reel enters at its strongest bar. */
export async function prepareTrack(
  ctx: ComposeContext,
  track: MusicTrack,
  needSec: number,
): Promise<PreparedMusic> {
  const got = await trackFile(ctx, track);
  const sha = got.sha256 ?? track.sha256 ?? (await sha256File(got.path));
  const analysis = await analysisFor(ctx, got.path, sha, needSec);
  const startSec = analysis?.entrySec ?? 0;
  return {
    path: got.path,
    startSec,
    analysis,
    meta: {
      source: track.source,
      name: track.name.slice(0, 200),
      assetId: track.assetId ?? null,
      ...(track.trackId ? { trackId: track.trackId } : {}),
      sha256: sha,
      startMs: Math.round(startSec * 1000),
      bpm: analysis?.bpm ?? track.bpm ?? null,
    },
  };
}

export interface MusicPick {
  music: PreparedMusic | null;
  /** No track at all (cloud library, Mac folder, named uploads) and none was generated. */
  libraryEmpty: boolean;
  /** The cloud library as read (null: the API did not answer). */
  cloud: CloudMusic | null;
  /** A track was made with ElevenLabs Music for this reel. */
  generated: boolean;
}

/** Seconds of music to generate for a reel: its length plus a little, 10–180 s. */
export function generatedMusicSeconds(needSec: number): number {
  return Math.min(180, Math.max(10, Math.ceil(needSec) + 4));
}

/**
 * Pick and measure a music bed for a new reel: the owner's own track (`assetId`), else the best
 * of the cloud library, the Mac folder and named uploads; with nothing at all and music
 * generation on (and an ElevenLabs key), a new track for the brand's library.
 */
export async function pickMusicDetailed(
  ctx: ComposeContext,
  input: {
    mood: string;
    tempo: "slow" | "medium" | "fast";
    seed: string;
    needSec: number;
    /** The owner's own track (`audioAssetId`). */
    assetId?: string | null;
  },
): Promise<MusicPick> {
  let tracks: MusicTrack[];
  let cloud: CloudMusic | null = null;
  if (input.assetId) {
    tracks = [
      {
        source: "asset",
        name: "seçilen ses",
        assetId: input.assetId,
        sha256: null,
        tags: [],
        tempo: null,
        bpm: null,
        durationMs: null,
      },
    ];
  } else {
    cloud = await listCloudMusic(ctx.deps.api, ctx.brand.brand.id, ctx.signal);
    tracks = mergeCandidates(
      cloud?.tracks ?? [],
      await listMusicLibrary(ctx.deps.stateDir),
      await listBrandMusic(ctx.deps.api, ctx.brand.brand.id, ctx.signal),
    );
  }
  const track = chooseTrack(tracks, input);
  if (track) {
    return {
      music: await prepareTrack(ctx, track, input.needSec),
      libraryEmpty: false,
      cloud,
      generated: false,
    };
  }
  if (input.assetId || !cloud?.generationEnabled || !elevenLabsKey(ctx.deps)) {
    return { music: null, libraryEmpty: !input.assetId, cloud, generated: false };
  }
  // Nothing in the library, generation is on: one track for the brand's library (paid).
  ctx.progress(0.31, "Müzik üretiliyor (ElevenLabs)");
  try {
    const made = await generateLibraryTrack(
      { ...ctx.deps, reelSeams: ctx.musicSeams },
      {
        jobId: ctx.jobId ?? `reel-${input.seed}`,
        trackBrandId: ctx.brand.brand.id,
        assetBrandId: ctx.brand.brand.id,
        mood: input.mood.trim() || "modern, enerjik",
        tempo: input.tempo,
        durationSec: generatedMusicSeconds(input.needSec),
        signal: ctx.signal,
        ffmpeg: ctx.ffmpeg,
      },
      ctx.workDir,
    );
    ctx.warnings.push(
      `Müzik kütüphanesinde parça yoktu: ElevenLabs Music ile “${made.track.title}” üretildi ve markanın müzik kütüphanesine eklendi.`,
    );
    const candidate = { ...libraryCandidate(made.track), path: made.file };
    return {
      music: await prepareTrack(ctx, candidate, input.needSec),
      libraryEmpty: false,
      cloud,
      generated: true,
    };
  } catch (error) {
    ctx.signal.throwIfAborted();
    ctx.deps.logger.warn(`music generation failed: ${(error as Error).message}`);
    ctx.warnings.push(
      `Müzik üretilemedi (${(error as Error).message.slice(0, 200)}); video müziksiz.`,
    );
    return { music: null, libraryEmpty: false, cloud, generated: false };
  }
}

/** Pick and measure a music bed for a new reel (null: none suits or none exists). */
export async function pickMusic(
  ctx: ComposeContext,
  input: Parameters<typeof pickMusicDetailed>[1],
): Promise<PreparedMusic | null> {
  return (await pickMusicDetailed(ctx, input)).music;
}

/**
 * The "müzik kütüphanen boş" note, once per brand (`POST /api/worker/music/empty-notice`).
 * An API that does not know the call (older) gets the note every time, as before.
 */
export async function noteEmptyLibrary(ctx: ComposeContext, pick: MusicPick): Promise<void> {
  const keyMissing = Boolean(pick.cloud?.generationEnabled) && !elevenLabsKey(ctx.deps);
  const note = keyMissing
    ? `${MUSIC_LIBRARY_EMPTY_NOTE} (Müzik üretimi açık ama bu worker'da ElevenLabs anahtarı yok.)`
    : MUSIC_LIBRARY_EMPTY_NOTE;
  if (pick.cloud?.emptyNoticeShown) {
    ctx.deps.logger.info("music: library empty (note shown before)");
    return;
  }
  try {
    const res = await ctx.deps.api.client.workerMusic.emptyNotice(
      { brandId: ctx.brand.brand.id },
      { signal: ctx.signal },
    );
    if (res.first) ctx.warnings.push(note);
    else ctx.deps.logger.info("music: library empty (note shown before)");
  } catch {
    ctx.signal.throwIfAborted();
    ctx.warnings.push(note);
  }
}

/** The stored music of a composed reel, found again for a re-render (null: gone, with a note). */
export async function resolveStoredMusic(
  ctx: ComposeContext,
  meta: ReelMusic,
  needSec: number,
): Promise<PreparedMusic | null> {
  try {
    let file: string | null = null;
    if (meta.source === "asset" && meta.trackId) {
      // A library track: gone from the library = gone from the reel (licence, the owner's call).
      let mimeType: string | undefined;
      try {
        mimeType = (await ctx.deps.api.client.workerMusic.get(meta.trackId, { signal: ctx.signal }))
          .mimeType;
      } catch (error) {
        if (error instanceof ApiError && error.status === 404) {
          ctx.warnings.push(
            `Müzik “${meta.name}” müzik kütüphanesinden kaldırılmış; video müziksiz render edildi.`,
          );
          return null;
        }
        ctx.signal.throwIfAborted();
      }
      file = (
        await trackFile(ctx, {
          source: "asset",
          name: meta.name,
          ...(meta.assetId ? { assetId: meta.assetId } : {}),
          ...(mimeType ? { mimeType } : {}),
          sha256: meta.sha256,
          tags: [],
          tempo: null,
          bpm: null,
          durationMs: null,
        })
      ).path;
    } else if (meta.source === "asset" && meta.assetId) {
      file = (
        await trackFile(ctx, {
          source: "asset",
          name: meta.name,
          assetId: meta.assetId,
          sha256: meta.sha256,
          tags: [],
          tempo: null,
          bpm: null,
          durationMs: null,
        })
      ).path;
    } else {
      const lib = await listMusicLibrary(ctx.deps.stateDir);
      const byName = lib.find((t) => t.name === meta.name);
      if (byName?.path && (!meta.sha256 || (await sha256File(byName.path)) === meta.sha256)) {
        file = byName.path;
      } else if (meta.sha256) {
        for (const t of lib) {
          if (t.path && (await sha256File(t.path)) === meta.sha256) {
            file = t.path;
            break;
          }
        }
      }
    }
    if (!file) {
      ctx.warnings.push(
        `Müzik “${meta.name}” artık müzik klasöründe yok; video müziksiz render edildi.`,
      );
      return null;
    }
    const sha = meta.sha256 ?? (await sha256File(file));
    const analysis = await analysisFor(ctx, file, sha, needSec);
    return { path: file, startSec: meta.startMs / 1000, meta, analysis };
  } catch (error) {
    ctx.signal.throwIfAborted();
    ctx.warnings.push(
      `Müzik açılamadı (${(error as Error).message.slice(0, 120)}); video müziksiz render edildi.`,
    );
    return null;
  }
}

export function musicBeats(
  music: PreparedMusic | null,
  durationSec: number,
): { beats: number[]; bpm: number | null } {
  if (!music?.analysis?.bpm) return { beats: [], bpm: null };
  return { beats: reelBeats(music.analysis, music.startSec, durationSec), bpm: music.analysis.bpm };
}

// --- evaluation -----------------------------------------------------------------------------

interface PageInputs {
  spec: ReelSpec;
  timing: ReelTiming;
  vars: BrandVars;
  captionStyle: CaptionStyle;
  archetypes: readonly string[];
  transitions: readonly string[];
}

async function pageFor(ctx: ComposeContext, comp: ModelComposition, p: PageInputs) {
  return buildCompositionPage({
    composition: comp,
    spec: p.spec,
    timing: p.timing,
    brand: p.vars,
    language: ctx.brand.brand.defaultLanguage,
    captionStyle: p.captionStyle,
    archetypes: p.archetypes,
    transitions: p.transitions,
    gsap: await gsapSource(),
  });
}

export async function openComposition(
  ctx: ComposeContext,
  comp: ModelComposition,
  p: PageInputs,
): Promise<{ session: CompositionSession; build: BuildResult }> {
  const page = await pageFor(ctx, comp, p);
  const session = await ctx.sessions({
    html: page.html,
    csp: page.csp,
    resolver: ctx.resolver,
    signal: ctx.signal,
  });
  try {
    const build = await session.build();
    return { session, build };
  } catch (error) {
    await session.close();
    throw error;
  }
}

interface Candidate {
  comp: SanitizedComposition;
  notes: ReelNote[];
  checks: ReelNote[];
  buildOk: boolean;
  pass: number;
}

async function evaluate(
  ctx: ComposeContext,
  comp: SanitizedComposition,
  p: PageInputs,
  review: { storyboard: string; requestedModel?: string | undefined; label: string } | null,
): Promise<{ checks: ReelNote[]; notes: ReelNote[]; buildOk: boolean }> {
  const { session, build } = await openComposition(ctx, comp, p);
  try {
    const samples = await session.probe(probeTimes(p.timing.duration));
    const stats = await session.stats().catch(() => null);
    const frame0 = await session.shot(0).catch(() => null);
    const checks = sortNotes(
      await runAutomatedChecks({
        timing: p.timing,
        build,
        samples,
        stats,
        frame0,
        report: session.report(),
        transitions: p.transitions,
      }),
    );
    if (!build.ok || !review) return { checks, notes: checks, buildOk: build.ok };
    // Look: contact sheets → a fresh-context reviewer.
    const cache = new Map<number, Uint8Array>();
    const shot = async (t: number) => {
      const key = Math.round(t * 30);
      let hit = cache.get(key);
      if (!hit) {
        hit = await session.shot(key / 30);
        cache.set(key, hit);
      }
      return hit;
    };
    const content: ClaudeContentBlock[] = [
      {
        type: "text",
        text: reviewIntro({ storyboard: review.storyboard, timing: p.timing, checks }),
      },
    ];
    for (const plan of reviewSheetPlans(p.timing)) {
      const sheet = await renderSheet(plan, shot);
      const img = await prepareModelImage(sheet, {
        maxEdge: ctx.deps.settings.imageMaxEdge,
        quality: 85,
      });
      if (!img) continue;
      content.push({ type: "text", text: `${plan.title}:` });
      content.push({ type: "image", mediaType: img.mediaType, data: img.data });
    }
    let looked: ReelNote[] = [];
    try {
      const res = await callReelAi(ctx.deps, {
        jobId: ctx.jobId,
        label: review.label,
        role: "review",
        system: REVIEW_SYSTEM,
        content,
        schema: REVIEW_JSON_SCHEMA,
        requestedModel: review.requestedModel,
        signal: ctx.signal,
      });
      const parsed = ReviewSchema.safeParse(res.output);
      if (parsed.success) looked = reviewNotes(parsed.data);
    } catch (error) {
      ctx.signal.throwIfAborted();
      ctx.deps.logger.warn(`reel review failed: ${(error as Error).message}`);
      ctx.warnings.push("Kare incelemesi yapılamadı; yalnızca ölçülen kontroller kullanıldı.");
    }
    return { checks, notes: sortNotes([...checks, ...looked]), buildOk: build.ok };
  } finally {
    await session.close();
  }
}

/** Lower is better: P0 ×100, P1 ×10, P2 ×1; a broken build never wins. */
function candidateCost(c: Candidate): number {
  const n = countByPriority(c.notes);
  return (c.buildOk ? 0 : 1e6) + n.P0 * 100 + n.P1 * 10 + n.P2;
}

export function pickBest<T extends { notes: ReelNote[]; buildOk: boolean; pass: number }>(
  cands: readonly T[],
): T | null {
  let best: T | null = null;
  let bestCost = Number.POSITIVE_INFINITY;
  for (const c of cands) {
    const cost = candidateCost(c as unknown as Candidate);
    // A tie goes to the later pass (it saw the earlier notes).
    if (cost < bestCost || (cost === bestCost && best && c.pass > best.pass)) {
      best = c;
      bestCost = cost;
    }
  }
  return best?.buildOk ? best : null;
}

// --- new reels -----------------------------------------------------------------------------

export interface ComposeNewInput {
  recipe: "motion_graphics" | "narration";
  title: string;
  brief: string;
  instruction?: string;
  contentId: string;
  targetMs: number;
  maxMs: number;
  base: Partial<ReelSpec>;
  musicAllowed: boolean;
  requestedModel?: string | undefined;
  requestedEffort?: string | undefined;
  /** Synthesises (or reuses) the voice-over of a narration spec. */
  ensureVoice: (
    spec: ReelSpec,
  ) => Promise<{ path: string; spec: ReelSpec; newVoice: boolean; provider: string | null }>;
}

export interface ComposeNewResult {
  spec: ReelSpec;
  voice: PreparedVoice | null;
  music: PreparedMusic | null;
  caption: string;
  provider: "claude" | "gemini";
  model: string | null;
  /** Turkish lines for the version note. */
  summary: string[];
}

function parseStoryboard(output: unknown): Storyboard | null {
  const res = StoryboardSchema.safeParse(output);
  return res.success ? res.data : null;
}

export async function composeNewReel(
  ctx: ComposeContext,
  input: ComposeNewInput,
): Promise<ComposeNewResult> {
  const assets = compositionAssets(ctx.brand, input.base.heroAssetId ?? null);
  const targetSec = Math.round(input.targetMs / 1000);
  const sbCtx = { brand: ctx.brand, recipe: input.recipe, targetSec, assets };
  const system = storyboardSystem(sbCtx);
  const label = `reel-${input.contentId.slice(-8)}`;

  // 1. Storyboard, checked, revised once.
  ctx.progress(0.14, "Reels hikâye taslağı yazılıyor");
  let first: Awaited<ReturnType<typeof callReelAi>>;
  try {
    first = await callReelAi(ctx.deps, {
      jobId: ctx.jobId,
      label: `${label}-storyboard`,
      role: "storyboard",
      system,
      content: [
        {
          type: "text",
          text: storyboardPrompt({
            ctx: sbCtx,
            title: input.title,
            brief: input.brief,
            ...(input.instruction ? { instruction: input.instruction } : {}),
          }),
        },
      ],
      schema: STORYBOARD_JSON_SCHEMA,
      requestedModel: input.requestedModel,
      requestedEffort: input.requestedEffort,
      signal: ctx.signal,
    });
  } catch (error) {
    ctx.signal.throwIfAborted();
    throw new StoryboardError((error as Error).message);
  }
  let sb = parseStoryboard(first.output);
  if (!sb) throw new StoryboardError("Model geçerli bir hikâye taslağı döndürmedi.");
  let provider = first.provider;
  let model: string | null = first.model;
  const checkInput = {
    recipe: input.recipe,
    targetSec,
    allowedNumbers: ctx.brand.allowedNumbers,
    assets: assets.map((a) => a.path),
  };
  let issues = checkStoryboard(sb, checkInput);
  if (issues.length) {
    ctx.progress(0.17, "Hikâye taslağı düzeltiliyor");
    try {
      const revised = await callReelAi(ctx.deps, {
        jobId: ctx.jobId,
        label: `${label}-storyboard-fix`,
        role: "storyboard",
        system,
        content: [{ type: "text", text: storyboardRevisePrompt(sb, issues) }],
        schema: STORYBOARD_JSON_SCHEMA,
        requestedModel: input.requestedModel,
        requestedEffort: input.requestedEffort,
        signal: ctx.signal,
      });
      const next = parseStoryboard(revised.output);
      if (next) {
        sb = next;
        provider = revised.provider;
        model = revised.model;
        issues = checkStoryboard(sb, checkInput);
      }
    } catch (error) {
      ctx.signal.throwIfAborted();
      ctx.deps.logger.warn(`storyboard revise failed: ${(error as Error).message}`);
    }
  }
  const summary: string[] = [];
  if (issues.length) summary.push(`Plan kontrolünde ${issues.length} not kaldı.`);

  // 2. Reel data (what the editors show).
  let spec = storyboardToSpec(sb, input.recipe, input.base, input.maxMs);
  const captionStyle: CaptionStyle = sb.captionStyle;
  const archetypes = sb.scenes.map((s) => s.archetype);
  const transitions = sb.scenes.map((s) => s.transitionOut);
  const voiceLines = sb.scenes.map((s) => s.voiceLine);

  // 3. Voice: the clock of a narrated reel.
  let voice: PreparedVoice | null = null;
  if (input.recipe === "narration") {
    const v = await input.ensureVoice(spec);
    spec = normalizeSpec(v.spec, input.maxMs);
    voice = { path: v.path, provider: v.provider, newVoice: v.newVoice };
    const contentEndMs = spec.durationMs - (spec.cta.trim() ? CTA_MS : 0);
    const anchored = anchorScenesToVoice({ voiceLines, words: spec.words, contentEndMs });
    if (anchored && anchored.length === spec.scenes.length) {
      spec = {
        ...spec,
        scenes: spec.scenes.map((s, i) => ({
          ...s,
          durationMs: Math.min(20_000, Math.max(800, anchored[i] ?? s.durationMs)),
        })),
      };
    }
  }

  // 4. Music bed and its beat grid (motion reels cut on the beat).
  let music: PreparedMusic | null = null;
  if (input.musicAllowed && (sb.music.use || input.base.audioAssetId)) {
    ctx.progress(0.3, "Müzik seçiliyor");
    const pick = await pickMusicDetailed(ctx, {
      mood: sb.music.mood,
      tempo: sb.music.tempo,
      seed: input.contentId,
      needSec: spec.durationMs / 1000,
      assetId: input.base.audioAssetId ?? null,
    }).catch((error: unknown): MusicPick => {
      ctx.signal.throwIfAborted();
      ctx.deps.logger.warn(`music pick failed: ${(error as Error).message}`);
      ctx.warnings.push(
        `Müzik hazırlanamadı (${(error as Error).message.slice(0, 120)}); video müziksiz.`,
      );
      return { music: null, libraryEmpty: false, cloud: null, generated: false };
    });
    music = pick.music;
    // Nothing in the library (and nothing generated): the owner hears it once per brand.
    if (!music && pick.libraryEmpty) await noteEmptyLibrary(ctx, pick);
  }
  if (music && input.recipe === "motion_graphics") {
    const grid = musicBeats(music, spec.durationMs / 1000 + 2);
    if (grid.beats.length) {
      const snapped = snapDurationsToBeats(
        spec.scenes.map((s) => s.durationMs),
        grid.beats,
      );
      spec = normalizeSpec(
        {
          ...spec,
          scenes: spec.scenes.map((s, i) => ({ ...s, durationMs: snapped[i] ?? s.durationMs })),
        },
        input.maxMs,
      );
    }
  }
  const grid = musicBeats(music, spec.durationMs / 1000);
  const timing = reelTiming(spec, { ...grid, captionMaxWords: captionStyle === "bold" ? 3 : 4 });

  // 5. Composition: author → sanitise → measure + look → fix while P0 remains.
  const vars = brandVars(ctx.brand);
  const pageInputs: PageInputs = { spec, timing, vars, captionStyle, archetypes, transitions };
  const authorSys = authorSystem({ brand: ctx.brand, vars });
  const board = storyboardBrief(sb);
  const authorCall = async (prompt: string, pass: number): Promise<ModelComposition | null> => {
    try {
      const res = await callReelAi(ctx.deps, {
        jobId: ctx.jobId,
        label: `${label}-compose-${pass}`,
        role: "author",
        system: authorSys,
        content: [{ type: "text", text: prompt }],
        schema: COMPOSITION_JSON_SCHEMA,
        requestedModel: input.requestedModel,
        requestedEffort: input.requestedEffort,
        signal: ctx.signal,
      });
      const parsed = ModelCompositionSchema.safeParse(res.output);
      return parsed.success ? parsed.data : null;
    } catch (error) {
      ctx.signal.throwIfAborted();
      ctx.deps.logger.warn(`reel composition call failed: ${(error as Error).message}`);
      return null;
    }
  };
  const candidates: Candidate[] = [];
  ctx.progress(0.34, "Kompozisyon yazılıyor");
  let current = await authorCall(
    authorPrompt({ storyboard: board, timing, assets, recipe: input.recipe }),
    0,
  );
  let repairs = 1;
  let fixes = 0;
  let pass = 0;
  while (current) {
    const san = sanitizeComposition(current);
    if (!san.ok) {
      ctx.deps.logger.warn(
        `composition refused: ${san.findings
          .filter((f) => f.severity === "error")
          .map((f) => f.message)
          .join(" | ")}`,
      );
      if (repairs-- <= 0) break;
      ctx.progress(0.4, "Kompozisyon onarılıyor");
      current = await authorCall(
        fixPrompt({
          storyboard: board,
          timing,
          previous: current,
          notes: [],
          findings: san.findings,
          pass: ++pass,
        }),
        pass,
      );
      continue;
    }
    ctx.progress(
      0.42 + fixes * 0.08,
      fixes === 0 ? "Kareler ölçülüyor ve inceleniyor" : `Düzeltme ${fixes} inceleniyor`,
    );
    let evaluated: Awaited<ReturnType<typeof evaluate>>;
    try {
      evaluated = await evaluate(ctx, san, pageInputs, {
        storyboard: board,
        requestedModel: input.requestedModel,
        label: `${label}-review-${fixes}`,
      });
    } catch (error) {
      ctx.signal.throwIfAborted();
      ctx.deps.logger.warn(`composition evaluation failed: ${(error as Error).message}`);
      if (repairs-- <= 0) break;
      current = await authorCall(
        fixPrompt({
          storyboard: board,
          timing,
          previous: current,
          notes: [],
          findings: [
            {
              severity: "error",
              code: "render_failed",
              message: `The page did not render: ${(error as Error).message.slice(0, 200)}`,
            } satisfies CompositionFinding,
          ],
          pass: ++pass,
        }),
        pass,
      );
      continue;
    }
    candidates.push({
      comp: san,
      notes: evaluated.notes,
      checks: evaluated.checks,
      buildOk: evaluated.buildOk,
      pass,
    });
    const p0 = countByPriority(evaluated.notes).P0;
    ctx.deps.logger.info(
      `reel composition pass ${pass}: ${evaluated.notes.map(formatNote).join(" | ") || "no notes"}`,
    );
    if ((p0 === 0 && evaluated.buildOk) || fixes >= MAX_FIX_PASSES) break;
    fixes++;
    ctx.progress(0.44 + fixes * 0.08, `Kompozisyon düzeltiliyor (${fixes}/${MAX_FIX_PASSES})`);
    const notes = evaluated.notes.filter((n) => n.priority !== "P2").slice(0, 16);
    current = await authorCall(
      fixPrompt({
        storyboard: board,
        timing,
        previous: san,
        notes,
        findings: san.findings,
        pass: ++pass,
      }),
      pass,
    );
  }
  const best = pickBest(candidates);
  if (!best) {
    ctx.warnings.push("AI kompozisyonu kurulamadı; Reels şablonla render edildi.");
    return {
      spec: { ...spec, composition: null },
      voice,
      music,
      caption: sb.caption,
      provider,
      model,
      summary,
    };
  }
  const counts = countByPriority(best.notes);
  summary.push(
    `Kompozisyon: AI (${candidates.length} aday, ${fixes} düzeltme); kalan notlar P0 ${counts.P0}, P1 ${counts.P1}, P2 ${counts.P2}.`,
  );
  const composition: ReelComposition = {
    v: 1,
    engine: "gsap",
    css: best.comp.css,
    markup: best.comp.markup,
    timeline: best.comp.timeline,
    sceneCount: spec.scenes.length,
    archetypes,
    transitions,
    voiceLines: voiceLines.map((l) => l.slice(0, 600)),
    captionStyle,
    music: music?.meta ?? null,
  };
  await saveReviewNotes(ctx, best.notes).catch(() => undefined);
  return {
    spec: { ...spec, composition },
    voice,
    music,
    caption: sb.caption,
    provider,
    model,
    summary,
  };
}

/** Keep the last review in the work dir log (debugging a reel's look). */
async function saveReviewNotes(ctx: ComposeContext, notes: readonly ReelNote[]): Promise<void> {
  const dir = path.join(ctx.workDir, "review");
  await mkdir(dir, { recursive: true });
  await writeFile(path.join(dir, "REVIEW.txt"), notes.map(formatNote).join("\n"));
}

// --- rendering ------------------------------------------------------------------------------

export interface ComposedFrames {
  frames: AsyncIterable<Uint8Array>;
  durationMs: number;
  build: BuildResult;
}

/** Timing of a stored composition (re-anchors narration scenes, re-reads the beat grid). */
export function timingForStored(spec: ReelSpec, music: PreparedMusic | null): ReelTiming {
  const c = spec.composition;
  const grid = musicBeats(music, spec.durationMs / 1000);
  return reelTiming(spec, { ...grid, captionMaxWords: c?.captionStyle === "bold" ? 3 : 4 });
}

/**
 * Frames of a stored composition, streamed from a fresh locked page (closed when the stream
 * ends). Throws when the page does not build: the caller renders the template instead.
 */
export async function renderComposition(
  ctx: ComposeContext,
  spec: ReelSpec,
  music: PreparedMusic | null,
  onProgress: (frame: number, total: number) => void,
): Promise<ComposedFrames> {
  const c = spec.composition;
  if (!c) throw new Error("no composition");
  const timing = timingForStored(spec, music);
  const san = sanitizeComposition({ css: c.css, markup: c.markup, timeline: c.timeline });
  if (!san.ok)
    throw new Error(
      san.findings.find((f) => f.severity === "error")?.message ?? "composition refused",
    );
  const { session, build } = await openComposition(ctx, san, {
    spec,
    timing,
    vars: brandVars(ctx.brand),
    captionStyle: c.captionStyle,
    archetypes: c.archetypes,
    transitions: c.transitions,
  });
  if (!build.ok) {
    await session.close();
    throw new Error(build.error ?? "composition did not build");
  }
  const signal = ctx.signal;
  async function* stream() {
    try {
      yield* session.frames({ durationSec: timing.duration, signal, onProgress });
    } finally {
      await session.close();
    }
  }
  return { frames: stream(), durationMs: spec.durationMs, build };
}
