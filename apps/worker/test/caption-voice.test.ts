/**
 * I3–I6 (docs/PLAN-2026-11-25-seri-instagram.md) on the worker: the caption voice goes into every
 * prompt that carries the brand's VOICE (the slot's family / category voice, with exemplars), the
 * tone check rides along the fix passes and the stored caption is finished (fixable breaks fixed,
 * the rest noted), turned-off families never give the voice nor exemplars, image-only families
 * are referenced through their own newest posts, and the `brand.series_profile` job stores the
 * voice (one cached summary call) and asks for a first draft profile after an import.
 */
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  type Brand,
  type BrandSeriesProfile,
  buildSeriesProfile,
  type SeriesPostFeatures,
  type SeriesProfileData,
  seriesCaptionVoice,
} from "@studio/contract";
import sharp from "sharp";
import { afterEach, describe, expect, it } from "vitest";
import type { StudioApi } from "../src/api.ts";
import { summarizeCaptionVoice } from "../src/brand/caption-voice.ts";
import {
  createSeriesProfileHandler,
  queueDraftProfileAfterImport,
} from "../src/brand/series-profile.ts";
import { buildBrandContext, loadBrandContext } from "../src/generate/brand.ts";
import {
  attachCaptionVoice,
  captionVoiceForPost,
  captionVoiceIssues,
  finishCaption,
} from "../src/generate/craft/caption-voice.ts";
import { clearBrandSeriesCache } from "../src/generate/craft/references.ts";
import { clearSeriesMeasureCache } from "../src/generate/craft/series-measure.ts";
import {
  familyExamples,
  isImageOnlyFamily,
  type SeriesSlotContext,
} from "../src/generate/craft/series-slot.ts";
import { prepareCraft } from "../src/generate/craft/session.ts";
import { buildDesignSystemPrompt } from "../src/generate/prompt.ts";
import { svgSystemPrompt } from "../src/generate/svg/prompt.ts";

const NOW = "2026-11-25T10:00:00.000Z";
const SIZE = { width: 1080, height: 1350 };

const SEN = [
  "Akorları ezberlemeden çalabilirsin 🎸\n\nUygulamayı indir, ilk şarkını bugün çal.\n\n#gitar #gituar #akor",
  "Bu hafta hangi şarkıyı çalıyorsun? 🎶\n\nYorumlara yaz, listeye ekleyelim.\n\n#gitar #gituar #müzik",
  "Ritim tutmakta zorlanıyorsan metronomu dene 🥁\n\nHer gün 10 dakika yeter.\n\n#gitar #gituar #ritim",
];
const SIZ = [
  "Yeni ürünlerimizi keşfedin.\n\nDetaylar için profilimizdeki bağlantıya bakın.",
  "Siparişleriniz aynı gün kargoda.\n\nSorularınız için bize yazın.",
  "Hafta sonu indirimini kaçırmayın.\n\nMağazamıza bekliyoruz.",
];

function feature(i: number, over: Partial<SeriesPostFeatures> = {}): SeriesPostFeatures {
  const cats = ["Topluluk", "İlham", "Özellik", "İpucu"];
  const category = cats[i % 4] as string;
  return {
    contentId: `c${String(i).padStart(2, "0")}`,
    version: 1,
    title: `${String(i + 3).padStart(2, "0")} · ${category} · Konu ${i}`,
    type: "post",
    status: "published",
    at: new Date(Date.UTC(2026, 10, 1 + i, 17)).toISOString(),
    dated: true,
    source: "canvas",
    ground: i % 2 ? "dark" : "light",
    groundColor: i % 2 ? "#0A0A0A" : "#ECECEE",
    colors: [],
    device: { present: category === "Özellik", model: category === "Özellik" ? "iPhone" : null },
    photo: false,
    textDensity: "low",
    textChars: 60,
    headline: { form: "stack", place: "top" },
    category,
    categorySource: "title",
    archetype: null,
    slides: 1,
    thumbnailAssetId: `thumb_${i}`,
    vision: false,
    family: null,
    ...over,
  };
}

/** 12 posts: the phone-frame "Özellik" posts write "sen" with emoji, the others "siz" plain. */
function profileWithVoice(features = Array.from({ length: 12 }, (_, i) => feature(i))) {
  const base = buildSeriesProfile(features, { now: new Date(NOW) });
  const captions = new Map(
    base.posts.map((p, i) => [
      p.contentId,
      (p.category === "Özellik" ? SEN[i % 3] : SIZ[i % 3]) as string,
    ]),
  );
  return { ...base, voice: seriesCaptionVoice(base, captions) } as SeriesProfileData;
}

