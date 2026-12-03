import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  type Asset,
  type BrandKit,
  type BrandProduct,
  type Content,
  ContentGeneratePayload,
  type Job,
  type Plan,
} from "@studio/contract";
import type { LintReport } from "@studio/design-kit/lint";
import sharp from "sharp";
import { describe, expect, it } from "vitest";
import { loadAgentSettings } from "../src/agent.ts";
import { PRODUCT_SCENE_IMAGE_BRIEF, productSceneSlot } from "../src/chat/product-post.ts";
import { StudioToolExecutor } from "../src/chat/tools.ts";
import { TurnWriter } from "../src/chat/writer.ts";
import { ClaudeGate } from "../src/claude/gate.ts";
import type { ClaudeCallOptions, ClaudeCallResult, ClaudeRunner } from "../src/claude/runner.ts";
import { buildBrandContext, kitBrandTokens, loadBrandContext } from "../src/generate/brand.ts";
import { type ContentGenerateDeps, createContentGenerateHandler } from "../src/generate/handler.ts";
import { productLayoutNote } from "../src/generate/kit-layout.ts";
import type { SlideRenderer } from "../src/generate/pipeline.ts";
import { pictureAreaNotes } from "../src/generate/wecra/agent.ts";
import { brandPictures } from "../src/generate/wecra/engine.ts";
import {
  AI_PICTURE_LAYER,
  isProductScenePost,
  type WecraBrief,
  wecraDesignPrompt,
} from "../src/generate/wecra/prompt.ts";
import { silentLogger } from "../src/log.ts";
import type { JobContext } from "../src/registry.ts";
import { createFakeApi, type FakeApiState, fakeBrand, NOW } from "./fake-api.ts";

/*
 * Ürün postu hattı (2026-11-30, Partner Agro: Cellerate / Fulvamin / Sett): bir ürün postu her
 * zaman markanın önceki ürün postlarının düzeniyle yapılır — tam kadraj yapay zekâ ürün sahnesi
 * ("AI görsel" yuvası + ürün görseli hattı), üstte başlık, altta kitteki logolar — ve asla ürünün
 * kendi fotoğrafını beyaz bir şablona yapıştıran yola düşmez. Modeller sahte: ücretli çağrı yok.
 */

const KIT_FIXTURES = fileURLToPath(
  new URL("../../../packages/design-kit/test/fixtures/", import.meta.url),
);
const slotHtml = readFileSync(path.join(KIT_FIXTURES, "slides/image-slot.html"), "utf8");

const LAYOUT_NOTE = [
  "## Ses tonu",
  "Uzman, çözüm odaklı.",
  "",
  "## Ürün postu düzeni",
  "Ürün postu düzeni: tam kadraj Nano Banana sahnesi (serada ürün, gerçek ölçekte).",
  "- Üstte küçük satır + büyük kalın başlık + alt başlık.",
  "- Altta solda Partner Agro, sağda Stoller ve Corteva biologicals logosu (zemine göre beyaz/siyah).",
  "",
  "## Instagram profili",
  "Bağlantı: example",
].join("\n");

function product(overrides: Partial<BrandProduct> = {}): BrandProduct {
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
    ...overrides,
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

function kit(overrides: Partial<BrandKit> = {}): BrandKit {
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
    palette: [
      { name: "mavi", hex: "#246EB6", use: "Ana renk" },
      { name: "beyaz", hex: "#FFFFFF", use: "Görsel üstünde metin" },
    ],
    samples: [],
    notes: LAYOUT_NOTE,
    updatedAt: NOW,
    ...overrides,
  };
}

function seed(state: FakeApiState, withKit = true) {
  state.products.push(product());
  state.assetRecords.push(assetRecord("asset_sett", "sett.png"));
  state.assetRecords.push(assetRecord("logo_partner", "partneragro-logo.svg", "image/svg+xml"));
  state.assetRecords.push(assetRecord("logo_corteva_w", "corteva-beyaz.svg", "image/svg+xml"));
  state.assetRecords.push(assetRecord("logo_corteva_b", "corteva-siyah.svg", "image/svg+xml"));
  if (withKit) state.kits.set("brand_1", kit());
}

// --- the slot rule ---------------------------------------------------------------------------------

