/*
 * Ürün postu şablonu (Bölge şablonu, wecra/post-template.ts): ürünlü yeni bir Wecra postu tasarım
 * döngüsüne girmez; içerik planı (tek yapılandırılmış model cevabı) → katmanlar kodla tuvalde →
 * metinler gerçek satırlarına sığdırılır → Fade metin bloğunun gerçek altına göre → ürün kutusu
 * (bölge) gerçek katman kutularından → görsel işi (zone, 3:4, ton) → onaylanınca Picture'a. Modeller
 * ve tuval sahte: ücretli çağrı yok.
 */
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  type Asset,
  type BrandKit,
  type BrandProduct,
  type Content,
  DEFAULT_POST_LAYOUT,
  fitLogoBox,
  type Job,
  type JobCreate,
  type PostBox,
} from "@studio/contract";
import { type CanvasNode, canvasSlideHtml } from "@studio/design-kit/canvas";
import sharp from "sharp";
import { describe, expect, it } from "vitest";
import { canvasFacts, textOf } from "../../../packages/design-kit/test/canvas-fixture.ts";
import { loadAgentSettings } from "../src/agent.ts";
import { slotImageConsentDetail } from "../src/chat/tools.ts";
import { ClaudeGate } from "../src/claude/gate.ts";
import type { ClaudeCallOptions, ClaudeCallResult, ClaudeRunner } from "../src/claude/runner.ts";
import { type ContentGenerateDeps, createContentGenerateHandler } from "../src/generate/handler.ts";
import type { SlideRenderer } from "../src/generate/pipeline.ts";
import { slotImagePrompt } from "../src/generate/slot-images.ts";
import {
  clipText,
  contentPlanPrompt,
  fitPostTexts,
  footerLogoBoxes,
  groundedScene,
  hasOrphan,
  isProfileLogo,
  logoFamily,
  logoFor,
  logoWarnings,
  MAX_BALANCE_TRIES,
  orderFooterLogos,
  POST_PICTURE_PLACEHOLDER,
  plannedFadeStops,
  postFrameFills,
  postLayerNodes,
  readContentPlan,
  type SeenLayer,
  settingHint,
  type TemplateLogo,
  templatePictureOf,
  topLogoBox,
  usesPostTemplate,
} from "../src/generate/wecra/post-template.ts";
import { silentLogger } from "../src/log.ts";
import type { JobContext } from "../src/registry.ts";
import { createFakeApi, type FakeApiState, fakeBrand, NOW } from "./fake-api.ts";

const L = DEFAULT_POST_LAYOUT;

const LOGOS: TemplateLogo[] = [
  {
    assetId: "logo_partner",
    label: "Partner Agro · renkli",
    on: "light",
    width: 390,
    height: 128,
    svg: true,
  },
  {
    assetId: "logo_corteva_w",
    label: "Corteva biologicals · beyaz",
    on: "dark",
    width: 392,
    height: 130,
    svg: true,
  },
  {
    assetId: "logo_corteva_b",
    label: "Corteva biologicals · siyah",
    on: "light",
    width: 392,
    height: 130,
    svg: true,
  },
];

// --- the pure parts --------------------------------------------------------------------------------

describe("hangi postlar şablonla kurulur", () => {
  const base = { engine: "wecra" as const, imageSlot: "ai_generate" as const };
  it("yalnızca ürünlü, yeni, AI sahneli tek Wecra postu", () => {
    expect(usesPostTemplate(base, "post", ["p"])).toBe(true);
    expect(usesPostTemplate({ ...base, engine: "html" }, "post", ["p"])).toBe(false);
    expect(usesPostTemplate(base, "carousel", ["p"])).toBe(false);
    expect(usesPostTemplate(base, "story", ["p"])).toBe(false);
    expect(usesPostTemplate(base, "post", [])).toBe(false);
    expect(usesPostTemplate({ ...base, imageSlot: "user_upload" as never }, "post", ["p"])).toBe(
      false,
    );
    expect(usesPostTemplate({ ...base, baseVersion: 2 }, "post", ["p"])).toBe(false);
    expect(usesPostTemplate({ ...base, template: { id: "t" } as never }, "post", ["p"])).toBe(
      false,
    );
  });
});

describe("logolar: zemine göre sürüm", () => {
  it("aynı ailenin koyu zemin sürümünü bulur; yoksa logonun kendisi", () => {
    expect(logoFamily("Corteva biologicals · beyaz")).toBe(
      logoFamily("Corteva biologicals (siyah)"),
    );
    expect(logoFor(LOGOS, "logo_corteva_b", "dark")).toBe("logo_corteva_w");
    expect(logoFor(LOGOS, "logo_corteva_w", "light")).toBe("logo_corteva_b");
    expect(logoFor(LOGOS, "logo_partner", "dark")).toBe("logo_partner");
  });
});

describe("içerik planı (model cevabı kodla denetlenir)", () => {
  const read = (raw: unknown) =>
    readContentPlan(raw, { layout: L, logos: LOGOS, productNames: ["Sett"] });

  it("metinler sınırına kesilir, büyük harf Türkçe kurallarıyla, logolar koyu sürüme çevrilir", () => {
    const plan = read({
      layout: "campaign",
      theme: "dark",
      texts: {
        productNames: "Sett",
        headline: "iyi bir hasat için kalsiyum ve bor desteği şimdi seralarda",
        subline: "Meyve tutumunu destekler.",
        productName: "kullanılmaz",
      },
      logos: { left: "logo_partner", center: "logo_corteva_b", right: "logo_bilinmeyen" },
      scene: "A greenhouse at dusk.",
      caption: "Sett ile güçlü doku.",
      hashtags: ["sett"],
      rationale: "Mevsim mesajı.",
    });
    expect(plan.layout).toBe("campaign");
    expect(plan.theme).toBe("dark");
    expect(plan.texts.headline?.length).toBeLessThanOrEqual(L.styles.headline.maxChars);
    expect(plan.texts.headline).toBe("İYİ BİR HASAT İÇİN KALSİYUM VE BOR");
    expect(plan.texts.productName).toBeUndefined();
    expect(plan.logos).toEqual({ left: "logo_partner", center: "logo_corteva_w" });
    expect(plan.topLogo).toBeNull();
  });

  it("başlıksız kampanya ürün düzenine, adsız ürün düzeni ürünün adına döner; sol logo kendiliğinden", () => {
    const plan = read({ layout: "campaign", theme: "light", texts: {}, logos: {} });
    expect(plan.layout).toBe("product");
    expect(plan.texts.productName).toBe("SETT");
    expect(plan.logos.left).toBe("logo_corteva_w");
    expect(read("bozuk").layout).toBe("product");
  });

  it("metinsiz düzende üstte isteğe bağlı logo (temanın zeminine göre)", () => {
    const plan = read({ layout: "textless", theme: "light", logos: { top: "logo_corteva_w" } });
    expect(plan.texts).toEqual({});
    expect(plan.topLogo).toBe("logo_corteva_b");
  });

  it("kelimeyi ortadan bölmeden keser", () => {
    expect(clipText("Organik  sıvı gübre karışımı", 14)).toBe("Organik sıvı");
    expect(clipText("Tekkelimeuzun", 5)).toBe("Tekke");
  });
});

