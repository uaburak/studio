// The product post template's logos on Wecra's real engine, headless (docs/URETIM-RESIM.md,
// "Bölge şablonu"): the worker's `Footer` (and the textless layout's `Logo`) go through the Mac
// app's create_nodes with `image.fitLayer`; every logo — an SVG (its vectors) or a raster picture —
// ends up inside its box at its own proportions, aligned (left / centre / right), centred down,
// and nothing of it is cut. The first real run (Partner Agro, B-Forge) had the SVGs' vectors at
// their own size (283.82×93.15, 449.29×89.95) inside a clipping frame of the slot's size.

import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import {
  DEFAULT_POST_LAYOUT,
  POST_LAYER,
  type PostBox,
  type PostLogoSlotName,
  postFooterLogoBoxes,
  postTopLogoBox,
} from "@studio/contract";
import type { CanvasNode } from "@studio/design-kit/canvas";
import { beforeAll, describe, expect, it } from "vitest";
import { EditorController } from "@/editor/controller";
import { memoryDocumentSource } from "@/editor/documentSource";
import { EMPTY_DOCUMENT } from "@/editor/fixtures";
import { Engine } from "@/engine/Engine";
import { EngineStore } from "@/engine/EngineStore";
import { BUNDLED_FACES, fonts } from "@/engine/fonts";
import {
  applyOperations,
  rasterSize,
  sizedSvg,
  svgSize,
} from "../../src/renderer/features/canvas-runner/operations.ts";
import { lineFacts } from "../../src/renderer/features/canvas-runner/review.ts";
import { BundleImages } from "../../src/renderer/features/post-editor/wecra/bundle.ts";
import { canvasFacts } from "../../src/renderer/features/post-editor/wecra/facts.ts";

const L = DEFAULT_POST_LAYOUT;
const enc = (s: string) => new TextEncoder().encode(s);

/** Partner Agro's wordmark: width / height and a viewBox (two shapes, the whole artwork). */
const PARTNER = { width: 283.82, height: 93.15 };
const PARTNER_SVG = enc(
  `<?xml version="1.0" encoding="UTF-8"?><svg xmlns="http://www.w3.org/2000/svg" width="${PARTNER.width}" height="${PARTNER.height}" viewBox="0 0 ${PARTNER.width} ${PARTNER.height}"><path d="M0 0H140V93.15H0Z" fill="#FFFFFF"/><path d="M150 20H283.82V93.15H150Z" fill="#9BC31C"/></svg>`,
);
/** Corteva's (5:1): only a viewBox, no width / height. */
const CORTEVA = { width: 449.29, height: 89.95 };
const CORTEVA_SVG = enc(
  `<svg viewBox="0 0 ${CORTEVA.width} ${CORTEVA.height}" xmlns="http://www.w3.org/2000/svg"><rect width="${CORTEVA.width}" height="${CORTEVA.height}" fill="#FFFFFF"/></svg>`,
);
/** A raster logo (PNG, 600 × 200): its header is all that is read (the decoder is stubbed). */
const RASTER = { width: 600, height: 200 };
function pngHead(width: number, height: number): Uint8Array {
  const b = new Uint8Array(33);
  b.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52]);
  new DataView(b.buffer).setUint32(16, width);
  new DataView(b.buffer).setUint32(20, height);
  b.set([8, 6, 0, 0, 0], 24);
  return b;
}
const RASTER_PNG = pngHead(RASTER.width, RASTER.height);

const ASSETS = new Map<string, Uint8Array>([
  ["logo-partner", PARTNER_SVG],
  ["logo-corteva", CORTEVA_SVG],
  ["logo-raster", RASTER_PNG],
]);
const NATURAL: Record<string, { width: number; height: number }> = {
  "logo-partner": PARTNER,
  "logo-corteva": CORTEVA,
  "logo-raster": RASTER,
};

beforeAll(() => {
  // A real font: without one the text has no measured lines (the orphan test reads them).
  const ttf = new Uint8Array(
    readFileSync(
      resolve(
        import.meta.dirname,
        "../../src/renderer/vendor/wecra-editor/src/renderer/src/engine/fonts/InterVariable.ttf",
      ),
    ),
  );
  fonts.setSource({ list: async () => BUNDLED_FACES, read: async () => ttf });
  // The browser's decoder (jsdom has none): the picture's size from its PNG header.
  (globalThis as { createImageBitmap?: unknown }).createImageBitmap = async (blob: Blob) => {
    const size = rasterSize(new Uint8Array(await blob.arrayBuffer()));
    return { width: size?.width ?? 1, height: size?.height ?? 1, close: () => {} };
  };
});

