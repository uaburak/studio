/**
 * Faz S follow-up (live check 2026-11-25): a chat draft's category is known BEFORE the design
 * (series-category.ts: plan pillar, title, song pattern, a cheap cached model call, keyword
 * fallback), so the slot's category → family rule fires; the family's defining features are in
 * the brief and a cover that lands in another family is a deterministic P0 (series-slot.ts
 * `seriesFamilyIssues`, measured by the S1 extractor on canvas facts, the Wecra review, a lint
 * report); the offline report and the generator share one batch rule that never counts a
 * deleted draft.
 */
import {
  type BrandSeriesProfile,
  buildSeriesProfile,
  type SeriesPostFeatures,
  type SeriesProfileData,
} from "@studio/contract";
import type { LintReport } from "@studio/design-kit/lint";
import { afterEach, describe, expect, it } from "vitest";
import { BudgetExceededError } from "../src/ai/policy.ts";
import type { StudioApi } from "../src/api.ts";
import type { SeriesSlide } from "../src/generate/craft/series.ts";
import {
  type CategoryModel,
  clearSeriesCategoryCache,
  inferSeriesCategory,
  isSongPost,
  keywordCategory,
  MODEL_MIN_CONFIDENCE,
} from "../src/generate/craft/series-category.ts";
import {
  slideFromCanvasReview,
  slideFromLintReport,
} from "../src/generate/craft/series-measure.ts";
import {
  BATCH_WINDOW_MS,
  draftBatchBefore,
  familyDefinition,
  isSeriesFamilyIssue,
  loadSeriesSlot,
  resolveSeriesSlot,
  type SeriesSlotContext,
  seriesFamilyIssues,
  seriesSlotBlock,
} from "../src/generate/craft/series-slot.ts";
import { recordVersionDesign } from "../src/generate/handler.ts";

const NOW = "2026-11-25T10:00:00.000Z";
const SETTINGS = { disabledFamilies: [], rhythm: "auto" as const, customGrounds: [] };

type Kind = "feature" | "song" | "tip" | "community";
const PLAN: { kind: Kind; title: string; caption: string }[] = [
  {
    kind: "feature",
    title: "Otomatik kaydırma",
    caption: "Ekran kendiliğinden kayar, uygulama seni takip eder.",
  },
  { kind: "song", title: "Barış Manço – Gülpembe", caption: "Ton Am; Am, Dm, E akorları." },
  {
    kind: "tip",
    title: "Akor geçişi",
    caption: "İki akor arasında temiz geçiş için parmak tekniği.",
  },
  {
    kind: "community",
    title: "Bu hafta ne çalıyorsun?",
    caption: "Herkes yazsın, birlikte çalalım.",
  },
  {
    kind: "feature",
    title: "Repertuar listeleri",
    caption: "Listeni kur, uygulamada tek dokunuşla aç.",
  },
  { kind: "song", title: "Yalın – Keşke", caption: "Ton Em; Em, C, G, D akorları." },
  { kind: "tip", title: "Ritim kalıbı", caption: "Temel ritim tekniği: pratik yap, doğru say." },
  {
    kind: "community",
    title: "Gitaristleri keşfet",
    caption: "Topluluğa katıl, herkesin çaldığını gör.",
  },
  { kind: "feature", title: "Gece modu", caption: "Karanlık ekran modu gözünü yormaz." },
  { kind: "song", title: "Pinhani – Dön Bak Dünyaya", caption: "Ton Bm; Bm, G, D, A akorları." },
  { kind: "tip", title: "Kolay barre", caption: "Barre tekniği için parmak pratiği." },
  { kind: "community", title: "Şarkını paylaş", caption: "Herkes kendi şarkısını eklesin." },
];
const LABEL: Record<Kind, string> = {
  feature: "Özellik",
  song: "Bu haftanın şarkısı",
  tip: "İpucu",
  community: "Topluluk",
};

