/**
 * One design job's use of the design intelligence, the same for every engine: the brand's series
 * (its newest approved / scheduled / published posts as reference images, the series rules
 * measured from those posts — canvas, HTML, SVG and code alike — its last directions), the shared
 * design directions and the chosen one, and the independent judge, which sees a few of the
 * references and the series rules — plus the trace that goes into the job result. The engines
 * build a `CraftCaller` on their own model route and call `prepareCraft` before their first
 * design call; each puts the series rules into its brief (every pass sees them).
 *
 * Switches (all on by default): the test seam `ContentGenerateDeps.designCraft`, and the worker
 * environment `STUDIO_DESIGN_DIRECTIONS=0`, `STUDIO_DESIGN_JUDGE=0`, `STUDIO_DESIGN_REFERENCES=0`.
 */
import { captionVoiceTarget, type VersionDesign } from "@studio/contract";
import type { StudioApi } from "../../api.ts";
import type { ClaudeContentBlock, ClaudeUsage } from "../../claude/runner.ts";
import { addUsage } from "../../claude/runner.ts";
import type { BrandContext } from "../brand.ts";
import { brandCard } from "./brand-card.ts";
import { attachCaptionVoice, captionVoiceTrace } from "./caption-voice.ts";
import {
  type DesignDirection,
  type DirectionSet,
  directionCount,
  directionSummary,
  directionsKey,
  pickDirection,
  planDirections,
  sharedDirections,
} from "./directions.ts";
import { type Judgement, judgeDesign, judgementSummary } from "./judge.ts";
import {
  type BrandSeries,
  curatedReferenceDirs,
  loadBrandSeries,
  loadCuratedReferences,
  type RecentDesign,
  type ReferenceImage,
  referenceBlocks,
} from "./references.ts";
import { seriesRules } from "./series.ts";
import type { CategoryModel } from "./series-category.ts";
import { type MeasuredSeries, measureSeriesPosts } from "./series-measure.ts";
import {
  familyExamples,
  isImageOnlyFamily,
  loadSeriesSlot,
  type SeriesFamilyCheck,
  type SeriesSlotContext,
  seriesFamilyIssues,
  seriesSlotBlock,
} from "./series-slot.ts";
import { type BrandCard, type CraftBrief, type CraftCaller, lowerEffort } from "./types.ts";

export interface CraftSwitches {
  directions: boolean;
  judge: boolean;
  references: boolean;
}

/** The switches: the test seam first, else the worker environment, else on. */
export function craftSwitches(
  seam: Partial<CraftSwitches> | undefined,
  env: NodeJS.ProcessEnv | undefined,
): CraftSwitches {
  const on = (name: string) => env?.[name]?.trim() !== "0";
  return {
    directions: seam?.directions ?? on("STUDIO_DESIGN_DIRECTIONS"),
    judge: seam?.judge ?? on("STUDIO_DESIGN_JUDGE"),
    references: seam?.references ?? on("STUDIO_DESIGN_REFERENCES"),
  };
}

/** " · Varyant 2/3" that older chat tools appended to a variant's design title. */
export function cleanVariantTitle(title: string): string {
  return title.replace(/\s*·\s*Varyant\s+\d+\s*\/\s*\d+\s*$/u, "").trim() || title;
}

/** Max edge of reference images (compositions, not detail shots). */
const REFERENCE_MAX_EDGE = 1024;
/** Max edge of the brand posts shown to the cheap directions call. */
const DIRECTIONS_REFERENCE_MAX_EDGE = 640;
/** Brand posts the judge compares the design with (continuity), and their size. */
export const JUDGE_REFERENCES = 3;
const JUDGE_REFERENCE_MAX_EDGE = 512;

export interface PrepareCraftInput {
  switches: CraftSwitches;
  caller: CraftCaller;
  /** The design calls' effort; the directions and the judge run at most at `medium`. */
  designEffort: string | undefined;
  api: StudioApi;
  stateDir: string;
  env?: NodeJS.ProcessEnv | undefined;
  imageMaxEdge: number;
  imageMaxBytes: number;
  jobId: string;
  brandId: string;
  contentId: string;
  /** Label prefix of the model calls (`content-1234abcd`). */
  label: string;
  brief: CraftBrief;
  brand: BrandContext;
  /** No directions for a revision (it keeps its design). */
  revision: boolean;
  variants?: number | undefined;
  variantIndex?: number | undefined;
  /** `variantGroup` of the job's raw payload (the chat tool sets it). */
  variantGroup?: unknown;
  /** Extra parts of the variant group key when there is no `variantGroup`. */
  groupParts: readonly (string | null | undefined)[];
  /**
   * The shared Chromium renderer: the brand's HTML and SVG posts are rendered once (per version)
   * to measure the series rules; without it only canvas and code posts are measured.
   */
  renderer?: (() => unknown) | undefined;
  /** The plan the post comes from (its other items are the batch: consecutive slots, S5). */
  planId?: string | null | undefined;
  /** The cheap category call of the series slot (series-category.ts); absent: keywords only. */
  categoryModel?: CategoryModel | null | undefined;
  signal: AbortSignal;
  log: (line: string) => void;
}

