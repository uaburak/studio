// Recognising a device frame in a post (plan C5 / S1: "cihaz çerçevesi var mı, hangi model").
//
// - Wecra slides (their canvas facts, read from the Wecra document when the slide is saved):
//   1. a layer named by Studio's device frame tool ("Cihaz · iPhone 18 Pro · Black");
//   2. an image layer showing one of Apple's bezels (its image key is the bezel's SHA-1),
//      whatever it is called now;
//   3. a phone mockup made by hand. Gituar's Wecra posts carry their phone as ONE image layer
//      called "iPhone": a ROUNDED_RECTANGLE filled ("fit") with a transparent PNG of a phone with
//      the app's screen in it, tall (≈ 0.55 wide per high) and bleeding off the slide's bottom.
//      A tall image layer named like a device, or a tall cut-out picture of a screen / electronics
//      (when the caller can say what Vision read in the picture), is reported with less certainty;
//   4. a clipped frame with a picture in it shaped like a phone screen (a hand-made mask).
// - HTML / SVG slides: the markup the device frame helper writes (`data-device`, a bezel under
//   `/brand/device-frames/`); a canvas slide's HTML is read through its facts.
// A raster (an Instagram picture, a rendered PNG) is not read here: that needs a vision model.

import type { CanvasFacts, CanvasNode } from "../canvas/facts.ts";
import { readCanvas } from "../canvas/html.ts";
import {
  DEVICE_FRAME_URL_PREFIX,
  DEVICE_FRAMES,
  type DeviceFamily,
  type DeviceFrame,
  parseDeviceFrameLayerName,
} from "./frames.ts";

export type DeviceDetectionSource =
  | "named-layer"
  | "bezel-image"
  | "mockup-image"
  | "clipped-screen"
  | "markup";

export interface DeviceDetection {
  source: DeviceDetectionSource;
  family: DeviceFamily | null;
  model: string | null;
  colour: string | null;
  /** A known bezel (manifest id), when it is one of Apple's. */
  frameId: string | null;
  /** The layer (Wecra id or `data-layer`) and its name. */
  layerId: string | null;
  layerName: string | null;
  /** Slide px, when known. */
  bounds: { x: number; y: number; w: number; h: number } | null;
  /** 0–1: 1 for Studio's own frames, less for a hand-made mockup. */
  confidence: number;
  /** Turkish, short. */
  reason: string;
}

/** What Vision read in a picture (the asset's analysis), by Wecra's image key. */
export interface DetectImageInfo {
  /** Transparent background (a cut-out). */
  isCutout?: boolean | undefined;
  /** Vision tag identifiers (English): screenshot, consumer_electronics, mobile_phone … */
  tags?: readonly string[] | undefined;
  aspectRatio?: number | null | undefined;
}

export interface DetectOptions {
  /** What is known about a picture by its Wecra image key (bundle meta → asset → analysis). */
  imageInfo?: ((imageKey: string) => DetectImageInfo | null | undefined) | undefined;
  frames?: readonly DeviceFrame[] | undefined;
}

const DEVICE_WORDS = /\b(i ?phone|ipad|telefon|phone|cihaz|mockup|mock-up|device|ekran|screen)\b/i;
const DEVICE_TAGS = new Set([
  "screenshot",
  "consumer_electronics",
  "mobile_phone",
  "cell_phone",
  "smartphone",
  "telephone",
  "computer",
  "tablet",
]);

function familyOf(text: string): DeviceFamily | null {
  if (/ipad|tablet/i.test(text)) return "ipad";
  if (/i ?phone|telefon|phone/i.test(text)) return "iphone";
  return null;
}

const imageKeys = (n: CanvasNode) =>
  n.fills.flatMap((f) => (f.type === "image" && f.image ? [f.image] : []));
const hasImage = (n: CanvasNode) => n.fills.some((f) => f.type === "image");

/** Phone- or tablet-shaped (portrait or landscape): 0.40–0.78 short side per long side. */
function deviceShaped(b: { w: number; h: number }): boolean {
  const short = Math.min(b.w, b.h);
  const long = Math.max(b.w, b.h);
  if (long <= 0) return false;
  const r = short / long;
  return r >= 0.4 && r <= 0.78;
}