describe("katmanlar", () => {
  const plan = readContentPlan(
    {
      layout: "product",
      theme: "dark",
      texts: { productName: "Sett", productType: "Kalsiyum ve bor" },
      logos: { left: "logo_partner", center: "logo_corteva_w" },
    },
    { layout: L, logos: LOGOS, productNames: ["Sett"] },
  );

  it("Figma iskeleti: metinler, Footer (logolar FIT); resim ve geçiş karenin dolgusu", () => {
    const nodes = [
      null,
      null,
      ...postLayerNodes(L, plan, { fontFamily: "Matter", logos: LOGOS }),
    ] as Record<string, unknown>[];
    // No Picture / Fade layers: the frame's fills carry them (the tint, then the gradient).
    expect(nodes.slice(2).map((n) => n.name)).toEqual(["Product name", "Product type", "Footer"]);
    const fills = postFrameFills(plannedFadeStops(L, plan)) as unknown[];
    expect(fills[0]).toBe(POST_PICTURE_PLACEHOLDER);
    expect(fills[1]).toMatchObject({ type: "GRADIENT_LINEAR" });
    expect(postFrameFills(null)).toEqual([POST_PICTURE_PLACEHOLDER]);
    expect(nodes[2]).toMatchObject({
      characters: "SETT",
      x: 60,
      y: 150,
      width: 960,
      fontFamily: "Matter",
      fontStyle: "Bold",
      fontSize: 92,
      lineHeight: "100%",
      textAlignHorizontal: "CENTER",
      fills: "#FFFFFF",
    });
    expect(nodes[3]).toMatchObject({ fontStyle: "Medium", fontSize: 48, y: 282 });
    expect(nodes[4]).toMatchObject({ x: 59, y: 1309, width: 961, height: 65 });
    const children = nodes[4]?.children as Record<string, unknown>[];
    expect(children.map((c) => c.name)).toEqual(["Brand logo", "Manufacturer logo"]);
    expect(children[0]).toMatchObject({
      image: { assetId: "logo_partner", scaleMode: "FIT", fitLayer: "left" },
    });
    expect(children[1]).toMatchObject({ image: { fitLayer: "center" } });
    // No clipping wrapper: the strip itself never cuts a logo.
    expect(nodes[4]).toMatchObject({ clipsContent: false });
  });

  it("tek logo ortada; logo yoksa Footer ve alt geçiş yok", () => {
    const [alone] = footerLogoBoxes(L, { right: "x" });
    expect(alone?.align).toBe("center");
    expect((alone?.box.x ?? 0) + (alone?.box.width ?? 0) / 2).toBe(961 / 2);
    const bare = postLayerNodes(L, { ...plan, logos: {} }, { fontFamily: "Matter", logos: LOGOS });
    expect(bare.map((n) => n.name)).not.toContain("Footer");
    expect(plannedFadeStops(L, { ...plan, logos: {} })).toHaveLength(2);
  });
});

// The logos of the first real run (Partner Agro, B-Forge): the SVGs' own sizes.
const PARTNER = { width: 283.82, height: 93.15 };
const CORTEVA = { width: 449.29, height: 89.95 };
const inside = (b: PostBox, box: PostBox) =>
  b.x >= box.x - 0.01 &&
  b.y >= box.y - 0.01 &&
  b.x + b.width <= box.x + box.width + 0.01 &&
  b.y + b.height <= box.y + box.height + 0.01;

describe("logolar yuvalarına sığar (kesilmez)", () => {
  it("her logo oranıyla yuvasının içinde: yükseklik sabit, genişlik oranına göre, komşuyla çakışmaz", () => {
    const boxes = footerLogoBoxes(L, { left: "partner", center: "x", right: "corteva" });
    expect(boxes.map((b) => b.align)).toEqual(["left", "center", "right"]);
    const natural = { left: PARTNER, center: { width: 196, height: 65 }, right: CORTEVA };
    const placed = boxes.map((b) => ({ ...b, at: fitLogoBox(natural[b.slot], b.box, b.align) }));
    for (const p of placed) {
      // Inside its box and inside the footer.
      expect(inside(p.at, p.box)).toBe(true);
      expect(inside(p.at, { x: 0, y: 0, width: L.footer.width, height: L.footer.height })).toBe(
        true,
      );
      // At the source's proportions.
      const src = natural[p.slot];
      expect(p.at.width / p.at.height).toBeCloseTo(src.width / src.height, 2);
    }
    const [left, center, right] = placed.map((p) => p.at) as [PostBox, PostBox, PostBox];
    // Left at the left edge, right at the right edge, centre in the middle; never touching.
    expect(left.x).toBe(0);
    expect(right.x + right.width).toBeCloseTo(L.footer.width, 1);
    expect(center.x + center.width / 2).toBeCloseTo(L.footer.width / 2, 1);
    expect(left.x + left.width).toBeLessThan(center.x);
    expect(center.x + center.width).toBeLessThan(right.x);
    // Partner Agro keeps the slot's height (64), wider than its Figma sample; Corteva (5:1) is
    // as wide as its third allows, its whole word visible.
    expect(left.height).toBe(64);
    expect(left.width).toBeCloseTo((64 * PARTNER.width) / PARTNER.height, 1);
    expect(right.width).toBeLessThanOrEqual(boxes[2]?.box.width ?? 0);
    expect(right.width).toBeGreaterThan(L.footer.slots[2]?.width ?? 0);
  });

  it("metinsiz düzendeki üst logo da oranıyla sığar, ortalanır", () => {
    const box = topLogoBox(L);
    expect(box.height).toBe(L.topLogo.height);
    expect(box.x + box.width / 2).toBe(L.width / 2);
    const at = fitLogoBox(CORTEVA, box, "center");
    expect(inside(at, box)).toBe(true);
    expect(at.width / at.height).toBeCloseTo(CORTEVA.width / CORTEVA.height, 2);
    expect(at.x + at.width / 2).toBeCloseTo(L.width / 2, 1);
    const textless = readContentPlan(
      { layout: "textless", theme: "dark", logos: { top: "logo_corteva_w" } },
      { layout: L, logos: LOGOS, productNames: ["Sett"] },
    );
    const nodes = postLayerNodes(L, textless, { fontFamily: "Matter", logos: LOGOS });
    expect(nodes.find((n) => n.name === "Logo")).toMatchObject({
      ...box,
      image: { assetId: "logo_corteva_w", scaleMode: "FIT", fitLayer: "center" },
    });
  });
});