const PROFILE = profileWithVoice();

function stored(settings: Partial<BrandSeriesProfile["settings"]> = {}): BrandSeriesProfile {
  return {
    brandId: "brand_1",
    profile: PROFILE,
    settings: { disabledFamilies: [], rhythm: "auto", customGrounds: [], ...settings },
    next: null,
    updatedAt: NOW,
  };
}

const BRAND: Brand = {
  id: "brand_1",
  name: "Gituar",
  slug: "gituar",
  defaultLanguage: "tr",
  status: "active",
  createdAt: NOW,
  updatedAt: NOW,
} as Brand;

function neutralBrand() {
  return buildBrandContext({
    brand: BRAND,
    profile: null,
    api: {} as StudioApi,
    cacheDir: mkdtempSync(path.join(tmpdir(), "voice-brand-")),
  });
}

describe("caption voice in generation (I5)", () => {
  afterEach(() => {
    clearBrandSeriesCache();
    clearSeriesMeasureCache();
  });

  it("learns a voice per family from the profile", () => {
    expect(PROFILE.voice?.families.map((f) => f.key).sort()).toEqual(["device", "graphic"]);
    const device = PROFILE.voice?.families.find((f) => f.key === "device");
    expect(device?.voice.address.dominant).toBe("sen");
    expect(device?.voice.emoji.share).toBe(1);
  });

  it("attaches the post's voice to the brand's VOICE: every engine's prompt carries it", () => {
    const brand = neutralBrand();
    const base = brand.voice;
    const own = captionVoiceForPost(stored(), {
      contentId: "c02",
      type: "post",
      title: "",
      brief: "",
    });
    expect(own?.scope).toBe("family");
    expect(own?.familyId).toBe("device");
    attachCaptionVoice(brand, own);
    expect(brand.voice.startsWith(base)).toBe(true);
    expect(brand.voice).toContain("<caption_voice>");
    expect(brand.voice).toContain('Address the reader as "sen"');
    expect(buildDesignSystemPrompt(brand)).toContain("<caption_voice>");
    expect(
      svgSystemPrompt(brand, {
        title: "t",
        brief: "b",
        contentType: "post",
        platforms: ["instagram"],
        size: SIZE,
        slides: { min: 1, max: 1 },
        language: "tr",
        pictures: [],
      } as never),
    ).toContain('<exemplar n="1">');
    // Replaced, never stacked.
    const graphic = captionVoiceForPost(stored(), {
      contentId: "c01",
      type: "post",
      title: "",
      brief: "",
    });
    attachCaptionVoice(brand, graphic);
    expect(brand.voice.match(/<caption_voice>/g)?.length).toBe(1);
    expect(brand.voice).toContain('Address the reader as "siz"');
    attachCaptionVoice(brand, null);
    expect(brand.voice).toBe(base);
  });

  it("loadBrandContext with a post finds its voice in the stored profile", async () => {
    const api = {
      client: {
        brands: { get: async () => BRAND },
        brandProfiles: {
          current: async () => {
            throw Object.assign(new Error("none"), { status: 404 });
          },
        },
        brandSeries: { get: async () => stored() },
        contents: {
          get: async () => ({
            id: "draft_1",
            type: "post",
            title: "Yeni özellik: akor kitaplığı",
            brief: "Özellik postu",
            caption: "",
          }),
        },
      },
    } as unknown as StudioApi;
    const brand = await loadBrandContext({
      api,
      brandId: "brand_1",
      cacheDir: mkdtempSync(path.join(tmpdir(), "voice-load-")),
      contentId: "draft_1",
    });
    expect(brand.captionVoice?.category).toBe("Özellik");
    expect(brand.captionVoice?.familyId).toBe("device");
    expect(brand.voice).toContain("<caption_voice>");
    // Without the post (or a profile) nothing changes.
    const plain = await loadBrandContext({
      api,
      brandId: "brand_1",
      cacheDir: mkdtempSync(path.join(tmpdir(), "voice-load-")),
    });
    expect(plain.captionVoice).toBeUndefined();
  });

  it("checks the written caption and finishes it before it is stored", () => {
    const brand = neutralBrand();
    attachCaptionVoice(
      brand,
      captionVoiceForPost(stored(), { contentId: "c01", type: "post", title: "", brief: "" }),
    );
    // The siz voice uses no emoji and no hashtags.
    const issues = captionVoiceIssues(
      brand,
      "Yeni akor kitaplığını dene 🎸🎶\n\nHemen indir.\n\n#a #b #c #d #e",
    );
    expect(issues.join("\n")).toContain('use "siz"');
    expect(issues.join("\n")).toContain("emoji");
    expect(issues.join("\n")).toContain("hashtag");
    const done = finishCaption(
      brand,
      "Yeni akor kitaplığını keşfedin 🎸\n\nDetaylar profilimizde.\n\n#a #b #c #d #e",
    );
    expect(done.caption).toBe("Yeni akor kitaplığını keşfedin\n\nDetaylar profilimizde.\n\n#a #b");
    expect(done.fixed.length).toBe(2);
    expect(done.note).toContain("Açıklama tonuna göre düzeltildi");
    // A break that needs a writer stays a (non-fatal) note.
    const left = finishCaption(brand, "Yeni akor kitaplığını dene.\n\nHemen indir, bugün çal.");
    expect(left.caption).toBe("Yeni akor kitaplığını dene.\n\nHemen indir, bugün çal.");
    expect(left.note).toContain("hitap “sen”");
    // No voice: untouched, no note.
    expect(finishCaption(neutralBrand(), "Merhaba 🎸 #a")).toEqual({
      caption: "Merhaba 🎸 #a",
      note: null,
      fixed: [],
    });
  });

  it("the craft session gives the slot's family voice, never a turned-off family's", async () => {
    const png = new Uint8Array(
      await sharp({ create: { width: 40, height: 50, channels: 3, background: "#0A0A0A" } })
        .png()
        .toBuffer(),
    );
    const run = async (settings: Partial<BrandSeriesProfile["settings"]>) => {
      const api = {
        client: {
          brandKits: { get: async () => ({ samples: [] }) },
          brandSeries: { get: async () => stored(settings), refresh: async () => ({}) },
          contents: { list: async () => ({ items: [] }), versions: { get: async () => ({}) } },
        },
        downloadAsset: async () => ({ bytes: png, contentType: "image/png" }),
      } as unknown as StudioApi;
      const brand = neutralBrand();
      const s = await prepareCraft({
        switches: { directions: false, judge: false, references: true },
        caller: async () => ({ output: {} }),
        designEffort: "medium",
        api,
        stateDir: mkdtempSync(path.join(tmpdir(), "voice-state-")),
        imageMaxEdge: 512,
        imageMaxBytes: 1_000_000,
        jobId: "job_1",
        brandId: "brand_1",
        contentId: "content_new",
        label: "content-test",
        brief: {
          title: "Akora dokun",
          brief: "Uygulamada akora dokununca sesi duyarsın.",
          contentType: "post",
          slides: { min: 1, max: 1 },
          platforms: ["instagram"],
          size: SIZE,
          imageSlot: "none",
          imageBrief: null,
          instructions: null,
          pictures: [],
          language: "tr",
          date: null,
          pillar: "Özellik",
        },
        brand,
        revision: false,
        groupParts: [],
        signal: new AbortController().signal,
        log: () => {},
      });
      return { s, brand };
    };
    const on = await run({});
    expect(on.s.seriesSlot?.family?.id).toBe("device");
    expect(on.brand.captionVoice).toMatchObject({ scope: "family", familyId: "device" });
    expect(on.s.trace({ judgement: null, judged: [] })).toMatchObject({
      captionVoice: { scope: "family", family: "device" },
    });

    const off = await run({ disabledFamilies: ["device"] });
    expect(off.s.seriesSlot?.family?.id ?? null).not.toBe("device");
    expect(off.brand.captionVoice?.familyId ?? null).not.toBe("device");
    expect(off.brand.captionVoice?.exemplars.some((e) => e.familyId === "device")).toBe(false);
    // The emoji-led "sen" captions of the turned-off family are not shown as exemplars.
    const shown = off.brand.voice.split("Exemplary captions")[1] ?? "";
    expect(shown).not.toContain("🎸");
    expect(off.brand.voice).not.toContain('Address the reader as "sen"');
  });
});

