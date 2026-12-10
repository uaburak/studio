import { mkdtempSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  type BrandProduct,
  ImageGeneratePayload,
  type Job,
  ProductLabelReadPayload,
} from "@studio/contract";
import sharp from "sharp";
import { describe, expect, it } from "vitest";
import { loadAgentSettings } from "../src/agent.ts";
import { BudgetExceededError } from "../src/ai/policy.ts";
import type { AiUsageRecorder } from "../src/ai/usage-recorder.ts";
import { STUDIO_TOOLS, StudioToolExecutor } from "../src/chat/tools.ts";
import { TurnWriter } from "../src/chat/writer.ts";
import { ClaudeGate } from "../src/claude/gate.ts";
import {
  type AttemptEvaluation,
  attemptsLine,
  correctiveInstructions,
  evaluateAttempt,
  finalReport,
  labelProblemNote,
  nextStep,
  pickBest,
  unreadableOnly,
} from "../src/image/attempts.ts";
import {
  buildLabelPreservingScenePrompt,
  compositeProduct,
  cutoutProduct,
  visionWorkDir,
  writeUpright,
} from "../src/image/compose.ts";
import { compareGeometry, dominantColors, measureCutout } from "../src/image/geometry.ts";
import { createImageGenerateHandler, type ImageGenerateDeps } from "../src/image/handler.ts";
import { compareLabel, mainLabelLines, normalizeLabelText } from "../src/image/label-check.ts";
import type { ReferenceDescription } from "../src/image/product-description.ts";
import { createProductLabelReadHandler, productLabelUpdate } from "../src/image/product-label.ts";
import {
  buildProductImagePrompt,
  labelQuoteLine,
  NO_OVERLAY_RULE,
  scaleHint,
  typicalHeightCm,
} from "../src/image/product-prompt.ts";
import { chooseProductStrategy, classifyProductPhoto } from "../src/image/strategy.ts";
import { CHECK_ASPECTS } from "../src/image/verify.ts";
import type { VisionModelCaller, VisionModelRequest } from "../src/image/vision-model.ts";
import { type Logger, silentLogger } from "../src/log.ts";
import type { JobContext } from "../src/registry.ts";
import type { RenderCapable } from "../src/render/handler.ts";
import { createFakeApi, type FakeApiState, fakeBrand, NOW } from "./fake-api.ts";
import { type FakeVisionOptions, fakeVision, line } from "./fake-vision.ts";

/*
 * The product post line (docs/URETIM-RESIM.md "Ürün postu hattı"): strategy choice (cut-out →
 * composite), prompts, label comparison, the verdict of a try, corrective retries within the
 * budget, the alpha composite, the label read stored on the product, and the chat tools. Every
 * model call is a fake: nothing here reaches Gemini or Claude.
 */

// --- fixtures -----------------------------------------------------------------------------------

const GREEN = "#1E5631";

async function png(width: number, height: number, color = GREEN): Promise<Uint8Array> {
  return new Uint8Array(
    await sharp({ create: { width, height, channels: 3, background: color } })
      .png()
      .toBuffer(),
  );
}

/** A cut-out ("dekupe") product: a green block on a transparent background. */
async function cutoutPhoto(width = 800, height = 1000): Promise<Uint8Array> {
  const block = await sharp({
    create: { width: width / 2, height: height / 2, channels: 4, background: GREEN },
  })
    .png()
    .toBuffer();
  return new Uint8Array(
    await sharp({
      create: { width, height, channels: 4, background: { r: 0, g: 0, b: 0, alpha: 0 } },
    })
      .composite([{ input: block, left: width / 4, top: height / 4 }])
      .png()
      .toBuffer(),
  );
}

/** A white studio shot: a green block on white. */
async function whitePhoto(): Promise<Uint8Array> {
  const block = await sharp({ create: { width: 400, height: 500, channels: 3, background: GREEN } })
    .png()
    .toBuffer();
  return new Uint8Array(
    await sharp({ create: { width: 800, height: 1000, channels: 3, background: "#FFFFFF" } })
      .composite([{ input: block, left: 200, top: 250 }])
      .png()
      .toBuffer(),
  );
}

function product(overrides: Partial<BrandProduct> = {}): BrandProduct {
  return {
    id: "prod_nitro",
    brandId: "brand_1",
    name: "Nitro-Plus 9+B",
    slug: "nitro-plus",
    description: "Sıvı gübre",
    category: "Gübre",
    tags: [],
    notes: "",
    imageAssetIds: ["asset_cover"],
    labelText: "",
    labelSource: null,
    labelReadAt: null,
    labelColors: [],
    packaging: "jerrycan",
    photoKind: "unknown",
    netQuantity: "20 L",
    createdAt: NOW,
    updatedAt: NOW,
    ...overrides,
  };
}

async function seed(state: FakeApiState, cover: Uint8Array, overrides: Partial<BrandProduct> = {}) {
  state.products.push(product(overrides));
  state.assets.set("asset_cover", { bytes: cover, contentType: "image/png" });
  state.assetRecords.push({
    id: "asset_cover",
    brandId: "brand_1",
    kind: "image",
    source: "upload",
    objectKey: "brands/brand_1/asset_cover",
    mimeType: "image/png",
    bytes: cover.byteLength,
    sha256: "0".repeat(64),
    width: 800,
    height: 1000,
    durationMs: null,
    originalFilename: "nitro-on.png",
    createdAt: NOW,
  });
}

const DESCRIBED = {
  view: "ön",
  labelLines: ["NITRO-PLUS 9+B", "Bor %11"],
  brand: "MTM Agro",
  logo: "",
  colors: [{ name: "koyu yeşil", hex: "1e5631", where: "etiket" }],
  patterns: "",
  materials: "plastik",
  shape: "bidon",
  proportions: "",
  closure: "beyaz kapak",
  transparency: "opak",
  otherDetails: "",
  packaging: "jerrycan",
  netQuantity: "20 L",
  aiGenerated: false,
};

function allOk(except: Partial<Record<string, string>> = {}) {
  return {
    items: CHECK_ASPECTS.map((aspect) => ({
      aspect,
      ok: !(aspect in except),
      note: except[aspect] ?? "",
    })),
    summary: "",
  };
}

/** Vision model stand-in; `verify` answers in turn (the last one repeats). */
function fakeModel(answers: { describe?: unknown; verify?: unknown[] }) {
  const calls: { kind: "describe" | "verify"; req: VisionModelRequest }[] = [];
  let verifies = 0;
  const productVision = (kind: "describe" | "verify"): VisionModelCaller => {
    return async (req) => {
      calls.push({ kind, req });
      if (kind === "describe") return { output: answers.describe, model: "fake" };
      const list = answers.verify ?? [allOk()];
      const out = list[Math.min(verifies, list.length - 1)];
      verifies++;
      return { output: out, model: "fake" };
    };
  };
  return { calls, productVision };
}

interface GeminiRequestPart {
  text?: string;
  inlineData?: { mimeType?: string; data?: string };
  imageMetadata?: { referenceType?: string };
}

/**
 * Gemini image stand-in (never the real API): returns `picture` (a masked edit: `edited`, or
 * `editResponse`'s answer), records the prompts and which call each request was.
 */