describe("koyu şeritte açık zemin logosu", () => {
  it("kitte koyu sürüm yoksa uyarır (logoyu renklendirmez); koyu sürüm varsa sessiz", () => {
    const warn = logoWarnings(
      { logos: { left: "logo_partner", center: "logo_corteva_w" }, topLogo: null, theme: "dark" },
      LOGOS,
    );
    expect(warn).toHaveLength(1);
    expect(warn[0]).toContain("Partner Agro");
    expect(warn[0]).toContain("koyu zemin");
    expect(
      logoWarnings({ logos: { left: "logo_corteva_w" }, topLogo: null, theme: "dark" }, LOGOS),
    ).toEqual([]);
  });
});

describe("sahne tarifi: bantlar boş alan değil, ürünün yeri şablonun", () => {
  it("içerik planı istemi beyaz/boş alan istemez, alçak yüzey ister, konum tarif ettirmez", () => {
    const prompt = contentPlanPrompt({
      title: "Sett",
      brief: "Ürün karenin alt yarısında, üst kısımda başlık için sakin alan.",
      imageBrief:
        "Sabah ışığında bir domates serası. Ürün karenin alt yarısında; üstte başlık için sakin, beyaz alan.",
      instructions: null,
      language: "tr",
      layout: L,
      products: [{ name: "Sett", description: "", category: "" }],
      logos: LOGOS,
    });
    expect(prompt).toContain("Setting hint");
    expect(prompt).toContain("Sabah ışığında bir domates serası.");
    expect(prompt).not.toContain("sakin, beyaz alan");
    expect(prompt).toContain("LOW");
    expect(prompt).toContain("never ask for an empty, blank, white");
    expect(prompt).toContain("ignore all of that, the template decides the layout");
    expect(prompt).not.toContain("matching the theme at the top of the frame");
    expect(prompt).not.toContain("white fade at the top");
  });

  it("imageBrief'ten konum ve boş alan cümleleri düşer, mekân ve ışık kalır", () => {
    expect(
      settingHint(
        "Ürün, markanın önceki ürün postlarındaki gibi kendi ortamında (ör. sera, tarla) gerçek ölçekte fotoğraflanmış; tam kadraj sahne, etiket bozulmadan okunur; üstte başlık için sakin alan, görselde yazı yok.",
      ),
    ).not.toMatch(/sakin alan|kadraj/);
    expect(
      settingHint(
        "A bright greenhouse in the morning. The product in the lower half of the frame, with copy space on top.",
      ),
    ).toBe("A bright greenhouse in the morning.");
    expect(settingHint("Üst kısım boş kalsın.")).toBe("");
  });

  it("ton satırı yalnızca açık/koyu tonlu sahne der; beyaz ya da boş alan demez", () => {
    for (const tone of ["light", "dark"] as const) {
      const p = slotImagePrompt({
        request: { consented: true },
        productNames: ["Sett"],
        scene: "A greenhouse.",
        tone,
      });
      expect(p).toContain(tone === "light" ? "Ton: açık tonlu" : "Ton: koyu tonlu");
      expect(p).not.toMatch(/üst bölüm|beyaz|boş alan|başlığı oraya/);
    }
  });

  it("izin kartı şablon yolunda gerçek oranı (3:4) gösterir", () => {
    const base = {
      model: "gemini-nano-banana-2.1",
      posts: 1,
      products: ["Sett"],
      prompt: "x",
      references: 2,
    };
    expect(slotImageConsentDetail({ ...base, aspectRatio: "3:4" })).toContain("· 3:4 ·");
    expect(slotImageConsentDetail(base)).toContain("· 4:5 ·");
  });
});

describe("metinleri sığdırma", () => {
  const seen = (role: "productName" | "productType", y: number, height: number, lines: number) =>
    ({
      id: role,
      name: role,
      parent: null,
      box: { x: 60, y, width: 960, height },
      lines,
      fontSize: null,
      color: null,
    }) satisfies SeenLayer;

  it("fazla satır: önce %10 küçültür (en küçüğe kadar), sonra son kelimeyi atar", () => {
    const state = {
      productName: { nodeId: "a", characters: "ÇOK UZUN BİR ÜRÜN ADI", fontSize: 92 },
    };
    const first = fitPostTexts(
      L,
      "product",
      { productName: seen("productName", 150, 276, 3) },
      state,
    );
    expect(first.updates).toEqual([{ nodeId: "a", fontSize: 82 }]);
    const atMin = { productName: { ...state.productName, fontSize: 64 } };
    const second = fitPostTexts(
      L,
      "product",
      { productName: seen("productName", 150, 192, 3) },
      atMin,
    );
    expect(second.updates).toEqual([{ nodeId: "a", characters: "ÇOK UZUN BİR ÜRÜN" }]);
  });

  it("hepsi sığınca gerçek yüksekliklerine göre dizer (iki satırlık ad türü aşağı iter)", () => {
    const state = {
      productName: { nodeId: "a", characters: "X", fontSize: 92 },
      productType: { nodeId: "b", characters: "Y", fontSize: 48 },
    };
    const fit = fitPostTexts(
      L,
      "product",
      {
        productName: seen("productName", 150, 184, 2),
        productType: seen("productType", 282, 57.6, 1),
      },
      state,
    );
    expect(fit.updates).toEqual([{ nodeId: "b", y: 374 }]);
  });
});

