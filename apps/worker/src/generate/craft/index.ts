/**
 * The shared design intelligence of static post generation (HTML, SVG and code engines; the
 * Wecra engine imports it too): the craft guide, design directions before pixels, reference
 * images, the independent judge and the render → judge → fix loop. Engine-agnostic: nothing here
 * knows HTML, SVG or Python beyond the guide's appendices. See docs/URETIM-RESIM.md
 * ("Tasarım zekâsı").
 */
export { ARCHETYPE_IDS, ARCHETYPES, type Archetype, type ArchetypeId } from "./archetypes.ts";
export { BANNED_DEFAULTS, BANNED_IDS, type BannedDefault } from "./banned.ts";
export { brandCard, brandCardText, craftBriefText } from "./brand-card.ts";
export { structuredCraftCaller } from "./caller.ts";
export {
  type DesignDirection,
  type DirectionSet,
  directionBlock,
  directionCount,
  directionSummary,
  directionsKey,
  pickDirection,
  planDirections,
  sharedDirections,
} from "./directions.ts";
export { type CraftEngine, craftCore, craftGuidance } from "./guide.ts";
export {
  FEED_WIDTH,
  JUDGE_CRITERIA,
  type Judgement,
  type JudgeNote,
  judgeCounts,
  judgeDesign,
  judgementSummary,
  judgeNotesBlock,
} from "./judge.ts";
export {
  type CraftLoopOptions,
  type CraftLoopResult,
  isBetter,
  type LoopStats,
  type PassKind,
  runCraftLoop,
} from "./loop.ts";
export {
  curatedReferenceDirs,
  loadBrandReferences,
  loadCuratedReferences,
  type ReferenceImage,
  referenceBlocks,
} from "./references.ts";
export {
  type CraftSession,
  type CraftSwitches,
  cleanVariantTitle,
  craftNote,
  craftSwitches,
  prepareCraft,
} from "./session.ts";
export type { BrandCard, CraftBrief, CraftCaller, CraftCallRequest } from "./types.ts";
export { createWecraCraftSeam, registerWecraCraft, type WecraCraftDeps } from "./wecra.ts";
