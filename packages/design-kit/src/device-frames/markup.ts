// The device frame as markup the HTML and SVG engines write (and the series features read back).
//
// HTML (design contract v1): a group layer holding two image layers — the screenshot, cover-fitted
// into the screen opening with its rounded corners, and the bezel on top at the group's full size:
//
//   <div data-layer="device" data-type="group" data-device="iphone-18-pro-black-portrait" …>
//     <img data-layer="device-screen" data-type="image" src="/media/<screenshot>.png" …>
//     <img data-layer="device-bezel" data-type="image" src="/brand/device-frames/<frame>.png" …>
//   </div>
//
// SVG: a <g data-device="…"> with the screenshot <image> clipped by a rounded <clipPath> and the
// bezel <image> above it. Both reference the bezel under `/brand/device-frames/` (the worker
// serves it like a brand file) and only scale it.
import {
  type DeviceFrame,
  type DevicePlacement,
  deviceFrameLayerName,
  deviceFrameUrl,
  layoutDeviceFrame,
} from "./frames.ts";

export interface DeviceMarkupOptions extends DevicePlacement {
  frame: DeviceFrame;
  /** The screenshot's path: `/media/<assetId>.<ext>` (one of the post's pictures). */
  screenshot: string;
  /** The group's layer id (kebab-case; default "device"). */
  id?: string;
  /** The screenshot's alt text. */
  alt?: string;
  /** A soft drop shadow under the device. */
  shadow?: boolean;
}

const px = (v: number) => `${Math.round(v * 100) / 100}px`;
const pct = (v: number) => `${Math.round(v * 10000) / 100}%`;
const attr = (s: string) =>
  s.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

/** The shadow both engines use (black with alpha: the contract accepts it for shadows). */
export const DEVICE_SHADOW_CSS = "drop-shadow(0px 24px 40px rgba(0, 0, 0, 0.35))";

/**
 * The HTML group of a framed screenshot (a top-level layer: absolute in the artboard). The group
 * has the bezel's size; the screenshot's box and corner radius are percentages of it, so moving
 * or resizing the group (aspect kept) keeps the screenshot in the opening.
 */
export function deviceFrameHtml(o: DeviceMarkupOptions): string {
  const id = o.id ?? "device";
  const l = layoutDeviceFrame(o.frame, o);
  const f = o.frame;
  const group = [
    "position:absolute",
    `left:${px(l.bezel.x)}`,
    `top:${px(l.bezel.y)}`,
    `width:${px(l.bezel.width)}`,
    `height:${px(l.bezel.height)}`,
    ...(o.shadow ? [`filter:${DEVICE_SHADOW_CSS}`] : []),
  ].join("; ");
  const screen = [
    "position:absolute",
    `left:${pct(f.screen.x / f.width)}`,
    `top:${pct(f.screen.y / f.height)}`,
    `width:${pct(f.screen.width / f.width)}`,
    `height:${pct(f.screen.height / f.height)}`,
    "object-fit:cover",
    "object-position:50% 0%",
    `border-radius:${pct(f.screenRadius / f.screen.width)} / ${pct(f.screenRadius / f.screen.height)}`,
  ].join("; ");
  const bezel = "position:absolute; left:0px; top:0px; width:100%; height:100%";
  return [
    `<div data-layer="${attr(id)}" data-type="group" data-device="${attr(f.id)}" aria-label="${attr(deviceFrameLayerName(f))}" style="${group}">`,
    `  <img data-layer="${attr(id)}-screen" data-type="image" src="${attr(o.screenshot)}" alt="${attr(o.alt ?? "Uygulama ekranı")}" style="${screen}">`,
    `  <img data-layer="${attr(id)}-bezel" data-type="image" data-device-bezel="${attr(f.id)}" src="${attr(deviceFrameUrl(f))}" alt="${attr(`${f.model} çerçevesi`)}" style="${bezel}">`,
    "</div>",
  ].join("\n");
}