describe("yeniden denemede kayıtlı sürümden Picture ve bölge", () => {
  it("boş Picture'ı, katmanların bıraktığı bölgeyi ve metin renginden temayı okur", () => {
    const found = templatePictureOf(L, [
      {
        slide: 1,
        layers: [
          { id: "1:1", name: "Picture", box: [0, 0, 1080, 1440], fills: ["#8C9189"] },
          {
            id: "1:2",
            name: "Product name",
            box: [60, 150, 960, 92],
            text: { size: 92, color: "#000000" },
          },
          { id: "1:3", name: "Footer", box: [59, 1309, 961, 65] },
          { id: "1:4", name: "Brand logo", parent: "1:3", box: [59, 1309.5, 195, 64] },
        ],
      },
    ]);
    expect(found?.slot).toMatchObject({ slide: 0, slotId: "1:1", label: "Picture" });
    expect(found?.theme).toBe("light");
    expect(Math.round((found?.zone.product.top ?? 0) * 1440)).toBe(613); // the series line (not text bottom + gap);
    // A picture already placed: nothing to queue.
    expect(
      templatePictureOf(L, [
        {
          slide: 1,
          layers: [{ id: "1:1", name: "Picture", box: [0, 0, 1080, 1440], fills: ["image abc"] }],
        },
      ]),
    ).toBeNull();
  });

  it("Picture katmanı olmayan postta yuva karenin kendisidir (dolgusunda resim yoksa)", () => {
    const layers = [
      {
        id: "1:2",
        name: "Product name",
        box: [60, 150, 960, 92],
        text: { size: 92, color: "#FFFFFF" },
      },
      { id: "1:3", name: "Footer", box: [59, 1309, 961, 65] },
    ];
    const empty = {
      slide: 1,
      frameId: "7:1",
      background: "#8c9189",
      fills: ["#8C9189", "gradient"],
      layers,
    };
    const found = templatePictureOf(L, [empty]);
    expect(found?.slot).toMatchObject({ slide: 0, slotId: "7:1" });
    expect(found?.theme).toBe("dark");
    // The picture is among the frame's fills: nothing to queue.
    expect(
      templatePictureOf(L, [{ ...empty, background: null, fills: ["image", "gradient"] }]),
    ).toBeNull();
    // Not a template post (its frame is not on the template's tint).
    expect(
      templatePictureOf(L, [{ ...empty, background: "#FFFFFF", fills: ["#FFFFFF"] }]),
    ).toBeNull();
  });
});

describe("sahnede ürün doğrudan zeminde (kaide yok)", () => {
  it("kasa, palet, sandık, kütük, yüksek taş, masa … zemine çevrilir (Türkçe ekleriyle)", () => {
    const cases: [string, string][] = [
      [
        "Sabah ışığında bir domates serası; ürün alçak ahşap bir kasanın üstünde duruyor.",
        "Sabah ışığında bir domates serası; ürün doğrudan zeminde duruyor.",
      ],
      ["Ürün alçak ahşap bir palet/kasanın üstünde.", "Ürün doğrudan zeminde."],
      ["Ürün eski bir sandığın üzerine yerleştirilmiş.", "Ürün doğrudan zemine yerleştirilmiş."],
      ["Ürün kesilmiş bir ağaç kütüğünün üstünde.", "Ürün doğrudan zeminde."],
      [
        "Ürün alçak düz bir taşın üstünde, arkada biber sıraları.",
        "Ürün doğrudan zeminde, arkada biber sıraları.",
      ],
      ["Bidon ahşap kasalarda duruyor.", "Bidon doğrudan zeminde duruyor."],
      ["Ürün masanın üzerinde.", "Ürün doğrudan zeminde."],
      [
        "The product stands on a low wooden crate in a bright greenhouse.",
        "The product stands directly on the ground in a bright greenhouse.",
      ],
      [
        "The bottle rests on top of an old wooden pallet among tomato rows.",
        "The bottle rests directly on the ground among tomato rows.",
      ],
      ["It sits atop a tree stump.", "It sits directly on the ground."],
      ["It stands on a crate or a pallet.", "It stands directly on the ground."],
      ["It stands on a low flat stone.", "It stands directly on the ground."],
      ["It stands on a mossy rock at dusk.", "It stands directly on the ground at dusk."],
      ["Standing upon a table.", "Standing directly on the ground."],
    ];
    for (const [given, want] of cases) expect(groundedScene(given)).toBe(want);
  });

  it("zemin sayılanlar ve olumsuz cümleler kalır", () => {
    for (const keep of [
      "The product stands on the soil of a greenhouse.",
      "It stands on a flat stone slab flush with the soil.",
      "It stands on the stone floor of an old greenhouse.",
      "It stands on a greenhouse bench.",
      "never on a crate, box or pedestal",
      "not standing on a crate",
      "Ürün toprakta, arkada ahşap kasalar var.",
      "Ürün düz bir taş plakanın üstünde.",
      "Ürün kasanın üstünde değil, toprakta.",
      "Ürün sera zemininde, tezgâhın önünde.",
    ])
      expect(groundedScene(keep)).toBe(keep);
  });

  it("plan sahnesi, ortam ipucu ve izin kartının sahnesi zemine çevrilir", () => {
    const plan = readContentPlan(
      {
        layout: "product",
        theme: "light",
        texts: { productName: "Sett" },
        scene: "A bright greenhouse. The product stands on a low wooden crate.",
      },
      { layout: L, logos: LOGOS, productNames: ["Sett"] },
    );
    expect(plan.scene).toBe("A bright greenhouse. The product stands directly on the ground.");
    expect(settingHint("Sera, sabah ışığı. Ürün alçak ahşap bir kasanın üstünde.")).toBe(
      "Sera, sabah ışığı. Ürün doğrudan zeminde.",
    );
  });

  it("içerik planı istemi yükseltici nesneleri açıkça yasaklar", () => {
    const prompt = contentPlanPrompt({
      title: "Sett",
      brief: "",
      imageBrief: null,
      instructions: null,
      language: "tr",
      layout: L,
      products: [{ name: "Sett", description: "", category: "" }],
      logos: LOGOS,
    });
    expect(prompt).toContain("directly on the ground");
    expect(prompt).toMatch(/no crate, pallet, box/);
    expect(prompt).toContain("even when the brand notes or the brief mention one");
  });
});

// The Partner Agro kit as it is (2026-12-06), in its order.
const KIT_LOGOS: TemplateLogo[] = [
  {
    assetId: "pa_color",
    label: "partner-agro-renkli-acik-zemin-light",
    on: "light",
    width: null,
    height: null,
    svg: true,
  },
  {
    assetId: "pa_square",
    label: "partner-agro-profil-kare-light",
    on: "light",
    width: null,
    height: null,
    svg: false,
    aspect: 1,
  },
  {
    assetId: "cb_black",
    label: "corteva-biologicals-siyah-light",
    on: "light",
    width: null,
    height: null,
    svg: true,
  },
  {
    assetId: "cb_white",
    label: "corteva-biologicals-beyaz-dark",
    on: "dark",
    width: null,
    height: null,
    svg: true,
  },
  {
    assetId: "ca_black",
    label: "corteva-agriscience-siyah-light",
    on: "light",
    width: null,
    height: null,
    svg: true,
  },
  {
    assetId: "ca_white",
    label: "corteva-agriscience-beyaz-dark",
    on: "dark",
    width: null,
    height: null,
    svg: true,
  },
];