function geminiImage(
  picture: Uint8Array,
  options: { edited?: Uint8Array; editResponse?: () => Response } = {},
) {
  const prompts: string[] = [];
  /** The inline pictures of each request (base64 PNG / JPEG). */
  const images: string[][] = [];
  /** `generate` or `edit` (a request with a MASK part), in order. */
  const kinds: ("generate" | "edit")[] = [];
  /** The masked edit requests as sent. */
  const edits: { parts: GeminiRequestPart[]; generationConfig: Record<string, unknown> }[] = [];
  const fetchFn: typeof fetch = async (_input, init) => {
    const body = JSON.parse(String(init?.body)) as {
      contents: { parts: GeminiRequestPart[] }[];
      generationConfig: Record<string, unknown>;
    };
    const parts = body.contents[0]?.parts ?? [];
    const edit = parts.some((p) => p.imageMetadata?.referenceType === "MASK");
    kinds.push(edit ? "edit" : "generate");
    prompts.push(parts.find((p) => typeof p.text === "string")?.text ?? "");
    images.push(parts.flatMap((part) => (part.inlineData?.data ? [part.inlineData.data] : [])));
    if (edit) {
      edits.push({ parts, generationConfig: body.generationConfig });
      if (options.editResponse) return options.editResponse();
    }
    const out = edit && options.edited ? options.edited : picture;
    return new Response(
      JSON.stringify({
        candidates: [
          {
            content: {
              parts: [
                {
                  inlineData: {
                    mimeType: "image/png",
                    data: Buffer.from(out).toString("base64"),
                  },
                },
              ],
            },
          },
        ],
      }),
      { status: 200, headers: { "content-type": "application/json" } },
    );
  };
  return { prompts, images, kinds, edits, fetchFn };
}

const dummyRenderer: RenderCapable = {
  async render() {
    throw new Error("no render in these tests");
  },
  async renderAndLint() {
    throw new Error("unused");
  },
};

function handlerDeps(
  api: ImageGenerateDeps["api"],
  options: {
    fetchFn: typeof fetch;
    vision?: FakeVisionOptions;
    productVision?: ImageGenerateDeps["productVision"];
    aiUsage?: AiUsageRecorder;
    env?: Record<string, string>;
    logger?: Logger;
  },
) {
  const vision = fakeVision(options.vision ?? {});
  const deps: ImageGenerateDeps = {
    api,
    gate: new ClaudeGate({
      runner: async () => {
        throw new Error("no Claude in these tests");
      },
    }),
    settings: loadAgentSettings({ GEMINI_API_KEY: "test-key", ...(options.env ?? {}) }),
    logger: options.logger ?? silentLogger,
    health: () => ({ state: "ok", message: "ok", checkedAt: NOW }),
    stateDir: mkdtempSync(path.join(tmpdir(), "worker-pipeline-")),
    renderer: () => dummyRenderer,
    imageFetch: options.fetchFn,
    vision,
    ...(options.productVision ? { productVision: options.productVision } : {}),
    ...(options.aiUsage ? { aiUsage: options.aiUsage } : {}),
  };
  return { deps, vision };
}

function jobCtx(id: string, type: Job["type"], payload: Record<string, unknown>): JobContext {
  return {
    jobId: id,
    job: {
      id,
      type,
      status: "running",
      brandId: "brand_1",
      payload,
      createdAt: NOW,
      updatedAt: NOW,
    },
    attempt: 1,
    workerId: "mac",
    signal: new AbortController().signal,
    progress: () => {},
    log: () => {},
  };
}

function runImage(deps: ImageGenerateDeps, id: string, payload: Record<string, unknown>) {
  return createImageGenerateHandler(deps).run(
    ImageGeneratePayload.parse(payload),
    jobCtx(id, "image.generate", payload),
  ) as Promise<Record<string, unknown>>;
}

const LABEL_BOX = { x: 0.3, y: 0.4, width: 0.4, height: 0.05 };
const LABEL_OCR = [
  line("NITRO-PLUS 9+B", { ...LABEL_BOX, y: 0.3 }),
  line("Bor %11", { ...LABEL_BOX, y: 0.4 }),
];

const APPROVAL = {
  kind: "product_image",
  conversationId: "conv_1",
  contentId: "cnt_1",
  slotId: "ai-image",
  productId: "prod_nitro",
};

// --- label text: normalization and comparison ----------------------------------------------------

describe("label text comparison", () => {
  it("normalizes Turkish case, punctuation and glued units", () => {
    expect(normalizeLabelText("NİTRO-PLUS 9+B")).toBe("nitro plus 9 b");
    expect(normalizeLabelText("25KG  Gübre!")).toBe("25 kg gübre");
    expect(normalizeLabelText("ŞIRKET ÇİÇEK")).toBe("şırket çiçek");
  });

  it("passes a lost diacritic, fails a changed number or a changed name", () => {
    const ok = compareLabel({
      expected: ["BOL ÇİÇEK", "Bor %11"],
      source: "owner",
      found: ["BOL ÇİCEK", "Bor %11"],
    });
    expect(ok.status).toBe("ok");
    const number = compareLabel({ expected: ["Bor %11"], source: "owner", found: ["Bor %1"] });
    expect(number.status).toBe("mismatch");
    expect(number.missing).toEqual(["Bor %11"]);
    const name = compareLabel({
      expected: ["NITRO-PLUS 9+B"],
      source: "ocr",
      found: ["NITRO-PIUS 9+B"],
    });
    expect(name.status).toBe("mismatch");
    const none = compareLabel({ expected: ["NITRO-PLUS"], source: "ocr", found: [] });
    expect(none.status).toBe("unreadable");
  });
});

// --- the verdict of one try ------------------------------------------------------------------------