export interface CraftSession {
  card: BrandCard;
  brief: CraftBrief;
  directions: DirectionSet | null;
  direction: DesignDirection | null;
  reusedDirections: boolean;
  references: ReferenceImage[];
  /** Label + image blocks for the generate call (the series rules first, when there are some). */
  referenceBlocks: ClaudeContentBlock[];
  /** The same without the series rules (an engine that puts the rules in its brief). */
  referenceImageBlocks: ClaudeContentBlock[];
  referenceNames: string[];
  /**
   * The measured series rules of the brand's posts (null: none), strict or loose by the brand's
   * `seriesConsistency`. The engines put them into their brief, the judge gets them too.
   */
  seriesRules: string | null;
  /**
   * The post's place in the brand's series (S4: expected ground, family, phone frame; null: a
   * story / reel, no profile, or nothing confident). Its requirement is part of `seriesRules`.
   */
  seriesSlot: SeriesSlotContext["slot"] | null;
  /**
   * The deterministic family check of a new design's cover (series-slot.ts
   * `seriesFamilyIssues`): P0 lines for the fix passes, empty when it complies or nothing is
   * required.
   */
  seriesCheck: SeriesFamilyCheck;
  /** The brand's last posts' directions (newest first). */
  recent: RecentDesign[];
  /** What the version stores of the chosen direction (null: none). */
  versionDesign(): VersionDesign | null;
  /** Whether the judge runs (the loop passes a no-op otherwise). */
  judgeEnabled: boolean;
  /**
   * The independent judge. `options.caller` / `options.signal`: another route for this one call
   * (the Wecra loop's slot and the tool call's signal); calls and usage are still counted here.
   */
  judge(
    step: string,
    slides: { id: string; image: Uint8Array }[],
    notes?: string[],
    options?: { caller?: CraftCaller; signal?: AbortSignal; label?: string },
  ): Promise<Judgement | null>;
  /** Model calls made here (directions + judge). */
  calls(): number;
  usage(): ClaudeUsage | undefined;
  /** The trace for the job result. */
  trace(final: {
    judgement: Judgement | null;
    judged: (Judgement | null)[];
  }): Record<string, unknown>;
}

