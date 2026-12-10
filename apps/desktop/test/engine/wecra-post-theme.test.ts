// The product post template's theme after its picture is placed (docs/URETIM-RESIM.md, "Bölge
// şablonu"), with Wecra's real engine, headless: a template post (Picture, the gradient Fade, white
// texts: the dark theme) is built by `canvas.create`; the approval's `place_image` on `Picture`
// then measures the picture's band behind the texts (the decoder stands in for the browser's) and,
// when it is bright, turns the texts black and the Fade's top white in the same version. A dark
// band leaves the post as it is; a picture placed on any other layer is never measured.
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import {
  type BrandKit,
  type CanvasOperationResult,
  type Content,
  type ContentVersion,
  DEFAULT_POST_LAYOUT,
  type Job,
  POST_LAYER,
  postFadePaint,
  postFadeStops,
  postTopLogoBox,
  resolvePostLayout,
} from "@studio/contract";
import { type CanvasFacts, readCanvas } from "@studio/design-kit/canvas";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { EditorController } from "@/editor/controller";
import { memoryDocumentSource } from "@/editor/documentSource";
import { Engine } from "@/engine/Engine";
import { EngineStore } from "@/engine/EngineStore";
import { BUNDLED_FACES, fonts } from "@/engine/fonts";
import {
  MIN_TEXT_CONTRAST,
  themeTextColor,
  themeUpdates,
} from "../../src/renderer/features/canvas-runner/post-theme.ts";
import {
  applyCanvasJob,
  type CanvasRunnerDeps,
  createCanvasJob,
} from "../../src/renderer/features/canvas-runner/run.ts";
import type { BundleImages } from "../../src/renderer/features/post-editor/wecra/bundle.ts";

vi.mock("@/editor/exporting", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/editor/exporting")>();
  return {
    ...original,
    encodePixels: async (p: { width: number; height: number }) =>
      new TextEncoder().encode(`png ${p.width}x${p.height}`),
    renderExport: async () => ({ bytes: new TextEncoder().encode("png (waited)") }),
  };
});

const INTER = resolve(
  import.meta.dirname,
  "../../src/renderer/vendor/wecra-editor/src/renderer/src/engine/fonts/InterVariable.ttf",
);
const PHOTO = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]);
const L = DEFAULT_POST_LAYOUT;
const enc = (s: string) => new TextEncoder().encode(s);

/** One wordmark in two versions (3:1): black for light backgrounds, white for dark ones. */
const wordmark = (fill: string) =>
  enc(
    `<svg xmlns="http://www.w3.org/2000/svg" width="300" height="100" viewBox="0 0 300 100"><path d="M0 0H300V100H0Z" fill="${fill}"/></svg>`,
  );
/** A raster logo (PNG header, 600 × 200; the decoder is stubbed) in two versions. */
function pngHead(width: number, height: number, tag: number): Uint8Array {
  const b = new Uint8Array(34);
  b.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52]);
  new DataView(b.buffer).setUint32(16, width);
  new DataView(b.buffer).setUint32(20, height);
  b.set([8, 6, 0, 0, 0, tag], 24);
  return b;
}
const LOGO_FILES: [string, Uint8Array][] = [
  ["logo-black", wordmark("#000000")],
  ["logo-white", wordmark("#FFFFFF")],
  ["png-black", pngHead(600, 200, 1)],
  ["png-white", pngHead(600, 200, 2)],
];
const KIT_LOGOS: BrandKit["logos"] = [
  { assetId: "logo-black", background: "light", label: "Partner Agro (siyah)" },
  { assetId: "logo-white", background: "dark", label: "Partner Agro (beyaz)" },
];

let sessions = 400;
async function headlessEditor(message: unknown, images: BundleImages, fileName = "Post") {
  const source = memoryDocumentSource(message as never, {
    fileName,
    sessionID: ++sessions,
    images,
  });
  const engine = await Engine.create(null, { sessionID: sessions });
  expect(engine.load(await source.load())).toBe(0);
  engine.on("DOCUMENT_CHANGED", (e) =>
    source.onChanges(e.message, { kind: e.kind, label: e.label }),
  );
  const ed = new EditorController(engine, new EngineStore(engine), source);
  return { ed, engine, close: () => engine.destroy() };
}

