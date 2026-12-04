// A saved canvas document opens before its pictures arrive (bundle.ts `openBundle`, session.ts):
// the canvas is ready with the document, each picture takes its place as it comes (the editor's
// image store waits for it), and no version is made without them — ⌘S waits for the pictures,
// closing the post while they are still on their way keeps the edits as this Mac's draft.
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import type { WNode } from "@shared/agents/web/convert";
import { describe, expect, it, vi } from "vitest";
import { EditorController } from "@/editor/controller";
import type { DocumentSource } from "@/editor/documentSource";
import { memoryDocumentSource } from "@/editor/documentSource";
import { pageFrames } from "@/editor/exporting";
import { EMPTY_DOCUMENT } from "@/editor/fixtures";
import { Engine } from "@/engine/Engine";
import { EngineStore } from "@/engine/EngineStore";
import { BUNDLED_FACES, fonts } from "@/engine/fonts";
import {
  BundleImages,
  encodeBundle,
  openBundle,
} from "../../src/renderer/features/post-editor/wecra/bundle.ts";
import { sha256Hex } from "../../src/renderer/features/post-editor/wecra/hash.ts";
import {
  finishSlide,
  importSlides,
  slideSpec,
} from "../../src/renderer/features/post-editor/wecra/import.ts";
import {
  PICTURES_LOADING,
  WecraPostSession,
} from "../../src/renderer/features/post-editor/wecra/session.ts";
import type { Draft, DraftsBridge } from "../../src/shared/drafts.ts";

const INTER_TTF = resolve(
  import.meta.dirname,
  "../../src/renderer/vendor/wecra-editor/src/renderer/src/engine/fonts/InterVariable.ttf",
);

vi.mock("@/editor/exporting", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/editor/exporting")>();
  return {
    ...original,
    encodePixels: async (p: { width: number; height: number }) =>
      new TextEncoder().encode(`png ${p.width}x${p.height}`),
  };
});

// The version's renders and uploads (save.ts) are another test's (wecra-post.test.ts): here only
// when a version is made. (jsdom draws no picture: Wecra's export would wait for a browser.)
const created = vi.hoisted(() => ({ count: 0 }));
vi.mock("../../src/renderer/features/post-editor/wecra/save.ts", async (importOriginal) => {
  const original =
    await importOriginal<typeof import("../../src/renderer/features/post-editor/wecra/save.ts")>();
  return {
    ...original,
    createCanvasVersion: async () => {
      created.count++;
      return {
        version: { id: `v-new-${created.count}`, version: 3 },
        check: Promise.resolve(null),
      };
    },
  };
});

const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]);

async function editorOn(source: DocumentSource) {
  const engine = await Engine.create(null, { sessionID: 7 });
  expect(engine.load(await source.load())).toBe(0);
  engine.on("DOCUMENT_CHANGED", (e) =>
    source.onChanges(e.message, { kind: e.kind, label: e.label }),
  );
  return { ed: new EditorController(engine, new EngineStore(engine), source), engine };
}

/** A one-slide document whose frame is filled with PNG, kept as the asset `pic-1` (format 2). */
async function documentWithPicture(): Promise<{ bundle: Uint8Array; sha1: string }> {
  const images = new BundleImages();
  const source = memoryDocumentSource(structuredClone(EMPTY_DOCUMENT), { sessionID: 7, images });
  const { ed, engine } = await editorOn(source);
  // A design-kit slide as Wecra's walker captures it: an artboard with a background.
  const tree = {
    kind: "box",
    i: 0,
    tag: "main",
    x: 0,
    y: 0,
    w: 1080,
    h: 1350,
    d: "block",
    pos: "relative",
    pad: [0, 0, 0, 0],
    bw: [0, 0, 0, 0],
    mar: [0, 0, 0, 0],
    rad: [0, 0, 0, 0],
    gap: [0, 0],
    sh: [],
    c: { bg: "#f4efe4" },
    children: [],
  } as unknown as WNode;
  const size = { width: 1080, height: 1350 };
  const { spec } = slideSpec(tree, () => null, 0);
  await importSlides(ed, [
    { index: 0, ...size, spec: finishSlide(spec, 0, size), fonts: [], missing: [] },
  ]);
  const frame = pageFrames(ed)[0] as { ref: string };
  const sha1 = await images.put(PNG);
  images.map.delete(sha1);
  images.link(sha1, {
    assetId: "pic-1",
    sha256: await sha256Hex(PNG),
    mimeType: "image/png",
    bytes: PNG.byteLength,
  });
  engine.setProps([frame.ref], {
    fillPaints: [
      {
        type: "IMAGE",
        image: { hash: Array.from(sha1.match(/../g) as string[], (h) => Number.parseInt(h, 16)) },
        imageScaleMode: "FILL",
        opacity: 1,
        visible: true,
      },
    ],
  } as never);
  const bundle = encodeBundle(engine.encodeDocumentKiwi(), images, [
    { guid: frame.ref, name: "Kare 1", width: 1080, height: 1350 },
  ]);
  engine.destroy();
  return { bundle, sha1 };
}

