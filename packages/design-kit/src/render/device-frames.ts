// The vendored device bezels on disk (Node only): which of the manifest's frames are there, and a
// resolver that serves them to the renderer under `/brand/device-frames/<file>` — like a brand
// file, so the HTML / SVG sanitiser's rules (root-relative `/brand/…` only) need no exception.
import { statSync } from "node:fs";
import { readFile } from "node:fs/promises";
import path from "node:path";
import {
  DEVICE_FRAME_URL_PREFIX,
  DEVICE_FRAMES,
  type DeviceFrame,
} from "../device-frames/frames.ts";
import type { AssetResolver } from "./resolver.ts";

export interface DeviceFrameLibrary {
  /** The folder looked at (null: none found). */
  dir: string | null;
  /** The manifest's frames whose file is there (right size). */
  available: DeviceFrame[];
  /** Files of the manifest that are missing or not the manifest's size. */
  missing: string[];
}

/** Which frames of the manifest are in `dir` (a file of the manifest's byte size counts). */
export function deviceFrameLibrary(
  dir: string | null,
  frames: readonly DeviceFrame[] = DEVICE_FRAMES,
): DeviceFrameLibrary {
  if (!dir) return { dir: null, available: [], missing: frames.map((f) => f.file) };
  const available: DeviceFrame[] = [];
  const missing: string[] = [];
  for (const f of frames) {
    let ok = false;
    try {
      ok = statSync(path.join(dir, f.file)).size === f.bytes;
    } catch {
      ok = false;
    }
    if (ok) available.push(f);
    else missing.push(f.file);
  }
  return { dir, available, missing };
}

/** Serves `/brand/device-frames/<file>` from the library (only the manifest's files). */
export function createDeviceFrameResolver(library: DeviceFrameLibrary): AssetResolver {
  const files = new Map(library.available.map((f) => [f.file, f]));
  const cache = new Map<string, Promise<Uint8Array | null>>();
  return {
    async resolve(urlPath) {
      if (!library.dir || !urlPath.startsWith(DEVICE_FRAME_URL_PREFIX)) return null;
      const name = urlPath.slice(DEVICE_FRAME_URL_PREFIX.length);
      const frame = files.get(name);
      if (!frame) return null;
      let p = cache.get(name);
      if (!p) {
        p = readFile(path.join(library.dir, frame.file)).then(
          (b) => new Uint8Array(b),
          () => null,
        );
        cache.set(name, p);
      }
      const body = await p;
      return body ? { body, contentType: "image/png" } : null;
    },
  };
}
