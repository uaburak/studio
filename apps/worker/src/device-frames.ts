/**
 * Device frames on the worker's side (plan Faz C): where Apple's vendored bezels are on this Mac,
 * which of the brand's pictures are app screenshots (C3), and the bezel as one of the brand's
 * media for the Wecra canvas (its pictures are always the brand's media, by asset id).
 *
 * Where the bezel folder is found, in order (like `studio-vision`, vision/helper.ts):
 * 1. `STUDIO_DEVICE_FRAMES_DIR` (an explicit folder);
 * 2. next to the bundled worker: `<host>/worker/main.js` → `<host>/device-frames`
 *    (Studio.app/Contents/Resources/host, staged by apps/desktop/scripts/build-host.mjs);
 * 3. the repo: `apps/desktop/resources/device-frames` (dev; `node scripts/vendor-device-frames.mjs`).
 * A folder counts when at least one of the manifest's frames is in it. None → every device frame
 * tool says `DEVICE_FRAMES_MISSING` ("Cihaz çerçeveleri yüklü değil") and no frame is used.
 */
import { existsSync, readFileSync } from "node:fs";
import { copyFile, link, mkdir } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { Asset } from "@studio/contract";
import {
  DEVICE_FRAMES,
  DEVICE_FRAMES_MISSING,
  type DeviceFrame,
  type DeviceOrientation,
} from "@studio/design-kit/device-frames";
import { type DeviceFrameLibrary, deviceFrameLibrary } from "@studio/design-kit/render";
import type { StudioApi } from "./api.ts";

export { DEVICE_FRAMES_MISSING };

