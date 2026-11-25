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

export const DEVICE_FRAME_TOOL = "place_device_frame";

export interface DeviceFrameCallDeps {
  api: StudioApi;
  brandId: string;
  signal?: AbortSignal;
  /** Test seam: the bezels on this Mac (default: the vendored folder). */
  library?: DeviceFrameLibrary;
}

const str = (v: unknown): string | undefined =>
  typeof v === "string" && v.trim() ? v.trim() : undefined;

/** The call's arguments with the frame, the screenshot and the bezel resolved, or why not. */
export async function prepareDeviceFrameCall(
  args: Record<string, unknown>,
  deps: DeviceFrameCallDeps,
): Promise<{ args: Record<string, unknown> } | { refusal: string }> {
  const library = deps.library ?? deviceFrames();
  if (!library.available.length) return { refusal: DEVICE_FRAMES_MISSING };
  let screenshotAssetId = str(args.screenshotAssetId);
  let orientation = str(args.orientation);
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
  const frame = findDeviceFrame(
    { model: str(args.device), colour: str(args.colour), orientation },
    library.available,
  );
  if (!frame)
    return {
      refusal: `${DEVICE_FRAME_TOOL}: no such device / colour on this Mac. Available: ${deviceFrameCatalogue(library.available).join("; ")}.`,
    };
  const bezelAssetId = await deviceFrameAsset(deps.api, deps.brandId, frame, library, deps.signal);
  return { args: { ...args, frameId: frame.id, screenshotAssetId, bezelAssetId } };
}