describe("alt şerit logo sırası kodla (planın sırası değil)", () => {
  const read = (logos: Record<string, string>, brandName = "Partner Agro") =>
    readContentPlan(
      { layout: "product", theme: "dark", texts: { productName: "Sett" }, logos },
      { layout: L, logos: KIT_LOGOS, productNames: ["Sett"], brandName },
    ).logos;
  const expected = { left: "pa_color", center: "cb_white", right: "ca_white" };

  it("plan hangi sırada yazarsa yazsın: solda marka, kalanlar kitteki sırayla", () => {
    expect(read({ left: "pa_color", center: "ca_white", right: "cb_white" })).toEqual(expected);
    expect(read({ left: "pa_color", center: "cb_white", right: "ca_white" })).toEqual(expected);
    expect(read({ left: "ca_black", center: "pa_color", right: "cb_black" })).toEqual(expected);
    expect(read({ right: "pa_color", center: "cb_black", left: "ca_white" })).toEqual(expected);
  });

  it("marka logosu planda yoksa da solda; profil karesi yerine yatay sürüm; aynı logonun iki sürümü bir kez", () => {
    expect(read({ center: "ca_white" })).toEqual({ left: "pa_color", center: "ca_white" });
    expect(read({ left: "pa_square", right: "cb_black", center: "cb_white" })).toEqual({
      left: "pa_color",
      center: "cb_white",
    });
    expect(read({})).toEqual({ left: "pa_color" });
  });

  it("kitin sabit yuvaları planın üstünde; kalan yuvaya planın seçtiği gelir", () => {
    const layout = {
      ...L,
      footer: {
        ...L.footer,
        slots: L.footer.slots.map((s) => (s.slot === "right" ? { ...s, assetId: "ca_white" } : s)),
      },
    };
    const logos = orderFooterLogos(
      layout,
      KIT_LOGOS,
      { left: "cb_white", center: "ca_black" },
      "Partner Agro",
    );
    expect(logos).toEqual({ left: "pa_color", center: "cb_white", right: "ca_white" });
  });

  it("yalnızca marka logosu kalınca uyarır (kit sabitlemesini önerir)", () => {
    const warn = logoWarnings(
      { logos: { left: "pa_color" }, topLogo: null, theme: "dark" },
      KIT_LOGOS,
      "Partner Agro",
    );
    expect(warn.some((w) => w.includes("yalnızca markanın kendi logosu"))).toBe(true);
    expect(
      logoWarnings(
        { logos: { left: "cb_white", center: "ca_white" }, topLogo: null, theme: "dark" },
        KIT_LOGOS,
        "Partner Agro",
      ).some((w) => w.includes("yalnızca markanın kendi logosu")),
    ).toBe(false);
  });
});

describe("metinsiz düzende üst logo: kare profil görseli değil", () => {
  it("kare profil sürümü tanınır (etiket ya da kare raster)", () => {
    expect(isProfileLogo({ label: "Partner Agro · profil (kare)", svg: false })).toBe(true);
    expect(isProfileLogo({ label: "partner-agro-profil-kare-light", svg: false })).toBe(true);
    expect(isProfileLogo({ label: "Marka", svg: false, aspect: 1.02 })).toBe(true);
    expect(isProfileLogo({ label: "Marka", svg: true, aspect: 1 })).toBe(false);
    expect(isProfileLogo({ label: "Partner Agro · renkli", svg: true, aspect: 3 })).toBe(false);
  });

  it("plan üst logoya profil karesini yazsa da aynı logonun yatay sürümü konur", () => {
    const plan = readContentPlan(
      { layout: "textless", theme: "light", logos: { top: "pa_square" } },
      { layout: L, logos: KIT_LOGOS, productNames: ["Sett"], brandName: "Partner Agro" },
    );
    expect(plan.topLogo).toBe("pa_color");
    expect(logoWarnings(plan, KIT_LOGOS, "Partner Agro").join(" ")).not.toContain("profil görseli");
  });

  it("kitte başka sürüm yoksa kare kalır ve uyarılır; JPEG logo da uyarılır", () => {
    const only: TemplateLogo[] = [
      {
        assetId: "sq",
        label: "Marka · profil",
        on: "light",
        width: null,
        height: null,
        svg: false,
      },
      {
        assetId: "jpg",
        label: "Ortak",
        on: "dark",
        width: null,
        height: null,
        svg: false,
        opaque: true,
      },
    ];
    expect(logoFor(only, "sq", "light")).toBe("sq");
    const warn = logoWarnings({ logos: { center: "jpg" }, topLogo: "sq", theme: "light" }, only);
    expect(warn.some((w) => w.includes("kare profil görseli"))).toBe(true);
    expect(warn.some((w) => w.includes("JPEG"))).toBe(true);
  });

  it("aynı zemin için SVG sürümü raster sürümden önce gelir", () => {
    const logos: TemplateLogo[] = [
      { assetId: "png", label: "Marka · renkli", on: "light", width: 300, height: 100, svg: false },
      { assetId: "svg", label: "Marka (renkli)", on: "light", width: 300, height: 100, svg: true },
    ];
    expect(logoFor(logos, "png", "light")).toBe("svg");
    expect(logoFor(logos, "svg", "light")).toBe("svg");
  });
});

