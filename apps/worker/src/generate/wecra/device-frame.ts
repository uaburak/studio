/**
 * The worker's half of the canvas tool `place_device_frame` (plan Faz C2; the canvas runner's
 * half is apps/desktop/.../canvas-runner/device-frame.ts): before the call goes to the canvas,
 * the frame is chosen from the bezels on this Mac, the screenshot from the brand's app
 * screenshots when the agent named none (C3), and the bezel is made one of the brand's media
 * (the canvas places pictures by asset id). Without bezels or a screenshot the call never reaches
 * the canvas: the agent is told why and no frame is used.
 */
import {
  DEVICE_FRAMES_MISSING,
  DEVICE_SCREENSHOT_MISSING,
  deviceFrameCatalogue,
  findDeviceFrame,
} from "@studio/design-kit/device-frames";
import type { DeviceFrameLibrary } from "@studio/design-kit/render";
import type { StudioApi } from "../../api.ts";
import { deviceFrameAsset, deviceFrames, pickScreenshots } from "../../device-frames.ts";
import type { DeviceFrameRule } from "../device-request.ts";

export const DEVICE_FRAME_TOOL = "place_device_frame";

export interface DeviceFrameCallDeps {
  api: StudioApi;
  brandId: string;
  signal?: AbortSignal;
  /** Test seam: the bezels on this Mac (default: the vendored folder). */
  library?: DeviceFrameLibrary;
  /**
   * The frame the owner (or the series) asked for (device-request.ts): its model, colour and
   * orientation win over the agent's; its screens are the ones framed (the owner's exact screens
   * in order: an agent's other picture is replaced by the next one not framed yet). Forbidden: the
   * call is refused.
   */
  rule?: DeviceFrameRule | null;
  /** The screens framed so far in this design (the next exact screen is the first not in it). */
  used?: Set<string>;
}

const str = (v: unknown): string | undefined =>
  typeof v === "string" && v.trim() ? v.trim() : undefined;

/** The call's arguments with the frame, the screenshot and the bezel resolved, or why not. */
export async function prepareDeviceFrameCall(
  args: Record<string, unknown>,
  deps: DeviceFrameCallDeps,
): Promise<{ args: Record<string, unknown> } | { refusal: string }> {
  const rule = deps.rule ?? null;
  if (rule?.mode === "forbidden")
    return {
      refusal: `${DEVICE_FRAME_TOOL}: the owner asked for NO device frame in this post: do not place one (and remove any that is there).`,
    };
  const library = deps.library ?? deviceFrames();
  if (!library.available.length) return { refusal: DEVICE_FRAMES_MISSING };
  let screenshotAssetId = str(args.screenshotAssetId);
  let orientation = str(args.orientation);
  let device = str(args.device);
  let colour = str(args.colour);
  if (rule?.mode === "required") {
    // The owner's words win over the agent's.
    if (rule.model) device = rule.model;
    if (rule.colour) colour = rule.colour;
    if (rule.orientation) orientation = rule.orientation;
    const screens = rule.screens;
    const known = screens.some((s) => s.assetId === screenshotAssetId);
    if (screens.length && (!screenshotAssetId || (rule.exactScreens && !known))) {
      const next = screens.find((s) => !deps.used?.has(s.assetId)) ?? screens[0];
      if (next) {
        screenshotAssetId = next.assetId;
        if (!rule.orientation) orientation = next.orientation;
      }
    }
  }
  if (!screenshotAssetId) {
    const shots = await pickScreenshots(deps.api, deps.brandId, {
      ...(deps.signal ? { signal: deps.signal } : {}),
      limit: 5,
    });
    const best = shots[0];
    if (!best) return { refusal: DEVICE_SCREENSHOT_MISSING };
    screenshotAssetId = best.assetId;
    orientation ??= best.orientation;
  }
  const frame = findDeviceFrame({ model: device, colour, orientation }, library.available);
  if (!frame)
    return {
      refusal: `${DEVICE_FRAME_TOOL}: no such device / colour on this Mac. Available: ${deviceFrameCatalogue(library.available).join("; ")}.`,
    };
  const bezelAssetId = await deviceFrameAsset(deps.api, deps.brandId, frame, library, deps.signal);
  deps.used?.add(screenshotAssetId);
  return {
    args: {
      ...args,
      // What the owner's rule changed (the canvas builds the frame by `frameId`).
      ...(rule?.mode === "required" && device !== str(args.device) ? { device } : {}),
      ...(rule?.mode === "required" && colour !== str(args.colour) ? { colour } : {}),
      frameId: frame.id,
      screenshotAssetId,
      bezelAssetId,
    },
  };
}