/** Device frames in a Wecra slide's canvas facts (see the top). */
export function detectDeviceFramesInFacts(
  facts: CanvasFacts,
  options: DetectOptions = {},
): DeviceDetection[] {
  const frames = options.frames ?? DEVICE_FRAMES;
  const bySha1 = new Map(frames.map((f) => [f.sha1, f]));
  const children = new Map<string | null, CanvasNode[]>();
  for (const n of facts.nodes) children.set(n.parent, [...(children.get(n.parent) ?? []), n]);
  const within = new Set<string>();
  const markInside = (id: string) => {
    for (const c of children.get(id) ?? []) {
      within.add(c.id);
      markInside(c.id);
    }
  };
  const out: DeviceDetection[] = [];
  const slideArea = Math.max(1, facts.frame.width * facts.frame.height);
  const base = (n: CanvasNode) => ({
    layerId: n.id,
    layerName: n.name,
    bounds: n.bounds,
  });
  // 1. Studio's own frames, by name.
  for (const n of facts.nodes) {
    const named = parseDeviceFrameLayerName(n.name);
    if (!named || !n.visible) continue;
    const orientation = n.bounds.w > n.bounds.h ? "landscape" : "portrait";
    const frame =
      frames.find(
        (f) =>
          f.model === named.model && f.colour === named.colour && f.orientation === orientation,
      ) ?? null;
    out.push({
      source: "named-layer",
      family: frame?.family ?? familyOf(named.model),
      model: named.model,
      colour: named.colour,
      frameId: frame?.id ?? null,
      ...base(n),
      confidence: 1,
      reason: `“${n.name}” katmanı (Studio'nun cihaz çerçevesi)`,
    });
    within.add(n.id);
    markInside(n.id);
  }
  for (const n of facts.nodes) {
    if (within.has(n.id) || !n.visible) continue;
    // 2. Apple's bezel, by its image key.
    const bezel = imageKeys(n)
      .map((k) => bySha1.get(k))
      .find(Boolean);
    if (bezel) {
      out.push({
        source: "bezel-image",
        family: bezel.family,
        model: bezel.model,
        colour: bezel.colour,
        frameId: bezel.id,
        ...base(n),
        confidence: 0.95,
        reason: `Apple'ın ${bezel.model} (${bezel.colour}) çerçevesi`,
      });
      continue;
    }
    const big =
      n.bounds.w * n.bounds.h >= slideArea * 0.12 || n.bounds.h >= facts.frame.height * 0.35;
    // 3. A picture of a device (Gituar's "iPhone" layer).
    if (hasImage(n) && deviceShaped(n.bounds) && big) {
      const named = DEVICE_WORDS.test(n.name);
      const infos = imageKeys(n)
        .map((k) => options.imageInfo?.(k))
        .filter((i): i is DetectImageInfo => Boolean(i));
      const tagged = infos.some((i) => i.tags?.some((t) => DEVICE_TAGS.has(t)));
      const cutout = infos.some((i) => i.isCutout);
      if (named || (tagged && cutout)) {
        const confidence = named && (tagged || cutout) ? 0.9 : named ? 0.8 : 0.6;
        out.push({
          source: "mockup-image",
          family: familyOf(n.name) ?? (n.bounds.w < n.bounds.h * 0.62 ? "iphone" : null),
          model: null,
          colour: null,
          frameId: null,
          ...base(n),
          confidence,
          reason: named
            ? `“${n.name}” adlı cihaz görseli (elle hazırlanmış telefon)`
            : "kesilmiş bir ekran / elektronik görseli (elle hazırlanmış telefon)",
        });
        continue;
      }
    }
    // 4. A hand-made mask: a clipping frame shaped like a screen with a picture in it.
    if (n.clips && n.type === "frame" && deviceShaped(n.bounds) && big) {
      const pictured = (children.get(n.id) ?? []).some((c) => hasImage(c)) || hasImage(n);
      if (pictured && DEVICE_WORDS.test(n.name)) {
        out.push({
          source: "clipped-screen",
          family: familyOf(n.name),
          model: null,
          colour: null,
          frameId: null,
          ...base(n),
          confidence: 0.6,
          reason: `“${n.name}”: kırpılmış ekran görüntüsü (çerçevesiz telefon ekranı)`,
        });
        markInside(n.id);
      }
    }
  }
  return out;
}

const DATA_DEVICE = /\bdata-device="([a-z0-9-]+)"/g;
const BEZEL_URL = new RegExp(
  `(?:src|href)="${DEVICE_FRAME_URL_PREFIX.replace(/\//g, "\\/")}([a-z0-9-]+)\\.png"`,
  "g",
);

const CODE_DEVICE = /"name":\s*"([a-z0-9-]+)",\s*"kind":\s*"device"/g;

/** Device frames in an HTML, SVG or code slide written with the device frame helpers. */
export function detectDeviceFramesInMarkup(
  html: string,
  options: Pick<DetectOptions, "frames"> = {},
): DeviceDetection[] {
  const frames = options.frames ?? DEVICE_FRAMES;
  const ids = new Set<string>();
  for (const m of html.matchAll(DATA_DEVICE)) if (m[1]) ids.add(m[1]);
  for (const m of html.matchAll(BEZEL_URL)) if (m[1]) ids.add(m[1]);
  // A code engine slide: its run record (a meta tag) lists `sb.device` as kind "device".
  const unescaped = html.replace(/&quot;/g, '"');
  for (const m of unescaped.matchAll(CODE_DEVICE)) if (m[1]) ids.add(m[1]);
  const out: DeviceDetection[] = [];
  for (const id of ids) {
    const frame = frames.find((f) => f.id === id) ?? null;
    const layer = new RegExp(`data-layer="([a-z0-9-]+)"[^>]*data-device="${id}"`).exec(html);
    out.push({
      source: "markup",
      family: frame?.family ?? familyOf(id),
      model: frame?.model ?? null,
      colour: frame?.colour ?? null,
      frameId: frame?.id ?? id,
      layerId: layer?.[1] ?? null,
      layerName: null,
      bounds: null,
      confidence: frame ? 1 : 0.8,
      reason: frame ? `${frame.model} (${frame.colour}) çerçevesi` : `cihaz çerçevesi (${id})`,
    });
  }
  return out;
}

/**
 * Device frames in a stored slide's HTML: a canvas slide through its facts (Wecra), any other
 * through its markup (HTML / SVG / code engines).
 */
export function detectDeviceFramesInSlide(
  html: string,
  options: DetectOptions = {},
): DeviceDetection[] {
  const canvas = readCanvas(html);
  if (canvas.kind === "facts") return detectDeviceFramesInFacts(canvas.facts, options);
  return detectDeviceFramesInMarkup(html, options);
}

/** One answer for a post (its slides' detections): the most certain device, or none. */
export function summariseDeviceFrames(detections: readonly DeviceDetection[]): {
  used: boolean;
  family: DeviceFamily | null;
  model: string | null;
  colour: string | null;
  confidence: number;
} {
  const best = [...detections].sort((a, b) => b.confidence - a.confidence)[0];
  if (!best) return { used: false, family: null, model: null, colour: null, confidence: 0 };
  return {
    used: true,
    family: best.family,
    model: best.model,
    colour: best.colour,
    confidence: best.confidence,
  };
}