/** The bezel folder (see the top), or null. */
export function findDeviceFramesDir(
  env: Record<string, string | undefined> = process.env,
  moduleDir: string = path.dirname(fileURLToPath(import.meta.url)),
): string | null {
  const explicit = env.STUDIO_DEVICE_FRAMES_DIR?.trim();
  if (explicit) return existsSync(explicit) ? explicit : null;
  const candidates = [path.resolve(moduleDir, "..", "device-frames")];
  let dir = moduleDir;
  for (let i = 0; i < 8; i++) {
    candidates.push(path.join(dir, "apps", "desktop", "resources", "device-frames"));
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return (
    candidates.find(
      (c) => existsSync(c) && DEVICE_FRAMES.some((f) => existsSync(path.join(c, f.file))),
    ) ?? null
  );
}

let cached: { at: number; library: DeviceFrameLibrary } | null = null;

/** The frames on this Mac (looked at again after a minute: the owner may vendor them meanwhile). */
export function deviceFrames(
  env: Record<string, string | undefined> = process.env,
): DeviceFrameLibrary {
  if (cached && Date.now() - cached.at < 60_000) return cached.library;
  const library = deviceFrameLibrary(findDeviceFramesDir(env));
  cached = { at: Date.now(), library };
  return library;
}

/** Forget the cached library (tests). */
export function resetDeviceFrames(): void {
  cached = null;
}

/** The bezel's bytes, or null when its file is not there. */
export function readDeviceFrame(
  library: DeviceFrameLibrary,
  frame: DeviceFrame,
): Uint8Array | null {
  if (!library.dir || !library.available.some((f) => f.id === frame.id)) return null;
  try {
    return new Uint8Array(readFileSync(path.join(library.dir, frame.file)));
  } catch {
    return null;
  }
}

// --- C3: the brand's app screenshots ---------------------------------------------------------

export interface ScreenshotCandidate {
  assetId: string;
  width: number | null;
  height: number | null;
  orientation: DeviceOrientation;
  /** Higher is better. */
  score: number;
  /** Turkish, short: why it counts as a screenshot. */
  reason: string;
}

/** The file name Studio gives a bezel stored in the brand's media. */
export const DEVICE_FRAME_ASSET_PREFIX = "cihaz-cercevesi-";

const SHOT_NAME = /(screen ?shot|ekran (resmi|görüntüsü|goruntusu)|simulator|IMG_\d+\.png$)/i;

/**
 * Which pictures are app screenshots, best first: Vision tagged them `screenshot` (N12 media
 * analysis) or the file is named like one; a phone- or tablet-screen shape counts for more. A
 * cut-out (a phone mockup with a transparent background, like Gituar's composed phones), a
 * generated file, a bezel Studio stored and a trashed file never count.
 */
export function rankScreenshots(assets: readonly Asset[]): ScreenshotCandidate[] {
  const out: ScreenshotCandidate[] = [];
  for (const a of assets) {
    if (a.deletedAt || a.kind !== "image" || !/^image\/(png|jpeg|webp)/.test(a.mimeType)) continue;
    if (a.source === "generated") continue;
    if (a.originalFilename?.startsWith(DEVICE_FRAME_ASSET_PREFIX)) continue;
    const analysis = a.analysis ?? null;
    if (analysis?.isCutout) continue;
    const tag = analysis?.tags.find((t) => t.id === "screenshot");
    const named = SHOT_NAME.test(a.originalFilename ?? "");
    if (!tag && !named) continue;
    const w = a.width ?? null;
    const h = a.height ?? null;
    const ratio = analysis?.aspectRatio ?? (w && h ? w / h : null);
    let score = (tag?.confidence ?? 0) * 2 + (named ? 0.5 : 0);
    if (ratio !== null) {
      const short = Math.min(ratio, 1 / ratio);
      // Phones: ≈ 0.46; tablets: ≈ 0.69–0.75.
      if (short >= 0.42 && short <= 0.5) score += 1;
      else if (short >= 0.66 && short <= 0.78) score += 0.6;
      else if (short > 0.9) score -= 0.5;
    }
    if ((analysis?.text ?? "").trim().length > 20) score += 0.3;
    out.push({
      assetId: a.id,
      width: w,
      height: h,
      orientation: ratio !== null && ratio > 1 ? "landscape" : "portrait",
      score: Math.round(score * 100) / 100,
      reason: tag
        ? `Vision: ekran görüntüsü (%${Math.round(tag.confidence * 100)})`
        : "dosya adı ekran görüntüsü",
    });
  }
  return out.sort((a, b) => b.score - a.score);
}

/** The brand's app screenshots, best first (C3); empty when it has none. */
export async function pickScreenshots(
  api: StudioApi,
  brandId: string,
  options: { signal?: AbortSignal; limit?: number } = {},
): Promise<ScreenshotCandidate[]> {
  const init = options.signal ? { signal: options.signal } : undefined;
  const seen = new Map<string, Asset>();
  // Vision's identifier and the Turkish label (and file names) are both searched by `q`.
  for (const q of ["screenshot", "ekran"]) {
    try {
      const page = await api.client.assets.list({ brandId, kind: "image", q, limit: 100 }, init);
      for (const a of page.items) seen.set(a.id, a);
    } catch (error) {
      options.signal?.throwIfAborted();
      if ((error as { status?: number }).status !== 404) throw error;
    }
  }
  return rankScreenshots([...seen.values()]).slice(0, options.limit ?? 10);
}

// --- the bezel in the brand's media (the Wecra canvas) ----------------------------------------

const stored = new Map<string, Promise<string>>();

/**
 * The bezel as one of the brand's media (the canvas places pictures by asset id): the copy Studio
 * stored before (same file name and SHA-256), else uploaded now (`generated`, so it is neither
 * analysed nor offered as a picture).
 */
export function deviceFrameAsset(
  api: StudioApi,
  brandId: string,
  frame: DeviceFrame,
  library: DeviceFrameLibrary,
  signal?: AbortSignal,
): Promise<string> {
  const key = `${brandId}:${frame.id}:${frame.sha256}`;
  let p = stored.get(key);
  if (!p) {
    p = (async () => {
      const init = signal ? { signal } : undefined;
      const filename = `${DEVICE_FRAME_ASSET_PREFIX}${frame.file}`;
      const page = await api.client.assets.list(
        { brandId, q: filename.replace(/\.png$/, ""), limit: 20 },
        init,
      );
      const found = page.items.find(
        (a) => a.sha256 === frame.sha256 && !a.deletedAt && a.originalFilename === filename,
      );
      if (found) return found.id;
      const bytes = readDeviceFrame(library, frame);
      if (!bytes) throw new Error(DEVICE_FRAMES_MISSING);
      const asset = await api.client.assets.upload(
        {
          brandId,
          kind: "image",
          source: "generated",
          width: frame.width,
          height: frame.height,
          file: new Blob([bytes.slice()], { type: "image/png" }),
          filename,
        },
        init,
      );
      return asset.id;
    })();
    stored.set(key, p);
    p.catch(() => stored.delete(key));
  }
  return p;
}

// --- the code engine ---------------------------------------------------------------------------

/**
 * The bezels on this Mac in a run's input folder (the code engine's sandbox reads only that
 * folder): hard-linked (copied across volumes), with their geometry for `studio_brand.device`.
 * Empty when they are not installed (the helper then draws the screenshot alone and says so).
 */
export async function linkDeviceFrames(
  dir: string,
  library: DeviceFrameLibrary = deviceFrames(),
): Promise<Record<string, unknown>[]> {
  if (!library.dir || !library.available.length) return [];
  await mkdir(dir, { recursive: true });
  const out: Record<string, unknown>[] = [];
  for (const f of library.available) {
    const src = path.join(library.dir, f.file);
    const dest = path.join(dir, f.file);
    try {
      await link(src, dest);
    } catch {
      try {
        await copyFile(src, dest);
      } catch {
        continue;
      }
    }
    out.push({
      id: f.id,
      model: f.model,
      colour: f.colour,
      orientation: f.orientation,
      width: f.width,
      height: f.height,
      screen: f.screen,
      screenRadius: f.screenRadius,
      body: f.body,
      bodyRadius: f.bodyRadius,
      path: dest,
    });
  }
  return out;
}