/** A pixel buffer of one grey value (the decoded picture, stood in for). */
const flat =
  (value: number) =>
  async (_b: Uint8Array, width: number, height: number): Promise<Uint8ClampedArray> =>
    new Uint8ClampedArray(width * height * 4).fill(value);

function fakeRunner(
  decode: (b: Uint8Array, w: number, h: number) => Promise<Uint8ClampedArray>,
  kit: Pick<BrandKit, "logos" | "postLayout"> | null = null,
) {
  const assets = new Map<string, Uint8Array>([["photo-1", PHOTO], ...LOGO_FILES]);
  const versions = new Map<number, ContentVersion>();
  let current = 0;
  let n = 0;
  const api = {
    contents: {
      get: async () =>
        ({
          id: "p1",
          brandId: "b1",
          type: "post",
          title: "Sett",
          status: "draft",
          currentVersion: current ? { version: current } : null,
        }) as Content,
      versions: {
        get: async (_id: string, number: number) => {
          const v = versions.get(number);
          if (!v) throw new Error(`no v${number}`);
          return v;
        },
        create: async (_id: string, input: Record<string, unknown>) => {
          current += 1;
          const v = { ...input, id: `v${current}`, version: current } as never;
          versions.set(current, v);
          return v;
        },
      },
    },
    assets: {
      upload: async (input: { file: Blob }) => {
        const id = `asset-${++n}`;
        assets.set(id, new Uint8Array(await input.file.arrayBuffer()));
        return { id } as never;
      },
      contentUrl: (id: string) => `/api/assets/${id}/content`,
    },
    jobs: { create: async () => ({ id: `check-${++n}` }) as never },
    ...(kit ? { brandKits: { get: async () => ({ brandId: "b1", ...kit }) as never } } : {}),
  };
  const deps: CanvasRunnerDeps = {
    api: api as never,
    fetchAsset: async (id) => {
      const bytes = assets.get(id);
      if (!bytes) throw new Error(`no asset ${id}`);
      return bytes;
    },
    prepareFonts: async () => {},
    openEditor: async (message, images, fileName) => {
      const e = await headlessEditor(message, images, fileName);
      return { ed: e.ed, close: e.close };
    },
    settle: async (ed) => {
      await fonts.settled();
      ed.engine.pump();
    },
    decodeImage: decode,
  };
  return { deps, versions };
}

const job = (type: Job["type"], payload: Record<string, unknown>): Job =>
  ({
    id: "job-1",
    type,
    status: "running",
    payload,
    brandId: "b1",
    contentId: "p1",
    createdAt: "2026-12-06T10:00:00.000Z",
    updatedAt: "2026-12-06T10:00:00.000Z",
  }) as Job;

function factsOf(version: unknown): CanvasFacts {
  const slides = (version as { slides: { html: string }[] }).slides;
  const c = readCanvas(slides[0]?.html);
  if (c.kind !== "facts") throw new Error(`no facts (${c.kind})`);
  return c.facts;
}

/** A dark template post, as the worker builds it (post-template.ts). */
async function templatePost(deps: CanvasRunnerDeps) {
  const stops = postFadeStops(L, "dark", { topBottom: 242, footerTop: null }) ?? [];
  await createCanvasJob(
    job("canvas.create", {
      slides: 1,
      width: L.width,
      height: L.height,
      note: "Ürün postu şablonuyla kuruldu",
      operations: [
        {
          tool: "create_nodes",
          args: {
            parentId: "frame:1",
            nodes: [
              {
                type: "RECTANGLE",
                name: "Picture",
                x: 0,
                y: 0,
                width: L.width,
                height: L.height,
                fills: "#8C9189",
              },
              {
                type: "RECTANGLE",
                name: "Fade",
                x: 0,
                y: 0,
                width: L.width,
                height: L.height,
                fills: [postFadePaint(stops)],
              },
              {
                type: "TEXT",
                name: "Product name",
                characters: "SETT",
                x: 60,
                y: 150,
                width: 960,
                fontFamily: "Inter",
                fontStyle: "Bold",
                fontSize: 92,
                lineHeight: "100%",
                textAlignHorizontal: "CENTER",
                textAutoResize: "HEIGHT",
                fills: "#FFFFFF",
              },
            ],
          },
        },
      ],
    }),
    deps,
  );
}

