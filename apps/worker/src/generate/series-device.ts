/**
 * The series → device frame glue (plan C4 / S4): when the post's place in the brand's series
 * (`<series_slot>`, craft/series-slot.ts) falls in a family that shows the app in a phone and the
 * owner asked nothing about a frame, the generation gets a required frame with
 * `source: "series"` — the owner's own request (also "required: false") always wins.
 *
 * Which form: the brand's own, when it has one. Gituar's phone posts never use Apple's bezels:
 * each carries ONE picture layer "iPhone" filled ("fit") with the owner's transparent PNG of a
 * phone with the app's screen already in it. So when the family's reference posts use such a
 * hand-made mockup (or cannot be read) and the brand's media has those cut-out phone mockups, the
 * rule is `form: "mockup"`: one of them (the one whose screen fits the topic best, not one the
 * family's newest posts just used), placed like the references. Apple's bezel with the brand's
 * screenshots only when there are no such pictures or the references use Apple's bezels. A
 * series-driven frame that cannot be made (no bezels, no screenshot) never fails the job: the
 * `<series_slot>` block still asks for the phone and the judge still checks it.
 */
import { createHash } from "node:crypto";
import type { Asset, ContentType, DeviceFrameRequest, SeriesSlot } from "@studio/contract";
import { readCanvas } from "@studio/design-kit/canvas";
import {
  DEVICE_FRAMES,
  type DeviceFrame,
  detectDeviceFramesInSlide,
  findDeviceFrame,
} from "@studio/design-kit/device-frames";
import type { DeviceFrameLibrary } from "@studio/design-kit/render";
import { DEVICE_FRAME_ASSET_PREFIX, deviceFrames } from "../device-frames.ts";
import { extensionForMime, imageInfo } from "../media.ts";
import type { CategoryModel } from "./craft/series-category.ts";
import { loadSeriesSlot, rememberSeriesSlot, type SeriesSlotContext } from "./craft/series-slot.ts";
import {
  type DeviceFrameRule,
  type DeviceMockup,
  type DeviceRuleDeps,
  type MockupPlacement,
  resolveDeviceFrameRule,
} from "./device-request.ts";

// --- the request ----------------------------------------------------------------------------

/** The manifest model (and colour) a family's measured device names, when it names one. */
function measuredFrame(
  text: string | null | undefined,
  frames: readonly DeviceFrame[],
): { model?: string; colour?: string } {
  const t = (text ?? "").toLocaleLowerCase("en");
  if (!t) return {};
  const model = [...new Set(frames.map((f) => f.model))]
    .filter((m) => t.includes(m.toLocaleLowerCase("en")))
    .sort((a, b) => b.length - a.length)[0];
  if (!model) return {};
  const colour = [...new Set(frames.filter((f) => f.model === model).map((f) => f.colour))].find(
    (c) => t.includes(c.toLocaleLowerCase("en")),
  );
  return { model, ...(colour ? { colour } : {}) };
}

/**
 * The generation's device frame request: the owner's when given (always wins, "required: false"
 * too); else a required series frame when the slot's family shows the app in a phone; else none.
 */
export function seriesDeviceRequest(
  slot: Pick<SeriesSlot, "family"> | null | undefined,
  owner: DeviceFrameRequest | undefined,
  frames: readonly DeviceFrame[] = DEVICE_FRAMES,
): DeviceFrameRequest | undefined {
  if (owner) return owner;
  if (!slot?.family?.device) return undefined;
  return { required: true, source: "series", ...measuredFrame(slot.family.deviceModel, frames) };
}

// --- the brand's own phone mockups ------------------------------------------------------------

export interface PhoneMockupCandidate {
  asset: Asset;
  score: number;
  /** What the picture shows (OCR, caption, tags, file name), lower case: the topic match. */
  words: string;
}

/** Vision tags of a picture of a phone / its screen (detect.ts DEVICE_TAGS). */
const PHONE_TAGS = new Set([
  "screenshot",
  "consumer_electronics",
  "mobile_phone",
  "cell_phone",
  "smartphone",
  "telephone",
]);
const PHONE_NAME = /(i ?phone|telefon|phone|mock-?up|cihaz)/i;
/** Gituar's composed phones: 0.554 wide per high. */
const MOCKUP_ASPECT = 0.554;

