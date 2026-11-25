// Studio's device frames (plan Faz C): Apple's official bezels ("Product Bezels", Apple Design
// Resources) with their measured screen openings. The manifest is committed; the PNGs are not
// (Apple's licence) — scripts/vendor-device-frames.mjs copies them into the gitignored folder
// the worker reads (apps/desktop/resources/device-frames, `<host>/device-frames` in Studio.app).
//
// Isomorphic: the worker (HTML / SVG / code engines), the Mac app's canvas runner (the Wecra
// tool) and the series features read the same frames and the same layout arithmetic.
//
// Apple's rule: a bezel is used unaltered. Every engine only scales it (aspect kept) and puts the
// screenshot under it, cover-fitted into the screen opening and clipped to its rounded corners.
import manifest from "./manifest.json";
import type { PixelRect } from "./measure.ts";

export type { PixelRect } from "./measure.ts";

export type DeviceFamily = "iphone" | "ipad";
export type DeviceOrientation = "portrait" | "landscape";

export interface DeviceFrame {
  /** `iphone-18-pro-black-portrait` (also the file's name). */
  id: string;
  family: DeviceFamily;
  /** Apple's model name: "iPhone 18 Pro", "iPhone 18 Pro Max", `iPad Pro (M5) 11"`. */
  model: string;
  /** Apple's colour name: "Black", "Silver", "Space Black" … */
  colour: string;
  orientation: DeviceOrientation;
  /** File name in the device frame folder. */
  file: string;
  /** The bezel's pixel size. */
  width: number;
  height: number;
  bytes: number;
  sha256: string;
  /** SHA-1 of the file: Wecra's image key of the bezel in a document. */
  sha1: string;
  /** The screen opening (measured from the PNG's alpha), bezel pixels. */
  screen: PixelRect;
  screenRadius: number;
  /** The device body (the opening grown by the bezel's border), for a shadow. */
  body: PixelRect;
  bodyRadius: number;
  /** Where the file came from in Apple's download. */
  source: string;
}

/** Every frame the manifest knows (whether its file is on this Mac is the worker's to say). */
export const DEVICE_FRAMES: readonly DeviceFrame[] = manifest.frames as DeviceFrame[];

/** Where HTML / SVG designs reference a bezel (served by the worker's brand resolver). */
export const DEVICE_FRAME_URL_PREFIX = "/brand/device-frames/";

/** What a tool says when the bezels are not on this Mac. */
export const DEVICE_FRAMES_MISSING =
  "Cihaz çerçeveleri yüklü değil: Apple'ın çerçeve dosyaları bu Mac'te yok (geliştirmede `node scripts/vendor-device-frames.mjs`). Çerçeve kullanılmadı.";

/** What a tool says when the brand has no app screenshot to frame. */
export const DEVICE_SCREENSHOT_MISSING =
  "Markanın medyasında ekran görüntüsü olarak etiketlenmiş bir görsel yok; cihaz çerçevesi kullanılmadı. Uygulamanın ekran görüntülerini Medya'ya yükleyin.";

export function deviceFrameUrl(frame: Pick<DeviceFrame, "file">): string {
  return `${DEVICE_FRAME_URL_PREFIX}${frame.file}`;
}