/** The SVG group of a framed screenshot (inside the slide's root <svg>). */
export function deviceFrameSvg(o: DeviceMarkupOptions): string {
  const id = o.id ?? "device";
  const l = layoutDeviceFrame(o.frame, o);
  const n = (v: number) => String(Math.round(v * 100) / 100);
  const clip = `${id}-screen-clip`;
  const shadow = `${id}-shadow`;
  return [
    `<g id="${attr(id)}" data-device="${attr(o.frame.id)}" aria-label="${attr(deviceFrameLayerName(o.frame))}"${o.shadow ? ` filter="url(#${attr(shadow)})"` : ""}>`,
    "  <defs>",
    `    <clipPath id="${attr(clip)}"><rect x="${n(l.screen.x)}" y="${n(l.screen.y)}" width="${n(l.screen.width)}" height="${n(l.screen.height)}" rx="${n(l.screenRadius)}"/></clipPath>`,
    ...(o.shadow
      ? [
          `    <filter id="${attr(shadow)}" x="-20%" y="-20%" width="140%" height="140%"><feDropShadow dx="0" dy="24" stdDeviation="20" flood-color="#000000" flood-opacity="0.35"/></filter>`,
        ]
      : []),
    "  </defs>",
    `  <image id="${attr(id)}-screen" href="${attr(o.screenshot)}" x="${n(l.screen.x)}" y="${n(l.screen.y)}" width="${n(l.screen.width)}" height="${n(l.screen.height)}" preserveAspectRatio="xMidYMin slice" clip-path="url(#${attr(clip)})"/>`,
    `  <image id="${attr(id)}-bezel" data-device-bezel="${attr(o.frame.id)}" href="${attr(deviceFrameUrl(o.frame))}" x="${n(l.bezel.x)}" y="${n(l.bezel.y)}" width="${n(l.bezel.width)}" height="${n(l.bezel.height)}" preserveAspectRatio="xMidYMid meet"/>`,
    "</g>",
  ].join("\n");
}

/** One line per model and orientation: the bezel's size, its screen opening and corner radius. */
export function deviceFrameGeometryLines(frames: readonly DeviceFrame[]): string[] {
  const groups = new Map<string, DeviceFrame[]>();
  for (const f of frames) {
    const key = `${f.model}|${f.orientation}`;
    groups.set(key, [...(groups.get(key) ?? []), f]);
  }
  const lines: string[] = [];
  for (const group of groups.values()) {
    const f = group[0];
    if (!f) continue;
    lines.push(
      `${f.model} ${f.orientation}: bezel ${f.width}x${f.height} px; screen opening x ${f.screen.x}, y ${f.screen.y}, ${f.screen.width}x${f.screen.height}, corner radius ${f.screenRadius} (bezel px: scale by drawn width / ${f.width}); ids: ${group.map((g) => g.id).join(", ")}`,
    );
  }
  return lines;
}

/** Short instructions for an engine prompt (HTML or SVG), with one worked example. */
export function deviceFramePromptNote(
  engine: "html" | "svg",
  frames: readonly DeviceFrame[],
): string {
  const example = frames.find((f) => f.id === "iphone-18-pro-black-portrait") ?? frames[0];
  if (!example) return "";
  const sample = (engine === "html" ? deviceFrameHtml : deviceFrameSvg)({
    frame: example,
    screenshot: "/media/SCREENSHOT.png",
    x: 290,
    y: 420,
    width: 500,
    shadow: true,
  });
  const how =
    engine === "html"
      ? "Change only the group's left / top / width / height (height = width × the bezel's height / width), the bezel's id in data-device and src, and the screenshot's src: the screenshot's box is in % of the group, so it stays in the opening; for another model or orientation compute its percentages from the geometry below."
      : "Place and size it by scaling every number of the geometry below (s = drawn width / bezel width).";
  return `Device frame (Apple's official bezel; only when the brief asks for a phone / device frame or an app screen is the subject): put an app screenshot (one of the listed pictures that is a screenshot) into the bezel as in this example. ${how} Never stretch, recolour, crop, cover or redraw the bezel; nothing goes between the screenshot and the bezel. Bezel files: /brand/device-frames/<id>.png.
${deviceFrameGeometryLines(frames)
  .map((l) => `- ${l}`)
  .join("\n")}
${sample}`;
}