export async function prepareCraft(input: PrepareCraftInput): Promise<CraftSession> {
  const card = brandCard(input.brand);
  let calls = 0;
  let usage: ClaudeUsage | undefined;
  const counted =
    (inner: CraftCaller): CraftCaller =>
    async (req) => {
      calls++;
      const res = await inner(req);
      if (res.usage) usage = addUsage(usage, res.usage);
      return res;
    };
  const caller = counted(input.caller);
  const cheapEffort = lowerEffort(input.designEffort, "medium");

  // The brand's series: its own posts, shown to the directions call (small), to the design call
  // and (a few) to the judge; the rules measured from its posts (any engine); its last directions.
  const series: BrandSeries = input.switches.references
    ? await loadBrandSeries({
        api: input.api,
        brandId: input.brandId,
        contentType: input.brief.contentType,
        exclude: [input.contentId],
        maxBytes: input.imageMaxBytes,
        signal: input.signal,
        log: input.log,
      })
    : { references: [], recent: [], posts: [] };
  let brandRefs = series.references;
  const measured: MeasuredSeries = input.switches.references
    ? await measureSeriesPosts(series.posts, {
        renderer: input.renderer,
        resolver: input.brand.resolver,
        signal: input.signal,
        log: input.log,
      })
    : { sources: [], measured: { canvas: 0, html: 0, svg: 0, code: 0 } };
  const measuredRules = seriesRules(measured.sources, { series: card.series });

  // The post's place in the series (S4 / S5): a hard requirement for every pass and the judge.
  const slot =
    input.switches.references && !input.revision
      ? await loadSeriesSlot({
          api: input.api,
          brandId: input.brandId,
          contentId: input.contentId,
          contentType: input.brief.contentType,
          title: input.brief.title,
          brief: input.brief.brief,
          date: input.brief.date ?? null,
          pillar: input.brief.pillar ?? null,
          planId: input.planId ?? null,
          posts: series.posts,
          imageMaxBytes: input.imageMaxBytes,
          categoryModel: input.categoryModel ?? null,
          signal: input.signal,
          log: input.log,
        })
      : null;
  const slotBlock = slot ? seriesSlotBlock(slot) : null;
  // I5: the caption follows the voice of the slot's family and category (it replaces the guess
  // the brand context made from the stored profile; turned-off families never give it).
  if (slot?.profile.voice) {
    const target = captionVoiceTarget(
      slot.profile.voice,
      { familyId: slot.slot.family?.id ?? null, category: slot.slot.category },
      slot.settings,
    );
    if (target) {
      attachCaptionVoice(input.brand, target);
      input.log(
        `caption voice: ${target.scope}${target.familyId ? ` ${target.familyId}` : ""}${target.category ? ` / ${target.category}` : ""} (${target.voice.captioned} captions, ${target.exemplars.length} exemplars)`,
      );
    }
  }
  if (slot)
    input.log(
      `series slot #${slot.slot.position}: ground ${slot.slot.ground?.value ?? "free"}, family ${slot.slot.family?.id ?? "free"}${slot.slot.family?.device ? " (phone frame)" : ""} (${slot.source} profile, ${slot.before} before in the batch)`,
    );
  const rules = [measuredRules, slotBlock].filter(Boolean).join("\n\n") || null;
  // The family's own posts lead the references (the look the slot asks for).
  if (slot) {
    const have = new Set(brandRefs.map((r) => r.source));
    const extra: ReferenceImage[] = [];
    for (const ex of familyExamples(slot)) {
      if (have.has(ex.assetId) || ex.contentId === input.contentId) continue;
      try {
        const { bytes } = await input.api.downloadAsset(ex.assetId, {
          maxBytes: input.imageMaxBytes,
          signal: input.signal,
        });
        extra.push({
          kind: "brand-post",
          label: `The brand's post "${ex.title.slice(0, 80)}" of the family "${slot.slot.family?.name ?? ""}", the family this post must follow`,
          source: ex.assetId,
          bytes,
        });
      } catch {
        input.signal.throwIfAborted();
      }
    }
    // The family's posts first; the newest series posts fill the rest of the usual count. An
    // image-only family (photos from Instagram) is shown through its own newest posts only.
    const familyId = slot.slot.family?.id;
    if (extra.length && familyId && isImageOnlyFamily(slot.profile, familyId))
      brandRefs = [...extra, ...brandRefs].slice(0, Math.max(extra.length, 2));
    else if (extra.length)
      brandRefs = [...extra, ...brandRefs].slice(0, Math.max(brandRefs.length, extra.length + 2));
  }

  let directions: DirectionSet | null = null;
  let reusedDirections = false;
  if (input.switches.directions && !input.revision) {
    const key = directionsKey({
      jobId: input.jobId,
      variants: input.variants,
      variantGroup: input.variantGroup,
      parts: [input.brandId, ...input.groupParts],
    });
    const shared = await sharedDirections(
      input.stateDir,
      key,
      async () => {
        const small = await referenceBlocks(brandRefs, DIRECTIONS_REFERENCE_MAX_EDGE, {
          series: card.series,
        });
        return planDirections({
          caller,
          label: `${input.label}-directions`,
          brief: input.brief,
          brand: card,
          count: directionCount(input.variants),
          references: small.blocks,
          referenceNames: small.names,
          recent: series.recent,
          seriesRules: rules,
          effort: cheapEffort,
          signal: input.signal,
          log: input.log,
        });
      },
      input.signal,
    );
    directions = shared.set;
    reusedDirections = shared.reused;
  }
  const direction = pickDirection(directions, input.variantIndex, series.recent);
  if (direction)
    input.log(
      `design direction ${direction.id} "${direction.name}" (${direction.archetype})${reusedDirections ? ", shared set" : ""}`,
    );

  const curated =
    input.switches.references && direction
      ? await loadCuratedReferences(
          curatedReferenceDirs({ stateDir: input.stateDir, env: input.env }),
          direction.archetype,
        )
      : [];
  const references = [...brandRefs, ...curated];
  const refBlocks = await referenceBlocks(references, REFERENCE_MAX_EDGE, {
    series: card.series,
  });
  // The judge's references: the newest few of the brand's own (made once, when it first runs).
  let judgeRefs: Promise<{ blocks: ClaudeContentBlock[]; names: string[] }> | null = null;
  const judgeReferences = () => {
    judgeRefs ??= referenceBlocks(brandRefs.slice(0, JUDGE_REFERENCES), JUDGE_REFERENCE_MAX_EDGE, {
      series: card.series,
    });
    return judgeRefs;
  };

  return {
    card,
    brief: input.brief,
    directions,
    direction,
    reusedDirections,
    references,
    referenceBlocks: rules
      ? [{ type: "text", text: rules }, ...refBlocks.blocks]
      : refBlocks.blocks,
    referenceImageBlocks: refBlocks.blocks,
    referenceNames: refBlocks.names,
    seriesRules: rules,
    seriesSlot: slot?.slot ?? null,
    seriesCheck: (cover, options) => (slot ? seriesFamilyIssues(slot, cover, options) : []),
    recent: series.recent,
    versionDesign: () => {
      const category = slot?.category
        ? { category: slot.category.category, categorySource: slot.category.source }
        : {};
      if (direction)
        return {
          direction: direction.name,
          archetype: direction.archetype,
          keyMove: direction.keyMove,
          ...category,
        };
      return slot?.category ? { direction: null, archetype: null, ...category } : null;
    },
    judgeEnabled: input.switches.judge,
    async judge(step, slides, notes, options) {
      if (!input.switches.judge) return null;
      const refs = await judgeReferences();
      return judgeDesign({
        caller: options?.caller ? counted(options.caller) : caller,
        label: options?.label ?? `${input.label}-judge-${step}`,
        brief: input.brief,
        brand: card,
        direction,
        slides,
        maxEdge: input.imageMaxEdge,
        ...(notes?.length ? { notes } : {}),
        ...(refs.blocks.length ? { references: refs.blocks, referenceNames: refs.names } : {}),
        ...(rules ? { seriesRules: rules } : {}),
        effort: cheapEffort,
        signal: options?.signal ?? input.signal,
        log: input.log,
      });
    },
    calls: () => calls,
    usage: () => usage,
    trace(final) {
      return {
        ...(directions
          ? {
              directions: {
                subject: directions.subject,
                options: directions.directions.map((d) => ({
                  ...directionSummary(d),
                  idea: d.idea,
                })),
                review: directions.review,
                shared: reusedDirections,
              },
            }
          : {}),
        ...(direction
          ? { direction: { ...directionSummary(direction), wireframe: direction.wireframe } }
          : {}),
        references: references.map((r) => ({ kind: r.kind, source: r.source })),
        series: {
          consistency: card.series,
          rules: Boolean(rules),
          posts: series.posts.length,
          measured: measured.measured,
          recent: series.recent.map((r) => r.archetype),
          ...(slot
            ? {
                slot: {
                  position: slot.slot.position,
                  ground: slot.slot.ground?.value ?? null,
                  family: slot.slot.family?.id ?? null,
                  device: slot.slot.family?.device ?? false,
                  category: slot.slot.category,
                  ...(slot.category
                    ? {
                        categorySource: slot.category.source,
                        categoryConfidence: slot.category.confidence,
                      }
                    : {}),
                  before: slot.before,
                  profile: slot.source,
                },
              }
            : {}),
        },
        ...(input.brand.captionVoice ? { captionVoice: captionVoiceTrace(input.brand) } : {}),
        judge: judgementSummary(final.judgement),
        judged: final.judged.map((j) => judgementSummary(j)),
        craftCalls: calls,
      };
    },
  };
}

/** A short Turkish line for the version note ("Yön: … · Yargıç: 0 P0, 2 P1"). */
export function craftNote(direction: DesignDirection | null, judgement: Judgement | null): string {
  const parts: string[] = [];
  if (direction) parts.push(`Tasarım yönü: ${direction.name} (${direction.archetype}).`);
  if (judgement) {
    const p0 = judgement.notes.filter((n) => n.priority === "P0").length;
    const p1 = judgement.notes.filter((n) => n.priority === "P1").length;
    parts.push(
      p0 === 0 && p1 === 0
        ? "Bağımsız değerlendirme temiz."
        : `Bağımsız değerlendirme: ${p0} kritik, ${p1} önemli not.`,
    );
  }
  return parts.join(" ");
}
