// The AI's edits of a canvas document, made with Wecra's own design operations: each operation
// is one of Wecra's MCP write tools (`update_nodes`, `create_nodes`, `set_properties`,
// `delete_nodes`, `duplicate_nodes`, `reparent_nodes`, `set_auto_layout`, `place_image`) with its
// arguments, run by Wecra's tool runner (`editor/agents/mcpTools.ts runTool`) on the document —
// the same code Wecra's agents use. Each write is one step of an engine actor (Wecra's
// `AgentTurns`), never the user's selection. Every result is Wecra's own read back: what was
// applied, refused, what did not take.
//
// Studio's one addition: a picture is named by `assetId` (a picture of the brand's media), never
// by a file path; its bytes are read here and handed to Wecra as `data`.
import {
  CANVAS_EDIT_TOOLS,
  type CanvasOperation,
  type CanvasOperationResult,
  fitLogoBox,
} from "@studio/contract";
import { runTool, type ToolEnv } from "@/editor/agents/mcpTools";
import { AgentTurns } from "@/editor/agents/turns";
import type { EditorController } from "@/editor/controller";
import { pageFrames } from "@/editor/exporting";

const ALLOWED = new Set<string>(CANVAS_EDIT_TOOLS);
const MAX_SUMMARY = 1_500;

export interface OperationDeps {
  /** A picture's bytes (an asset of the brand's media). */
  fetchAsset(assetId: string): Promise<Uint8Array>;
}

/** Wecra's tool environment on a document nobody is editing: each write one actor step. */
export function headlessToolEnv(ed: EditorController): ToolEnv & { dispose(): void } {
  const turns = new AgentTurns(ed);
  return {
    ed,
    write: (_label, fn, refs) => turns.write(null, "Studio", fn, refs ?? []),
    dispose: () => turns.dispose(),
  };
}

function base64(bytes: Uint8Array): string {
  let binary = "";
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk)
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  return btoa(binary);
}

/** The asset is an SVG (a brand logo): its text, else null. */
export function svgText(bytes: Uint8Array): string | null {
  const head = new TextDecoder().decode(bytes.subarray(0, 512)).replace(/^﻿/, "").trimStart();
  if (!/^<(\?xml|svg|!--|!DOCTYPE svg)/i.test(head)) return null;
  const text = new TextDecoder().decode(bytes);
  return /<svg[\s>]/i.test(text) ? text : null;
}

type Size = { width: number; height: number };
const px2 = (v: number) => Math.round(v * 100) / 100;

/** A raster picture's pixel size from its header (PNG, JPEG, GIF, WebP), else null. */
export function rasterSize(b: Uint8Array): Size | null {
  const u16 = (i: number) => ((b[i] ?? 0) << 8) | (b[i + 1] ?? 0);
  const le16 = (i: number) => (b[i] ?? 0) | ((b[i + 1] ?? 0) << 8);
  const u32 = (i: number) => u16(i) * 65_536 + u16(i + 2);
  const ok = (s: Size) => (s.width > 0 && s.height > 0 ? s : null);
  if (b.length >= 24 && b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47)
    return ok({ width: u32(16), height: u32(20) });
  if (b.length >= 10 && b[0] === 0x47 && b[1] === 0x49 && b[2] === 0x46)
    return ok({ width: le16(6), height: le16(8) });
  if (b.length >= 4 && b[0] === 0xff && b[1] === 0xd8) {
    let i = 2;
    while (i + 9 < b.length) {
      if (b[i] !== 0xff) {
        i++;
        continue;
      }
      const marker = b[i + 1] ?? 0;
      if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
        i += 2;
        continue;
      }
      // SOF0–SOF15 but DHT (C4), JPG (C8), DAC (CC): height, then width.
      if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc)
        return ok({ width: u16(i + 7), height: u16(i + 5) });
      i += 2 + u16(i + 2);
    }
    return null;
  }
  const tag = (i: number, s: string) => [...s].every((c, k) => b[i + k] === c.charCodeAt(0));
  if (b.length >= 30 && tag(0, "RIFF") && tag(8, "WEBP")) {
    if (tag(12, "VP8X"))
      return ok({
        width: 1 + (b[24] ?? 0) + ((b[25] ?? 0) << 8) + ((b[26] ?? 0) << 16),
        height: 1 + (b[27] ?? 0) + ((b[28] ?? 0) << 8) + ((b[29] ?? 0) << 16),
      });
    if (tag(12, "VP8L")) {
      const v = (b[21] ?? 0) | ((b[22] ?? 0) << 8) | ((b[23] ?? 0) << 16) | ((b[24] ?? 0) << 24);
      return ok({ width: 1 + (v & 0x3fff), height: 1 + ((v >>> 14) & 0x3fff) });
    }
    if (tag(12, "VP8 ")) return ok({ width: le16(26) & 0x3fff, height: le16(28) & 0x3fff });
  }
  return null;
}