describe("ürün postu: AI sahne yuvası kuralı", () => {
  it("ürünlü bir post 'none' ya da boş yuvayla gelse de ai_generate olur", () => {
    expect(productSceneSlot({ imageSlot: "none", productIds: ["p"], contentType: "post" })).toEqual(
      { imageSlot: "ai_generate", imageBrief: PRODUCT_SCENE_IMAGE_BRIEF },
    );
    expect(
      productSceneSlot({ productIds: ["p"], contentType: "story", imageBrief: "Serada şişe" }),
    ).toEqual({ imageSlot: "ai_generate", imageBrief: "Serada şişe" });
  });

  it("sahibin seçtiği yollara dokunmaz: kendi fotoğrafı, hazır post, şablon, Reels, ürünsüz", () => {
    const base = { productIds: ["p"], contentType: "post" };
    expect(productSceneSlot({ ...base, imageSlot: "user_upload" })).toBeNull();
    expect(productSceneSlot({ ...base, imageSlot: "ai_generate" })).toBeNull();
    expect(productSceneSlot({ ...base, generate: false })).toBeNull();
    expect(productSceneSlot({ ...base, templateId: "tpl_1" })).toBeNull();
    expect(productSceneSlot({ ...base, contentType: "reel" })).toBeNull();
    expect(productSceneSlot({ imageSlot: "none", productIds: [], contentType: "post" })).toBeNull();
  });
});

// --- chat tools --------------------------------------------------------------------------------------

function chat(allow: boolean) {
  const { api, state } = createFakeApi({ brands: [fakeBrand()] });
  const signal = new AbortController().signal;
  const writer = new TurnWriter({ api, runId: "run_1", attempt: 1, signal, flushIntervalMs: 5 });
  const ex = new StudioToolExecutor({
    api,
    writer,
    runId: "run_1",
    conversationId: "conv_1",
    initialBrandId: "brand_1",
    initialOpenPlan: null,
    aliases: [],
    signal,
    consentPollIntervalMs: 5,
  });
  const decide = setInterval(() => {
    for (const p of state.parts) {
      if (p.type === "consent" && p.state === "pending") state.decideConsent(p.consentId, allow);
    }
  }, 5);
  return { state, ex, writer, stop: () => clearInterval(decide) };
}

const generated = (state: FakeApiState) =>
  state.jobs
    .filter((j) => j.type === "content.generate")
    .map((j) => ContentGeneratePayload.parse(j.payload));

describe("sohbet: ürün postu isteği şablon yoluna düşmez", () => {
  it("propose_plan: ürünlü kalemler (ajan 'none' yazsa da) AI sahne yuvasıyla kaydedilir", async () => {
    const c = chat(true);
    try {
      seed(c.state, false);
      const res = await c.ex.execute("propose_plan", {
        title: "Aralık",
        periodStart: "2026-12-01",
        periodEnd: "2026-12-07",
        items: [
          {
            platforms: ["instagram"],
            contentType: "post",
            title: "Sett ile güçlü doku",
            brief: "Sett tanıtımı",
            imageSlot: "none",
            products: ["@sett"],
          },
          {
            platforms: ["instagram"],
            contentType: "post",
            title: "Dünya Toprak Günü",
            brief: "Toprak sağlığı",
            imageSlot: "none",
          },
        ],
      });
      expect(res.isError, JSON.stringify(res.data)).toBe(false);
      const items = c.state.plans.at(-1)?.items ?? [];
      expect(items.map((i) => i.imageSlot)).toEqual(["ai_generate", "none"]);
      expect(items[0]?.imageBrief).toBe(PRODUCT_SCENE_IMAGE_BRIEF);
      expect((res.data as { notes: string[] }).notes.join(" ")).toContain("1. kalem ürün postu");
    } finally {
      c.stop();
    }
  });

  it("generate_post: ürün verilip yuva verilmezse AI sahne + ürün hattı (tek ücretli izin kartı)", async () => {
    const c = chat(true);
    try {
      seed(c.state, false);
      const res = await c.ex.execute("generate_post", {
        brief: "Sett ile güçlü doku ve kalite",
        title: "Sett",
        products: ["@sett"],
        engine: "wecra",
      });
      expect(res.isError, JSON.stringify(res.data)).toBe(false);
      const [payload] = generated(c.state);
      expect(payload?.imageSlot).toBe("ai_generate");
      expect(payload?.imageBrief).toBe(PRODUCT_SCENE_IMAGE_BRIEF);
      expect(payload?.productIds).toEqual(["prod_sett"]);
      expect(payload?.slotImage).toMatchObject({ consented: true, productIds: ["prod_sett"] });
      await c.writer.flush();
      const cards = c.state.parts.filter((p) => p.type === "consent");
      expect(cards).toHaveLength(1);
      expect(cards[0]?.type === "consent" ? cards[0].title : "").toBe(
        "Ürün görseli de üreteyim mi? (ücretli)",
      );
    } finally {
      c.stop();
    }
  });

  it("generate_post: ajan imageSlot 'none' yazsa da ürün postu şablon yoluna gitmez", async () => {
    const c = chat(false);
    try {
      seed(c.state, false);
      const res = await c.ex.execute("generate_post", {
        brief: "Cellerate",
        products: ["@sett"],
        imageSlot: "none",
      });
      // The owner said no to the paid scene picture: no product post at all (never a design
      // with the catalogue photo or an empty scene).
      expect(res.data).toMatchObject({ ok: false, reason: "product_scene_needs_image" });
      expect(generated(c.state)).toEqual([]);
      expect(c.state.contents.size).toBe(0);
      const noAsk = await c.ex.execute("generate_post", {
        brief: "Cellerate",
        products: ["@sett"],
        aiImage: false,
        repeat: true,
      });
      expect(noAsk.data).toMatchObject({ ok: false, reason: "product_scene_needs_image" });
      expect(generated(c.state)).toEqual([]);
    } finally {
      c.stop();
    }
  });

  it("accept_and_generate_plan: ürünlü kalemlerin görselleri varsayılan olarak da üretilir", async () => {
    const c = chat(true);
    try {
      seed(c.state, false);
      c.state.storedPlans.set("plan_p", plan());
      const res = await c.ex.execute("accept_and_generate_plan", { planId: "plan_p" });
      expect(res.isError, JSON.stringify(res.data)).toBe(false);
      await c.writer.flush();
      const card = c.state.parts.find((p) => p.type === "consent");
      expect(card?.type === "consent" ? card.detail : "").toContain("ürün: Sett");
      expect(c.state.planGenerates[0]?.input.slotImage).toEqual({
        consented: true,
        conversationId: "conv_1",
      });
    } finally {
      c.stop();
    }
  });

  it("accept_and_generate_plan: kullanıcı görsel istemediyse (aiImages false) görsel üretilmez", async () => {
    const c = chat(true);
    try {
      seed(c.state, false);
      c.state.storedPlans.set("plan_p", plan());
      await c.ex.execute("accept_and_generate_plan", { planId: "plan_p", aiImages: false });
      expect(c.state.planGenerates[0]?.input.slotImage).toBeUndefined();
    } finally {
      c.stop();
    }
  });
});