describe("öksüz kelime: son satırda tek kısa kelime kalmaz", () => {
  const subline = (
    lines: number,
    lastLine: string | null,
    lineWidths: number[] | null,
    width = 960,
  ) =>
    ({
      id: "s",
      name: "Subline",
      parent: null,
      box: { x: 60 + (960 - width) / 2, y: 377, width, height: lines * 57.6 },
      lines,
      fontSize: 48,
      color: null,
      lastLine,
      lineWidths,
    }) satisfies SeenLayer;
  const headline = {
    id: "h",
    name: "Headline",
    parent: null,
    box: { x: 60, y: 144, width: 960, height: 92 },
    lines: 1,
    fontSize: 92,
    color: null,
  } satisfies SeenLayer;
  const base = {
    headline: { nodeId: "h", characters: "DOLGUN MEYVE", fontSize: 92 },
    subline: {
      nodeId: "s",
      characters: "Potasyum ve bor desteğiyle meyve iriliği ve renk için kalsiyum %1,5",
      fontSize: 48,
    },
  };

  it("tanır: tek kısa kelime öksüz; iki kelime ya da tek satır değil", () => {
    expect(hasOrphan({ lines: 2, lastLine: "%1,5", lineWidths: [930, 96] })).toBe(true);
    expect(hasOrphan({ lines: 2, lastLine: "%1,5", lineWidths: null })).toBe(true);
    expect(hasOrphan({ lines: 2, lastLine: "renk için %1,5", lineWidths: [800, 330] })).toBe(false);
    expect(hasOrphan({ lines: 1, lastLine: null, lineWidths: null })).toBe(false);
  });

  it("kutuyu satırların ortalamasına göre daraltır, sütunda ortalı tutar", () => {
    const fit = fitPostTexts(
      L,
      "campaign",
      { headline, subline: subline(2, "%1,5", [930, 96]) },
      base,
    );
    const width = Math.round(((930 + 96) / 2) * 1.1);
    expect(fit.updates).toEqual([{ nodeId: "s", width, x: 60 + (960 - width) / 2 }]);
    expect(fit.state.subline).toMatchObject({ width, balance: 1 });
  });

  it("dengelenince dizer; satır sınırını aşarsa sütuna doğru geri genişler", () => {
    const narrowed = { ...base, subline: { ...base.subline, width: 564, balance: 1 } };
    const done = fitPostTexts(
      L,
      "campaign",
      { headline, subline: subline(2, "renk için kalsiyum %1,5", [540, 520], 564) },
      narrowed,
    );
    expect(done.updates.every((u) => !("width" in u))).toBe(true);
    const over = fitPostTexts(
      L,
      "campaign",
      { headline, subline: subline(3, "%1,5", [560, 540, 90], 564) },
      narrowed,
    );
    expect(over.updates).toEqual([{ nodeId: "s", width: 762, x: 60 + (960 - 762) / 2 }]);
    expect(over.state.subline?.fontSize).toBe(48);
  });

  it("denemeler bitince sütun genişliğine döner, tek kelimelik metne dokunmaz", () => {
    const spent = { ...base, subline: { ...base.subline, width: 600, balance: MAX_BALANCE_TRIES } };
    const back = fitPostTexts(
      L,
      "campaign",
      { headline, subline: subline(2, "%1,5", [580, 90], 600) },
      spent,
    );
    expect(back.updates).toEqual([{ nodeId: "s", width: 960, x: 60 }]);
    const single = { ...base, subline: { ...base.subline, characters: "Kalsiyum" } };
    const none = fitPostTexts(
      L,
      "campaign",
      { headline, subline: subline(2, "um", [900, 40]) },
      single,
    );
    expect(none.updates.every((u) => !("width" in u))).toBe(true);
  });
});

// --- the whole job ---------------------------------------------------------------------------------

const LAYOUT_NOTE = "## Ürün postu düzeni\nÜstte büyük başlık, altta logolar (eski not).";

function kit(): BrandKit {
  return {
    brandId: "brand_1",
    logos: [
      { assetId: "logo_partner", background: "light", label: "Partner Agro · renkli" },
      { assetId: "logo_corteva_w", background: "dark", label: "Corteva biologicals · beyaz" },
      { assetId: "logo_corteva_b", background: "light", label: "Corteva biologicals · siyah" },
    ],
    fonts: [
      {
        source: "system",
        family: "Matter",
        role: "any",
        styles: [
          { name: "Bold", weight: 700, italic: false },
          { name: "Medium", weight: 500, italic: false },
        ],
        licenseNote: "",
      },
    ],
    palette: [{ name: "mavi", hex: "#246EB6", use: "Ana renk" }],
    samples: [],
    notes: LAYOUT_NOTE,
    updatedAt: NOW,
  };
}

function assetRecord(id: string, filename: string, mimeType = "image/png"): Asset {
  return {
    id,
    brandId: "brand_1",
    kind: "image",
    source: "upload",
    objectKey: `brands/brand_1/${id}`,
    mimeType,
    bytes: 1000,
    sha256: "0".repeat(64),
    width: 1200,
    height: 1200,
    durationMs: null,
    originalFilename: filename,
    createdAt: NOW,
  };
}

function product(): BrandProduct {
  return {
    id: "prod_sett",
    brandId: "brand_1",
    name: "Sett",
    slug: "sett",
    description: "Kalsiyum ve bor",
    category: "Bitki besleme",
    tags: [],
    notes: "",
    imageAssetIds: ["asset_sett"],
    createdAt: NOW,
    updatedAt: NOW,
  };
}

function draft(): Content {
  return {
    id: "content_1",
    brandId: "brand_1",
    type: "post",
    title: "Sett",
    brief: "Sett ile güçlü doku",
    status: "draft",
    targetPlatforms: ["instagram"],
    caption: "",
    currentVersion: null,
    approval: null,
    createdAt: NOW,
    updatedAt: NOW,
  };
}

const PLAN = {
  layout: "product",
  theme: "dark",
  texts: { productName: "Sett Kalsiyum Bor Kompleks", productType: "Organik sıvı gübre" },
  logos: { left: "logo_partner", center: "logo_corteva_b", right: "" },
  scene: "A dense, dark greenhouse of tomato plants at dusk.",
  caption: "Sett ile güçlü doku.",
  hashtags: ["sett", "sera"],
  rationale: "Ürün tanıtımı.",
};

const usage = {
  inputTokens: 5,
  outputTokens: 50,
  cacheReadTokens: 0,
  cacheWriteTokens: 0,
  costUsd: 0,
  durationMs: 1,
  durationApiMs: 1,
  wallMs: 1,
};
const result = (output: unknown): ClaudeCallResult => ({
  output,
  text: "",
  model: "claude-opus-5-5",
  cliVersion: "2.1.292",
  usage,
  rateLimit: undefined,
});

interface FakeNode {
  id: string;
  name: string;
  type: string;
  parent: string | null;
  x: number;
  y: number;
  width: number;
  height: number;
  characters?: string;
  fontSize?: number;
  lineHeight?: number;
  color?: string;
}

/** Wecra's text layout, roughly: 0.62 em per character, wrapped at the box's width. */
function lineCount(n: FakeNode): number {
  const perLine = Math.floor(n.width / ((n.fontSize ?? 10) * 0.62));
  return Math.max(1, Math.ceil((n.characters?.length ?? 0) / perLine));
}
function heightOf(n: FakeNode): number {
  if (n.characters === undefined) return n.height;
  return Math.round(lineCount(n) * (n.fontSize ?? 10) * ((n.lineHeight ?? 100) / 100) * 10) / 10;
}

