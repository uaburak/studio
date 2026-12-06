// The product post template's theme after its picture is placed (docs/URETIM-RESIM.md, "Bölge
// şablonu"), with Wecra's real engine, headless: a template post (Picture, the gradient Fade, white
// texts: the dark theme) is built by `canvas.create`; the approval's `place_image` on `Picture`
// then measures the picture's band behind the texts (the decoder stands in for the browser's) and,
// when it is bright, turns the texts black and the Fade's top white in the same version. A dark
// band leaves the post as it is; a picture placed on any other layer is never measured.
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import {
  type CanvasOperationResult,
  type Content,
  type ContentVersion,
  DEFAULT_POST_LAYOUT,
  type Job,
  postFadePaint,
  postFadeStops,
} from "@studio/contract";
import { type CanvasFacts, readCanvas } from "@studio/design-kit/canvas";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { EditorController } from "@/editor/controller";
import { memoryDocumentSource } from "@/editor/documentSource";
import { Engine } from "@/engine/Engine";
import { EngineStore } from "@/engine/EngineStore";
import { BUNDLED_FACES, fonts } from "@/engine/fonts";
import { themeUpdates } from "../../src/renderer/features/canvas-runner/post-theme.ts";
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

function fakeRunner(decode: (b: Uint8Array, w: number, h: number) => Promise<Uint8ClampedArray>) {
  const assets = new Map<string, Uint8Array>([["photo-1", PHOTO]]);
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
    const gradient = facts.nodes
      .find((n) => n.name === "Fade")
      ?.fills.find((f) => f.type === "gradient");
    expect(gradient?.type === "gradient" ? gradient.stops[0]?.color : null).toBe("#FFFFFF");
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
