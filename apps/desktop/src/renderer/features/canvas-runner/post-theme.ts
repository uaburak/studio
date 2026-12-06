// The product post template's theme after its picture is placed (docs/URETIM-RESIM.md, "Bölge
// şablonu"): the content plan chose light (black text over a white fade) or dark (white text over a
// black fade) before the picture existed, and the picture was asked to match it. When a
// `canvas.apply` places a picture on a template post's `Picture` layer (the approval's
// `place_image`), the picture's band behind the text block is measured here; when it clearly asks
// for the other theme, the texts' colour and the `Fade` layer's top colour are turned in the same
// version (one more `update_nodes`, said in the job's results). Posts without the template's layers
// are never touched.
import {
  bandLuminance,
  type CanvasOperation,
  type CanvasOperationResult,
  DEFAULT_POST_LAYOUT,
  flipFadeStops,
  POST_LAYER,
  POST_TEXT_LAYER_NAMES,
  type PostTheme,
  postFadePaint,
  postThemeFlip,
  postThemeOfTextColor,
} from "@studio/contract";
import type { CanvasNode } from "@studio/design-kit/canvas";
import { runTool } from "@/editor/agents/mcpTools";
import type { EditorController } from "@/editor/controller";
import { pageFrames } from "@/editor/exporting";
import { canvasFacts } from "../post-editor/wecra/facts.ts";
import type { DecodeImage } from "../wecra-import/pixel-diff.ts";
import { headlessToolEnv } from "./operations.ts";

/** The picture is read this small (a band's mean brightness needs no detail). */
const SAMPLE_W = 60;
const SAMPLE_H = 80;

export interface PostThemeDeps {
  fetchAsset(assetId: string): Promise<Uint8Array>;
  /** Absent (tests, an older page): nothing is measured. */
  decodeImage?: DecodeImage | undefined;
}

const nameIs = (n: CanvasNode, name: string) =>
  n.name.trim().toLocaleLowerCase("tr") === name.toLocaleLowerCase("tr");
const TEXT_NAMES = new Set(POST_TEXT_LAYER_NAMES.map((n) => n.toLocaleLowerCase("tr")));

const alphaHex = (a: number) =>
  Math.round(Math.min(1, Math.max(0, a)) * 255)
    .toString(16)
    .padStart(2, "0")
    .toUpperCase();

/** The update that turns a template post to `theme` (texts and the fade's top colour). */
export function themeUpdates(
  texts: readonly CanvasNode[],
  fade: CanvasNode | undefined,
  theme: PostTheme,
): Record<string, unknown>[] {
  const color = DEFAULT_POST_LAYOUT.textColor[theme];
  const updates: Record<string, unknown>[] = texts.map((t) => ({ nodeId: t.id, fills: color }));
  const gradient = fade?.fills.find((f) => f.type === "gradient");
  if (fade && gradient?.type === "gradient" && gradient.stops.length >= 2) {
    const stops = flipFadeStops(
      gradient.stops.map((s) => ({
        color: `${s.color}${alphaHex(s.opacity)}`,
        position: s.position,
      })),
      theme,
    );
    updates.push({ nodeId: fade.id, fills: [postFadePaint(stops)] });
  }
  return updates;
}

/**
 * After the operations of a `canvas.apply`: a picture placed on a template post's `Picture` turns
 * the post's theme when its text band asks for it. Null: nothing to do (no template post, nothing
 * placed, the theme fits, nothing measurable).
 */
export async function matchPostTheme(
  ed: EditorController,
  operations: readonly CanvasOperation[],
  results: readonly CanvasOperationResult[],
  deps: PostThemeDeps,
): Promise<CanvasOperationResult | null> {
  if (!deps.decodeImage) return null;
  const placed = operations.flatMap((op, i) =>
    op.tool === "place_image" &&
    results[i]?.ok &&
    typeof op.args.nodeId === "string" &&
    typeof op.args.assetId === "string"
      ? [{ nodeId: op.args.nodeId, assetId: op.args.assetId }]
      : [],
  );
  if (!placed.length) return null;
  for (const frame of pageFrames(ed)) {
    let nodes: CanvasNode[];
    try {
      nodes = canvasFacts(ed, frame.ref).nodes;
    } catch {
      continue;
    }
    for (const p of placed) {
      const picture = nodes.find((n) => n.id === p.nodeId && nameIs(n, POST_LAYER.picture));
      if (!picture || picture.bounds.w <= 0 || picture.bounds.h <= 0) continue;
      const texts = nodes.filter(
        (n) => n.text && n.visible && TEXT_NAMES.has(n.name.trim().toLocaleLowerCase("tr")),
      );
      if (!texts.length) return null;
      const planned = postThemeOfTextColor(texts[0]?.text?.color);
      if (!planned) return null;
      const top = Math.min(...texts.map((t) => t.bounds.y));
      const bottom = Math.max(...texts.map((t) => t.bounds.y + t.bounds.h));
      const left = Math.min(...texts.map((t) => t.bounds.x));
      const right = Math.max(...texts.map((t) => t.bounds.x + t.bounds.w));
      const b = picture.bounds;
      const data = await deps.decodeImage(await deps.fetchAsset(p.assetId), SAMPLE_W, SAMPLE_H);
      const luminance = bandLuminance(data, SAMPLE_W, SAMPLE_H, {
        top: (top - b.y) / b.h,
        bottom: (bottom - b.y) / b.h,
        left: (left - b.x) / b.w,
        right: (right - b.x) / b.w,
      });
      const theme = postThemeFlip(planned, luminance);
      if (!theme) return null;
      const fade = nodes.find((n) => nameIs(n, POST_LAYER.fade));
      const updates = themeUpdates(texts, fade, theme);
      const env = headlessToolEnv(ed);
      try {
        const r = await runTool(env, "update_nodes", { updates });
        return {
          tool: "update_nodes",
          ok: !r.isError,
          summary: r.isError
            ? "Tema çevrilemedi: Wecra güncellemeyi uygulamadı."
            : `Görselin üst bandı ${theme === "dark" ? "koyu" : "açık"} (parlaklık ${Math.round(luminance * 100)} / 100): metinler ${theme === "dark" ? "beyaza" : "siyaha"}, Fade'in üst rengi ${theme === "dark" ? "siyaha" : "beyaza"} çevrildi.`,
          touched: updates.map((u) => String(u.nodeId)).slice(0, 200),
        };
      } finally {
        env.dispose();
      }
    }
  }
  return null;
}