function plan(): Plan {
  return {
    id: "plan_p",
    brandId: "brand_1",
    conversationId: "conv_1",
    runId: "run_0",
    title: "Aralık",
    periodStart: "2026-12-01",
    periodEnd: "2026-12-07",
    status: "proposed",
    summary: "",
    revision: 1,
    decidedAt: null,
    rejectionReason: null,
    items: [
      {
        id: "item_1",
        planId: "plan_p",
        position: 0,
        date: null,
        platforms: ["instagram"],
        contentType: "post",
        title: "Sett",
        brief: "Sett",
        pillar: null,
        hook: null,
        imageSlot: "ai_generate",
        imageBrief: PRODUCT_SCENE_IMAGE_BRIEF,
        templateId: null,
        productIds: ["prod_sett"],
        imageView: null,
        status: "planned",
        similar: [],
        contentId: null,
        generation: null,
        createdAt: NOW,
        updatedAt: NOW,
      },
    ],
    createdAt: NOW,
    updatedAt: NOW,
  } as Plan;
}

// --- the kit note -----------------------------------------------------------------------------------

describe("kit notu: Ürün postu düzeni", () => {
  it("notlardaki bölümü bir sonraki başlığa kadar okur", () => {
    const note = productLayoutNote(LAYOUT_NOTE);
    expect(note).toContain("tam kadraj Nano Banana sahnesi");
    expect(note).toContain("Altta solda Partner Agro");
    expect(note).not.toContain("Instagram profili");
    expect(note).not.toContain("Uzman, çözüm odaklı");
    expect(productLayoutNote("ÜRÜN POSTU DÜZENI: tek satırlık not")).toBe("tek satırlık not");
    expect(productLayoutNote("## Tasarım kalıpları\nbaşka bir şey")).toBeNull();
    expect(productLayoutNote("")).toBeNull();
  });

  it("content.generate: ürün postunun tasarım talimatına kit notu kodla eklenir", async () => {
    const { api, state } = createFakeApi({ brands: [fakeBrand()] });
    seed(state);
    state.contents.set("content_1", content("content_1"));
    const calls: ClaudeCallOptions[] = [];
    const handler = createContentGenerateHandler(
      generateDeps(api, async (options) => {
        calls.push(options);
        return designResult(slotHtml);
      }),
    );
    const job = jobFor("job_gen", "content_1", {
      brief: "Sett ile güçlü doku",
      type: "post",
      engine: "html",
      imageSlot: "ai_generate",
      productIds: ["prod_sett"],
    });
    await handler.run(job.payload as never, ctxFor(job));
    const first = calls[0]?.content[0];
    const text = first?.type === "text" ? first.text : "";
    expect(text).toContain("Ürün postu düzeni (markanın kitinden");
    expect(text).toContain("tam kadraj Nano Banana sahnesi");
    expect(text).toContain("Kalsiyum ve bor");
  });

  it("ürünsüz postlara ve kitte not yoksa hiçbir şey eklenmez", async () => {
    const { api, state } = createFakeApi({ brands: [fakeBrand()] });
    seed(state);
    state.kits.set("brand_1", kit({ notes: "## Ses tonu\nSade." }));
    state.contents.set("content_1", content("content_1"));
    state.contents.set("content_2", content("content_2"));
    const calls: ClaudeCallOptions[] = [];
    const handler = createContentGenerateHandler(
      generateDeps(api, async (options) => {
        calls.push(options);
        return designResult(slotHtml);
      }),
    );
    const a = jobFor("job_a", "content_1", {
      brief: "Sett",
      type: "post",
      engine: "html",
      imageSlot: "ai_generate",
      productIds: ["prod_sett"],
    });
    await handler.run(a.payload as never, ctxFor(a));
    state.kits.set("brand_1", kit());
    const b = jobFor("job_b", "content_2", {
      brief: "Toprak günü",
      type: "post",
      engine: "html",
      imageSlot: "ai_generate",
    });
    await handler.run(b.payload as never, ctxFor(b));
    for (const call of calls) {
      const first = call.content[0];
      expect(first?.type === "text" ? first.text : "").not.toContain("Ürün postu düzeni (markanın");
    }
  });
});

