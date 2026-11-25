// Studio's device frame tool on the canvas (`place_device_frame`, plan Faz C2): an app screenshot
// in one of Apple's official bezels, made of real Wecra layers the owner can edit:
//
//   Cihaz · iPhone 18 Pro · Black      FRAME (no fill, no clip) — the bezel's box
//     Gölge                            RECTANGLE under the body with a soft DROP_SHADOW (optional)
//     Ekran                            RECTANGLE in the screen opening, its rounded corners, the
//                                      screenshot as its fill (FILL: cover-fitted, clipped)
//     Çerçeve · iPhone 18 Pro · Black  RECTANGLE the bezel's size, the bezel as its fill (scaled
//                                      only: Apple's bezels are used unaltered)
//
// The worker names the bezel and the screenshot (`bezelAssetId`, `screenshotAssetId`: the brand's
// media, read like every picture of a session); without them the tool says why no frame was made
// (the bezels are not on this Mac / the brand has no screenshot). The geometry is the committed
// manifest's (design-kit `device-frames`), the same the HTML / SVG / code engines use.
import type { ToolResult } from "@shared/agents/tools";
import type { CanvasSessionTool } from "@studio/contract";
import {
  DEVICE_FRAMES,
  DEVICE_FRAMES_MISSING,
  DEVICE_SCREENSHOT_MISSING,
  deviceFrameCatalogue,
  deviceFrameLayerName,
  findDeviceFrame,
  layoutDeviceFrame,
} from "@studio/design-kit/device-frames";
import { runTool, type ToolEnv } from "@/editor/agents/mcpTools";
import { type OperationDeps, resolveImages } from "./operations.ts";

export const DEVICE_FRAME_TOOL = "place_device_frame";

/** The tool as the design agent sees it (the worker adds the asset ids it resolves). */
export const DEVICE_FRAME_SESSION_TOOL: CanvasSessionTool = {
  name: DEVICE_FRAME_TOOL,
  title: "Place device frame",
  description: `Studio: puts an app screenshot into Apple's official device bezel as real layers — a frame named "Cihaz · <model> · <colour>" holding the screenshot ("Ekran": cover-fitted into the screen opening, clipped to its rounded corners) and the bezel on top ("Çerçeve · …", only ever scaled: never recolour, crop, cover or redraw it). Give parentId (a slide frame or a layer in it), x / y and width (or height; the other follows the bezel). device: the model (default iPhone 18 Pro), colour, orientation (portrait / landscape; default: the screenshot's). screenshotAssetId: one of the brand's app screenshots from the brief; leave it out and Studio picks the brand's best screenshot. shadow: a soft drop shadow under the device. Returns the layers' ids. Models and colours: ${deviceFrameCatalogue(DEVICE_FRAMES).join("; ")}. Move or resize the whole device with update_nodes on the "Cihaz" frame (keep its aspect).`,
  inputSchema: {
    type: "object",
    properties: {
      parentId: { type: "string" },
      x: { type: "number" },
      y: { type: "number" },
      width: { type: "number", description: "The device's width in px (the bezel's)." },
      height: { type: "number", description: "Or its height; both: fitted inside, centred." },
      device: { type: "string", description: 'e.g. "iPhone 18 Pro", "iPhone 18 Pro Max".' },
      colour: { type: "string", description: 'e.g. "Black", "Silver".' },
      orientation: { enum: ["portrait", "landscape"] },
      screenshotAssetId: { type: "string" },
      shadow: { type: "boolean" },
    },
    required: ["parentId", "x", "y"],
  },
};

const refusal = (text: string): ToolResult => ({
  content: [{ type: "text", text }],
  isError: true,
});

const num = (v: unknown): number | undefined =>
  typeof v === "number" && Number.isFinite(v) ? v : undefined;
const str = (v: unknown): string | undefined =>
  typeof v === "string" && v.trim() ? v.trim() : undefined;

/** The create_nodes call that builds the device (exported for the tests). */
export function deviceFrameNodes(args: Record<string, unknown>): {
  args: Record<string, unknown>;
  name: string;
} | null {
  const frame = findDeviceFrame({
    id: str(args.frameId),
    model: str(args.device),
    colour: str(args.colour),
    orientation: str(args.orientation),
  });
  if (!frame) return null;
  const l = layoutDeviceFrame(frame, {
    x: num(args.x) ?? 0,
    y: num(args.y) ?? 0,
    width: num(args.width),
    height: num(args.height),
  });
  const name = deviceFrameLayerName(frame);
  const rel = (r: { x: number; y: number; width: number; height: number }, inset = 0) => ({
    x: r.x - l.bezel.x + inset,
    y: r.y - l.bezel.y + inset,
    width: Math.max(1, r.width - 2 * inset),
    height: Math.max(1, r.height - 2 * inset),
  });
  const children: Record<string, unknown>[] = [];
  if (args.shadow === true) {
    // Hidden under the bezel (well inside the body's edge, whose corners are not circular): only
    // its shadow shows.
    children.push({
      type: "RECTANGLE",
      name: "Gölge",
      ...rel(l.body, Math.max(2 * l.scale, l.body.width * 0.04)),
      cornerRadius: l.bodyRadius,
      fills: "#000000",
      effects: [
        {
          type: "DROP_SHADOW",
          color: "#00000059",
          offset: { x: 0, y: Math.round(l.bezel.height * 0.03) },
          radius: Math.round(l.bezel.height * 0.05),
        },
      ],
    });
  }
  children.push(
    {
      type: "RECTANGLE",
      name: "Ekran",
      ...rel(l.screen),
      cornerRadius: l.screenRadius,
      image: { assetId: args.screenshotAssetId, scaleMode: "FILL" },
    },
    {
      type: "RECTANGLE",
      name: `Çerçeve · ${frame.model} · ${frame.colour}`,
      x: 0,
      y: 0,
      width: l.bezel.width,
      height: l.bezel.height,
      image: { assetId: args.bezelAssetId, scaleMode: "FIT" },
    },
  );
  return {
    name,
    args: {
      parentId: args.parentId,
      nodes: [
        {
          type: "FRAME",
          name,
          x: l.bezel.x,
          y: l.bezel.y,
          width: l.bezel.width,
          height: l.bezel.height,
          fills: [],
          clipsContent: false,
          children,
        },
      ],
    },
  };
}

/** `place_device_frame` on a session's document (see the top). */
export async function placeDeviceFrame(
  env: ToolEnv,
  args: Record<string, unknown>,
  deps: OperationDeps,
): Promise<ToolResult> {
  if (!str(args.bezelAssetId)) return refusal(str(args.unavailable) ?? DEVICE_FRAMES_MISSING);
  if (!str(args.screenshotAssetId)) return refusal(DEVICE_SCREENSHOT_MISSING);
  const built = deviceFrameNodes(args);
  if (!built)
    return refusal(
      `${DEVICE_FRAME_TOOL}: no such device / colour. Available: ${deviceFrameCatalogue(DEVICE_FRAMES).join("; ")}.`,
    );
  let resolved: Record<string, unknown>;
  try {
    resolved = await resolveImages({ tool: "create_nodes", args: built.args }, deps);
  } catch (e) {
    return refusal(`${DEVICE_FRAME_TOOL}: ${e instanceof Error ? e.message : String(e)}`);
  }
  const r = await runTool(env, "create_nodes", resolved);
  if (r.isError) return r;
  return {
    ...r,
    content: [
      {
        type: "text",
        text: `${built.name} yerleştirildi (ekran görüntüsü çerçevenin ekranında, çerçeve üstte).`,
      },
      ...r.content,
    ],
  };
}