function feature(i: number): SeriesPostFeatures {
  const p = PLAN[i] as (typeof PLAN)[number];
  const category = LABEL[p.kind];
  return {
    contentId: `c${String(i).padStart(2, "0")}`,
    version: 1,
    title: `${String(i + 1).padStart(2, "0")} · ${category} · ${p.title}`,
    type: "post",
    status: "scheduled",
    at: new Date(Date.UTC(2026, 11, 1 + i, 17)).toISOString(),
    dated: true,
    source: "canvas",
    ground: i % 2 ? "dark" : "light",
    groundColor: i % 2 ? "#0A0A0A" : "#ECECEE",
    colors: [],
    device: { present: p.kind === "feature", model: p.kind === "feature" ? "iPhone" : null },
    photo: false,
    textDensity: "low",
    textChars: 60,
    headline: { form: p.kind === "song" ? "single" : "stack", place: "top" },
    category,
    categorySource: "title",
    archetype: null,
    slides: 1,
    thumbnailAssetId: `thumb_${i}`,
    vision: false,
    family: null,
  };
}

const PROFILE: SeriesProfileData = buildSeriesProfile(
  PLAN.map((_, i) => feature(i)),
  {
    now: new Date(NOW),
    captions: new Map(PLAN.map((p, i) => [`c${String(i).padStart(2, "0")}`, p.caption])),
  },
);

const signal = () => new AbortController().signal;

afterEach(() => clearSeriesCategoryCache());