beforeAll(() => {
  const ttf = new Uint8Array(readFileSync(INTER));
  fonts.setSource({ list: async () => BUNDLED_FACES, read: async () => ttf });
  (globalThis as { createImageBitmap?: unknown }).createImageBitmap = async () => ({
    width: 400,
    height: 500,
    close: () => {},
  });
});

describe("ürün postu şablonu: görsel yerleşince tema", () => {
  it("Wecra şablonun katmanlarını kurar: Fade gerçek bir doğrusal geçiştir", async () => {
    const { deps, versions } = fakeRunner(flat(255));
    await templatePost(deps);
    const facts = factsOf(versions.get(1));
    const fade = facts.nodes.find((n) => n.name === "Fade");
    const gradient = fade?.fills.find((f) => f.type === "gradient");
    expect(gradient?.type).toBe("gradient");
    expect(facts.nodes.find((n) => n.name === "Product name")?.text?.color).toBe("#FFFFFF");
  });

  it("koyu planlanan post parlak bir görselde açığa döner (metin siyah, Fade'in üstü beyaz)", async () => {
    const { deps, versions } = fakeRunner(flat(245));
    await templatePost(deps);
    const picture = factsOf(versions.get(1)).nodes.find((n) => n.name === "Picture");
    const out = await applyCanvasJob(
      job("canvas.apply", {
        version: 1,
        operations: [
          {
            tool: "place_image",
            args: { nodeId: picture?.id, assetId: "photo-1", scaleMode: "FILL" },
          },
        ],
      }),
      deps,
    );
    const results = out.results as CanvasOperationResult[];
    expect(results.map((r) => [r.tool, r.ok])).toEqual([
      ["place_image", true],
      ["update_nodes", true],
    ]);
    expect(results[1]?.summary).toContain("siyaha");
    const facts = factsOf(versions.get(2));
    expect(facts.nodes.find((n) => n.name === "Product name")?.text?.color).toBe("#000000");
    // The old Picture / Fade layers were folded into the frame when the post was opened: the
    // picture (placed through the old layer's id) under, the fade over it.
    expect(facts.nodes.map((n) => n.name)).toEqual(["Product name"]);
    expect(facts.frame.fills.map((f) => f.type)).toEqual(["image", "gradient"]);
    const gradient = facts.frame.fills.find((f) => f.type === "gradient");
    expect(gradient?.type === "gradient" ? gradient.stops[0]?.color : null).toBe("#FFFFFF");
  });

  it("yeni yapı: resim ve geçiş karenin dolgusu; resim yerleşince geçiş üstte kalır, tema döner", async () => {
    const { deps, versions } = fakeRunner(flat(245));
    const stops = postFadeStops(L, "dark", { topBottom: 242, footerTop: null }) ?? [];
    await createCanvasJob(
      job("canvas.create", {
        slides: 1,
        width: L.width,
        height: L.height,
        note: "Ürün postu şablonuyla kuruldu",
        operations: [
          {
            tool: "update_nodes",
            args: { updates: [{ nodeId: "frame:1", fills: ["#8C9189", postFadePaint(stops)] }] },
          },
          {
            tool: "create_nodes",
            args: {
              parentId: "frame:1",
              nodes: [
                {
                  type: "TEXT",
                  name: "Product name",
                  characters: "SETT",
                  x: 60,
                  y: 150,
                  width: 960,
                  fontFamily: "Inter",
                  fontStyle: "Bold",
                  fontSize: 92,
                  lineHeight: "100%",
                  textAlignHorizontal: "CENTER",
                  textAutoResize: "HEIGHT",
                  fills: "#FFFFFF",
                },
              ],
            },
          },
        ],
      }),
      deps,
    );
    const built = factsOf(versions.get(1));
    // No Picture / Fade layers: the frame carries the tint and the gradient.
    expect(built.nodes.map((n) => n.name)).toEqual(["Product name"]);
    expect(built.frame.fills.map((f) => f.type)).toEqual(["solid", "gradient"]);
    expect(built.frame.background).toBe("#8C9189");
    const out = await applyCanvasJob(
      job("canvas.apply", {
        version: 1,
        operations: [
          {
            tool: "place_image",
            args: { nodeId: built.frame.id, assetId: "photo-1", scaleMode: "FILL" },
          },
        ],
      }),
      deps,
    );
    const results = out.results as CanvasOperationResult[];
    expect(results.map((r) => [r.tool, r.ok])).toEqual([
      ["place_image", true],
      ["update_nodes", true],
    ]);
    const facts = factsOf(versions.get(2));
    expect(facts.nodes.map((n) => n.name)).toEqual(["Product name"]);
    // The picture under, the fade over it, turned to the light theme with the text.
    expect(facts.frame.fills.map((f) => f.type)).toEqual(["image", "gradient"]);
    const gradient = facts.frame.fills.find((f) => f.type === "gradient");
    expect(gradient?.type === "gradient" ? gradient.stops[0]?.color : null).toBe("#FFFFFF");
    expect(facts.nodes[0]?.text?.color).toBe("#000000");
  });

  it("koyu bir görselde koyu post olduğu gibi kalır", async () => {
    const { deps, versions } = fakeRunner(flat(10));
    await templatePost(deps);
    const picture = factsOf(versions.get(1)).nodes.find((n) => n.name === "Picture");
    const out = await applyCanvasJob(
      job("canvas.apply", {
        version: 1,
        operations: [{ tool: "place_image", args: { nodeId: picture?.id, assetId: "photo-1" } }],
      }),
      deps,
    );
    expect((out.results as CanvasOperationResult[]).map((r) => r.tool)).toEqual(["place_image"]);
    expect(factsOf(versions.get(2)).nodes.find((n) => n.name === "Product name")?.text?.color).toBe(
      "#FFFFFF",
    );
  });

  it("themeUpdates: Fade yoksa yalnızca metinler", () => {
    const text = { id: "1:2" } as never;
    expect(themeUpdates([text], undefined, "light")).toEqual([{ nodeId: "1:2", fills: "#000000" }]);
  });
});