describe("evaluateAttempt", () => {
  it("passes a clean check and fails with the reasons named", () => {
    const clean = evaluateAttempt({
      strategy: "full",
      checkReport: { passed: true, items: allOk().items, summary: "" },
    });
    expect(clean).toMatchObject({ passed: true, verifiable: true, problems: [] });

    const bad = evaluateAttempt({
      strategy: "full",
      checkReport: {
        passed: false,
        items: allOk({ "Etiket yazısı": "'NITRO-PLUS' yazısı 'NITRO-PIUS' olmuş" }).items,
        summary: "",
      },
      geometry: [{ code: "cropped", note: "ürün kadrajın alt kenarından kesilmiş", fix: "x" }],
    });
    expect(bad.passed).toBe(false);
    expect(bad.problems.map((p) => p.code)).toEqual(["label", "cropped"]);
    expect(bad.problems[0]?.note).toContain("'NITRO-PLUS' yazısı 'NITRO-PIUS' olmuş");
    expect(bad.penalty).toBeGreaterThan(clean.penalty);
  });

  it("never fails a composite's real label (its own pixels), only the scene's extra text", () => {
    const label = compareLabel({
      expected: ["NITRO-PLUS 9+B"],
      source: "ocr",
      found: ["NITRO PIUS 9+8"],
    });
    expect(labelProblemNote(label)).toBe(
      "etiket farklı: beklenen 'NITRO-PLUS 9+B', okunan 'NITRO PIUS 9+8'",
    );
    const e = evaluateAttempt({
      strategy: "composite",
      labelCheck: label,
      checkReport: { passed: true, items: allOk().items, summary: "" },
      strayText: ["SALE"],
    });
    expect(e.passed).toBe(false);
    expect(e.problems.map((p) => p.code)).toEqual(["extra_text"]);
  });

  it("passes when only micro print cannot be read; fails a main text read wrong", () => {
    expect(unreadableOnly("'PHYSIOLOGICAL', 'TECHNOLOGY' ve '1L' küçük yazıları okunamıyor")).toBe(
      true,
    );
    expect(unreadableOnly("'ALGROW' yerine 'ALGRAW' yazılmış")).toBe(false);
    expect(unreadableOnly("beklenen 'ALGROW', görselde 'ALGR0W' okunuyor")).toBe(false);
    const micro = evaluateAttempt({
      strategy: "full",
      checkReport: {
        passed: false,
        items: allOk({
          "Etiket yazısı": "'PHYSIOLOGICAL', 'TECHNOLOGY', '1L' okunamıyor (çok küçük)",
        }).items,
        summary: "",
      },
    });
    expect(micro).toMatchObject({ passed: true, problems: [], forgiven: ["Etiket yazısı"] });
    const report = finalReport({
      chosenReport: {
        passed: false,
        items: allOk({ "Etiket yazısı": "'TECHNOLOGY' okunamıyor" }).items,
        summary: "Şu kısımlar hatalı geldi: etiket yazısı ('TECHNOLOGY' okunamıyor).",
      },
      records: [{ attempt: 1, strategy: "full", evaluation: micro }],
      chosen: 0,
    });
    expect(report?.passed).toBe(true);
    expect(report?.needsReview).toBeUndefined();
    expect(report?.items.every((i) => i.ok)).toBe(true);
    expect(report?.summary).toMatch(/^Kontrol temiz/);

    const wrong = evaluateAttempt({
      strategy: "full",
      checkReport: {
        passed: false,
        items: allOk({ "Etiket yazısı": "ürün adı 'ALGROW' yerine 'ALGRAW' olmuş" }).items,
        summary: "",
      },
    });
    expect(wrong.passed).toBe(false);
    expect(wrong.problems.map((p) => p.code)).toEqual(["label"]);
    expect(nextStep(wrong, 1, 3)).toBe("retry");
  });

  it("checks only the main label lines: product name, brand and big lines", () => {
    const lines = ["ALGROW", "PHYSIOLOGICAL", "TECHNOLOGY", "Stoller", "1L"];
    const heights = new Map([
      ["ALGROW", 0.08],
      ["PHYSIOLOGICAL", 0.015],
      ["TECHNOLOGY", 0.015],
      ["Stoller", 0.03],
      ["1L", 0.012],
    ]);
    expect(mainLabelLines(lines, { heights, names: ["Algrow", "Stoller"] })).toEqual([
      "ALGROW",
      "Stoller",
    ]);
    expect(mainLabelLines(lines, { names: ["Stoller Algrow"] })).toEqual(["ALGROW", "Stoller"]);
    expect(mainLabelLines(["MYSTERY", "x 1L"], {})).toEqual(["MYSTERY"]);
  });

  it("is not verifiable without OCR and model, and then never retries", () => {
    const blind = evaluateAttempt({
      strategy: "full",
      checkReport: {
        passed: false,
        items: [{ aspect: "Görsel kontrol", ok: false, note: "model yok" }],
        summary: "",
      },
    });
    expect(blind).toMatchObject({ passed: false, verifiable: false, problems: [] });
    expect(nextStep(blind, 1, 3)).toBe("stop_unverifiable");
  });
});

// --- retries and the best pick --------------------------------------------------------------------

describe("retry decisions", () => {
  const ev = (
    passed: boolean,
    penalty: number,
    labelScore: number | null = null,
  ): AttemptEvaluation => ({
    passed,
    verifiable: true,
    problems: passed ? [] : [{ code: "label", note: "x" }],
    penalty,
    labelScore,
    forgiven: [],
  });

  it("retries while tries are left and stops when passed or out of tries", () => {
    expect(nextStep(ev(false, 5), 1, 3)).toBe("retry");
    expect(nextStep(ev(false, 5), 3, 3)).toBe("stop_exhausted");
    expect(nextStep(ev(true, 0), 1, 3)).toBe("accept");
    expect(nextStep(ev(false, 5), 1, 1)).toBe("stop_exhausted");
  });

  it("picks the passed try, else the lightest problems, else the best label read", () => {
    expect(pickBest([ev(false, 5), ev(true, 0), ev(false, 1)])).toBe(1);
    expect(pickBest([ev(false, 5), ev(false, 2), ev(false, 3)])).toBe(1);
    expect(pickBest([ev(false, 5, 0.4), ev(false, 5, 0.9)])).toBe(1);
  });

  it("writes a corrective prompt naming the problem and an attempt line", () => {
    const text = correctiveInstructions(1, [
      { code: "label", note: "etiket farklı: beklenen 'Bor %11', okunan 'Bor %1'" },
      { code: "extra_text", note: "sahnede yazı var" },
    ]);
    expect(text).toContain("CORRECTION — try 2");
    expect(text).toContain("letter for letter");
    expect(text).toContain("Found: etiket farklı: beklenen 'Bor %11', okunan 'Bor %1'");
    expect(text).toContain("NO text at all");
    const records = [
      { attempt: 1, strategy: "full" as const, evaluation: ev(false, 5) },
      { attempt: 2, strategy: "full" as const, evaluation: ev(true, 0) },
    ];
    expect(attemptsLine(records, 1)).toBe(
      "Deneme 1: etiket hatası → yeniden üretildi · Deneme 2: geçti → seçildi",
    );
    const report = finalReport({
      chosenReport: { passed: true, items: [], summary: "Temiz." },
      records,
      chosen: 1,
    });
    expect(report?.attempts?.map((a) => a.outcome)).toEqual(["retried", "chosen"]);
    expect(report?.summary).toMatch(/^Deneme 1: etiket hatası → yeniden üretildi/);
    expect(report?.needsReview).toBeUndefined();
  });
});

// --- strategy ---------------------------------------------------------------------------------------

describe("strategy choice", () => {
  it("measures cut-out, white studio and real-setting photos", async () => {
    expect((await classifyProductPhoto(await cutoutPhoto())).kind).toBe("cutout");
    expect((await classifyProductPhoto(await whitePhoto())).kind).toBe("white_studio");
    expect((await classifyProductPhoto(await png(800, 1000))).kind).toBe("environment");
  });

  it("always redraws (A): cut-outs, white studio shots and old composite requests too", async () => {
    const cut = await classifyProductPhoto(await cutoutPhoto());
    const white = await classifyProductPhoto(await whitePhoto());
    for (const measured of [cut, white, null]) {
      for (const productPhotoKind of [
        "cutout",
        "white_studio",
        "environment",
        "ai",
        undefined,
      ] as const) {
        const choice = chooseProductStrategy({ upgrade: false, productPhotoKind, measured });
        expect(choice.strategy).toBe("full");
      }
    }
    // A clean photo is named in the reason (it becomes the 2× reference and the close-up).
    expect(
      chooseProductStrategy({ upgrade: false, productPhotoKind: "environment", measured: cut }),
    ).toMatchObject({
      strategy: "full",
      photoKind: "cutout",
      reason: expect.stringContaining("etiket yakın planı"),
    });
    expect(
      chooseProductStrategy({ upgrade: true, productPhotoKind: "cutout", measured: cut }).strategy,
    ).toBe("full");
  });
});

// --- prompts ------------------------------------------------------------------------------------------

