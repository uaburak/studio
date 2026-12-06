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
  type Job,
  type JobCreate,
} from "@studio/contract";
import { type CanvasNode, canvasSlideHtml } from "@studio/design-kit/canvas";
import sharp from "sharp";
import { describe, expect, it } from "vitest";
import { canvasFacts, textOf } from "../../../packages/design-kit/test/canvas-fixture.ts";
import { loadAgentSettings } from "../src/agent.ts";
import { ClaudeGate } from "../src/claude/gate.ts";
import type { ClaudeCallOptions, ClaudeCallResult, ClaudeRunner } from "../src/claude/runner.ts";
import { type ContentGenerateDeps, createContentGenerateHandler } from "../src/generate/handler.ts";
import type { SlideRenderer } from "../src/generate/pipeline.ts";
import {
  clipText,
  fitPostTexts,
  footerLogoBoxes,
  logoFamily,
  logoFor,
  postLayerNodes,
  readContentPlan,
  type SeenLayer,
  type TemplateLogo,
  templatePictureOf,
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

  it("Figma iskeleti: Picture, Fade, metinler, Footer (logolar FIT)", () => {
    const nodes = postLayerNodes(L, plan, { fontFamily: "Matter", logos: LOGOS });
    expect(nodes.map((n) => n.name)).toEqual([
      "Picture",
      "Fade",
      "Product name",
      "Product type",
      "Footer",
    ]);
    expect(nodes[0]).toMatchObject({ x: 0, y: 0, width: 1080, height: 1440 });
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
    expect(children[0]).toMatchObject({ image: { assetId: "logo_partner", scaleMode: "FIT" } });
  });

  it("tek logo ortada; logo yoksa Footer ve alt geçiş yok", () => {
    expect(footerLogoBoxes(L, { right: "x" })[0]?.box.x).toBe((961 - 154) / 2);
    const bare = postLayerNodes(L, { ...plan, logos: {} }, { fontFamily: "Matter", logos: LOGOS });
    expect(bare.map((n) => n.name)).not.toContain("Footer");
    const fade = bare.find((n) => n.name === "Fade") as { fills: { stops: unknown[] }[] };
    expect(fade.fills[0]?.stops).toHaveLength(2);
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
    expect(Math.round((found?.zone.product.top ?? 0) * 1440)).toBe(150 + 92 + 120);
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
    const created = calls[0];
    expect(created?.tool).toBe("create_nodes");
    expect(created?.args.parentId).toBe("7:1");
    const made = created?.args.nodes as Record<string, unknown>[];
    expect(made.map((n) => n.name)).toEqual([
      "Picture",
      "Fade",
      "Product name",
      "Product type",
      "Footer",
    ]);
    expect(made[2]).toMatchObject({ characters: "SETT KALSİYUM BOR KOMPLEKS", fills: "#FFFFFF" });
    const footer = ((made[4]?.children ?? []) as Record<string, unknown>[]).map((c) => c.image);
    expect(footer).toEqual([
      { assetId: "logo_partner", scaleMode: "FIT" },
      { assetId: "logo_corteva_w", scaleMode: "FIT" },
    ]);

    // The two-line name pushes the type down; the fade follows the block's real bottom.
    const byName = (name: string) => [...nodes.values()].find((n) => n.name === name);
    const name = byName("Product name") as FakeNode;
    const type = byName("Product type") as FakeNode;
    expect(lineCount(name)).toBe(2);
    expect(type.y).toBe(150 + heightOf(name) + 40);
    const fadeUpdate = calls.find(
      (c) =>
        c.tool === "update_nodes" &&
        (c.args.updates as { nodeId: string }[])[0]?.nodeId === byName("Fade")?.id,
    );
    expect(fadeUpdate).toBeDefined();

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
      approval: { kind: "product_image", contentId: "content_1", slotId: byName("Picture")?.id },
    });
    const textBottom = type.y + heightOf(type);
    expect(payload.zone.product.top).toBeCloseTo((textBottom + 120) / 1440, 3);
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