/** A template post with its texts in `color` over `theme`'s fade (the worker's kit colours). */
async function coloredPost(deps: CanvasRunnerDeps, theme: "light" | "dark", color: string) {
  const stops = postFadeStops(L, theme, { topBottom: 242, footerTop: null }) ?? [];
  await createCanvasJob(
    job("canvas.create", {
      slides: 1,
      width: L.width,
      height: L.height,
      operations: [
        {
          tool: "create_nodes",
          args: {
            parentId: "frame:1",
            nodes: [
              { type: "RECTANGLE", name: "Picture", x: 0, y: 0, width: 1080, height: 1440 },
              {
                type: "RECTANGLE",
                name: "Fade",
                x: 0,
                y: 0,
                width: 1080,
                height: 1440,
                fills: [postFadePaint(stops)],
              },
              {
                type: "TEXT",
                name: "Product name",
                characters: "SETT",
                x: 60,
                y: 150,
                width: 960,
                fontFamily: "Inter",
                fontStyle: "Bold",
                fontSize: 92,
                textAlignHorizontal: "CENTER",
                textAutoResize: "HEIGHT",
                fills: color,
              },
            ],
          },
        },
      ],
    }),
    deps,
  );
}

/** The textless layout: the brand's logo on top (the worker's `logoNode`) over `theme`'s fade. */
async function textlessPost(deps: CanvasRunnerDeps, logo: string, theme: "light" | "dark") {
  const box = postTopLogoBox(L);
  const stops =
    postFadeStops(L, theme, { topBottom: L.topLogo.y + L.topLogo.height, footerTop: null }) ?? [];
  await createCanvasJob(
    job("canvas.create", {
      slides: 1,
      width: L.width,
      height: L.height,
      operations: [
        {
          tool: "create_nodes",
          args: {
            parentId: "frame:1",
            nodes: [
              { type: "RECTANGLE", name: "Picture", x: 0, y: 0, width: 1080, height: 1440 },
              {
                type: "RECTANGLE",
                name: "Fade",
                x: 0,
                y: 0,
                width: 1080,
                height: 1440,
                fills: [postFadePaint(stops)],
              },
              {
                type: "RECTANGLE",
                name: POST_LAYER.topLogo,
                ...box,
                image: { assetId: logo, scaleMode: "FIT", fitLayer: "center" },
              },
            ],
          },
        },
      ],
    }),
    deps,
  );
}