/** The Mac app's canvas session, through the hub (no direct endpoint), on a tiny layer model. */
async function setup() {
  const { api, state } = createFakeApi({ brands: [fakeBrand()] });
  seed(state);
  const client = api.client as unknown as Record<string, unknown>;
  client.workers = {
    presence: async () => ({
      online: true,
      lastSeenAt: NOW,
      workers: [
        {
          workerId: "canvas",
          capabilities: ["canvas.read", "canvas.apply", "canvas.create", "canvas.session"],
          concurrency: 1,
          connectedAt: NOW,
          lastSeenAt: NOW,
          draining: false,
        },
      ],
      currentJobs: [],
      queueLength: 0,
    }),
  };
  const actions: string[] = [];
  const calls: { tool: string; args: Record<string, unknown> }[] = [];
  const nodes = new Map<string, FakeNode>();
  let next = 1;
  let generateJobId: string | null = null;

  const add = (raw: Record<string, unknown>, parent: FakeNode | null) => {
    const id = `9:${next++}`;
    const lh = typeof raw.lineHeight === "string" ? Number.parseFloat(raw.lineHeight) : undefined;
    const n: FakeNode = {
      id,
      name: raw.name as string,
      type: raw.type as string,
      parent: parent?.id ?? null,
      x: (parent?.x ?? 0) + Number(raw.x ?? 0),
      y: (parent?.y ?? 0) + Number(raw.y ?? 0),
      width: Number(raw.width ?? 100),
      height: Number(raw.height ?? 0),
      ...(typeof raw.characters === "string"
        ? {
            characters: raw.characters,
            fontSize: raw.fontSize as number,
            ...(lh !== undefined ? { lineHeight: lh } : {}),
            color: raw.fills as string,
          }
        : {}),
    };
    nodes.set(id, n);
    for (const c of (raw.children as Record<string, unknown>[] | undefined) ?? []) add(c, n);
  };
  const layers = () =>
    [...nodes.values()].map((n) => ({
      id: n.id,
      name: n.name,
      parent: n.parent,
      box: [n.x, n.y, n.width, heightOf(n)],
      ...(n.characters !== undefined
        ? { text: { size: n.fontSize, color: n.color, lines: lineCount(n) } }
        : {}),
    }));

  /** The stored slide's facts (what the desktop's extractor would write). */
  const committedFacts = () =>
    canvasFacts((base) => {
      const frame = base.find((x) => x.id === "7:4") as CanvasNode;
      const text = base.find((x) => x.id === "7:2") as CanvasNode;
      return [...nodes.values()].map((n): CanvasNode => {
        const bounds = { x: n.x, y: n.y, w: n.width, h: heightOf(n) };
        if (n.characters !== undefined)
          return {
            ...text,
            id: n.id,
            name: n.name,
            parent: n.parent,
            mark: null,
            bounds,
            text: textOf({
              characters: n.characters,
              size: n.fontSize ?? 10,
              color: n.color ?? "#000000",
            }),
          };
        return {
          ...frame,
          id: n.id,
          name: n.name,
          parent: n.parent,
          mark: null,
          clips: false,
          bounds,
          fills: n.name === "Picture" ? [{ type: "solid", color: "#8C9189", opacity: 1 }] : [],
        };
      });
    });

  const session = async (p: Record<string, unknown>): Promise<Record<string, unknown>> => {
    switch (p.action) {
      case "call": {
        const args = p.args as Record<string, unknown>;
        calls.push({ tool: p.tool as string, args });
        if (p.tool === "create_nodes") {
          for (const raw of args.nodes as Record<string, unknown>[]) add(raw, null);
        } else if (p.tool === "update_nodes") {
          for (const u of args.updates as Record<string, unknown>[]) {
            const n = nodes.get(u.nodeId as string);
            if (!n) continue;
            if (typeof u.fontSize === "number") n.fontSize = u.fontSize;
            if (typeof u.characters === "string") n.characters = u.characters;
            if (typeof u.y === "number") n.y = u.y;
          }
        }
        return { ok: true, content: [{ type: "text", text: "applied" }], touched: [] };
      }
      case "check":
        return { slides: [{ slide: 1, frameId: "7:1", layers: layers() }], problems: [] };
      case "commit": {
        const made = await api.client.contents.versions.create("content_1", {
          origin: "generated",
          note: p.note as string,
          slides: [
            {
              html: canvasSlideHtml({
                facts: committedFacts(),
                src: "/media/asset_render.png",
                sha256: "c".repeat(64),
              }),
              width: 1080,
              height: 1440,
            },
          ],
          renderedAssetIds: ["asset_render"],
          editorDocument: { kind: "wecra", assetId: "asset_doc", format: 2 },
          jobId: generateJobId ?? undefined,
        });
        return {
          contentId: "content_1",
          version: made.version,
          frameIds: ["7:1"],
          slides: 1,
          checkJobId: null,
        };
      }
      case "close":
        return { closed: true };
      default:
        throw new Error(`unexpected ${String(p.action)}`);
    }
  };

  const jobs = client.jobs as { create(input: JobCreate): Promise<Job> };
  const create = jobs.create.bind(jobs);
  const opens: Record<string, unknown>[] = [];
  jobs.create = async (input: JobCreate) => {
    const job = await create(input);
    if (input.type !== "canvas.session") return job;
    const p = input.payload as Record<string, unknown>;
    actions.push(p.action as string);
    let output: Record<string, unknown>;
    if (p.action === "open") {
      opens.push(p);
      generateJobId = (p.generateJobId as string) ?? null;
      output = { sessionId: p.sessionId, contentId: "content_1", frameIds: ["7:1"] };
    } else output = await session(p);
    const finished = { ...job, status: "succeeded" as const, output };
    state.jobs[state.jobs.indexOf(job)] = finished;
    return finished;
  };
  return { api, state, actions, calls, nodes, opens };
}

async function png(): Promise<Uint8Array> {
  return new Uint8Array(
    await sharp({ create: { width: 120, height: 160, channels: 3, background: "#ffffff" } })
      .png()
      .toBuffer(),
  );
}

function seed(state: FakeApiState) {
  state.contents.set("content_1", draft());
  state.products.push(product());
  state.assetRecords.push(assetRecord("asset_sett", "sett.png"));
  state.assetRecords.push(assetRecord("logo_partner", "partneragro-logo.svg", "image/svg+xml"));
  state.assetRecords.push(assetRecord("logo_corteva_w", "corteva-beyaz.svg", "image/svg+xml"));
  state.assetRecords.push(assetRecord("logo_corteva_b", "corteva-siyah.svg", "image/svg+xml"));
  state.kits.set("brand_1", kit());
}

function deps(api: ContentGenerateDeps["api"], runner: ClaudeRunner): ContentGenerateDeps {
  return {
    api,
    gate: new ClaudeGate({ runner }),
    settings: loadAgentSettings({}),
    logger: silentLogger,
    health: () => ({ state: "ok", message: "ok", checkedAt: NOW }),
    stateDir: mkdtempSync(path.join(tmpdir(), "worker-post-template-")),
    renderer: () => {
      throw new Error("the template post renders nothing in Chromium");
    },
    checkModelCaller: null,
    checkVisionRoute: null,
    canvasPollMs: 1,
    canvasTimeoutMs: 2_000,
  } as ContentGenerateDeps & { renderer: () => SlideRenderer };
}