let sessions = 700;
async function editor() {
  const images = new BundleImages();
  const source = memoryDocumentSource(structuredClone(EMPTY_DOCUMENT), {
    sessionID: ++sessions,
    images,
  });
  const engine = await Engine.create(null, { sessionID: sessions });
  expect(engine.load(await source.load())).toBe(0);
  const ed = new EditorController(engine, new EngineStore(engine), source);
  return { ed, close: () => engine.destroy() };
}

const deps = {
  fetchAsset: async (id: string) => {
    const bytes = ASSETS.get(id);
    if (!bytes) throw new Error(`no asset ${id}`);
    return bytes;
  },
};

/** The worker's layer specs (post-template.ts `logoNode`): the box, FIT, `fitLayer`. */
const logoSpec = (name: string, assetId: string, box: PostBox, align: string) => ({
  type: "RECTANGLE",
  name,
  ...box,
  image: { assetId, scaleMode: "FIT", fitLayer: align },
});

async function buildPost(
  logos: Partial<Record<PostLogoSlotName, string>>,
  topLogo: string | null = null,
) {
  const { ed, close } = await editor();
  const [frame] = await applyOperations(
    ed,
    [
      {
        tool: "create_nodes",
        args: {
          nodes: [{ type: "FRAME", name: "Kare 1", x: 0, y: 0, width: L.width, height: L.height }],
        },
      },
    ],
    deps,
  );
  const frameId = frame?.touched[0] as string;
  expect(frameId).toBeTruthy();
  const footer = postFooterLogoBoxes(L, logos);
  const nodes: Record<string, unknown>[] = [];
  if (topLogo) nodes.push(logoSpec(POST_LAYER.topLogo, topLogo, postTopLogoBox(L), "center"));
  if (footer.length)
    nodes.push({
      type: "FRAME",
      name: POST_LAYER.footer,
      x: L.footer.x,
      y: L.footer.y,
      width: L.footer.width,
      height: L.footer.height,
      fills: [],
      clipsContent: false,
      children: footer.map((f) => logoSpec(POST_LAYER.logo[f.slot], f.assetId, f.box, f.align)),
    });
  const results = await applyOperations(
    ed,
    [{ tool: "create_nodes", args: { parentId: frameId, nodes } }],
    deps,
  );
  expect(results.map((r) => [r.ok, r.summary.slice(0, 200)])).toEqual([[true, expect.any(String)]]);
  const facts = canvasFacts(ed, frameId);
  return { facts, footer, close };
}

const within = (r: { x: number; y: number; w: number; h: number }, box: PostBox) =>
  r.x >= box.x - 0.05 &&
  r.y >= box.y - 0.05 &&
  r.x + r.w <= box.x + box.width + 0.05 &&
  r.y + r.h <= box.y + box.height + 0.05;

/** A layer and everything inside it. */
const subtree = (nodes: readonly CanvasNode[], id: string): CanvasNode[] => {
  const out: CanvasNode[] = [];
  const walk = (parent: string) => {
    for (const n of nodes.filter((x) => x.parent === parent)) {
      out.push(n);
      walk(n.id);
    }
  };
  walk(id);
  return out;
};

/** The artwork's real extent: the logo layer's descendants (vectors), else the layer itself. */
const artwork = (nodes: readonly CanvasNode[], logo: CanvasNode) => {
  const drawn = subtree(nodes, logo.id).filter((n) => n.type !== "group" && n.type !== "frame");
  const rects = drawn.length ? drawn.map((n) => n.bounds) : [logo.bounds];
  const x = Math.min(...rects.map((r) => r.x));
  const y = Math.min(...rects.map((r) => r.y));
  return {
    x,
    y,
    w: Math.max(...rects.map((r) => r.x + r.w)) - x,
    h: Math.max(...rects.map((r) => r.y + r.h)) - y,
  };
};

/** The slot box in frame px (the footer's own box moved to the footer's place). */
const inFrame = (b: PostBox): PostBox => ({ ...b, x: b.x + L.footer.x, y: b.y + L.footer.y });