// --- the brand kit without a profile ------------------------------------------------------------------

describe("onaylı profil yokken marka kiti", () => {
  it("nötr beyaz şablon yerine kitin logoları (açık/koyu), renkleri ve fontlarıyla geçici bağlam", async () => {
    const { api, state } = createFakeApi({ brands: [fakeBrand()] });
    seed(state);
    const brand = await loadBrandContext({
      api,
      brandId: "brand_1",
      cacheDir: mkdtempSync(path.join(tmpdir(), "kit-brand-")),
    });
    expect(brand.mode).toBe("provisional");
    expect(brand.label).toContain("marka kitinden");
    expect(brand.fontFamilies).toContain("Matter");
    expect(brand.logos.map((l) => [l.path, l.on])).toEqual([
      ["/brand/logos/partner-agro-renkli-light.svg", "light"],
      ["/brand/logos/corteva-biologicals-beyaz-dark.svg", "dark"],
      ["/brand/logos/corteva-biologicals-siyah-light.svg", "light"],
    ]);
    expect(brand.designRules).toContain("Ürün postu düzeni");
    expect(brand.designRules).not.toContain("No logo");
    // Wecra places the kit's logo files by their asset id.
    expect(brandPictures(brand).map((p) => [p.assetId, p.kind, p.note])).toEqual([
      ["logo_partner", "logo", "light zeminler için"],
      ["logo_corteva_w", "logo", "dark zeminler için"],
      ["logo_corteva_b", "logo", "light zeminler için"],
    ]);
    expect(brand.promptTokens).not.toHaveProperty("fileAssets");
    expect((brand.tokens.usage as { accent?: string }).accent).toBe("mavi");
  });

  it("kit boşsa ya da okunamıyorsa nötr varsayılan kalır", async () => {
    const { api } = createFakeApi({ brands: [fakeBrand()] });
    const brand = await loadBrandContext({ api, brandId: "brand_1", cacheDir: tmpdir() });
    expect(brand.mode).toBe("neutral");
    const fromBuild = buildBrandContext({
      brand: fakeBrand(),
      profile: null,
      api,
      cacheDir: tmpdir(),
      kit: { kit: kit({ logos: [], fonts: [], palette: [] }), logoExt: {} },
    });
    expect(fromBuild.mode).toBe("neutral");
  });

  it("kit belirteçleri bilinmeyen türdeki logoyu dışarıda bırakır", () => {
    const raw = kitBrandTokens({ kit: kit(), logoExt: { logo_partner: "svg" } });
    expect(Object.keys(raw.logos as object)).toEqual(["partner-agro-renkli-light"]);
    expect(raw.fileAssets).toEqual({ "logos/partner-agro-renkli-light.svg": "logo_partner" });
  });
});

// --- the Wecra brief ----------------------------------------------------------------------------------