async function placePicture(deps: CanvasRunnerDeps, versions: Map<number, ContentVersion>) {
  const picture = factsOf(versions.get(1)).nodes.find((n) => n.name === "Picture");
  const out = await applyCanvasJob(
    job("canvas.apply", {
      version: 1,
      operations: [
        {
          tool: "place_image",
          args: { nodeId: picture?.id, assetId: "photo-1", scaleMode: "FILL" },
        },
      ],
    }),
    deps,
  );
  return { results: out.results as CanvasOperationResult[], facts: factsOf(versions.get(2)) };
}

const NAVY = "#1B2A4A";
const CREAM = "#F5EBD7";

describe("tema dönüşü: kitin metin rengi", () => {
  it("koyu post (krem metin) parlak görselde kitin açık zemin rengine (lacivert) döner", async () => {
    const { deps, versions } = fakeRunner(flat(245), {
      logos: [],
      postLayout: { textColor: { light: NAVY, dark: CREAM } },
    });
    await coloredPost(deps, "dark", CREAM);
    const { results, facts } = await placePicture(deps, versions);
    expect(results[1]?.summary).toContain(`kitin açık zemin metin rengine (${NAVY})`);
    expect(facts.nodes.find((n) => n.name === "Product name")?.text?.color).toBe(NAVY);
  });

  it("açık post (lacivert metin) koyu görselde kitin koyu zemin rengine (krem) döner", async () => {
    const { deps, versions } = fakeRunner(flat(8), {
      logos: [],
      postLayout: { textColor: { light: NAVY, dark: CREAM } },
    });
    await coloredPost(deps, "light", NAVY);
    const { facts } = await placePicture(deps, versions);
    expect(facts.nodes.find((n) => n.name === "Product name")?.text?.color).toBe(CREAM);
  });

  it("kitte tek renk (iki tema da lacivert): koyu zeminde okunmaz, beyaza düşer ve not edilir", async () => {
    const { deps, versions } = fakeRunner(flat(8), {
      logos: [],
      postLayout: { textColor: { light: NAVY, dark: NAVY } },
    });
    await coloredPost(deps, "light", NAVY);
    const { results, facts } = await placePicture(deps, versions);
    expect(results[1]?.summary).toContain("okunmuyor");
    expect(results[1]?.summary).toContain("metinler beyaza");
    expect(facts.nodes.find((n) => n.name === "Product name")?.text?.color).toBe("#FFFFFF");
  });

  it("themeTextColor: kit rengi yoksa varsayılan; okunmayan kit rengi varsayılana düşer", () => {
    expect(themeTextColor(L, "dark")).toEqual({ color: "#FFFFFF", custom: false, fallback: null });
    const r = themeTextColor(resolvePostLayout({ textColor: { dark: NAVY } }), "dark");
    expect(r.color).toBe("#FFFFFF");
    expect(r.fallback?.color).toBe(NAVY);
    expect(r.fallback?.contrast).toBeLessThan(MIN_TEXT_CONTRAST);
    expect(themeTextColor(resolvePostLayout({ textColor: { dark: CREAM } }), "dark").color).toBe(
      CREAM,
    );
  });
});

/** The colour the top logo is drawn in (the SVG's vectors, children of the `Logo` frame). */
function topLogoColor(facts: CanvasFacts): string | null {
  const logo = facts.nodes.find((n) => n.name === POST_LAYER.topLogo && n.parent === null);
  const child = facts.nodes.find((n) => n.parent === logo?.id);
  const fill = child?.fills.find((f) => f.type === "solid");
  return fill?.type === "solid" ? fill.color : null;
}