const SVG_ROOT = /<svg\b[^>]*>/i;
const attrOf = (tag: string, name: string) =>
  new RegExp(`\\s${name}\\s*=\\s*(["'])(.*?)\\1`, "i").exec(tag)?.[2];
/** A length in px (unitless or `px`); a percentage or another unit is no size. */
const pxLength = (v: string | undefined) => {
  const m = v ? /^\s*([0-9.]+)\s*(px)?\s*$/i.exec(v) : null;
  const n = m ? Number(m[1]) : Number.NaN;
  return Number.isFinite(n) && n > 0 ? n : null;
};

/** An SVG's own size: its root's width / height in px, else its viewBox's. */
export function svgSize(svg: string): Size | null {
  const root = SVG_ROOT.exec(svg)?.[0];
  if (!root) return null;
  const vb = (attrOf(root, "viewBox") ?? "")
    .trim()
    .split(/[\s,]+/)
    .map(Number);
  const [, , vw = 0, vh = 0] = vb;
  const box = vb.length === 4 && vw > 0 && vh > 0 ? { width: vw, height: vh } : null;
  const w = pxLength(attrOf(root, "width"));
  const h = pxLength(attrOf(root, "height"));
  if (w && h) return { width: w, height: h };
  if (box && w) return { width: w, height: (w * box.height) / box.width };
  if (box && h) return { width: (h * box.width) / box.height, height: h };
  return box;
}

/**
 * The SVG drawn at `size` (its root's width / height, a viewBox added when it had none): Wecra's
 * import bakes the root's viewBox scale into the vectors (Figma's createNodeFromSvg), so the
 * logo's layers are drawn at that size instead of at the file's own and cut by the frame.
 */
export function sizedSvg(svg: string, size: Size): string {
  const natural = svgSize(svg);
  const root = SVG_ROOT.exec(svg)?.[0];
  if (!natural || !root) return svg;
  const hasViewBox = attrOf(root, "viewBox") !== undefined;
  let tag = root
    .replace(/\s(width|height)\s*=\s*(["']).*?\2/gi, "")
    .replace(/\s*\/?>$/, (end) => ` width="${px2(size.width)}" height="${px2(size.height)}"${end}`);
  if (!hasViewBox)
    tag = tag.replace(/^<svg\b/i, `<svg viewBox="0 0 ${natural.width} ${natural.height}"`);
  return svg.replace(root, tag);
}

const FIT_ALIGNS = { left: "left", center: "center", right: "right" } as const;

const SVG = Symbol("svg");
const SIZE = Symbol("size");
const FIT = Symbol("fit");

/**
 * An image argument (`{assetId, scaleMode}`) as Wecra takes it (`{data, scaleMode, name}`). An
 * SVG asset (a brand logo) is not a picture to Wecra: it comes back marked, and the layer becomes
 * the SVG's vector layers (create_nodes `svg`). Studio's `fitLayer` ("left" / "center" / "right")
 * is kept aside with the picture's own size (see `fitSpec`).
 */
async function imageArg(value: unknown, deps: OperationDeps, at: string): Promise<unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return value;
  const v = value as Record<string, unknown>;
  if ("path" in v) throw new Error(`${at}: dosya yolu kullanılamaz; görseli assetId ile ver.`);
  if (typeof v.assetId !== "string" || !v.assetId) return value;
  const { assetId, fitLayer, ...rest } = v;
  const fit =
    typeof fitLayer === "string"
      ? FIT_ALIGNS[fitLayer.toLowerCase() as keyof typeof FIT_ALIGNS]
      : undefined;
  if (fitLayer !== undefined && !fit)
    throw new Error(`${at}.fitLayer: "left", "center" ya da "right" olmalı.`);
  const bytes = await deps.fetchAsset(assetId);
  const svg = svgText(bytes);
  if (svg !== null) return { [SVG]: svg, [SIZE]: svgSize(svg), [FIT]: fit };
  return { name: "Görsel", ...rest, data: base64(bytes), [SIZE]: rasterSize(bytes), [FIT]: fit };
}

/**
 * Studio's `image.fitLayer` on a new layer with a width and a height: the layer takes the
 * picture's own proportions inside that box (as tall as the box unless it is too narrow: FIT),
 * aligned across as asked and centred down — the layer is the logo's own size, nothing is cut and
 * nothing is left around it. Without a known size the box stays as given.
 */
function fitSpec(out: Record<string, unknown>, size: Size | null, align: keyof typeof FIT_ALIGNS) {
  const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : null);
  const w = num(out.width);
  const h = num(out.height);
  if (!size || !w || !h || w <= 0 || h <= 0) return;
  const box = fitLogoBox(
    size,
    { x: num(out.x) ?? 0, y: num(out.y) ?? 0, width: w, height: h },
    align,
  );
  Object.assign(out, box);
}

/**
 * An SVG layer's size: the vectors are drawn at the size the spec gives (one side: the other at
 * the SVG's proportions; both: the artwork FIT and centred in that box), never at the file's own
 * size inside a frame that cuts them.
 */
function svgAtSpecSize(out: Record<string, unknown>, svg: string, size: Size | null): string {
  const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) && v > 0 ? v : null);
  const w = num(out.width);
  const h = num(out.height);
  if (!size || (!w && !h)) return svg;
  const width = w ?? ((h as number) * size.width) / size.height;
  const height = h ?? ((w as number) * size.height) / size.width;
  out.width = px2(width);
  out.height = px2(height);
  return sizedSvg(svg, { width, height });
}