/**
 * The brand's cut-out phone mockups, best first: a transparent (cut-out) PNG / WebP, tall like a
 * phone (0.45–0.65 wide per high), that Vision tagged as a screen / electronics or whose file is
 * named like a phone. A generated file, a bezel Studio stored and a trashed file never count.
 */
export function rankPhoneMockups(assets: readonly Asset[]): PhoneMockupCandidate[] {
  const out: PhoneMockupCandidate[] = [];
  for (const a of assets) {
    if (a.deletedAt || a.kind !== "image" || !/^image\/(png|webp)/.test(a.mimeType)) continue;
    if (a.source === "generated") continue;
    if (a.originalFilename?.startsWith(DEVICE_FRAME_ASSET_PREFIX)) continue;
    const analysis = a.analysis ?? null;
    if (!analysis?.isCutout) continue;
    const ratio = analysis.aspectRatio ?? (a.width && a.height ? a.width / a.height : null);
    if (ratio === null || ratio < 0.45 || ratio > 0.65) continue;
    const tags = analysis.tags.filter((t) => PHONE_TAGS.has(t.id));
    const named = PHONE_NAME.test(a.originalFilename ?? "");
    if (!tags.length && !named) continue;
    const score =
      tags.reduce((n, t) => n + t.confidence, 0) +
      (named ? 0.5 : 0) +
      (1 - Math.min(1, Math.abs(ratio - MOCKUP_ASPECT) * 10));
    const words = [
      analysis.text,
      analysis.caption ?? "",
      ...analysis.tags.map((t) => `${t.id} ${t.label}`),
      a.originalFilename ?? "",
    ]
      .join(" ")
      .toLocaleLowerCase("tr");
    out.push({ asset: a, score: Math.round(score * 100) / 100, words });
  }
  return out.sort((a, b) => b.score - a.score);
}

const STOP = new Set(["için", "ile", "olan", "gibi", "daha", "this", "that", "with", "your"]);

/** How well a mockup's screen fits the topic: shared words (4+ letters) of the two. */
export function topicFit(words: string, topic: string): number {
  const mine = new Set(words.split(/[^\p{L}\p{N}]+/u).filter((w) => w.length >= 4));
  let n = 0;
  for (const w of new Set(topic.toLocaleLowerCase("tr").split(/[^\p{L}\p{N}]+/u)))
    if (w.length >= 4 && !STOP.has(w) && (mine.has(w) || [...mine].some((m) => m.startsWith(w))))
      n++;
  return n;
}

/**
 * The mockups to offer, best first: not used by the family's newest posts (unless every one
 * was), then the one whose screen fits the topic, then the most phone-like.
 */
export function choosePhoneMockups<T extends { candidate: PhoneMockupCandidate; recent: boolean }>(
  items: readonly T[],
  topic: string,
  limit = 2,
): T[] {
  return [...items]
    .map((item, i) => ({ item, i, fit: topicFit(item.candidate.words, topic) }))
    .sort(
      (a, b) =>
        Number(a.item.recent) - Number(b.item.recent) ||
        b.fit - a.fit ||
        b.item.candidate.score - a.item.candidate.score ||
        a.i - b.i,
    )
    .slice(0, limit)
    .map((x) => x.item);
}

// --- the family's reference posts -------------------------------------------------------------

export interface FamilyDeviceStyle {
  /** What the references use: their own mockup picture, Apple's bezel, or not known. */
  style: "mockup" | "bezel" | null;
  /** Where the first reference's mockup sits (fractions of its slide). */
  placement: MockupPlacement | null;
  /** Pictures the newest references show: asset ids (markup) and Wecra image keys (SHA-1). */
  recentAssetIds: Set<string>;
  recentImageKeys: Set<string>;
}

const MEDIA_REF = /\/media\/([A-Za-z0-9_-]+)(?:\.[a-z0-9]+)?/g;