const sha1 = async (b: Uint8Array) =>
  Array.from(new Uint8Array(await crypto.subtle.digest("SHA-1", b as BufferSource)), (x) =>
    x.toString(16).padStart(2, "0"),
  ).join("");

describe("tema dönüşü: metinsiz düzenin üst logosu", () => {
  it("açık post koyu görselde koyuya döner; üst logo aynı yuvada beyaz sürüme değişir", async () => {
    const { deps, versions } = fakeRunner(flat(8), { logos: KIT_LOGOS });
    await textlessPost(deps, "logo-black", "light");
    const first = factsOf(versions.get(1));
    const before = first.nodes.find((n) => n.name === POST_LAYER.topLogo && n.parent === null);
    expect(topLogoColor(first)).toBe("#000000");
    const { results, facts } = await placePicture(deps, versions);
    expect(results[1]?.ok).toBe(true);
    expect(results[1]?.summary).toContain("üst geçişin rengi siyaha");
    expect(results[1]?.summary).toContain("Üst logo koyu zemin sürümüne");
    const logos = facts.nodes.filter((n) => n.name === POST_LAYER.topLogo && n.parent === null);
    expect(logos).toHaveLength(1);
    expect(topLogoColor(facts)).toBe("#FFFFFF");
    // The same box, the same fit (the logo's own 3:1, centred in the template's slot).
    expect(logos[0]?.bounds).toEqual(before?.bounds);
    // The same place in the stack: the bottom layer (the old Picture / Fade are the frame's fills).
    const order = facts.nodes.filter((n) => n.parent === null).map((n) => n.name);
    expect(order).not.toContain("Fade");
    expect(order).not.toContain("Picture");
    expect(order.indexOf(POST_LAYER.topLogo)).toBe(0);
    const gradient = facts.frame.fills.find((f) => f.type === "gradient");
    expect(gradient?.type === "gradient" ? gradient.stops[0]?.color : null).toBe("#000000");
  });

  it("raster logo (resim dolgusu) da karşı sürümüne değişir", async () => {
    const { deps, versions } = fakeRunner(flat(245), {
      logos: [
        { assetId: "png-black", background: "light", label: "Marka logo siyah" },
        { assetId: "png-white", background: "dark", label: "Marka logo beyaz" },
      ],
    });
    await textlessPost(deps, "png-white", "dark");
    const { results, facts } = await placePicture(deps, versions);
    expect(results[1]?.summary).toContain("Üst logo açık zemin sürümüne");
    const logo = facts.nodes.find((n) => n.name === POST_LAYER.topLogo && n.parent === null);
    const image = logo?.fills.find((f) => f.type === "image");
    const black = LOGO_FILES.find(([id]) => id === "png-black")?.[1] as Uint8Array;
    expect(image?.type === "image" ? image.image : null).toBe(await sha1(black));
  });

  it("kitte karşı sürüm yoksa logo kalır ve uyarı verilir", async () => {
    const { deps, versions } = fakeRunner(flat(8), {
      logos: [{ assetId: "logo-black", background: "light", label: "Partner Agro (siyah)" }],
    });
    await textlessPost(deps, "logo-black", "light");
    const { results, facts } = await placePicture(deps, versions);
    expect(results[1]?.summary).toContain("Uyarı: üst logo açık zemin sürümünde kaldı");
    expect(results[1]?.summary).toContain("koyu zemin (açık renkli) sürümü yok");
    expect(topLogoColor(facts)).toBe("#000000");
  });

  it("kit okunamazsa tema yine döner, logo kalır ve uyarı verilir", async () => {
    const { deps, versions } = fakeRunner(flat(8));
    await textlessPost(deps, "logo-black", "light");
    const { results, facts } = await placePicture(deps, versions);
    expect(results[1]?.summary).toContain("üst geçişin rengi siyaha");
    expect(results[1]?.summary).toContain("Uyarı: üst logo");
    expect(topLogoColor(facts)).toBe("#000000");
  });
});