const norm = (s: string) =>
  s
    .toLocaleLowerCase("tr")
    .replace(/["”″]/g, "in")
    .replace(/[^a-z0-9ğüşöçı]+/g, " ")
    .trim();

/** Turkish and casual colour names → Apple's. */
const COLOUR_WORDS: Record<string, string> = {
  siyah: "black",
  kara: "black",
  koyu: "black",
  "uzay siyahı": "space black",
  "uzay siyahi": "space black",
  gümüş: "silver",
  gumus: "silver",
  beyaz: "silver",
  açık: "silver",
  white: "silver",
  "uzay grisi": "space black",
  bordo: "burgundy",
  kırmızı: "burgundy",
  mavi: "glacier",
  buz: "glacier",
  "buz mavisi": "glacier",
  "buz mavi": "glacier",
  "açık mavi": "glacier",
  blue: "glacier",
};

/**
 * Apple's colour name for a Turkish or casual one ("gümüş" → "silver", "buz mavisi" →
 * "glacier"); the input lower-cased when it is not one of them.
 */
export function deviceColourWord(colour: string): string {
  const wanted = norm(colour);
  return COLOUR_WORDS[wanted] ?? wanted;
}

export interface DeviceFrameQuery {
  /** A frame id (wins over the rest). */
  id?: string | undefined;
  /** "iPhone 18 Pro", "iphone pro max", "ipad 13" … (default: iPhone 18 Pro). */
  model?: string | undefined;
  /** "Black", "siyah", "Silver" … (default: the model's first colour). */
  colour?: string | undefined;
  /** "portrait" / "landscape" ("dikey" / "yatay"; default portrait). */
  orientation?: string | undefined;
}

/**
 * The frame a request names, forgiving about spelling ("iphone pro max", "siyah", "dikey"); null
 * when the model or colour names nothing the manifest has.
 */
export function findDeviceFrame(
  query: DeviceFrameQuery,
  frames: readonly DeviceFrame[] = DEVICE_FRAMES,
): DeviceFrame | null {
  if (query.id) return frames.find((f) => f.id === query.id) ?? null;
  const o = norm(query.orientation ?? "");
  const orientation: DeviceOrientation = /^(landscape|yatay|horizontal)/.test(o)
    ? "landscape"
    : "portrait";
  const m = norm(query.model ?? "") || "iphone 18 pro";
  const models = [...new Set(frames.map((f) => f.model))];
  const words = m.split(" ").filter(Boolean);
  const family: DeviceFamily = /ipad|tablet/.test(m) ? "ipad" : "iphone";
  const scored = models
    .filter((name) => frames.some((f) => f.model === name && f.family === family))
    .map((name) => {
      const n = norm(name);
      let score = n === m ? 100 : 0;
      for (const w of words) if (n.split(" ").includes(w)) score += 2;
      // "Pro Max" only when asked; the plain model otherwise.
      if (/max/.test(n) !== /max/.test(m)) score -= 5;
      if (family === "ipad" && /13/.test(n) !== /13/.test(m)) score -= 3;
      return { name, score };
    })
    .sort((a, b) => b.score - a.score);
  const model = scored[0]?.name;
  if (!model) return null;
  const options = frames.filter((f) => f.model === model && f.orientation === orientation);
  const wanted = norm(query.colour ?? "");
  if (!wanted) return options[0] ?? null;
  const colour = COLOUR_WORDS[wanted] ?? wanted;
  return (
    options.find((f) => norm(f.colour) === colour) ??
    options.find((f) => norm(f.colour).includes(colour) || colour.includes(norm(f.colour))) ??
    null
  );
}

/** The models with their colours, one line each (prompts, tool descriptions). */
export function deviceFrameCatalogue(frames: readonly DeviceFrame[] = DEVICE_FRAMES): string[] {
  const byModel = new Map<string, Set<string>>();
  for (const f of frames) {
    const set = byModel.get(f.model) ?? new Set<string>();
    set.add(f.colour);
    byModel.set(f.model, set);
  }
  return [...byModel].map(([model, colours]) => `${model}: ${[...colours].join(", ")}`);
}

/** Layers made by a device frame tool are named so the series features recognise them. */
export const DEVICE_LAYER_PREFIX = "Cihaz";
const SEP = " · ";

/** "Cihaz · iPhone 18 Pro · Black" (the group of a framed screenshot). */
export function deviceFrameLayerName(frame: Pick<DeviceFrame, "model" | "colour">): string {
  return `${DEVICE_LAYER_PREFIX}${SEP}${frame.model}${SEP}${frame.colour}`;
}

/** The model and colour of a layer named by `deviceFrameLayerName`, else null. */
export function parseDeviceFrameLayerName(name: string): { model: string; colour: string } | null {
  const parts = name.split(/\s*·\s*/);
  if (parts.length !== 3 || parts[0] !== DEVICE_LAYER_PREFIX) return null;
  const [, model = "", colour = ""] = parts;
  return model && colour ? { model, colour } : null;
}

// --- layout ----------------------------------------------------------------------------------

export interface Rect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface DevicePlacement {
  x: number;
  y: number;
  /** The bezel's drawn width (height follows); with `height` too: fit inside the box, centred. */
  width?: number | undefined;
  height?: number | undefined;
}

export interface DeviceFrameLayout {
  frame: DeviceFrame;
  /** Drawn px per bezel px. */
  scale: number;
  /** Where the bezel is drawn. */
  bezel: Rect;
  /** The screen opening, drawn. */
  screen: Rect;
  screenRadius: number;
  /** The device body, drawn (a shadow follows it). */
  body: Rect;
  bodyRadius: number;
}

const r2 = (v: number) => Math.round(v * 100) / 100;

function scaled(rect: PixelRect, s: number, ox: number, oy: number): Rect {
  return {
    x: r2(ox + rect.x * s),
    y: r2(oy + rect.y * s),
    width: r2(rect.width * s),
    height: r2(rect.height * s),
  };
}

/**
 * Where a frame is drawn for a placement: scaled to the width (or height; both: fitted inside
 * the box and centred), never distorted. Without a size: the bezel's own pixel size.
 */
export function layoutDeviceFrame(frame: DeviceFrame, place: DevicePlacement): DeviceFrameLayout {
  const w = place.width && place.width > 0 ? place.width : undefined;
  const h = place.height && place.height > 0 ? place.height : undefined;
  let s = 1;
  if (w && h) s = Math.min(w / frame.width, h / frame.height);
  else if (w) s = w / frame.width;
  else if (h) s = h / frame.height;
  const bw = frame.width * s;
  const bh = frame.height * s;
  const x = place.x + (w && h ? (w - bw) / 2 : 0);
  const y = place.y + (w && h ? (h - bh) / 2 : 0);
  return {
    frame,
    scale: s,
    bezel: { x: r2(x), y: r2(y), width: r2(bw), height: r2(bh) },
    screen: scaled(frame.screen, s, x, y),
    screenRadius: r2(frame.screenRadius * s),
    body: scaled(frame.body, s, x, y),
    bodyRadius: r2(frame.bodyRadius * s),
  };
}

/**
 * A picture cover-fitted into a box (fills it, centred, cropped; never stretched): the picture's
 * drawn rect relative to the box's top-left.
 */
export function coverFit(
  picture: { width: number; height: number },
  box: { width: number; height: number },
): Rect & { scale: number } {
  const s = Math.max(box.width / picture.width, box.height / picture.height);
  const width = picture.width * s;
  const height = picture.height * s;
  return {
    scale: s,
    x: r2((box.width - width) / 2),
    y: r2((box.height - height) / 2),
    width: r2(width),
    height: r2(height),
  };
}

/** The orientation a screenshot suggests (wider than tall: landscape). */
export function orientationOf(picture: { width: number; height: number }): DeviceOrientation {
  return picture.width > picture.height ? "landscape" : "portrait";
}