/** How the family's newest reference posts (up to `max`) show their phone (see the top). */
export async function familyDeviceStyle(
  deps: Pick<DeviceRuleDeps, "api">,
  ctx: SeriesSlotContext,
  signal: AbortSignal,
  max = 3,
): Promise<FamilyDeviceStyle> {
  const out: FamilyDeviceStyle = {
    style: null,
    placement: null,
    recentAssetIds: new Set(),
    recentImageKeys: new Set(),
  };
  const family = ctx.profile.families.find((f) => f.id === ctx.slot.family?.id);
  const init = { signal };
  let mockups = 0;
  let bezels = 0;
  for (const ex of (family?.examples ?? []).slice(0, max)) {
    try {
      const content = await deps.api.client.contents.get(ex.contentId, init);
      const ref = content.currentVersion;
      if (!ref) continue;
      const version = await deps.api.client.contents.versions.get(ex.contentId, ref.version, init);
      for (const slide of version.slides.slice(0, 1)) {
        for (const m of slide.html.matchAll(MEDIA_REF)) if (m[1]) out.recentAssetIds.add(m[1]);
        const canvas = readCanvas(slide.html);
        const nodes = canvas.kind === "facts" ? canvas.facts.nodes : [];
        for (const d of detectDeviceFramesInSlide(slide.html)) {
          if (d.source === "mockup-image" || d.source === "clipped-screen") {
            mockups++;
            if (!out.placement && d.bounds && slide.width > 0 && slide.height > 0)
              out.placement = {
                x: d.bounds.x / slide.width,
                y: d.bounds.y / slide.height,
                w: d.bounds.w / slide.width,
                h: d.bounds.h / slide.height,
              };
            const node = nodes.find((n) => n.id === d.layerId);
            for (const f of node?.fills ?? [])
              if (f.type === "image" && f.image) out.recentImageKeys.add(f.image);
          } else bezels++;
        }
      }
    } catch {
      signal.throwIfAborted();
    }
  }
  out.style = mockups > bezels ? "mockup" : bezels > 0 ? "bezel" : null;
  return out;
}

// --- the rule ---------------------------------------------------------------------------------

/** Mockups offered to the design, and candidates looked at (downloaded) at most. */
const OFFERED_MOCKUPS = 2;
const LOOKED_AT = 8;

/** The brand's cut-out phone mockups, from the media library (empty: none). */
async function listPhoneMockups(
  deps: Pick<DeviceRuleDeps, "api">,
  brandId: string,
  signal: AbortSignal,
): Promise<PhoneMockupCandidate[]> {
  const seen = new Map<string, Asset>();
  for (const q of ["screenshot", "consumer_electronics", "iphone", "telefon", "mockup"]) {
    try {
      const page = await deps.api.client.assets.list(
        { brandId, kind: "image", q, limit: 100 },
        { signal },
      );
      for (const a of page.items) seen.set(a.id, a);
    } catch {
      signal.throwIfAborted();
    }
  }
  return rankPhoneMockups([...seen.values()]);
}

/**
 * The brand's own phone mockups for this post (best first), read for the design, or empty.
 * `topic`: the post's title and brief.
 */