describe("the category before the design (series-category.ts)", () => {
  it("has the families and category rules the slot needs", () => {
    expect(PROFILE.families.map((f) => f.id).sort()).toEqual(
      ["device", "graphic-single-top", "graphic-stack-top"].sort(),
    );
    expect(PROFILE.rhythm.filter((r) => r.kind === "category").map((r) => r.category)).toEqual(
      expect.arrayContaining(["Özellik", "Bu haftanın şarkısı", "Topluluk"]),
    );
  });

  it("knows a song post: 'Bu haftanın şarkısı: …' and 'Artist – Song: Ton Em; …'", () => {
    expect(isSongPost({ title: "Bu haftanın şarkısı: Duman", brief: "" })).toBe(true);
    expect(
      isSongPost({
        title: "Şebnem Ferah – Bu Aşk Fazla Sana",
        brief: "Şebnem Ferah – Bu Aşk Fazla Sana: Ton Am; Am, Dm, G, C akorları.",
      }),
    ).toBe(true);
    expect(
      isSongPost({
        title: "Duman – Belki Alışman Lazım",
        brief: "Em, G, D ve Am akorlarıyla doğrudan açık çalın.",
      }),
    ).toBe(true);
    // A dash alone (no key, no chords) is not a song; a feature post is not either.
    expect(isSongPost({ title: "Gituar – yeni sürüm", brief: "Uygulamada yeni ekranlar." })).toBe(
      false,
    );
    expect(
      isSongPost({
        title: "Repertuar Paylaşımı",
        brief: "Repertuar Paylaşımı: Repertuarını kur ve tek linkle paylaş.",
      }),
    ).toBe(false);
  });

  it("takes the plan's pillar, then the title, then a song — without a model call", async () => {
    let calls = 0;
    const model: CategoryModel = async () => {
      calls++;
      return { category: "İpucu", confidence: 1, reason: "" };
    };
    const infer = (post: { title: string; brief: string; pillar?: string }) =>
      inferSeriesCategory({ profile: PROFILE, contentId: "x", post, model, signal: signal() });
    expect(await infer({ title: "Akora dokun", brief: "", pillar: "Özellik" })).toMatchObject({
      category: "Özellik",
      source: "plan",
    });
    expect(await infer({ title: "31 · Topluluk · Soru", brief: "" })).toMatchObject({
      category: "Topluluk",
      source: "title",
    });
    expect(
      await infer({
        title: "Mor ve Ötesi – Cambaz",
        brief: "Mor ve Ötesi – Cambaz: Ton Bm; Bm, G, D, A akorları.",
      }),
    ).toMatchObject({ category: "Bu haftanın şarkısı", source: "song" });
    expect(calls).toBe(0);
  });

  it("asks the model for a chat draft (examples as context), caches it, and the slot gets the phone family", async () => {
    const seen: string[] = [];
    let calls = 0;
    const model: CategoryModel = async (req) => {
      calls++;
      seen.push(req.content.map((b) => (b.type === "text" ? b.text : "")).join("\n"));
      expect(req.schema).toMatchObject({
        properties: { category: { enum: expect.arrayContaining(["Özellik", null]) } },
      });
      return { category: "Özellik", confidence: 0.9, reason: "presents an app feature" };
    };
    const post = {
      title: "Repertuar Paylaşımı",
      brief: "Repertuar Paylaşımı: Repertuarını kur ve tek linkle paylaş.",
    };
    const a = await inferSeriesCategory({
      profile: PROFILE,
      contentId: "new_1",
      post,
      model,
      signal: signal(),
    });
    const b = await inferSeriesCategory({
      profile: PROFILE,
      contentId: "new_1",
      post,
      model,
      signal: signal(),
    });
    expect(a).toMatchObject({ category: "Özellik", source: "model", confidence: 0.9 });
    expect(b).toEqual(a);
    expect(calls).toBe(1);
    // The brand's categories with their own example titles, the post as data.
    expect(seen[0]).toContain('"Özellik"');
    expect(seen[0]).toContain('"03 · İpucu · Akor geçişi"');
    expect(seen[0]).toContain("title: Repertuar Paylaşımı");
    const slot = resolveSeriesSlot(PROFILE, SETTINGS, {
      contentId: "new_1",
      type: "post",
      before: 0,
      category: a?.category ?? null,
    });
    expect(slot?.family).toMatchObject({ id: "device", device: true });
  });

  it("falls back to the keyword guess: model below the threshold, model refused by the budget, no model", async () => {
    const post = {
      title: "Kişisel Repertuar Listeleri",
      brief: "Kişisel Repertuar Listeleri: En sevdiğin şarkıları uygulamada tek listede topla.",
    };
    const low: CategoryModel = async () => ({
      category: "Topluluk",
      confidence: MODEL_MIN_CONFIDENCE - 0.2,
      reason: "",
    });
    const broke: CategoryModel = async () => {
      throw new BudgetExceededError(10, 10);
    };
    const logs: string[] = [];
    for (const [i, model] of [low, broke, null].entries()) {
      clearSeriesCategoryCache();
      const got = await inferSeriesCategory({
        profile: PROFILE,
        contentId: `k${i}`,
        post,
        model,
        signal: signal(),
        log: (l) => logs.push(l),
      });
      expect(got).toMatchObject({ category: "Özellik", source: "keyword" });
    }
    expect(logs.join("\n")).toContain("skipped (budget)");
    expect(logs.join("\n")).toContain("under 0.6");
  });

  it("gives no category when no keyword leads (no weak guess decides the family)", () => {
    expect(
      keywordCategory(PROFILE.categories, { title: "Merhaba", brief: "Yeni bir hafta başlıyor." }),
    ).toBeNull();
    expect(
      keywordCategory(PROFILE.categories, {
        title: "Herkes katılsın",
        brief: "Herkes katılsın: bu hafta birlikte çalalım, yorumlara yaz.",
      }),
    ).toMatchObject({ category: "Topluluk", source: "keyword" });
  });

  it("loads the slot with the inferred category: the brief names the badge and the family's features", async () => {
    const stored: BrandSeriesProfile = {
      brandId: "brand_1",
      profile: PROFILE,
      settings: SETTINGS,
      next: null,
      updatedAt: NOW,
    };
    const api = {
      client: {
        brandSeries: { get: async () => stored, refresh: async () => ({}) },
        contents: {
          get: async () => ({ id: "new_2", createdAt: NOW }),
          list: async () => ({ items: [] }),
        },
      },
    } as unknown as StudioApi;
    const ctx = await loadSeriesSlot({
      api,
      brandId: "brand_1",
      contentId: "new_2",
      contentType: "post",
      title: "Duman – Belki Alışman Lazım",
      brief: "Duman – Belki Alışman Lazım: Em, G, D ve Am akorlarıyla açık çalın.",
      posts: [],
      imageMaxBytes: 1,
      signal: signal(),
      categoryModel: async () => {
        throw new Error("a song post never asks the model");
      },
    });
    expect(ctx?.category).toMatchObject({ category: "Bu haftanın şarkısı", source: "song" });
    expect(ctx?.slot.family).toMatchObject({ id: "graphic-single-top" });
    const block = seriesSlotBlock(ctx as SeriesSlotContext) ?? "";
    expect(block).toContain('Category: "Bu haftanın şarkısı"');
    expect(block).toContain("category badge");
    expect(block).toContain("ONE single line in the top third");
    expect(block).toContain("never let it wrap");
    expect(block).toContain('NOT "Grafik · çok satırlı başlık"');
  });
});

// --- the family check ---------------------------------------------------------------------------

