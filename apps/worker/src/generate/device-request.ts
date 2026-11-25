/**
 * A device frame a generation must (or must not) use (`ContentGeneratePayload.deviceFrame`, plan
 * Faz C): the owner's "cihaz çerçevesi kullan" / "telefon içinde göster" / "çerçeveyi kaldır" in
 * the chat, or the brand's series requirement (`source: "series"`).
 *
 * One rule for every engine (`resolveDeviceFrameRule`): the bezel (Apple's names from the
 * manifest, on this Mac), the screens (the owner's attachments exactly, one per slide in order;
 * else the brand's best app screenshots) as pictures the design may place, the prompt block each
 * engine adds to its brief (`deviceFramePromptBlock`), and the check every engine runs on what the
 * model made (`deviceFrameIssues`): a required frame that is missing, the wrong model / colour, an
 * exact screenshot left out, or a frame the owner asked to remove is a blocking (P0) problem. The
 * engines send it back to the model to fix and never store a design that still breaks it.
 *
 * Not possible (the bezels are not on this Mac, no screenshot to frame, a model / colour that does
 * not exist): the job fails with the reason in Turkish before any model call; a frame the owner
 * asked for is never silently left out.
 *
 * A series-driven frame (`source: "series"`, series-device.ts) may take the brand's own form
 * instead (`form: "mockup"`): the owner's cut-out phone mockups (a transparent PNG of a phone with
 * the app's screen already in it, like Gituar's "iPhone" layers), placed whole like the family's
 * reference posts. Its check accepts either form: Apple's bezel or one of those mockups.
 */
import type { DeviceFrameRequest } from "@studio/contract";
import {
  DEVICE_FRAMES,
  DEVICE_FRAMES_MISSING,
  DEVICE_SCREENSHOT_MISSING,
  type DeviceFrame,
  type DeviceOrientation,
  deviceFrameCatalogue,
  deviceFrameHtml,
  deviceFrameLayerName,
  deviceFrameSvg,
  findDeviceFrame,
  parseDeviceFrameLayerName,
} from "@studio/design-kit/device-frames";
import type { DeviceFrameLibrary } from "@studio/design-kit/render";
import type { StudioApi } from "../api.ts";
import { deviceFrames, pickScreenshots } from "../device-frames.ts";
import { extensionForMime, imageInfo } from "../media.ts";
import type { MediaFile } from "./pipeline.ts";

/** An app screenshot the design puts into the bezel (a picture under `/media/<id>.<ext>`). */
export interface DeviceScreen extends MediaFile {
  assetId: string;
  /** 1-based: which screen (an exact request: slide N shows screen N). */
  screen: number;
  orientation: DeviceOrientation;
}

/**
 * One of the brand's own phone mockups (series-driven frames): a cut-out picture of a phone with
 * the app's screen already in it, placed whole (never framed again).
 */
export interface DeviceMockup extends MediaFile {
  assetId: string;
  /** 1-based: the first fits the post's topic best. */
  mockup: number;
}

