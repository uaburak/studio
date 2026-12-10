// Product posts built before the picture and the fade were fills of the slide frame carry them as
// two full-bleed layers at the bottom of the frame: `Picture` (the picture, or the tint that waits
// for it) and `Fade` (the gradient) over it. When such a post is opened (the editor, a canvas job)
// they are folded into the frame: its fills become the picture's, then the fade's, and the two
// layers go. The post looks the same (a full-bleed layer's fill and the frame's own fill draw
// alike); the next save stores it that way. Anything else is left alone: a `Picture` that is not
// the bottom layer, not the frame's size, turned, faded, masked, stroked or with effects.
import { POST_LAYER } from "@studio/contract";
import { runTool } from "@/editor/agents/mcpTools";
import type { EditorController } from "@/editor/controller";
import { pageFrames } from "@/editor/exporting";
import { headlessToolEnv } from "./operations.ts";

type Raw = {
  guid?: string;
  name?: string;
  type?: string;
  visible?: boolean;
  opacity?: number;
  mask?: boolean;
  size?: { x: number; y: number };
  transform?: { m00: number; m01: number; m02: number; m10: number; m11: number; m12: number };
  fillPaints?: { type?: string; visible?: boolean }[];
  strokePaints?: unknown[];
  effects?: unknown[];
  childIds?: string[];
};

const is = (n: Raw, name: string) =>
  (n.name ?? "").trim().toLocaleLowerCase("tr") === name.toLocaleLowerCase("tr");
const near = (a: number, b: number) => Math.abs(a - b) <= 0.5;

/** A plain rectangle exactly over its frame: what its fill draws, the frame's own fill would. */
function covers(n: Raw, frame: Raw): boolean {
  const t = n.transform;
  const s = n.size;
  const f = frame.size;
  if (!s || !f) return false;
  if (n.type !== "RECTANGLE" && n.type !== "ROUNDED_RECTANGLE") return false;
  if (n.visible === false || n.mask || (n.opacity ?? 1) < 0.999) return false;
  if (n.strokePaints?.length || n.effects?.length || n.childIds?.length) return false;
  if (t && !(near(t.m00, 1) && near(t.m11, 1) && Math.abs(t.m01) < 1e-3 && Math.abs(t.m10) < 1e-3))
    return false;
  return near(t?.m02 ?? 0, 0) && near(t?.m12 ?? 0, 0) && near(s.x, f.x) && near(s.y, f.y);
}

/**
 * Folds every slide's old `Picture` / `Fade` layers into its frame's fills. Returns the folded
 * layers' ids → their frame's id (an operation written for the old `Picture` goes to the frame).
 */
export async function foldPostLayers(ed: EditorController): Promise<Map<string, string>> {
  const moved = new Map<string, string>();
  if (ed.engine.destroyed) return moved;
  const plans: { frame: string; fills: unknown[]; gone: string[] }[] = [];
  for (const f of pageFrames(ed)) {
    const frame = ed.engine.readNode(f.ref, { childIds: true }) as Raw | null;
    const ids = frame?.childIds ?? [];
    if (!frame || ids.length < 1) continue;
    const read = (id: string | undefined) =>
      id ? (ed.engine.readNode(id as never, { childIds: true }) as Raw | null) : null;
    const picture = read(ids[0]);
    if (!picture || !is(picture, POST_LAYER.picture) || !covers(picture, frame)) continue;
    const above = read(ids[1]);
    const fade = above && is(above, POST_LAYER.fade) && covers(above, frame) ? above : null;
    // The frame's own fill was hidden under the picture: the picture's takes its place.
    plans.push({
      frame: String(f.ref),
      fills: [...(picture.fillPaints ?? []), ...(fade?.fillPaints ?? [])],
      gone: [ids[0] as string, ...(fade ? [ids[1] as string] : [])],
    });
  }
  if (!plans.length) return moved;
  const env = headlessToolEnv(ed);
  try {
    for (const p of plans) {
      let status = 0;
      env.write("Fold post layers", () => {
        status = ed.engine.setProps([p.frame as never], { fillPaints: p.fills as never });
      });
      if (status !== 0) continue;
      const removed = await runTool(env, "delete_nodes", { nodeIds: p.gone });
      if (removed.isError) continue;
      for (const id of p.gone) moved.set(id, p.frame);
    }
  } finally {
    env.dispose();
  }
  return moved;
}