/** A cover with a headline of `lines` lines at `y`, and a small line under it. */
function cover(lines: number, y = 120, extra: Partial<SeriesSlide> = {}): SeriesSlide {
  return {
    engine: "canvas",
    frame: { width: 1080, height: 1350, background: "#ECECEE" },
    texts: [
      {
        family: "Archivo",
        style: "Bold",
        size: 96,
        color: "#0A0A0A",
        box: { x: 80, y, w: 920, h: 115 * lines },
        chars: 30,
        lines,
      },
      {
        family: "Archivo",
        style: "Regular",
        size: 36,
        color: "#0A0A0A",
        box: { x: 80, y: y + 140 * lines, w: 920, h: 44 },
        chars: 40,
        lines: 1,
      },
    ],
    logos: [],
    fills: [],
    named: [],
    images: [],
    ...extra,
  };
}

function songSlot(): Pick<SeriesSlotContext, "slot" | "profile" | "settings"> {
  const slot = resolveSeriesSlot(PROFILE, SETTINGS, {
    contentId: "song_new",
    type: "post",
    before: 0,
    category: "Bu haftanın şarkısı",
  });
  if (!slot) throw new Error("no slot");
  return { slot, profile: PROFILE, settings: SETTINGS };
}

describe("the series family check (P0)", () => {
  it("flags a stacked headline where the family needs one line at the top", () => {
    const issues = seriesFamilyIssues(songSlot(), cover(3));
    expect(issues).toHaveLength(1);
    expect(isSeriesFamilyIssue(issues[0] as string)).toBe(true);
    expect(issues[0]).toContain('reads as the family "Grafik · çok satırlı başlık"');
    expect(issues[0]).toContain("the headline wraps onto several lines");
    expect(issues[0]).toContain('requires "Grafik · Bu haftanın şarkısı"');
    expect(issues[0]).toContain("onto one line");
    expect(seriesFamilyIssues(songSlot(), cover(1))).toEqual([]);
  });

  it("flags a phone frame on a graphic family; leaves free slots, phone families and unread covers alone", () => {
    const phone = cover(1, 120, {
      images: [{ name: "iPhone", box: { x: 200, y: 400, w: 600, h: 900 } }],
    });
    expect(seriesFamilyIssues(songSlot(), phone)[0]).toContain("a phone-frame post");
    const free = { ...songSlot(), slot: { ...songSlot().slot, family: null } };
    expect(seriesFamilyIssues(free, cover(3))).toEqual([]);
    const device = resolveSeriesSlot(PROFILE, SETTINGS, {
      contentId: "f_new",
      type: "post",
      before: 0,
      category: "Özellik",
    });
    expect(device?.family?.id).toBe("device");
    expect(
      seriesFamilyIssues(
        { slot: device as NonNullable<typeof device>, profile: PROFILE, settings: SETTINGS },
        cover(3),
      ),
    ).toEqual([]);
    expect(seriesFamilyIssues(songSlot(), null)).toEqual([]);
  });

  it("measures the Wecra review the same way (laid-out lines, hidden layers, phone mockup groups)", () => {
    const review = (lines: number) => ({
      slide: 1,
      width: 1080,
      height: 1350,
      background: "#ECECEE",
      layers: [
        {
          id: "9:2",
          name: "Başlık",
          type: "text",
          parent: null,
          box: [80, 120, 920, 115 * lines],
          text: {
            characters: "Duman – Belki Alışman Lazım",
            font: "Archivo Bold",
            size: 96,
            color: "#0A0A0A",
            lines,
          },
        },
        {
          id: "9:3",
          name: "Gizli",
          type: "text",
          parent: null,
          hidden: true,
          box: [80, 900, 920, 300],
          text: { characters: "x", font: "A", size: 200, lines: 1 },
        },
      ],
    });
    const stacked = slideFromCanvasReview(review(2));
    expect(stacked?.texts).toHaveLength(1);
    expect(seriesFamilyIssues(songSlot(), stacked)).toHaveLength(1);
    expect(seriesFamilyIssues(songSlot(), slideFromCanvasReview(review(1)))).toEqual([]);
    const mockup = slideFromCanvasReview({
      ...review(1),
      layers: [
        ...review(1).layers,
        { id: "9:5", name: "Telefon", type: "frame", parent: null, box: [200, 400, 600, 900] },
        {
          id: "9:6",
          name: "Ekran",
          type: "image",
          parent: "9:5",
          box: [220, 420, 560, 860],
          fills: ["image(fit)"],
        },
      ],
    });
    expect(mockup?.images?.[0]?.name).toBe("Telefon");
    expect(seriesFamilyIssues(songSlot(), mockup)[0]).toContain("phone-frame");
    expect(slideFromCanvasReview({ slide: 1 })).toBeNull();
  });

  it("measures an HTML / SVG cover from its render report", () => {
    const report = {
      artboard: { width: 1080, height: 1350 },
      layers: [
        {
          id: "headline",
          type: "text",
          role: "headline",
          parent: null,
          visible: true,
          rect: { x: 80, y: 120, w: 920, h: 345 },
          text: {
            lines: 3,
            fontSize: 96,
            minFontSize: 96,
            weight: "700",
            family: "Archivo",
            color: "#0a0a0a",
            textRect: { x: 80, y: 120, w: 920, h: 345 },
            chars: 30,
          },
        },
      ],
    } as unknown as LintReport;
    const slide = slideFromLintReport(report, "html");
    expect(slide.texts[0]).toMatchObject({ size: 96, lines: 3 });
    expect(seriesFamilyIssues(songSlot(), slide)).toHaveLength(1);
  });

  it("describes a family by what sets it apart", () => {
    const song = PROFILE.families.find((f) => f.id === "graphic-single-top");
    const text = familyDefinition(song as NonNullable<typeof song>, PROFILE.families);
    expect(text).toContain("NO phone frame");
    expect(text).toContain("ONE single line in the top third");
    expect(text).toContain(
      'NOT "Grafik · çok satırlı başlık" (a stack of several lines in the top third)',
    );
  });
});