describe("şablon postunun logoları yuvalarına sığar (gerçek Wecra motoru)", () => {
  it("SVG logolar: vektörleri yuvada, oranıyla, kesilmeden; sol sola, sağ sağa yaslı", async () => {
    const { facts, footer, close } = await buildPost({
      left: "logo-partner",
      right: "logo-corteva",
    });
    try {
      for (const f of footer) {
        const logo = facts.nodes.find((n) => n.name === POST_LAYER.logo[f.slot]) as CanvasNode;
        expect(logo, f.slot).toBeTruthy();
        const slot = inFrame(f.box);
        const natural = NATURAL[f.assetId] as { width: number; height: number };
        // The layer and the vectors it holds are inside the slot …
        expect(within(logo.bounds, slot), `${f.slot} ${JSON.stringify(logo.bounds)}`).toBe(true);
        const art = artwork(facts.nodes, logo);
        expect(within(art, slot), `${f.slot} art ${JSON.stringify(art)}`).toBe(true);
        // … the artwork fills the layer (drawn at its size, not at the file's) …
        expect(art.w).toBeCloseTo(logo.bounds.w, 0);
        expect(art.h).toBeCloseTo(logo.bounds.h, 0);
        // … at the source's proportions, as tall as the slot unless too narrow …
        expect(logo.bounds.w / logo.bounds.h).toBeCloseTo(natural.width / natural.height, 2);
        expect(
          Math.abs(logo.bounds.h - slot.height) < 0.05 ||
            Math.abs(logo.bounds.w - slot.width) < 0.05,
        ).toBe(true);
        // … and nothing of it is cut (no enclosing clip narrower than the layer).
        for (const n of [logo, ...subtree(facts.nodes, logo.id)]) {
          if (!n.clip) continue;
          expect(n.clip.w).toBeCloseTo(n.bounds.w, 1);
          expect(n.clip.h).toBeCloseTo(n.bounds.h, 1);
        }
        // Centred down in the strip.
        expect(logo.bounds.y + logo.bounds.h / 2).toBeCloseTo(slot.y + slot.height / 2, 1);
      }
      const left = facts.nodes.find((n) => n.name === POST_LAYER.logo.left) as CanvasNode;
      const right = facts.nodes.find((n) => n.name === POST_LAYER.logo.right) as CanvasNode;
      expect(left.bounds.x).toBeCloseTo(L.footer.x, 1);
      expect(right.bounds.x + right.bounds.w).toBeCloseTo(L.footer.x + L.footer.width, 1);
      // Partner Agro keeps the slot's height (64): its whole wordmark, wider than the sample.
      expect(left.bounds.h).toBeCloseTo(64, 1);
      expect(left.bounds.w).toBeCloseTo((64 * PARTNER.width) / PARTNER.height, 0);
      expect(left.bounds.x + left.bounds.w).toBeLessThan(right.bounds.x);
    } finally {
      close();
    }
  });

  it("raster logo: katman resmin oranında, ortada; üç logo birbirine değmez", async () => {
    const { facts, footer, close } = await buildPost({
      left: "logo-partner",
      center: "logo-raster",
      right: "logo-corteva",
    });
    try {
      const boxes = footer.map((f) => {
        const logo = facts.nodes.find((n) => n.name === POST_LAYER.logo[f.slot]) as CanvasNode;
        const slot = inFrame(f.box);
        expect(within(logo.bounds, slot), f.slot).toBe(true);
        const natural = NATURAL[f.assetId] as { width: number; height: number };
        expect(logo.bounds.w / logo.bounds.h).toBeCloseTo(natural.width / natural.height, 2);
        return logo.bounds;
      });
      const raster = facts.nodes.find((n) => n.name === POST_LAYER.logo.center) as CanvasNode;
      expect(raster.wecraType).not.toBe("FRAME");
      expect(raster.fills.some((p) => p.type === "image")).toBe(true);
      expect(raster.bounds.x + raster.bounds.w / 2).toBeCloseTo(L.footer.x + L.footer.width / 2, 1);
      const [a, b, c] = boxes as [CanvasNode["bounds"], CanvasNode["bounds"], CanvasNode["bounds"]];
      expect(a.x + a.w).toBeLessThan(b.x);
      expect(b.x + b.w).toBeLessThan(c.x);
    } finally {
      close();
    }
  });

  it("metinsiz düzenin üst logosu da oranıyla sığar ve ortalanır", async () => {
    const { facts, close } = await buildPost({}, "logo-corteva");
    try {
      const logo = facts.nodes.find((n) => n.name === POST_LAYER.topLogo) as CanvasNode;
      const box = postTopLogoBox(L);
      expect(within(logo.bounds, box)).toBe(true);
      expect(within(artwork(facts.nodes, logo), box)).toBe(true);
      expect(logo.bounds.w / logo.bounds.h).toBeCloseTo(CORTEVA.width / CORTEVA.height, 2);
      expect(logo.bounds.x + logo.bounds.w / 2).toBeCloseTo(L.width / 2, 1);
    } finally {
      close();
    }
  });
});