/** Where the family's reference posts put their phone mockup (fractions of the slide). */
export interface MockupPlacement {
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface DeviceFrameRule {
  /** `required`: the design must use the frame; `forbidden`: it must show none. */
  mode: "required" | "forbidden";
  source: "owner" | "series";
  /** What the request named (Apple's names), null: the default / the screenshot's. */
  model: string | null;
  colour: string | null;
  orientation: DeviceOrientation | null;
  /** The bezel (the first screen's orientation); null when forbidden. */
  frame: DeviceFrame | null;
  /** The screens to frame (empty: forbidden, or a revision that keeps its screen). */
  screens: DeviceScreen[];
  /** The owner named the screens: each one is shown, in order (a carousel: one per slide). */
  exactScreens: boolean;
  /** The bezels on this Mac. */
  available: readonly DeviceFrame[];
  /**
   * `bezel` (default): Apple's bezel around the screens. `mockup` (series only): the brand's own
   * phone mockups (`mockups`); the check accepts a bezel too.
   */
  form?: "bezel" | "mockup";
  /** The brand's own phone mockups, best first (`form: "mockup"`). */
  mockups?: DeviceMockup[];
  /** Where the family's references put the mockup (null: not measured). */
  mockupPlacement?: MockupPlacement | null;
}

export interface DeviceRuleDeps {
  api: StudioApi;
  settings: { imageMaxBytes: number };
  logger: { warn(message: string): void };
}

/** Screens taken from the brand's library when the owner named none. */
const PICKED_SCREENS = 4;

/** The bezel of one screen: the named model and colour in the screen's orientation. */
export function frameForScreen(
  rule: DeviceFrameRule,
  screen?: Pick<DeviceScreen, "orientation"> | null,
): DeviceFrame | null {
  if (rule.mode !== "required") return null;
  const orientation = rule.orientation ?? screen?.orientation ?? rule.frame?.orientation;
  return (
    findDeviceFrame(
      {
        model: rule.model ?? rule.frame?.model,
        colour: rule.colour ?? rule.frame?.colour,
        orientation,
      },
      rule.available,
    ) ?? rule.frame
  );
}

async function loadScreen(
  deps: DeviceRuleDeps,
  assetId: string,
  index: number,
  signal: AbortSignal,
): Promise<DeviceScreen> {
  const { bytes, contentType } = await deps.api.downloadAsset(assetId, {
    maxBytes: deps.settings.imageMaxBytes,
    signal,
  });
  const info = await imageInfo(bytes);
  const format = info.format === "jpeg" ? "jpg" : info.format;
  if (!["jpg", "png", "webp"].includes(format))
    throw new Error(`${assetId}: bir ekran görüntüsü (PNG, JPEG ya da WebP) değil`);
  const mimeType = /^image\//.test(contentType) ? contentType : `image/${info.format}`;
  const ext = extensionForMime(mimeType) || `.${format}`;
  return {
    assetId,
    screen: index,
    alias: `ekran-${index}`,
    path: `/media/${encodeURIComponent(assetId)}${ext}`,
    width: info.width,
    height: info.height,
    mimeType,
    // The model sees each screen (what it shows decides the layout around the device).
    attached: true,
    orientation: info.width > info.height ? "landscape" : "portrait",
    bytes,
  };
}

/**
 * The rule of this generation (see the top), or null when the payload names no device frame.
 * Throws (Turkish, for the owner) when a required frame cannot be made.
 */
export async function resolveDeviceFrameRule(
  deps: DeviceRuleDeps,
  input: {
    brandId: string;
    request: DeviceFrameRequest | undefined;
    /** A revision keeps the screen its design shows: no screenshot is no failure then. */
    revision: boolean;
    signal: AbortSignal;
    /** Test seam: the bezels on this Mac. */
    library?: DeviceFrameLibrary;
  },
): Promise<DeviceFrameRule | null> {
  const request = input.request;
  if (!request) return null;
  const source = request.source ?? "owner";
  if (!request.required) {
    return {
      mode: "forbidden",
      source,
      model: null,
      colour: null,
      orientation: null,
      frame: null,
      screens: [],
      exactScreens: false,
      available: [],
    };
  }
  const library = input.library ?? deviceFrames();
  if (!library.available.length)
    throw new Error(
      `İstenen cihaz çerçevesi kullanılamadı. ${DEVICE_FRAMES_MISSING.replace(/ Çerçeve kullanılmadı\.$/, "")} Post üretilmedi.`,
    );
  const screens: DeviceScreen[] = [];
  const exact = request.screenshotAssetIds ?? [];
  for (const [i, assetId] of exact.entries()) {
    try {
      screens.push(await loadScreen(deps, assetId, i + 1, input.signal));
    } catch (error) {
      input.signal.throwIfAborted();
      throw new Error(
        `Çerçevelenecek ekran görüntüsü okunamadı (${i + 1}. görsel: ${(error as Error).message.slice(0, 200)}); post üretilmedi.`,
      );
    }
  }
  if (!exact.length) {
    const picks = await pickScreenshots(deps.api, input.brandId, {
      signal: input.signal,
      limit: PICKED_SCREENS,
    });
    for (const pick of picks) {
      try {
        screens.push(await loadScreen(deps, pick.assetId, screens.length + 1, input.signal));
      } catch (error) {
        input.signal.throwIfAborted();
        deps.logger.warn(`screenshot ${pick.assetId} unreadable: ${(error as Error).message}`);
      }
    }
    if (!screens.length && !input.revision)
      throw new Error(
        `İstenen cihaz çerçevesi kullanılamadı: ${DEVICE_SCREENSHOT_MISSING.replace(/; cihaz çerçevesi kullanılmadı\./, ".")} Ya da ekran görüntüsünü sohbete ekleyip yeniden isteyin. Post üretilmedi.`,
      );
  }
  const orientation = request.orientation ?? null;
  const frame = findDeviceFrame(
    {
      model: request.model,
      colour: request.colour,
      orientation: orientation ?? screens[0]?.orientation,
    },
    library.available,
  );
  if (!frame)
    throw new Error(
      `İstenen cihaz çerçevesi bu Mac'te yok (${[request.model ?? "iPhone 18 Pro", request.colour, orientation === "landscape" ? "yatay" : null].filter(Boolean).join(", ")}). Var olanlar: ${deviceFrameCatalogue(library.available).join("; ")}. Post üretilmedi.`,
    );
  return {
    mode: "required",
    source,
    model: request.model ? frame.model : null,
    colour: request.colour ? frame.colour : null,
    orientation,
    frame,
    screens,
    exactScreens: exact.length > 0,
    available: library.available,
  };
}

// --- the prompt block -----------------------------------------------------------------------

export type DeviceEngine = "html" | "svg" | "code" | "wecra";

/** Where the sample puts the device: centred, in the lower part of the slide. */
function samplePlacement(
  frame: DeviceFrame,
  size: { width: number; height: number },
): { x: number; y: number; width: number } {
  const share = frame.orientation === "landscape" ? 0.78 : frame.family === "ipad" ? 0.6 : 0.46;
  const width = Math.round(size.width * share);
  const height = (width * frame.height) / frame.width;
  const x = Math.round((size.width - width) / 2);
  const y = Math.max(0, Math.round(size.height - height - size.height * 0.06));
  return { x, y, width };
}

const screenName = (s: DeviceScreen, engine: DeviceEngine) =>
  engine === "code"
    ? `"@${s.alias}"`
    : engine === "wecra"
      ? `screenshotAssetId "${s.assetId}"`
      : s.path;

/**
 * The block every pass of an engine's brief carries (English, like the engines' prompts): what
 * the owner asked for and exactly how this engine makes it.
 */
export function deviceFramePromptBlock(
  rule: DeviceFrameRule | null | undefined,
  engine: DeviceEngine,
  size: { width: number; height: number },
): string {
  if (!rule) return "";
  if (rule.mode === "forbidden") {
    const how =
      engine === "wecra"
        ? 'delete every "Cihaz · …" device layer (and any phone / tablet mockup); do not call place_device_frame'
        : engine === "code"
          ? "do not call sb.device; draw no phone / tablet mockup"
          : "remove every device group (data-device, images under /brand/device-frames/) and any phone / tablet mockup";
    return `<device_frame>
NO DEVICE FRAME (the owner asked for none): ${how}. An app screenshot may stay as a plain picture (e.g. rounded corners) where the layout needs it.
</device_frame>`;
  }
  if (rule.form === "mockup" && rule.mockups?.length) return mockupPromptBlock(rule, engine, size);
  const frame = rule.frame as DeviceFrame;
  const who =
    rule.source === "series" ? "the brand's series requires it" : "the owner asked for it";
  const named = [rule.model ?? frame.model, rule.colour ?? frame.colour].join(", ");
  const lines = [
    `DEVICE FRAME: REQUIRED (${who}; a design without it is rejected). Put the app screenshot into Apple's official bezel: ${named}${rule.orientation ? `, ${rule.orientation}` : ""}.`,
  ];
  if (rule.screens.length) {
    lines.push(
      rule.exactScreens
        ? `Screens (the owner's own screenshots, exactly these, in this order${rule.screens.length > 1 ? "; a carousel shows screen N on slide N, one device per slide" : ""}):`
        : "Screens (the brand's app screenshots, best first; use the one that fits the message):",
      ...rule.screens.map((s) => {
        const f = frameForScreen(rule, s) ?? frame;
        return `- screen ${s.screen}: ${screenName(s, engine)} (${s.width}x${s.height}, ${s.orientation}) → bezel ${f.id}`;
      }),
    );
  } else {
    lines.push(
      "Keep the app screenshot the design already shows inside its device (the same picture); only the device itself changes as asked.",
    );
  }
  const first = rule.screens[0];
  const f = frameForScreen(rule, first) ?? frame;
  const place = samplePlacement(f, size);
  switch (engine) {
    case "html":
      lines.push(
        "Use this markup (a top-level layer). Move / resize it only through the group's left / top / width / height (height = width × bezel height / width); for another screen change only the screenshot's src, for the other orientation the bezel id in data-device, the bezel's src and the screen percentages from the geometry in the system prompt:",
        deviceFrameHtml({
          frame: f,
          screenshot: first?.path ?? "/media/SCREENSHOT.png",
          ...place,
          shadow: true,
        }),
      );
      break;
    case "svg":
      lines.push(
        "Use this group (inside the slide's root <svg>). Move / resize it by scaling every number of it together (keep the bezel's aspect):",
        deviceFrameSvg({
          frame: f,
          screenshot: first?.path ?? "/media/SCREENSHOT.png",
          ...place,
          shadow: true,
        }),
      );
      break;
    case "code":
      lines.push(
        `Draw it with sb.device(img, ${first ? `"@${first.alias}"` : "<the screenshot's picture name>"}, x, y, width=…, model="${f.model}", colour="${f.colour}", orientation="${f.orientation}", shadow=True), e.g. x=${place.x}, y=${place.y}, width=${place.width}.`,
      );
      break;
    case "wecra":
      lines.push(
        `Make it with place_device_frame {parentId: <the slide frame>, x, y, width, device: "${f.model}", colour: "${f.colour}", orientation: "${f.orientation}", screenshotAssetId: "${first?.assetId ?? "<the screenshot's assetId>"}", shadow: true} (e.g. x ${place.x}, y ${place.y}, width ${place.width}); it builds the layers "${deviceFrameLayerName(f)}". Never draw a phone yourself and never use a picture of a phone instead.`,
      );
      break;
  }
  lines.push(
    "The device is a focal point: text sits beside, above or below it, never over the screen. Never stretch, recolour, crop, cover or redraw the bezel; nothing goes between the screenshot and the bezel.",
  );
  return `<device_frame>\n${lines.join("\n")}\n</device_frame>`;
}

const mockupName = (m: DeviceMockup, engine: DeviceEngine) =>
  engine === "code" ? `"@${m.alias}"` : engine === "wecra" ? `assetId "${m.assetId}"` : m.path;

/** Where a mockup goes: the family's measured place, else Gituar-like (large, off the bottom). */
export function mockupPlacement(
  rule: Pick<DeviceFrameRule, "mockupPlacement">,
  mockup: Pick<DeviceMockup, "width" | "height">,
  size: { width: number; height: number },
): { x: number; y: number; width: number; height: number } {
  const p = rule.mockupPlacement ?? null;
  const aspect = mockup.height / Math.max(1, mockup.width);
  const width = Math.round(size.width * (p?.w ?? 1.07));
  const height = Math.round(width * aspect);
  const x = p ? Math.round(size.width * p.x) : Math.round((size.width - width) / 2);
  const y = Math.round(size.height * (p?.y ?? 0.33));
  return { x, y, width, height };
}

/** The `<device_frame>` block of the brand's own phone mockup (series-driven, see the top). */
function mockupPromptBlock(
  rule: DeviceFrameRule,
  engine: DeviceEngine,
  size: { width: number; height: number },
): string {
  const mockups = rule.mockups ?? [];
  const first = mockups[0] as DeviceMockup;
  const place = mockupPlacement(rule, first, size);
  const lines = [
    "DEVICE FRAME: REQUIRED (the brand's series requires it; a design without it is rejected). This family shows the app in the brand's OWN phone mockup, not Apple's bezel: a transparent cut-out picture of a phone with the app's screen already inside it.",
    `Use one of these (mockup 1 fits this post's topic best${mockups.length > 1 ? "; the others are alternatives" : ""}; look at the attached pictures):`,
    ...mockups.map(
      (m) => `- mockup ${m.mockup}: ${mockupName(m, engine)} (${m.width}x${m.height})`,
    ),
    `Place it whole, the way the family's reference posts do${rule.mockupPlacement ? " (measured from them)" : ""}: x ${place.x}, y ${place.y}, width ${place.width}, height ${place.height} on this ${size.width}x${size.height} slide${place.y + place.height > size.height ? " (it runs off the bottom edge like the references)" : ""}. Keep its aspect ratio; adjust the place only slightly for the text.`,
  ];
  switch (engine) {
    case "html":
      lines.push(
        `Markup (a top-level layer): <img data-layer="iphone" data-type="image" src="${first.path}" alt="" style="position:absolute;left:${place.x}px;top:${place.y}px;width:${place.width}px;height:${place.height}px;object-fit:contain">`,
      );
      break;
    case "svg":
      lines.push(
        `Markup (inside the slide's root <svg>): <image data-layer="iphone" href="${first.path}" x="${place.x}" y="${place.y}" width="${place.width}" height="${place.height}" preserveAspectRatio="xMidYMid meet"/>`,
      );
      break;
    case "code":
      lines.push(
        `Draw it with sb.place(img, "@${first.alias}", ${place.x}, ${place.y}, ${place.width}, ${place.height}, fit="contain", id="iphone").`,
      );
      break;
    case "wecra":
      lines.push(
        `Make it with create_nodes {type: "RECTANGLE", name: "iPhone", parentId: <the slide frame>, x: ${place.x}, y: ${place.y}, width: ${place.width}, height: ${place.height}, image: {assetId: "${first.assetId}", scaleMode: "FIT"}} (one picture layer named "iPhone", like the family's posts). Do not call place_device_frame for it.`,
      );
      break;
  }
  lines.push(
    "The phone is the focal point: text sits above or beside it, never over its screen. Never crop, stretch, recolour or redraw the mockup, never put a bezel, another phone or another screenshot over it.",
  );
  return `<device_frame>\n${lines.join("\n")}\n</device_frame>`;
}

// --- the check ------------------------------------------------------------------------------

/** A device frame found in one slide (from the markup, the code run's record or the canvas). */
export interface FoundDevice {
  frameId?: string | null;
  model: string | null;
  colour: string | null;
}

export interface SlideDevices {
  /** "slide-1" / "1". */
  slide: string;
  devices: FoundDevice[];
  /** Where the screens show up (the slide's markup, the record's screenshot names). */
  text?: string;
  /**
   * Where the slide's pictures show up (the markup, the code record's picture names): a series
   * rule's own phone mockups are looked for here.
   */
  pictures?: string;
  /** Phone mockup pictures found on the slide (a Wecra layer named like a device, e.g. "iPhone"). */
  mockups?: number;
}

const same = (a: string | null | undefined, b: string | null | undefined) =>
  (a ?? "").toLocaleLowerCase("en") === (b ?? "").toLocaleLowerCase("en");

/** The model and colour of a manifest frame id. */
export function foundFromFrameId(id: string | null | undefined): FoundDevice {
  const f = id ? DEVICE_FRAMES.find((x) => x.id === id) : undefined;
  return { frameId: id ?? null, model: f?.model ?? null, colour: f?.colour ?? null };
}

/**
 * The rule's blocking problems in a design (English, for the model; "P0 device frame: …"):
 * empty when it complies.
 */
export function deviceFrameIssues(
  rule: DeviceFrameRule | null | undefined,
  slides: readonly SlideDevices[],
  engine: DeviceEngine,
): string[] {
  if (!rule) return [];
  const all = slides.flatMap((s) => s.devices);
  if (rule.mode === "forbidden") {
    const framed = slides.filter((s) => s.devices.length > 0).map((s) => s.slide);
    return framed.length
      ? [
          `P0 device frame: the owner asked for NO device frame, but ${framed.join(", ")} still show(s) one: remove it.`,
        ]
      : [];
  }
  const frame = rule.frame as DeviceFrame;
  const tool =
    engine === "wecra"
      ? "place_device_frame"
      : engine === "code"
        ? "sb.device"
        : "the device markup in <device_frame>";
  // A series-driven frame: the brand's own phone mockup counts as well as Apple's bezel.
  if (rule.source === "series" && all.length === 0) {
    const mockups = rule.mockups ?? [];
    const shown = slides.some(
      (s) =>
        (s.mockups ?? 0) > 0 ||
        mockups.some((m) => {
          const where = `${s.pictures ?? ""}\n${s.text ?? ""}`;
          return engine === "code"
            ? where.includes(`@${m.alias}`)
            : where.includes(m.assetId) || where.includes(encodeURIComponent(m.assetId));
        }),
    );
    if (shown) return [];
    if (rule.form === "mockup" && mockups.length)
      return [
        `P0 device frame missing: the brand's series requires the app in a phone (its own phone mockup ${mockupName(mockups[0] as DeviceMockup, engine)}${rule.available.length ? `, or Apple's bezel with ${tool}` : ""}); no slide has it. Add it as <device_frame> says.`,
      ];
  }
  if (all.length === 0)
    return [
      `P0 device frame missing: the ${rule.source === "series" ? "brand's series requires" : "owner asked for"} the app screenshot inside Apple's ${frame.model} bezel (${rule.colour ?? frame.colour}); no slide has it. Add it with ${tool}.`,
    ];
  const issues: string[] = [];
  const wrong = all.filter(
    (d) =>
      (rule.model && d.model && !same(d.model, rule.model)) ||
      (rule.colour && d.colour && !same(d.colour, rule.colour)),
  );
  if (wrong.length)
    issues.push(
      `P0 device frame: the owner asked for ${[rule.model, rule.colour].filter(Boolean).join(" ")}, but the design uses ${[...new Set(wrong.map((d) => [d.model, d.colour].filter(Boolean).join(" ") || d.frameId || "another bezel"))].join(", ")}: switch the bezel (${tool}).`,
    );
  if (rule.exactScreens && engine !== "wecra") {
    const text = slides.map((s) => s.text ?? "").join("\n");
    const left = rule.screens.filter(
      (s) =>
        !text.includes(engine === "code" ? `@${s.alias}` : s.assetId) &&
        !text.includes(encodeURIComponent(s.assetId)),
    );
    if (left.length)
      issues.push(
        `P0 device frame: the owner's screenshot(s) ${left.map((s) => screenName(s, engine)).join(", ")} are not shown in a device: each of the owner's screens goes into the bezel${rule.screens.length > 1 ? " (slide N shows screen N)" : ""}.`,
      );
  }
  return issues;
}

/** Device frames in a Wecra review's layers (named by place_device_frame: "Cihaz · model · colour"). */
export function wecraReviewDevices(slides: readonly Record<string, unknown>[]): SlideDevices[] {
  const out: SlideDevices[] = [];
  for (const [i, s] of slides.entries()) {
    const devices: FoundDevice[] = [];
    let mockups = 0;
    const slideHeight = typeof s.height === "number" ? s.height : 0;
    const walk = (v: unknown, depth: number) => {
      if (depth > 12 || !v || typeof v !== "object") return;
      if (Array.isArray(v)) {
        for (const x of v) walk(x, depth + 1);
        return;
      }
      const o = v as Record<string, unknown>;
      if (typeof o.name === "string" && o.hidden !== true) {
        const named = parseDeviceFrameLayerName(o.name.trim());
        if (named) {
          const f = DEVICE_FRAMES.find((x) => x.model === named.model && x.colour === named.colour);
          devices.push({ frameId: f?.id ?? null, model: named.model, colour: named.colour });
        } else if (isMockupLayer(o, slideHeight)) mockups++;
      }
      for (const key of ["layers", "children", "nodes"]) if (key in o) walk(o[key], depth + 1);
    };
    walk(s.layers ?? s.children ?? [], 0);
    out.push({
      slide: `slide ${typeof s.slide === "number" ? s.slide : i + 1}`,
      devices,
      ...(mockups ? { mockups } : {}),
    });
  }
  return out;
}

const MOCKUP_NAME = /\b(i ?phone|telefon|phone|mock-?up|cihaz|device)\b/i;

/**
 * A hand-made phone mockup in a Wecra review's layer: a picture layer named like a device
 * ("iPhone"), phone-shaped and large (as Gituar's posts carry theirs; detect.ts rule 3).
 */
function isMockupLayer(o: Record<string, unknown>, slideHeight: number): boolean {
  if (typeof o.name !== "string" || !MOCKUP_NAME.test(o.name)) return false;
  const fills = Array.isArray(o.fills) ? o.fills : [];
  if (!fills.some((f) => typeof f === "string" && f.startsWith("image"))) return false;
  const box = Array.isArray(o.box) ? o.box : null;
  if (!box || box.length < 4) return true;
  const w = Number(box[2]);
  const h = Number(box[3]);
  if (!(w > 0 && h > 0)) return false;
  const r = Math.min(w, h) / Math.max(w, h);
  return r >= 0.4 && r <= 0.78 && (slideHeight <= 0 || h >= slideHeight * 0.3);
}

/** The owner-facing (Turkish) reason a design that still breaks the rule is not stored. */
export function deviceFrameFailure(rule: DeviceFrameRule): string {
  return rule.mode === "forbidden"
    ? "Tasarım modeli cihaz çerçevesini kaldırmadı; çerçevesiz sürüm kaydedilemedi. Yeniden deneyin."
    : `İstenen cihaz çerçevesi (${[rule.model ?? rule.frame?.model, rule.colour ?? rule.frame?.colour].filter(Boolean).join(", ")}) tasarıma konamadı; post çerçevesiz kaydedilmedi. Yeniden deneyin.`;
}

/** What the job output says about the frame (the chat tells the owner). */
export function deviceFrameOutput(
  rule: DeviceFrameRule | null | undefined,
): Record<string, unknown> | undefined {
  if (!rule) return undefined;
  return {
    mode: rule.mode,
    source: rule.source,
    ...(rule.frame
      ? { frameId: rule.frame.id, model: rule.frame.model, colour: rule.frame.colour }
      : {}),
    screens: rule.screens.map((s) => s.assetId),
    ...(rule.form === "mockup"
      ? { form: "mockup", mockups: (rule.mockups ?? []).map((m) => m.assetId) }
      : {}),
  };
}