// --- the batch, the version record ------------------------------------------------------------------

describe("the batch rule shared with the offline report", () => {
  it("never counts a deleted draft (nor a story, another status, or one made long before)", () => {
    const at = (s: number) => new Date(Date.parse(NOW) + s * 1000).toISOString();
    const drafts = [
      { id: "d1", type: "post", status: "draft", createdAt: at(0) },
      { id: "d2", type: "post", status: "draft", createdAt: at(1), deletedAt: at(100) },
      { id: "d3", type: "carousel", status: "in_review", createdAt: at(2) },
      { id: "d4", type: "story", status: "draft", createdAt: at(3) },
      { id: "d5", type: "post", status: "approved", createdAt: at(4) },
      { id: "d6", type: "post", status: "draft", createdAt: at(5) },
      { id: "old", type: "post", status: "draft", createdAt: at(-BATCH_WINDOW_MS / 1000 - 60) },
    ];
    const before = (id: string) =>
      draftBatchBefore(PROFILE, drafts, {
        id,
        createdAt: drafts.find((d) => d.id === id)?.createdAt as string,
      });
    expect(before("d1")).toBe(0);
    expect(before("d3")).toBe(1);
    expect(before("d6")).toBe(2);
    // Without the deletion the numbering moves by one (the report's old drift).
    expect(
      draftBatchBefore(
        PROFILE,
        drafts.map((d) => ({ ...d, deletedAt: null })),
        { id: "d6", createdAt: at(5) },
      ),
    ).toBe(3);
    // Consecutive places: d6 is two after d1.
    const slot = (id: string) =>
      resolveSeriesSlot(PROFILE, SETTINGS, {
        contentId: id,
        type: "post",
        before: before(id),
        category: null,
      });
    expect((slot("d6")?.position ?? 0) - (slot("d1")?.position ?? 0)).toBe(2);
    expect(slot("d1")?.ground?.value).not.toBe(slot("d3")?.ground?.value);
  });

  it("stores the inferred category on the version design (even without a direction)", async () => {
    const updates: { v: number; input: unknown }[] = [];
    const api = {
      client: {
        contents: {
          versions: {
            update: async (_id: string, v: number, input: unknown) => {
              updates.push({ v, input });
              return {};
            },
          },
        },
      },
    } as unknown as StudioApi;
    await recordVersionDesign(
      { api, logger: { warn: () => {} } as never },
      { jobId: "j", signal: signal() },
      {
        contentId: "c1",
        version: 2,
        design: { series: { slot: { category: "Özellik", categorySource: "model" } } },
      },
    );
    expect(updates).toEqual([
      {
        v: 2,
        input: {
          design: {
            direction: null,
            archetype: null,
            keyMove: null,
            category: "Özellik",
            categorySource: "model",
          },
        },
      },
    ]);
  });
});