describe("prompts", () => {
  it("quotes the label verbatim, forbids added text, gives the real size", () => {
    expect(labelQuoteLine(["NITRO-PLUS 9+B", "Bor %11"])).toContain('"NITRO-PLUS 9+B" / "Bor %11"');
    expect(typicalHeightCm("jerrycan", "20 L")).toBe(46);
    expect(typicalHeightCm("bottle", "1 L")).toBe(27);
    expect(scaleHint({ packaging: "jerrycan", netQuantity: "20 L" })).toContain(
      "20 L plastic jerrycan, about 46 cm tall",
    );
    const prompt = buildProductImagePrompt({
      request: "Serada, sabah ışığı",
      mode: "scene",
      products: [{ product: product(), descriptions: [] }],
      style: "",
      aspectRatio: "3:4",
      extras: {
        labelLines: ["NITRO-PLUS 9+B"],
        packaging: "jerrycan",
        netQuantity: "20 L",
        forDesign: true,
        correction: "CORRECTION — try 2: fix it",
      },
    });
    expect(prompt.startsWith("CORRECTION — try 2")).toBe(true);
    expect(prompt).toContain("shot in camera on location, not a composite");
    expect(prompt).toContain("Do NOT paste or cut out the reference photo");
    expect(prompt).toContain("Physical integration (very important)");
    expect(prompt).toContain("85mm lens, f/2.8");
    expect(prompt).toContain("LABEL: REPRODUCE EXACTLY");
    expect(prompt).toContain('- "NITRO-PLUS 9+B"');
    expect(prompt).toContain('Critical values: "NITRO-PLUS 9+B"');
    expect(prompt).toContain("write I without a dot");
    expect(prompt).toContain(NO_OVERLAY_RULE);
    // Relative composition (the image model does not keep percentages).
    expect(prompt).toContain("at least as tall as the product itself");
    expect(prompt).not.toMatch(/\d+ ?%/);
    expect(prompt).toContain("about 46 cm tall");
    const withRefs = buildProductImagePrompt({
      request: "Sera",
      mode: "scene",
      products: [{ product: product(), descriptions: [] }],
      style: "",
      aspectRatio: "3:4",
      extras: { references: ["product", "closeup", "photo"], labelLines: ["BOL ÇİÇEK"] },
    });
    expect(withRefs).toContain("- Image 1: the product");
    expect(withRefs).toContain("- Image 2: a close-up of the same label");
    expect(withRefs).toContain("- Image 3: another photo of the same product");
    expect(withRefs).toContain("keep the Turkish letters exactly");

    const scene = buildLabelPreservingScenePrompt("Domates tarlası, taş üstü", "3:4", {
      labelLines: ["NITRO-PLUS 9+B"],
      scaleHint: scaleHint({ packaging: "jerrycan", netQuantity: "20 L" }),
      forDesign: true,
    });
    expect(scene).toContain("Do NOT draw any product");
    expect(scene).toContain('"NITRO-PLUS 9+B"');
    expect(scene).toContain("about 46 cm tall");
    expect(scene).toContain("space for a headline");
  });
});

// --- the alpha composite --------------------------------------------------------------------------------

describe("composite", () => {
  it("cuts a cut-out by its own alpha and pastes its pixels unchanged", async () => {
    const vision = fakeVision();
    const stateDir = mkdtempSync(path.join(tmpdir(), "worker-alpha-"));
    const dir = await visionWorkDir(stateDir);
    const ref = await cutoutPhoto(400, 600);
    const file = await writeUpright(dir, "reference.png", ref);
    const cut = await cutoutProduct({ vision, stateDir, logger: silentLogger }, file, ref, dir);
    expect(cut.method).toBe("alpha");
    expect([cut.width, cut.height]).toEqual([200, 300]);
    // Vision is not asked: the photo's alpha is the silhouette.
    expect(vision.calls.some((c) => c.command === "foreground-mask")).toBe(false);

    const scene = await png(1080, 1440, "#C8D8E8");
    const rect = { left: 440, top: 700, width: 200, height: 300 };
    const out = await compositeProduct(scene, cut, rect, { matchLight: false });
    const { data, info } = await sharp(out.bytes).raw().toBuffer({ resolveWithObject: true });
    const at = (x: number, y: number) => {
      const i = (y * info.width + x) * info.channels;
      return [data[i], data[i + 1], data[i + 2]];
    };
    // The product's own colour in the middle of its place, the scene outside it.
    expect(at(540, 850)).toEqual([0x1e, 0x56, 0x31]);
    expect(at(100, 100)).toEqual([0xc8, 0xd8, 0xe8]);
  });

  it("measures the box ratio and main colours, and flags a changed shape or a cut product", async () => {
    const m = await measureCutout(await cutoutPhoto(400, 600));
    expect(m?.aspect).toBeCloseTo(200 / 300, 2);
    expect(m?.colors[0]?.hex).toBe("#1E5631");
    expect(dominantColors(new Uint8Array([255, 0, 0, 255, 255, 0, 0, 255, 0, 0, 255, 0]))).toEqual([
      { hex: "#FF0000", share: 1 },
    ]);
    const findings = compareGeometry(m, {
      box: { x: 0.2, y: 0.1, width: 0.6, height: 0.4 },
      frameWidth: 1000,
      frameHeight: 1000,
      instanceAreas: [0.24, 0.2],
      measure: { aspect: 1.5, colors: [{ hex: "#E02020", share: 1 }] },
    });
    expect(findings.map((f) => f.code)).toEqual(["ghost", "shape", "color"]);
    const cropped = compareGeometry(m, {
      box: { x: 0.3, y: 0.5, width: 0.3, height: 0.5 },
      frameWidth: 1000,
      frameHeight: 1000,
      instanceAreas: [0.15],
      measure: null,
    });
    expect(cropped.map((f) => f.code)).toEqual(["cropped"]);
  });
});

// --- the handler -----------------------------------------------------------------------------------------