describe("image-only families (I5 / I6)", () => {
  it("are referenced through more of their own newest posts", () => {
    // Instagram imports: photo posts read from their pixels.
    const photos = Array.from({ length: 8 }, (_, i) =>
      feature(i, {
        source: "image",
        vision: true,
        photo: true,
        ground: "photo",
        device: { present: false, model: null },
        headline: null,
        category: "İlham",
      }),
    );
    const profile = profileWithVoice(photos);
    const family = profile.families[0];
    expect(family?.kind).toBe("photo");
    expect(isImageOnlyFamily(profile, family?.id ?? "")).toBe(true);
    const ctx = {
      slot: {
        position: 9,
        at: null,
        previous: null,
        next: null,
        category: "İlham",
        ground: null,
        family: {
          id: family?.id ?? "",
          name: family?.name ?? "",
          kind: "photo",
          device: false,
          deviceModel: null,
          confidence: 1,
          reason: "",
          rule: null,
        },
      },
      profile,
      settings: { disabledFamilies: [], rhythm: "auto", customGrounds: [] },
      before: 0,
      source: "stored",
    } as SeriesSlotContext;
    const refs = familyExamples(ctx);
    expect(refs.map((r) => r.assetId)).toEqual(["thumb_7", "thumb_6", "thumb_5", "thumb_4"]);
    expect(isImageOnlyFamily(PROFILE, "device")).toBe(false);
  });
});