function gate<T>() {
  let open: (value: T) => void = () => {};
  const promise = new Promise<T>((resolve) => {
    open = resolve;
  });
  return { promise, open };
}

describe("a canvas document opens before its pictures arrive", () => {
  it("openBundle: the document at once, the picture when it comes (the store waits for it)", async () => {
    const { bundle, sha1 } = await documentWithPicture();
    const picture = gate<Uint8Array>();
    const opened = openBundle(bundle, async (id) => {
      expect(id).toBe("pic-1");
      return picture.promise;
    });
    expect(opened.message.nodeChanges.length).toBeGreaterThan(0);
    expect(opened.images.loading).toBe(1);
    const asked = opened.images.get(sha1);
    picture.open(PNG);
    expect(await asked).toEqual(PNG);
    expect(await opened.pictures).toEqual([]);
    await opened.images.whenLoaded();
    expect(opened.images.loading).toBe(0);
    // A picture whose asset can't be read: missing (its layer draws empty).
    const failed = openBundle(bundle, async () => {
      throw new Error("404");
    });
    expect(await failed.images.get(sha1)).toBeNull();
    expect(await failed.pictures).toEqual([sha1]);
  });

  it("the session is ready with the document; ⌘S waits for the pictures, closing keeps a draft", async () => {
    const { bundle } = await documentWithPicture();
    fonts.setSource({
      list: async () => BUNDLED_FACES,
      read: async () => new Uint8Array(readFileSync(INTER_TTF)),
    });
    let picture = gate<Uint8Array>();
    const saved: Draft[] = [];
    const drafts: DraftsBridge = {
      save: async (d) => {
        saved.push(d);
      },
      load: async () => null,
      remove: async () => {},
    };
    const api = {
      assets: { contentUrl: (id: string) => `/api/assets/${id}/content` },
      jobs: { create: async () => ({}) as never },
      contents: { versions: { create: async () => ({}) as never, get: async () => ({}) as never } },
    };
    const reports: string[] = [];
    const session = new WecraPostSession({
      api: api as never,
      content: () => ({ id: "post-1", brandId: "b", type: "post", title: "Post" }),
      kit: () => ({ css: "", files: {} }),
      refresh: async () => {},
      drafts,
      draftMs: 0,
      report: (m) => reports.push(m),
      fetchAsset: async (id) => (id === "doc-1" ? bundle : picture.promise),
    });
    const version = {
      id: "v2",
      version: 2,
      slides: [],
      editorDocument: { kind: "wecra", assetId: "doc-1", format: 2 },
    } as never;
    await session.open(version);
    // Ready before the picture: the canvas shows the document.
    expect(session.getState().phase).toBe("ready");
    expect(session.images.loading).toBe(1);
    const source = session.source;
    if (!source) throw new Error("no document");
    const { ed, engine } = await editorOn(source);
    await session.attach(ed);
    expect(session.getState().editor).toBe(ed);
    const frame = (pageFrames(ed)[0] as { ref: string }).ref;
    engine.setProps([frame], { name: "Kapak" } as never);
    expect(session.getState().dirty).toBe(true);

    // ⌘S while the picture is on its way: the version waits for it.
    let done = false;
    const saving = session.save().then((ok) => {
      done = true;
      return ok;
    });
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(done).toBe(false);
    expect(created.count).toBe(0);
    picture.open(PNG);
    expect(await saving).toBe(true);
    expect(session.getState().saveError).toBeNull();
    expect(created.count).toBe(1);

    // Opened again with the picture still on its way, edited, closed: no version, a draft.
    picture = gate<Uint8Array>();
    await session.reopen({ ...(version as object), id: "v4", version: 4 } as never);
    expect(session.images.loading).toBe(1);
    const again = session.source;
    if (!again) throw new Error("no document");
    const second = await editorOn(again);
    await session.attach(second.ed);
    second.engine.setProps([(pageFrames(second.ed)[0] as { ref: string }).ref], {
      name: "Kapak 2",
    } as never);
    await session.close();
    expect(created.count).toBe(1);
    expect(reports.at(-1)).toContain(PICTURES_LOADING);
    expect(saved.at(-1)?.baseVersion).toBe(4);
    picture.open(PNG);
  });
});