describe("image.generate: product post line", () => {
  it("redraws a real-setting photo (A), retries once with a corrective prompt, keeps the passing try", async () => {
    const { api, state } = createFakeApi({ brands: [fakeBrand()] });
    await seed(state, await png(800, 1000));
    const gemini = geminiImage(await png(1080, 1350));
    const model = fakeModel({
      describe: DESCRIBED,
      verify: [
        allOk({ "Etiket yazısı": "'NITRO-PLUS 9+B' yazısı 'NITRO-PIUS 9+B' olmuş" }),
        allOk(),
      ],
    });
    const { deps } = handlerDeps(api, {
      fetchFn: gemini.fetchFn,
      vision: { ocr: { reference: LABEL_OCR, generated: LABEL_OCR } },
      productVision: model.productVision,
      // A label-only fault is repaired with a mask first (see "label repair" below); this case
      // is about the whole corrective try.
      env: { STUDIO_IMAGE_LABEL_REPAIR: "0" },
    });
    const result = await runImage(deps, "job_a", {
      prompt: "Serada sabah ışığı",
      aspectRatio: "3:4",
      productIds: ["prod_nitro"],
      approval: APPROVAL,
    });
    expect(gemini.prompts).toHaveLength(2);
    expect(gemini.prompts[0]).not.toContain("CORRECTION");
    expect(gemini.prompts[0]).toContain('"NITRO-PLUS 9+B"');
    expect(gemini.prompts[0]).toContain(NO_OVERLAY_RULE);
    expect(gemini.prompts[0]).toContain("about 46 cm tall");
    expect(gemini.prompts[1]).toContain("CORRECTION — try 2");
    expect(gemini.prompts[1]).toContain("'NITRO-PLUS 9+B' yazısı 'NITRO-PIUS 9+B' olmuş");
    expect(result).toMatchObject({ strategy: "full", checkReport: { passed: true } });
    const created = state.approvalCreates[0];
    expect(created?.checkReport?.attempts?.map((a) => [a.attempt, a.passed, a.outcome])).toEqual([
      [1, false, "retried"],
      [2, true, "chosen"],
    ]);
    expect(created?.checkReport?.summary).toContain("Deneme 1: etiket hatası → yeniden üretildi");
    expect(created?.chatMessage?.text).toContain("Deneme 1: etiket hatası");
    // The label read was kept on the product (read once).
    expect(state.productUpdates[0]?.patch).toMatchObject({
      labelText: "NITRO-PLUS 9+B\nBor %11",
      labelSource: "vision",
      photoKind: "environment",
    });
  });

  it("redraws a cut-out (A): seated on white 2× and a 3× label close-up as references", async () => {
    const { api, state } = createFakeApi({ brands: [fakeBrand()] });
    await seed(state, await cutoutPhoto());
    const gemini = geminiImage(await png(1080, 1440));
    const model = fakeModel({ describe: DESCRIBED, verify: [allOk()] });
    const { deps, vision } = handlerDeps(api, {
      fetchFn: gemini.fetchFn,
      // The product found on the picture keeps the reference's ratio (400×500 → 648×810).
      vision: {
        productBox: { x: 0.2, y: 0.2, width: 0.6, height: 0.5625 },
        ocr: { reference: LABEL_OCR, generated: LABEL_OCR },
      },
      productVision: model.productVision,
    });
    const result = await runImage(deps, "job_b", {
      prompt: "Domates tarlasında taş üstünde",
      aspectRatio: "3:4",
      productIds: ["prod_nitro"],
      approval: APPROVAL,
    });
    expect(gemini.prompts).toHaveLength(1);
    expect(gemini.prompts[0]).toContain("not a composite");
    expect(gemini.prompts[0]).toContain("- Image 1: the product");
    expect(gemini.prompts[0]).toContain("- Image 2: a close-up of the same label");
    expect(gemini.prompts[0]).not.toContain("Do NOT draw any product");
    // Image 1: the 400×500 product + 60 px margins, 2× → 1040×1240; Image 2: its middle 3×.
    const [seated, closeUp] = gemini.images[0] ?? [];
    const meta1 = await sharp(Buffer.from(seated ?? "", "base64")).metadata();
    expect([meta1.width, meta1.height]).toEqual([1040, 1240]);
    const meta2 = await sharp(Buffer.from(closeUp ?? "", "base64")).metadata();
    expect([meta2.width, meta2.height]).toEqual([912, 660]);
    expect(result).toMatchObject({
      strategy: "full",
      preserveProductLabel: false,
      checkReport: { passed: true },
    });
    // Nothing was cut and pasted: no scene placement.
    expect(vision.calls.some((c) => c.file.includes("scene"))).toBe(false);
  });

  it("stops after the tries with A only (never a paste) and asks for a look (kontrol gerekli)", async () => {
    const { api, state } = createFakeApi({ brands: [fakeBrand()] });
    await seed(state, await cutoutPhoto());
    const gemini = geminiImage(await png(1080, 1440));
    const model = fakeModel({
      describe: DESCRIBED,
      verify: [allOk({ "Eklenen ya da eksik öğe": "sahnede 'SALE' yazısı var" })],
    });
    const { deps } = handlerDeps(api, {
      fetchFn: gemini.fetchFn,
      vision: { ocr: { reference: LABEL_OCR, generated: LABEL_OCR } },
      productVision: model.productVision,
    });
    // An old request for a composite is a redraw too.
    const result = await runImage(deps, "job_c", {
      prompt: "Laboratuvar tezgâhı",
      productIds: ["prod_nitro"],
      strategy: "composite",
      preserveProductLabel: true,
      approval: APPROVAL,
    });
    expect(gemini.prompts).toHaveLength(3);
    for (const prompt of gemini.prompts) expect(prompt).toContain("not a composite");
    expect(gemini.prompts[1]).toContain("NO text at all");
    expect(result).toMatchObject({
      strategy: "full",
      needsReview: true,
      checkReport: { passed: false },
    });
    const report = state.approvalCreates[0]?.checkReport;
    expect(report?.attempts?.map((a) => a.strategy)).toEqual(["full", "full", "full"]);
    expect(report?.summary).toContain("Kontrol gerekli: 3 denemenin hiçbiri kontrolden geçmedi");
  });

  it("stops at the budget: a refused reservation keeps the best try so far", async () => {
    const { api, state } = createFakeApi({ brands: [fakeBrand()] });
    await seed(state, await png(800, 1000));
    const gemini = geminiImage(await png(1080, 1350));
    const model = fakeModel({
      describe: DESCRIBED,
      verify: [allOk({ Renkler: "etiket mavi yerine yeşil" })],
    });
    let reservations = 0;
    const aiUsage = {
      gemini: () => {},
      assertBudget: () => {},
      reserveBudget: async () => {
        reservations++;
        if (reservations >= 2) throw new BudgetExceededError(20, 20);
        return () => {};
      },
    } as unknown as AiUsageRecorder;
    const { deps } = handlerDeps(api, {
      fetchFn: gemini.fetchFn,
      vision: { ocr: { reference: LABEL_OCR, generated: LABEL_OCR } },
      productVision: model.productVision,
      aiUsage,
    });
    await runImage(deps, "job_d", {
      prompt: "Tarla",
      productIds: ["prod_nitro"],
      maxAttempts: 3,
      approval: APPROVAL,
    });
    expect(gemini.prompts).toHaveLength(1);
    const report = state.approvalCreates[0]?.checkReport;
    expect(report?.passed).toBe(false);
    expect(report?.summary).toContain("2. deneme yapılmadı");
    expect(report?.summary).toContain("Aylık yapay zekâ bütçesi doldu");
  });

  it("does not retry or ask when only micro print is unreadable, and places the picture", async () => {
    const { api, state } = createFakeApi({ brands: [fakeBrand()] });
    await seed(state, await png(800, 1000));
    const gemini = geminiImage(await png(1080, 1350));
    const model = fakeModel({
      describe: { ...DESCRIBED, labelLines: ["NITRO-PLUS 9+B", "PHYSIOLOGICAL TECHNOLOGY", "1L"] },
      verify: [
        allOk({ "Etiket yazısı": "'PHYSIOLOGICAL TECHNOLOGY' ve '1L' okunamıyor, çok küçük" }),
      ],
    });
    const { deps } = handlerDeps(api, {
      fetchFn: gemini.fetchFn,
      vision: {
        ocr: {
          reference: [
            line("NITRO-PLUS 9+B", { ...LABEL_BOX, y: 0.3, height: 0.08 }),
            line("PHYSIOLOGICAL TECHNOLOGY", { ...LABEL_BOX, y: 0.5, height: 0.01 }),
            line("1L", { ...LABEL_BOX, y: 0.6, height: 0.01 }),
          ],
          // The picture: the name reads, the small print does not.
          generated: [line("NITRO-PLUS 9+B", LABEL_BOX)],
        },
      },
      productVision: model.productVision,
    });
    const result = await runImage(deps, "job_m", {
      prompt: "Serada",
      productIds: ["prod_nitro"],
      approval: APPROVAL,
    });
    expect(gemini.prompts).toHaveLength(1);
    // Only the main text is quoted to the model.
    expect(gemini.prompts[0]).toContain('"NITRO-PLUS 9+B"');
    expect(gemini.prompts[0]).not.toContain('"1L"');
    const verify = model.calls.find((c) => c.kind === "verify");
    const text = verify?.req.content.find((b) => b.type === "text");
    expect(text?.type === "text" ? text.text : "").toContain("ANA YAZILAR");
    expect(result).toMatchObject({ checkReport: { passed: true }, placed: true });
    const created = state.approvalCreates[0];
    expect(created?.chatMessage?.text).toContain("kontrol: temiz");
    expect(created?.chatMessage?.text).not.toMatch(/üreteyim mi|Onaylıyor musun/);
    expect(state.approvalApproves).toEqual([{ id: "apr_1", assetId: "asset_gen_1" }]);
  });

  it("after the last try it goes on with the best picture without asking (kontrol gerekli)", async () => {
    const { api, state } = createFakeApi({ brands: [fakeBrand()] });
    await seed(state, await png(800, 1000));
    const gemini = geminiImage(await png(1080, 1350));
    const model = fakeModel({
      describe: DESCRIBED,
      verify: [allOk({ "Etiket yazısı": "ürün adı 'NITRO-PLUS' yerine 'NITRO-PIUS' olmuş" })],
    });
    const { deps } = handlerDeps(api, {
      fetchFn: gemini.fetchFn,
      vision: { ocr: { reference: LABEL_OCR, generated: LABEL_OCR } },
      productVision: model.productVision,
      // Whole tries only (a label repair would add an edit per try; see "label repair" below).
      env: { STUDIO_IMAGE_LABEL_REPAIR: "0" },
    });
    const result = await runImage(deps, "job_x", {
      prompt: "Tarla",
      productIds: ["prod_nitro"],
      maxAttempts: 2,
      approval: APPROVAL,
    });
    expect(gemini.prompts).toHaveLength(2);
    expect(gemini.prompts[1]).toContain("CORRECTION — try 2");
    expect(result).toMatchObject({ needsReview: true, placed: true });
    const created = state.approvalCreates[0];
    expect(created?.checkReport?.summary).toContain("Kontrol gerekli: 2 denemenin hiçbiri");
    expect(created?.chatMessage?.text).toContain("Görsel tasarıma yerleştirildi. Kontrol gerekli");
    expect(created?.chatMessage?.text).not.toMatch(/üreteyim mi|Onaylıyor musun/);
    expect(state.approvalApproves).toHaveLength(1);
  });

  it("uses a white-studio photo as the 2× reference even when the record says 'environment'", async () => {
    const { api, state } = createFakeApi({ brands: [fakeBrand()] });
    await seed(state, await whitePhoto(), { photoKind: "environment" });
    const gemini = geminiImage(await png(1080, 1440));
    const model = fakeModel({ describe: DESCRIBED, verify: [allOk()] });
    const { deps } = handlerDeps(api, {
      fetchFn: gemini.fetchFn,
      vision: { ocr: { reference: LABEL_OCR, generated: LABEL_OCR } },
      productVision: model.productVision,
    });
    const result = await runImage(deps, "job_w", {
      prompt: "Sera",
      productIds: ["prod_nitro"],
      approval: APPROVAL,
    });
    expect(result).toMatchObject({ strategy: "full", checkReport: { passed: true } });
    expect(gemini.images[0]).toHaveLength(2);
    expect(gemini.prompts[0]).toContain("- Image 2: a close-up of the same label");
  });

  it("makes one try only when asked (maxAttempts: 1)", async () => {
    const { api, state } = createFakeApi({ brands: [fakeBrand()] });
    await seed(state, await png(800, 1000));
    const gemini = geminiImage(await png(1080, 1350));
    const model = fakeModel({ describe: DESCRIBED, verify: [allOk({ Kapak: "kapak gri" })] });
    const { deps } = handlerDeps(api, {
      fetchFn: gemini.fetchFn,
      vision: { ocr: { reference: LABEL_OCR, generated: LABEL_OCR } },
      productVision: model.productVision,
    });
    await runImage(deps, "job_e", {
      prompt: "Tarla",
      productIds: ["prod_nitro"],
      maxAttempts: 1,
      approval: APPROVAL,
    });
    expect(gemini.prompts).toHaveLength(1);
    expect(state.approvalCreates[0]?.checkReport?.attempts).toBeUndefined();
  });
});