describe("brand.series_profile job: the voice (I3) and the first draft (I4)", () => {
  const imported = Array.from({ length: 4 }, (_, i) => ({
    id: `ig${i}`,
    brandId: "b1",
    type: "post",
    title: `Instagram ${i}`,
    status: "published",
    caption: SEN[i % 3] as string,
    currentVersion: { id: `v${i}`, version: 1, contentHash: "h" },
    approval: null,
    createdAt: NOW,
    updatedAt: NOW,
  }));
  const photoHtml =
    '<!doctype html><html><body><main data-artboard style="width:1080px;height:1350px"><img data-layer="photo" data-type="image" data-role="background" src="/media/a.jpg" style="position:absolute;left:0;top:0;width:1080px;height:1350px"></main></body></html>';

  async function runJob(options: {
    reason: "import" | "approval";
    previousVoice?: SeriesProfileData["voice"];
    profiles?: number;
    caller?: (req: unknown) => Promise<{ output: unknown; model: string }>;
  }) {
    const png = new Uint8Array(
      await sharp({ create: { width: 40, height: 50, channels: 3, background: "#2A6B3F" } })
        .jpeg()
        .toBuffer(),
    );
    let storedProfile: SeriesProfileData | null = null;
    const created: unknown[] = [];
    const api = {
      client: {
        contents: {
          list: async (q: { status: string }) => ({
            items: q.status === "published" ? imported : [],
            nextCursor: null,
          }),
          versions: {
            get: async () => ({
              version: 1,
              design: null,
              slides: [{ html: photoHtml, width: 1080, height: 1350, renderedAssetId: "img" }],
            }),
          },
          performance: async (id: string) => ({
            totals: { reach: 100, likes: id === "ig2" ? 60 : 5 },
          }),
          get: async (id: string) => imported.find((c) => c.id === id),
        },
        schedules: {
          list: async () => ({
            items: imported.map((c, i) => ({
              contentId: c.id,
              status: "published",
              scheduledAt: new Date(Date.UTC(2026, 9, 1 + i)).toISOString(),
              publishedAt: new Date(Date.UTC(2026, 9, 1 + i)).toISOString(),
            })),
            nextCursor: null,
          }),
        },
        plans: { list: async () => ({ items: [], nextCursor: null }) },
        brands: { get: async () => ({ name: "Gituar" }) },
        brandSeries: {
          get: async () => ({
            profile: options.previousVoice ? { posts: [], voice: options.previousVoice } : null,
            settings: { disabledFamilies: [] },
          }),
          put: async (_b: string, input: { profile: SeriesProfileData }) => {
            storedProfile = input.profile;
            return {};
          },
        },
        brandProfiles: {
          list: async () => ({
            items: Array.from({ length: options.profiles ?? 0 }, () => ({})),
            nextCursor: null,
          }),
        },
        brandKits: {
          get: async () => ({ samples: [], logos: [], fonts: [], palette: [] }),
        },
        jobs: {
          list: async () => ({ items: [], nextCursor: null }),
          create: async (input: unknown) => {
            created.push(input);
            return { id: "job_analyze" };
          },
        },
      },
      downloadAsset: async () => ({ bytes: png, contentType: "image/jpeg" }),
    };
    let calls = 0;
    const handler = createSeriesProfileHandler({
      api,
      settings: { parentEnv: {}, imageMaxBytes: 1_000_000 },
      health: () => ({ state: "signed_out" }),
      seriesSettleMs: 0,
      voiceSummaryCaller: options.caller
        ? async (req: unknown) => {
            calls++;
            return (options.caller as NonNullable<typeof options.caller>)(req);
          }
        : null,
    } as never);
    const out = (await handler.run({ reason: options.reason }, {
      jobId: "job_1",
      job: { id: "job_1", brandId: "b1" },
      attempt: 1,
      workerId: "mac",
      signal: new AbortController().signal,
      progress: () => {},
      log: () => {},
    } as never)) as Record<string, unknown>;
    return { out, stored: storedProfile as SeriesProfileData | null, created, calls };
  }

  it("stores the voice with the best-performing exemplars and one summary call", async () => {
    const summary = async () => ({
      output: { overall: "Samimi, sen diliyle yaz.", families: [], categories: [] },
      model: "flash-lite",
    });
    const first = await runJob({ reason: "approval", caller: summary });
    const voice = first.stored?.voice;
    expect(voice?.overall?.captioned).toBe(4);
    expect(voice?.overall?.address.dominant).toBe("sen");
    expect(voice?.overall?.exemplars[0]?.contentId).toBe("ig2");
    expect(voice?.overall?.exemplars[0]?.metric).toBe("rate");
    expect(voice?.summary).toMatchObject({
      overall: "Samimi, sen diliyle yaz.",
      hash: voice?.hash,
    });
    expect(first.calls).toBe(1);
    expect(first.out).toMatchObject({ voice: { captioned: 4, summary: true, withMetrics: 4 } });
    expect(first.created).toEqual([]);
    // The same voice again: the stored summary is kept, no call.
    const again = await runJob({ reason: "approval", caller: summary, previousVoice: voice });
    expect(again.calls).toBe(0);
    expect(again.stored?.voice?.summary?.overall).toBe("Samimi, sen diliyle yaz.");
  });

  it("asks for a first draft profile after an import into a brand without one", async () => {
    const fresh = await runJob({ reason: "import" });
    expect(fresh.created).toEqual([
      expect.objectContaining({
        type: "brand.analyze",
        brandId: "b1",
        payload: expect.objectContaining({ autoApprove: false }),
      }),
    ]);
    expect(fresh.out).toMatchObject({ draftProfileJobId: "job_analyze" });
    // A brand with a profile (any status) is left alone.
    expect((await runJob({ reason: "import", profiles: 1 })).created).toEqual([]);
  });

  it("does not queue a draft with too few imported posts or a filled kit", async () => {
    const signal = new AbortController().signal;
    const posts = [feature(0, { source: "image" })];
    expect(
      await queueDraftProfileAfterImport({ api: {} as StudioApi }, "b1", { posts }, signal),
    ).toBeNull();
    const many = Array.from({ length: 4 }, (_, i) => feature(i, { source: "image" }));
    const api = {
      client: {
        brandProfiles: { list: async () => ({ items: [] }) },
        brandKits: { get: async () => ({ samples: [{}], logos: [], fonts: [], palette: [] }) },
      },
    } as unknown as StudioApi;
    expect(await queueDraftProfileAfterImport({ api }, "b1", { posts: many }, signal)).toBeNull();
  });

  it("keeps the stored summary when the model cannot run (budget, failure)", async () => {
    const voice = PROFILE.voice;
    if (!voice) throw new Error("no voice");
    const old = {
      hash: "old",
      overall: "Eski özet",
      families: [],
      categories: [],
      model: null,
      at: NOW,
    };
    const res = await summarizeCaptionVoice({
      voice,
      previous: { ...voice, summary: old },
      caller: async () => {
        throw new Error("budget");
      },
      brandName: "Gituar",
      label: "t",
      signal: new AbortController().signal,
    });
    expect(res.voice.summary).toEqual(old);
    expect(res.voice.hash).not.toBe("old");
  });
});