function job(): { job: Job; ctx: JobContext } {
  const j: Job = {
    id: "job_template",
    type: "content.generate",
    status: "running",
    payload: {
      brief: "Sett ile güçlü doku",
      type: "post",
      engine: "wecra",
      imageSlot: "ai_generate",
      productIds: ["prod_sett"],
      slotImage: { consented: true, productIds: ["prod_sett"] },
      conversationId: "conv_1",
    },
    brandId: "brand_1",
    contentId: "content_1",
    createdAt: NOW,
    updatedAt: NOW,
  };
  return {
    job: j,
    ctx: {
      jobId: j.id,
      job: j,
      attempt: 1,
      workerId: "mac",
      signal: new AbortController().signal,
      progress: () => {},
      log: () => {},
    },
  };
}

describe("ürün postu şablonu: bütün iş (content.generate, engine wecra)", () => {
  it("tek plan cevabı, katmanlar kodla, metinler sığdırılır, bölgeli 3:4 görsel işi açılır", async () => {
    const { api, state, actions, calls, nodes, opens } = await setup();
    state.assets.set("asset_sett", { bytes: await png(), contentType: "image/png" });
    const asked: ClaudeCallOptions[] = [];
    const runner: ClaudeRunner = async (o) => {
      asked.push(o);
      return result(PLAN);
    };
    const handler = createContentGenerateHandler(deps(api, runner));
    const { job: j, ctx } = job();
    const out = (await handler.run(j.payload as never, ctx)) as Record<string, unknown>;

    // One model answer (the content plan), no design loop, no Wecra tool list for an agent.
    expect(asked).toHaveLength(1);
    expect(actions).not.toContain("tools");
    expect(actions[0]).toBe("open");
    expect(actions).toContain("commit");
    expect(opens[0]).toMatchObject({ width: 1080, height: 1440, slides: 1 });
    const prompt = asked[0]?.content.find((b) => b.type === "text");
    const text = prompt && "text" in prompt ? prompt.text : "";
    expect(text).toContain('"product"');
    expect(text).toContain("logo_corteva_w");
    // The kit's old layout note is not added to the brief: the template wins.
    expect(text).not.toContain("Ürün postu düzeni (markanın kitinden");
    expect(text).not.toContain("eski not");
    expect(asked[0]?.content.some((b) => b.type === "image")).toBe(true);

    // The layers (bottom first) as the Figma skeleton names them.
    // The frame's fills first (the picture's tint, the fade over it), then the layers.
    expect(calls[0]?.tool).toBe("update_nodes");
    const dressed = ((calls[0]?.args.updates ?? []) as { nodeId: string; fills: unknown[] }[])[0];
    expect(dressed?.nodeId).toBe("7:1");
    expect(dressed?.fills[0]).toBe(POST_PICTURE_PLACEHOLDER);
    expect(dressed?.fills[1]).toMatchObject({ type: "GRADIENT_LINEAR" });
    const created = calls[1];
    expect(created?.tool).toBe("create_nodes");
    expect(created?.args.parentId).toBe("7:1");
    const made = [
      null,
      null,
      ...((created?.args.nodes ?? []) as Record<string, unknown>[]),
    ] as Record<string, unknown>[];
    expect(made.slice(2).map((n) => n.name)).toEqual(["Product name", "Product type", "Footer"]);
    expect(made[2]).toMatchObject({ characters: "SETT KALSİYUM BOR KOMPLEKS", fills: "#FFFFFF" });
    const footer = ((made[4]?.children ?? []) as Record<string, unknown>[]).map((c) => c.image);
    expect(footer).toEqual([
      { assetId: "logo_partner", scaleMode: "FIT", fitLayer: "left" },
      { assetId: "logo_corteva_w", scaleMode: "FIT", fitLayer: "center" },
    ]);

    // The two-line name pushes the type down; the fade follows the block's real bottom.
    const byName = (name: string) => [...nodes.values()].find((n) => n.name === name);
    const name = byName("Product name") as FakeNode;
    const type = byName("Product type") as FakeNode;
    expect(lineCount(name)).toBe(2);
    expect(type.y).toBe(150 + heightOf(name) + 40);
    const fadeUpdates = calls.filter(
      (c) =>
        c.tool === "update_nodes" && (c.args.updates as { nodeId: string }[])[0]?.nodeId === "7:1",
    );
    expect(fadeUpdates).toHaveLength(2);

    // The picture job: the Picture layer, its zone (under the real text block, over the logos),
    // the post's shape and the plan's scene and tone.
    const image = state.jobs.filter((x) => x.type === "image.generate");
    expect(image).toHaveLength(1);
    const payload = image[0]?.payload as Record<string, unknown> & {
      zone: { product: { top: number; bottom: number }; overlays: { kind: string }[] };
      prompt: string;
    };
    expect(payload).toMatchObject({
      aspectRatio: "3:4",
      productIds: ["prod_sett"],
      approval: { kind: "product_image", contentId: "content_1", slotId: "7:1" },
    });
    const textBottom = type.y + heightOf(type);
    // The series line: the box starts at y613 however short the text block is.
    expect(Math.max(textBottom + 120, 613) / 1440).toBeCloseTo(payload.zone.product.top, 3);
    expect(payload.zone.product.bottom).toBeCloseTo((1309 - 61) / 1440, 2);
    expect(payload.zone.overlays.map((o) => o.kind)).toEqual(["text", "logo"]);
    expect(payload.prompt).toContain("dark greenhouse");
    expect(payload.prompt).toContain("Ton: koyu");

    expect(out).toMatchObject({
      engine: "wecra",
      loop: { mode: "template" },
      template: { layout: "product", theme: "dark" },
      caption: expect.stringContaining("Sett ile güçlü doku."),
    });
    expect(state.contents.get("content_1")?.caption).toContain("#sett");
    // Partner Agro has only its light-background version: said, never recoloured.
    const warnings = out.warnings as string[];
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toMatch(/partner/i);
    expect(warnings[0]).toContain("koyu zemin");
    expect(out.rationale).toContain(`Uyarı: ${warnings[0]}`);
  });

  it("yeniden deneme: kayıtlı sürüm yeniden kurulmaz, görsel işi ikinci kez açılmaz", async () => {
    const { api, state, actions } = await setup();
    state.assets.set("asset_sett", { bytes: await png(), contentType: "image/png" });
    let asked = 0;
    const handler = createContentGenerateHandler(
      deps(api, async () => {
        asked++;
        return result(PLAN);
      }),
    );
    const { job: j, ctx } = job();
    await handler.run(j.payload as never, ctx);
    const opened = actions.filter((a) => a === "open").length;
    const again = (await handler.run(j.payload as never, { ...ctx, attempt: 2 })) as Record<
      string,
      unknown
    >;
    expect(again.reused).toBe(true);
    expect(asked).toBe(1);
    expect(actions.filter((a) => a === "open").length).toBe(opened);
    expect(state.jobs.filter((x) => x.type === "image.generate")).toHaveLength(1);
  });
});