// --- label repair (a masked edit of the product's region) --------------------------------------------

describe("image.generate: label repair", () => {
  const LABEL_WRONG = allOk({ "Etiket yazısı": "'NITRO-PLUS 9+B' yazısı 'NITRO-PIUS 9+B' olmuş" });
  const EDITED = "#2E6641";

  async function pixelOf(bytes: Uint8Array, x: number, y: number): Promise<number[]> {
    const { data, info } = await sharp(bytes).raw().toBuffer({ resolveWithObject: true });
    const i = (y * info.width + x) * info.channels;
    return [data[i] ?? -1, data[i + 1] ?? -1, data[i + 2] ?? -1];
  }

  function budgetFrom(refuseFrom: number) {
    let reservations = 0;
    return {
      gemini: () => {},
      assertBudget: () => {},
      reserveBudget: async () => {
        reservations++;
        if (reservations >= refuseFrom) throw new BudgetExceededError(20, 20);
        return () => {};
      },
    } as unknown as AiUsageRecorder;
  }

  it("a label-only fault: one masked edit, the repaired picture passes, no second whole try", async () => {
    const { api, state } = createFakeApi({ brands: [fakeBrand()] });
    await seed(state, await png(800, 1000));
    // The edit answers at half size: it is brought to the base's size before the overlay.
    const gemini = geminiImage(await png(1080, 1350), { edited: await png(540, 675, EDITED) });
    const model = fakeModel({ describe: DESCRIBED, verify: [LABEL_WRONG, allOk()] });
    const { deps } = handlerDeps(api, {
      fetchFn: gemini.fetchFn,
      vision: { ocr: { reference: LABEL_OCR, generated: LABEL_OCR } },
      productVision: model.productVision,
    });
    const result = await runImage(deps, "job_r1", {
      prompt: "Serada sabah ışığı",
      aspectRatio: "4:5",
      productIds: ["prod_nitro"],
      approval: APPROVAL,
    });
    expect(gemini.kinds).toEqual(["generate", "edit"]);
    const edit = gemini.edits[0];
    expect(edit?.parts[0]?.imageMetadata?.referenceType).toBe("BASE_IMAGE");
    expect(edit?.parts[1]?.imageMetadata?.referenceType).toBe("MASK");
    expect(edit?.parts[0]?.inlineData?.mimeType).toBe("image/png");
    expect(edit?.parts[1]?.inlineData?.mimeType).toBe("image/png");
    // The product's reference photo goes with it; the text last.
    expect(edit?.parts.slice(2, -1).every((p) => p.inlineData && !p.imageMetadata)).toBe(true);
    expect(edit?.parts.length).toBeGreaterThanOrEqual(4);
    expect(edit?.generationConfig).toMatchObject({
      responseFormat: { image: { mimeType: "IMAGE_PNG" } },
    });
    const base = await sharp(
      Buffer.from(edit?.parts[0]?.inlineData?.data ?? "", "base64"),
    ).metadata();
    const mask = await sharp(
      Buffer.from(edit?.parts[1]?.inlineData?.data ?? "", "base64"),
    ).metadata();
    expect([mask.width, mask.height]).toEqual([base.width, base.height]);
    expect([mask.width, mask.height]).toEqual([1080, 1350]);
    const text = gemini.prompts[1] ?? "";
    expect(text).toContain("EDIT ONLY THE MASKED AREA");
    expect(text).toContain('- "NITRO-PLUS 9+B"');
    expect(text).toContain("'NITRO-PLUS 9+B' yazısı 'NITRO-PIUS 9+B' olmuş");
    expect(text).not.toContain("CORRECTION");

    expect(result).toMatchObject({ checkReport: { passed: true }, placed: true });
    const report = state.approvalCreates[0]?.checkReport;
    expect(report?.attempts).toEqual([
      {
        attempt: 1,
        strategy: "full",
        passed: true,
        problems: [],
        outcome: "chosen",
        labelRepaired: true,
      },
    ]);
    expect(report?.summary).toContain("Etiket maskeyle düzeltildi");
    expect(state.approvalCreates[0]?.chatMessage?.text).toContain("etiket maskeyle düzeltildi");
    // The uploaded picture: the edit inside the product's box (Vision 0.25…0.75 × 0.2…0.8), the
    // try's own pixels outside the mask.
    const uploaded = state.assets.get("asset_gen_1")?.bytes ?? new Uint8Array();
    expect(await pixelOf(uploaded, 540, 675)).toEqual([0x2e, 0x66, 0x41]);
    expect(await pixelOf(uploaded, 10, 10)).toEqual([0x1e, 0x56, 0x31]);
    expect(await pixelOf(uploaded, 1070, 1340)).toEqual([0x1e, 0x56, 0x31]);
  });

  it("still wrong after the repair: the whole corrective try follows (no second repair of that try)", async () => {
    const { api, state } = createFakeApi({ brands: [fakeBrand()] });
    await seed(state, await png(800, 1000));
    const gemini = geminiImage(await png(1080, 1350));
    const model = fakeModel({ describe: DESCRIBED, verify: [LABEL_WRONG, LABEL_WRONG, allOk()] });
    const { deps } = handlerDeps(api, {
      fetchFn: gemini.fetchFn,
      vision: { ocr: { reference: LABEL_OCR, generated: LABEL_OCR } },
      productVision: model.productVision,
    });
    const result = await runImage(deps, "job_r2", {
      prompt: "Tarla",
      productIds: ["prod_nitro"],
      approval: APPROVAL,
    });
    expect(gemini.kinds).toEqual(["generate", "edit", "generate"]);
    expect(gemini.prompts[2]).toContain("CORRECTION — try 2");
    expect(gemini.prompts[2]).toContain("'NITRO-PLUS 9+B' yazısı 'NITRO-PIUS 9+B' olmuş");
    expect(result).toMatchObject({ checkReport: { passed: true } });
    const attempts = state.approvalCreates[0]?.checkReport?.attempts;
    expect(attempts?.map((a) => [a.attempt, a.passed, a.outcome, a.labelRepaired])).toEqual([
      [1, false, "retried", undefined],
      [2, true, "chosen", undefined],
    ]);
  });

  it("does not repair when another problem is found too (shape, placement…)", async () => {
    const { api, state } = createFakeApi({ brands: [fakeBrand()] });
    await seed(state, await png(800, 1000));
    const gemini = geminiImage(await png(1080, 1350));
    const model = fakeModel({
      describe: DESCRIBED,
      verify: [
        allOk({
          "Etiket yazısı": "'NITRO-PLUS 9+B' yazısı 'NITRO-PIUS 9+B' olmuş",
          Kapak: "kapak beyaz yerine gri",
        }),
        allOk(),
      ],
    });
    const { deps } = handlerDeps(api, {
      fetchFn: gemini.fetchFn,
      vision: { ocr: { reference: LABEL_OCR, generated: LABEL_OCR } },
      productVision: model.productVision,
    });
    await runImage(deps, "job_r3", {
      prompt: "Tarla",
      productIds: ["prod_nitro"],
      approval: APPROVAL,
    });
    expect(gemini.kinds).toEqual(["generate", "generate"]);
    expect(gemini.prompts[1]).toContain("CORRECTION — try 2");
  });

  it("a refused budget skips the repair quietly; the tries go on as before", async () => {
    const { api, state } = createFakeApi({ brands: [fakeBrand()] });
    await seed(state, await png(800, 1000));
    const gemini = geminiImage(await png(1080, 1350));
    const model = fakeModel({ describe: DESCRIBED, verify: [LABEL_WRONG] });
    const { deps } = handlerDeps(api, {
      fetchFn: gemini.fetchFn,
      vision: { ocr: { reference: LABEL_OCR, generated: LABEL_OCR } },
      productVision: model.productVision,
      // The first generation is reserved; everything after it (the edit, try 2) is refused.
      aiUsage: budgetFrom(2),
    });
    await runImage(deps, "job_r4", {
      prompt: "Tarla",
      productIds: ["prod_nitro"],
      maxAttempts: 3,
      approval: APPROVAL,
    });
    expect(gemini.kinds).toEqual(["generate"]);
    const report = state.approvalCreates[0]?.checkReport;
    expect(report?.passed).toBe(false);
    expect(report?.summary).toContain("2. deneme yapılmadı");
    expect(report?.attempts).toBeUndefined();
  });

  it("a failed edit (API error, refusal) never fails the job: a warning, then the whole try", async () => {
    const refusals: (() => Response)[] = [
      () =>
        new Response(
          JSON.stringify({ error: { code: 500, message: "boom", status: "INTERNAL" } }),
          {
            status: 500,
          },
        ),
      () =>
        new Response(JSON.stringify({ error: { code: 400, message: "bad", status: "INVALID" } }), {
          status: 400,
        }),
      () =>
        new Response(
          JSON.stringify({
            candidates: [{ finishReason: "IMAGE_SAFETY", content: { parts: [] } }],
          }),
          { status: 200 },
        ),
    ];
    for (const [i, editResponse] of refusals.entries()) {
      const { api, state } = createFakeApi({ brands: [fakeBrand()] });
      await seed(state, await png(800, 1000));
      const gemini = geminiImage(await png(1080, 1350), { editResponse });
      const model = fakeModel({ describe: DESCRIBED, verify: [LABEL_WRONG, allOk()] });
      const warnings: string[] = [];
      const { deps } = handlerDeps(api, {
        fetchFn: gemini.fetchFn,
        vision: { ocr: { reference: LABEL_OCR, generated: LABEL_OCR } },
        productVision: model.productVision,
        logger: { ...silentLogger, warn: (msg: string) => warnings.push(msg) },
      });
      const result = await runImage(deps, `job_r5_${i}`, {
        prompt: "Tarla",
        productIds: ["prod_nitro"],
        approval: APPROVAL,
      });
      expect(gemini.kinds).toEqual(["generate", "edit", "generate"]);
      expect(gemini.prompts[2]).toContain("CORRECTION — try 2");
      expect(result).toMatchObject({ checkReport: { passed: true } });
      expect(warnings.some((w) => w.includes("label repair failed"))).toBe(true);
    }
  });

  it("STUDIO_IMAGE_LABEL_REPAIR=0: no edit, the whole corrective try as before", async () => {
    expect(loadAgentSettings({}).imageLabelRepair).toBe(true);
    expect(loadAgentSettings({ STUDIO_IMAGE_LABEL_REPAIR: "0" }).imageLabelRepair).toBe(false);
    const { api, state } = createFakeApi({ brands: [fakeBrand()] });
    await seed(state, await png(800, 1000));
    const gemini = geminiImage(await png(1080, 1350));
    const model = fakeModel({ describe: DESCRIBED, verify: [LABEL_WRONG, allOk()] });
    const { deps } = handlerDeps(api, {
      fetchFn: gemini.fetchFn,
      vision: { ocr: { reference: LABEL_OCR, generated: LABEL_OCR } },
      productVision: model.productVision,
      env: { STUDIO_IMAGE_LABEL_REPAIR: "0" },
    });
    await runImage(deps, "job_r6", {
      prompt: "Tarla",
      productIds: ["prod_nitro"],
      approval: APPROVAL,
    });
    expect(gemini.kinds).toEqual(["generate", "generate"]);
    expect(gemini.prompts[1]).toContain("CORRECTION — try 2");
  });

  it("a restarted job finds the paid try and its paid repair (`raw`, `edit-1`) and pays nothing", async () => {
    const { api, state } = createFakeApi({ brands: [fakeBrand()] });
    await seed(state, await png(800, 1000));
    const model = fakeModel({ describe: DESCRIBED, verify: [LABEL_WRONG, allOk()] });
    let calls = 0;
    const { deps } = handlerDeps(api, {
      fetchFn: async () => {
        calls++;
        throw new Error("no paid call on a restart");
      },
      vision: { ocr: { reference: LABEL_OCR, generated: LABEL_OCR } },
      productVision: model.productVision,
    });
    // What the first run kept right after paying (gemini-image.ts cache layout).
    const dir = path.join(deps.stateDir, "image-results", "job_r7");
    await mkdir(dir, { recursive: true });
    await writeFile(path.join(dir, "raw.bin"), await png(1080, 1350));
    await writeFile(
      path.join(dir, "raw.json"),
      JSON.stringify({ mimeType: "image/png", model: "gemini-nano-banana-3", file: "raw.bin" }),
    );
    await writeFile(path.join(dir, "edit-1.bin"), await png(1080, 1350, EDITED));
    await writeFile(
      path.join(dir, "edit-1.json"),
      JSON.stringify({ mimeType: "image/png", model: "gemini-nano-banana-3", file: "edit-1.bin" }),
    );
    const result = await runImage(deps, "job_r7", {
      prompt: "Tarla",
      productIds: ["prod_nitro"],
      approval: APPROVAL,
    });
    expect(calls).toBe(0);
    expect(result).toMatchObject({ checkReport: { passed: true }, reusedGeneration: true });
    expect(state.approvalCreates[0]?.checkReport?.attempts?.[0]?.labelRepaired).toBe(true);
    const uploaded = state.assets.get("asset_gen_1")?.bytes ?? new Uint8Array();
    expect(await pixelOf(uploaded, 540, 675)).toEqual([0x2e, 0x66, 0x41]);
  });
});