describe("SVG ve raster boyutu", () => {
  it("SVG'nin kendi boyutu ve istenen boyutta çizimi (viewBox korunur ya da eklenir)", () => {
    const text = new TextDecoder().decode(PARTNER_SVG);
    expect(svgSize(text)).toEqual(PARTNER);
    expect(svgSize(new TextDecoder().decode(CORTEVA_SVG))).toEqual(CORTEVA);
    const sized = sizedSvg(text, { width: 195, height: 64 });
    expect(sized).toMatch(/<svg[^>]*width="195"[^>]*height="64"/);
    expect(sized).toContain(`viewBox="0 0 ${PARTNER.width} ${PARTNER.height}"`);
    const bare = sizedSvg('<svg width="100" height="50"><rect width="100" height="50"/></svg>', {
      width: 40,
      height: 20,
    });
    expect(bare).toContain('viewBox="0 0 100 50"');
    expect(bare).toContain('width="40" height="20"');
  });

  it("raster başlıklarından boyut (PNG, GIF, JPEG, WebP)", () => {
    expect(rasterSize(RASTER_PNG)).toEqual(RASTER);
    const gif = new Uint8Array([0x47, 0x49, 0x46, 0x38, 0x39, 0x61, 0x2c, 0x01, 0x64, 0x00]);
    expect(rasterSize(gif)).toEqual({ width: 300, height: 100 });
    const jpeg = new Uint8Array([
      0xff, 0xd8, 0xff, 0xe0, 0x00, 0x04, 0x00, 0x00, 0xff, 0xc0, 0x00, 0x11, 0x08, 0x00, 0xc8,
      0x02, 0x58, 0x03, 0x01, 0x22, 0x00,
    ]);
    expect(rasterSize(jpeg)).toEqual({ width: 600, height: 200 });
    expect(rasterSize(enc("not a picture"))).toBeNull();
  });
});

describe("öksüz kelime için satır bilgisi ve dengeleme (gerçek Wecra motoru)", () => {
  it("check son satırı ve satır genişliklerini verir; daraltılan kutu ortalı kalır, satırlar dengelenir", async () => {
    const { ed, close } = await editor();
    try {
      const [frame] = await applyOperations(
        ed,
        [
          {
            tool: "create_nodes",
            args: {
              nodes: [
                { type: "FRAME", name: "Kare 1", x: 0, y: 0, width: L.width, height: L.height },
              ],
            },
          },
        ],
        deps,
      );
      const frameId = frame?.touched[0] as string;
      const [made] = await applyOperations(
        ed,
        [
          {
            tool: "create_nodes",
            args: {
              parentId: frameId,
              nodes: [
                {
                  type: "TEXT",
                  name: POST_LAYER.text.subline,
                  characters:
                    "Kalsiyum ve bor desteği meyve iriliği ve renk için güçlü doku verir, kalsiyum %1,5",
                  x: L.text.x,
                  y: 377,
                  width: L.text.width,
                  fontSize: 48,
                  lineHeight: "120%",
                  textAlignHorizontal: "CENTER",
                  textAutoResize: "HEIGHT",
                },
              ],
            },
          },
        ],
        deps,
      );
      expect(made?.ok, made?.summary).toBe(true);
      const read = () => {
        const n = canvasFacts(ed, frameId).nodes.find(
          (x) => x.name === POST_LAYER.text.subline,
        ) as CanvasNode;
        return { node: n, facts: lineFacts(n.text as NonNullable<CanvasNode["text"]>) };
      };
      const first = read();
      const lines = first.node.text?.lines.length ?? 0;
      expect(lines).toBeGreaterThanOrEqual(2);
      expect(first.facts.lineWidths).toHaveLength(lines);
      expect(first.facts.lastLine).toBeTruthy();
      const widths = first.facts.lineWidths as number[];
      const target = Math.round((widths.reduce((a, w) => a + w, 0) / widths.length) * 1.1);
      const [upd] = await applyOperations(
        ed,
        [
          {
            tool: "update_nodes",
            args: {
              updates: [
                {
                  nodeId: first.node.id,
                  width: target,
                  x: L.text.x + (L.text.width - target) / 2,
                },
              ],
            },
          },
        ],
        deps,
      );
      expect(upd?.ok, upd?.summary).toBe(true);
      const after = read();
      expect(after.node.bounds.w).toBeCloseTo(target, 0);
      expect(after.node.bounds.x + after.node.bounds.w / 2).toBeCloseTo(L.width / 2, 0);
      const w2 = after.facts.lineWidths ?? [];
      // Balanced: the last line is no longer a sliver of the widest one.
      expect(Math.min(...w2) / Math.max(...w2)).toBeGreaterThan(0.4);
    } finally {
      close();
    }
  });
});