export async function pickPhoneMockups(
  deps: DeviceRuleDeps,
  input: { brandId: string; topic: string; style: FamilyDeviceStyle; signal: AbortSignal },
): Promise<DeviceMockup[]> {
  const candidates = (await listPhoneMockups(deps, input.brandId, input.signal)).slice(
    0,
    LOOKED_AT,
  );
  const loaded: {
    candidate: PhoneMockupCandidate;
    recent: boolean;
    bytes: Uint8Array;
    width: number;
    height: number;
    mimeType: string;
  }[] = [];
  for (const candidate of candidates) {
    try {
      const { bytes, contentType } = await deps.api.downloadAsset(candidate.asset.id, {
        maxBytes: deps.settings.imageMaxBytes,
        signal: input.signal,
      });
      const info = await imageInfo(bytes);
      if (info.format !== "png" && info.format !== "webp") continue;
      const sha1 = createHash("sha1").update(bytes).digest("hex");
      loaded.push({
        candidate,
        recent:
          input.style.recentAssetIds.has(candidate.asset.id) ||
          input.style.recentImageKeys.has(sha1),
        bytes,
        width: info.width,
        height: info.height,
        mimeType: /^image\//.test(contentType) ? contentType : `image/${info.format}`,
      });
    } catch (error) {
      input.signal.throwIfAborted();
      deps.logger.warn(
        `phone mockup ${candidate.asset.id} unreadable: ${(error as Error).message}`,
      );
    }
  }
  return choosePhoneMockups(loaded, input.topic, OFFERED_MOCKUPS).map((m, i) => ({
    assetId: m.candidate.asset.id,
    mockup: i + 1,
    alias: `telefon-${i + 1}`,
    path: `/media/${encodeURIComponent(m.candidate.asset.id)}${extensionForMime(m.mimeType) || ".png"}`,
    width: m.width,
    height: m.height,
    mimeType: m.mimeType,
    // The model sees each one (which app screen it shows decides which fits the post).
    attached: true,
    bytes: m.bytes,
  }));
}

export interface SeriesDeviceInput {
  brandId: string;
  contentId: string;
  contentType: ContentType;
  title: string;
  brief: string;
  date?: string | null | undefined;
  pillar?: string | null | undefined;
  planId?: string | null | undefined;
  /** The post's caption (the series category inference reads it too). */
  caption?: string | null | undefined;
  /** The cheap category call (craft/series-category.ts); absent: the keyword guess. */
  categoryModel?: CategoryModel | null | undefined;
  signal: AbortSignal;
  /** Test seam: the bezels on this Mac. */
  library?: DeviceFrameLibrary | undefined;
  /** Test seam: the slot (default: the stored series profile, craft/series-slot.ts). */
  slot?: SeriesSlotContext | null | undefined;
}

/**
 * The series-driven device frame rule of a new post (see the top), or null: no slot, its family
 * shows no phone, or neither form can be made (logged; the job goes on).
 */
export async function seriesDeviceFrameRule(
  deps: DeviceRuleDeps,
  input: SeriesDeviceInput,
): Promise<DeviceFrameRule | null> {
  const { signal } = input;
  const slot =
    input.slot !== undefined
      ? input.slot
      : await loadSeriesSlot({
          api: deps.api,
          brandId: input.brandId,
          contentId: input.contentId,
          contentType: input.contentType,
          title: input.title,
          brief: input.brief,
          date: input.date ?? null,
          pillar: input.pillar ?? null,
          planId: input.planId ?? null,
          caption: input.caption ?? null,
          categoryModel: input.categoryModel ?? null,
          posts: [],
          imageMaxBytes: deps.settings.imageMaxBytes,
          signal,
          storedOnly: true,
          log: (line) => deps.logger.warn(line),
        });
  if (!slot) return null;
  // The engine's craft session reuses this slot (no second read of the series).
  rememberSeriesSlot(signal, input.contentId, slot);
  const request = seriesDeviceRequest(slot.slot, undefined);
  if (!request) return null;
  const library = input.library ?? deviceFrames();
  const style = await familyDeviceStyle(deps, slot, signal);
  if (style.style !== "bezel") {
    const mockups = await pickPhoneMockups(deps, {
      brandId: input.brandId,
      topic: `${input.title} ${input.brief}`,
      style,
      signal,
    });
    if (mockups.length) {
      const frame =
        findDeviceFrame({ model: request.model, colour: request.colour }, library.available) ??
        findDeviceFrame({}, DEVICE_FRAMES);
      return {
        mode: "required",
        source: "series",
        model: null,
        colour: null,
        orientation: null,
        frame,
        screens: [],
        exactScreens: false,
        available: library.available,
        form: "mockup",
        mockups,
        mockupPlacement: style.placement,
      };
    }
  }
  try {
    return await resolveDeviceFrameRule(deps, {
      brandId: input.brandId,
      request,
      revision: false,
      signal,
      library,
    });
  } catch (error) {
    signal.throwIfAborted();
    deps.logger.warn(`series device frame not used: ${(error as Error).message}`);
    return null;
  }
}