// --- the label read ----------------------------------------------------------------------------------------

describe("product.label_read", () => {
  const description = (over: Partial<ReferenceDescription> = {}): ReferenceDescription => ({
    version: 2,
    assetId: "asset_cover",
    hash: "h",
    view: "ön",
    labelLines: ["NITRO-PLUS 9+B", "Bor %11"],
    labelSource: "model",
    brand: "",
    logo: "",
    colors: [{ name: "yeşil", hex: "#1E5631", where: "" }],
    patterns: "",
    materials: "",
    shape: "",
    proportions: "",
    closure: "",
    transparency: "",
    otherDetails: "",
    packaging: "jerrycan",
    netQuantity: "20 L",
    aiGenerated: false,
    model: "fake",
    notes: [],
    ...over,
  });

  it("never replaces the owner's label text, fills unknown fields only", () => {
    const now = new Date(NOW);
    const owner = productLabelUpdate({
      product: product({ labelText: "NITRO-PLUS 9+B", labelSource: "owner", packaging: "unknown" }),
      description: description(),
      measured: { kind: "cutout", transparentBorder: 1, whiteBorder: 0, plainBorder: 0 },
      now,
    });
    expect(owner).not.toHaveProperty("labelText");
    expect(owner).toMatchObject({
      packaging: "jerrycan",
      photoKind: "cutout",
      labelColors: ["#1E5631"],
    });
    const ai = productLabelUpdate({
      product: product({ photoKind: "unknown", netQuantity: "" }),
      description: description({ aiGenerated: true }),
      measured: { kind: "white_studio", transparentBorder: 0, whiteBorder: 1, plainBorder: 1 },
      now,
    });
    expect(ai).toMatchObject({
      labelText: "NITRO-PLUS 9+B\nBor %11",
      labelSource: "vision",
      photoKind: "ai",
      netQuantity: "20 L",
    });
  });

  it("reads the cover and stores the reading on the product", async () => {
    const { api, state } = createFakeApi({ brands: [fakeBrand()] });
    await seed(state, await whitePhoto(), { packaging: "unknown", netQuantity: "" });
    const model = fakeModel({ describe: DESCRIBED });
    const { deps } = handlerDeps(api, {
      fetchFn: async () => {
        throw new Error("no Gemini image call here");
      },
      vision: { ocr: { reference: [] } },
      productVision: model.productVision,
    });
    const payload = ProductLabelReadPayload.parse({ productId: "prod_nitro" });
    const out = await createProductLabelReadHandler(deps).run(
      payload,
      jobCtx("job_l", "product.label_read", payload),
    );
    expect(out).toMatchObject({
      labelText: "NITRO-PLUS 9+B\nBor %11",
      labelSource: "vision",
      packaging: "jerrycan",
      photoKind: "white_studio",
      netQuantity: "20 L",
    });
    expect(state.productUpdates).toHaveLength(1);
  });
});