type RawPaint = { type?: string };

/** A node's fills as the engine keeps them (bottom first). */
export function rawFills(ed: EditorController, id: string): RawPaint[] {
  const node = ed.engine.readNode(id as never, { fields: ["fillPaints"] }) as {
    fillPaints?: RawPaint[];
  } | null;
  return node?.fillPaints ?? [];
}

/** The gradient fills of `nodeId` when it is a slide frame that has some, else null. */
function frameGradients(
  ed: EditorController,
  nodeId: unknown,
): { id: string; paints: RawPaint[] } | null {
  if (typeof nodeId !== "string") return null;
  const frames = pageFrames(ed).map((f) => String(f.ref));
  const alias = /^frame:(\d+)$/.exec(nodeId);
  const id = alias ? frames[Number(alias[1]) - 1] : frames.find((f) => f === nodeId);
  if (!id) return null;
  const paints = rawFills(ed, id).filter((p) => String(p.type).startsWith("GRADIENT"));
  return paints.length ? { id, paints } : null;
}

/** The operation's arguments with every picture named by `assetId` read into `data`. */
export async function resolveImages(
  op: CanvasOperation,
  deps: OperationDeps,
): Promise<Record<string, unknown>> {
  const args = { ...op.args };
  if (op.tool === "place_image") {
    if ("path" in args) throw new Error("place_image: dosya yolu kullanılamaz; assetId ver.");
    if (typeof args.assetId === "string" && args.assetId) {
      const { assetId, ...rest } = args;
      const bytes = await deps.fetchAsset(assetId);
      if (svgText(bytes) !== null)
        throw new Error(
          "place_image: bu görsel bir SVG (logo); create_nodes {nodes: [{image: {assetId}, x, y, width}]} ile vektör katman olarak ekle.",
        );
      return { name: "Görsel", ...rest, data: base64(bytes) };
    }
    return args;
  }
  const list = op.tool === "create_nodes" ? "nodes" : op.tool === "update_nodes" ? "updates" : null;
  if (!list || !Array.isArray(args[list])) return args;
  const walk = async (specs: unknown[], at: string): Promise<unknown[]> =>
    Promise.all(
      specs.map(async (spec, i) => {
        if (!spec || typeof spec !== "object" || Array.isArray(spec)) return spec;
        const out = { ...(spec as Record<string, unknown>) };
        if (out.image !== undefined) {
          const image = await imageArg(out.image, deps, `${at}[${i}].image`);
          const marked = (image ?? {}) as {
            [SVG]?: string;
            [SIZE]?: Size | null;
            [FIT]?: keyof typeof FIT_ALIGNS;
          };
          const svg = marked[SVG];
          const fit = marked[FIT];
          if (fit && list !== "nodes")
            throw new Error(`${at}[${i}].image.fitLayer: yalnızca create_nodes ile verilir.`);
          if (fit) fitSpec(out, marked[SIZE] ?? null, fit);
          if (typeof svg === "string" && list === "nodes") {
            // Wecra's createNodeFromSvg: a frame the SVG's size holding its vectors — drawn at
            // the size asked for (a frame that only cuts a logo is never what is meant).
            delete out.image;
            delete out.type;
            out.svg = svgAtSpecSize(out, svg, marked[SIZE] ?? null);
            if (fit && out.clipsContent === undefined) out.clipsContent = false;
          } else if (typeof svg === "string") {
            throw new Error(`${at}[${i}].image: SVG bir dolgu olamaz; create_nodes ile ekle.`);
          } else if (image && typeof image === "object" && !Array.isArray(image)) {
            const { [SIZE]: _s, [FIT]: _f, ...plain } = image as Record<string | symbol, unknown>;
            out.image = plain;
          } else out.image = image;
        }
        if (Array.isArray(out.children))
          out.children = await walk(out.children, `${at}[${i}].children`);
        return out;
      }),
    );
  args[list] = await walk(args[list] as unknown[], list);
  return args;
}