function wecraBrief(overrides: Partial<WecraBrief> = {}): WecraBrief {
  return {
    title: "Sett",
    brief: "Sett ile güçlü doku",
    contentType: "post",
    platforms: ["instagram"],
    size: { width: 1080, height: 1350 },
    slides: { min: 1, max: 1 },
    imageSlot: "ai_generate",
    imageBrief: "Serada Sett şişesi",
    instructions: null,
    date: null,
    pillar: null,
    language: "tr",
    pictures: [
      { assetId: "logo_partner", kind: "logo", label: "partner" },
      { assetId: "asset_sett", kind: "ürün: Sett", label: "Sett (kapak)" },
    ],
    ...overrides,
  };
}

describe("Wecra: ürün postu düzeni", () => {
  it("tam kadraj AI sahnesi, üstte başlık, altta logo şeridi; ürün fotoğrafı yapıştırılmaz", () => {
    const brief = wecraBrief();
    expect(isProductScenePost(brief)).toBe(true);
    const text = wecraDesignPrompt(brief);
    expect(text).toContain(`"${AI_PICTURE_LAYER}" at x 0, y 0, 1080x1350 (full bleed`);
    expect(text).toContain("logo strip");
    expect(text).toContain("never place any picture in it");
    expect(text).not.toContain("never put text over it");
    expect(pictureAreaNotes(brief).join(" ")).toContain("full-bleed AI scene photo");
  });

  it("ürünsüz AI postu ve ürün fotoğraflı görselsiz post eski kuralla kalır", () => {
    const scene = wecraBrief({ pictures: [] });
    expect(isProductScenePost(scene)).toBe(false);
    expect(wecraDesignPrompt(scene)).toContain("never put text over it");
    expect(isProductScenePost(wecraBrief({ imageSlot: "none" }))).toBe(false);
  });
});

// --- helpers ----------------------------------------------------------------------------------------

function content(id: string): Content {
  return {
    id,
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

function designResult(html: string): ClaudeCallResult {
  return {
    output: {
      slides: [{ id: "slide-1", html }],
      caption: "Sett. #sett",
      rationale: "Tek fikir.",
      critique: [],
      changes: [],
    },
    text: "",
    model: "claude-opus-5-5",
    cliVersion: "2.1.292",
    usage: {
      inputTokens: 5,
      outputTokens: 100,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      costUsd: 0.01,
      durationMs: 10,
      durationApiMs: 10,
      wallMs: 10,
    },
    rateLimit: undefined,
  };
}

function cleanReport(): LintReport {
  return {
    schema: "studio.lint/1",
    kit: "0",
    contract: "v1",
    artboard: { width: 1080, height: 1350 },
    ok: true,
    summary: { errors: 0, warnings: 0, info: 0 },
    stages: { static: true, layout: true, pixel: true, render: true },
    issues: [],
    layers: [],
  } as LintReport;
}

function generateDeps(api: ContentGenerateDeps["api"], runner: ClaudeRunner): ContentGenerateDeps {
  const renderer: SlideRenderer = {
    async renderAndLint() {
      return {
        jpeg: new Uint8Array(
          await sharp({
            create: { width: 1080, height: 1350, channels: 3, background: "#ffffff" },
          })
            .jpeg()
            .toBuffer(),
        ),
        pixelWidth: 1080,
        pixelHeight: 1350,
        deviceScaleFactor: 1,
        network: { blocked: [], missing: [] },
        served: [],
        timings: {
          contextMs: 1,
          loadMs: 1,
          assetsMs: 1,
          screenshotMs: 1,
          encodeMs: 1,
          totalMs: 5,
        },
        report: cleanReport(),
      };
    },
  };
  return {
    api,
    gate: new ClaudeGate({ runner }),
    settings: loadAgentSettings({}),
    logger: silentLogger,
    health: () => ({ state: "ok", message: "ok", checkedAt: NOW }),
    stateDir: mkdtempSync(path.join(tmpdir(), "worker-product-post-")),
    renderer: () => renderer,
    checkModelCaller: null,
    checkVisionRoute: null,
  };
}

function jobFor(id: string, contentId: string, payload: Record<string, unknown>): Job {
  return {
    id,
    type: "content.generate",
    status: "running",
    payload,
    brandId: "brand_1",
    contentId,
    createdAt: NOW,
    updatedAt: NOW,
  };
}

function ctxFor(job: Job): JobContext {
  return {
    jobId: job.id,
    job,
    attempt: 1,
    workerId: "mac",
    signal: new AbortController().signal,
    progress: () => {},
    log: () => {},
  };
}