// --- chat tools ------------------------------------------------------------------------------------------------

function chat() {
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
  const allow = setInterval(() => {
    for (const p of state.parts) {
      if (p.type === "consent" && p.state === "pending") state.decideConsent(p.consentId, true);
    }
  }, 5);
  return { state, ex, writer, stop: () => clearInterval(allow) };
}

describe("chat tools: product post line", () => {
  it("offers read_product_label and the tries of generate_ai_image, no cut-and-paste choice", () => {
    expect(STUDIO_TOOLS.some((t) => t.name === "read_product_label")).toBe(true);
    const gen = STUDIO_TOOLS.find((t) => t.name === "generate_ai_image");
    const schema = gen?.inputSchema as { properties: Record<string, unknown> } | undefined;
    const props = schema?.properties ?? {};
    expect(Object.keys(props)).toContain("maxAttempts");
    for (const gone of ["strategy", "preserveProductLabel", "productPosition", "productScale"]) {
      expect(Object.keys(props)).not.toContain(gone);
    }
  });

  it("generate_ai_image drops an old composite request, passes the tries; the card shows the most it can cost", async () => {
    const c = chat();
    try {
      await seed(c.state, await cutoutPhoto());
      const res = await c.ex.execute("generate_ai_image", {
        prompt: "Serada sabah",
        referenceProducts: ["@nitro-plus"],
        strategy: "composite",
        maxAttempts: 2,
      });
      expect(res.isError, JSON.stringify(res.data)).toBe(false);
      expect(c.state.jobs[0]?.payload).toMatchObject({
        productIds: ["prod_nitro"],
        preserveProductLabel: false,
        maxAttempts: 2,
      });
      expect(c.state.jobs[0]?.payload).not.toHaveProperty("strategy");
      await c.writer.flush();
      const consent = c.state.parts.find((p) => p.type === "consent");
      const detail = consent?.type === "consent" ? consent.detail : "";
      expect(detail).toContain("en çok 2 deneme");
      expect(detail).not.toContain("ürün etiketi korunacak");
    } finally {
      c.stop();
    }
  });

  it("read_product_label queues the read, get_product shows the stored label", async () => {
    const c = chat();
    try {
      await seed(c.state, await cutoutPhoto(), {
        labelText: "NITRO-PLUS 9+B",
        labelSource: "owner",
        photoKind: "cutout",
      });
      const read = await c.ex.execute("read_product_label", {
        product: "@nitro-plus",
        force: true,
      });
      expect(read.isError, JSON.stringify(read.data)).toBe(false);
      expect(c.state.jobs[0]).toMatchObject({
        type: "product.label_read",
        payload: { productId: "prod_nitro", force: true },
      });
      expect(read.data).toMatchObject({ ownerText: true });
      const got = await c.ex.execute("get_product", { product: "@nitro-plus" });
      expect(got.data).toMatchObject({
        product: {
          labelText: "NITRO-PLUS 9+B",
          labelSource: "owner",
          packaging: "Bidon",
          netQuantity: "20 L",
          photoKind: "Dekupe (arka plansız)",
        },
      });
      expect(String((got.data.product as Record<string, unknown>).imageStrategy)).toContain(
        "kesip yapıştırma yok",
      );
    } finally {
      c.stop();
    }
  });
});