/** Wecra's result as one line: its summary (or error text) and the layers it touched. */
function resultOf(
  tool: CanvasOperation["tool"],
  r: { content: { type: string; text?: string }[]; isError?: boolean; touched?: string[] },
): CanvasOperationResult {
  const text = r.content
    .filter((c) => c.type === "text")
    .map((c) => c.text ?? "")
    .join("\n");
  let summary = text;
  const touched = new Set(r.touched ?? []);
  try {
    const parsed = JSON.parse(text) as {
      summary?: unknown;
      created?: { id?: unknown }[];
      copies?: { id?: unknown }[];
      deleted?: unknown;
      nodeId?: unknown;
    };
    if (typeof parsed.summary === "string") summary = parsed.summary;
    else if (typeof parsed.deleted === "number")
      summary = `${tool}: ${parsed.deleted} katman silindi.`;
    for (const c of [...(parsed.created ?? []), ...(parsed.copies ?? [])])
      if (typeof c.id === "string") touched.add(c.id);
  } catch {
    // Wecra answered in prose (an error): kept as it is.
  }
  return {
    tool,
    ok: !r.isError,
    summary:
      summary.slice(0, MAX_SUMMARY) || (r.isError ? `${tool} başarısız.` : `${tool} uygulandı.`),
    touched: [...touched].slice(0, 200),
  };
}

/** Runs the operations in order (one failing does not stop the others). */
export async function applyOperations(
  ed: EditorController,
  operations: readonly CanvasOperation[],
  deps: OperationDeps,
): Promise<CanvasOperationResult[]> {
  const env = headlessToolEnv(ed);
  const results: CanvasOperationResult[] = [];
  try {
    for (const op of operations) {
      if (!ALLOWED.has(op.tool)) {
        results.push({
          tool: op.tool,
          ok: false,
          summary: `${op.tool} kullanılamaz.`,
          touched: [],
        });
        continue;
      }
      let args: Record<string, unknown>;
      try {
        args = await resolveImages(op, deps);
      } catch (e) {
        results.push({
          tool: op.tool,
          ok: false,
          summary: e instanceof Error ? e.message : String(e),
          touched: [],
        });
        continue;
      }
      // A picture placed on a slide frame itself is its bottom fill: the gradients over it stay
      // (a product post's fade is a fill of its frame, post-theme.ts).
      const over = op.tool === "place_image" ? frameGradients(ed, args.nodeId) : null;
      const result = resultOf(op.tool, await runTool(env, op.tool, args));
      if (over && result.ok) {
        const placed = rawFills(ed, over.id);
        env.write("Place image", () => {
          ed.engine.setProps([over.id], { fillPaints: [...placed, ...over.paints] as never });
        });
      }
      results.push(result);
    }
  } finally {
    env.dispose();
  }
  return results;
}
