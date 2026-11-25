// Device frames (plan Faz C): the screen opening measured from a bezel's alpha (a synthetic PNG
// through the vendoring script's own PNG reader), the committed manifest, finding a frame by a
// casual request, the layout arithmetic, the HTML / SVG markup (clean for the sanitiser and the
// static lint), the bezel folder on disk (missing → nothing served), and recognising a device in
// a post: Studio's named layers, Apple's bezel by its image key, Gituar's hand-made "iPhone"
// mockup layer and the helpers' markup.
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import type { CanvasFacts, CanvasNode } from "../src/canvas/facts.ts";
import {
  coverFit,
  DEVICE_FRAMES,
  detectDeviceFramesInFacts,
  detectDeviceFramesInMarkup,
  detectDeviceFramesInSlide,
  deviceColourWord,
  deviceFrameHtml,
  deviceFrameLayerName,
  deviceFramePromptNote,
  deviceFrameSvg,
  findDeviceFrame,
  layoutDeviceFrame,
  measureBezel,
  parseDeviceFrameLayerName,
  summariseDeviceFrames,
} from "../src/device-frames/index.ts";
import { createSlideHtml } from "../src/document/create.ts";
import { lintSlideStatic } from "../src/lint/index.ts";
import { createDeviceFrameResolver, deviceFrameLibrary } from "../src/render/device-frames.ts";
import { decodePngRgba, encodePngRgba } from "../src/render/rgba-png.ts";
import { sanitizeFindings } from "../src/sanitize/index.ts";

/** A synthetic bezel: an opaque rounded body with a rounded transparent screen opening. */
function syntheticBezel(o: {
  width: number;
  height: number;
  body: { x: number; y: number; w: number; h: number; r: number };
  screen: { x: number; y: number; w: number; h: number; r: number };
}): Uint8Array {
  const data = new Uint8Array(o.width * o.height * 4);
  const inside = (
    px: number,
    py: number,
    b: { x: number; y: number; w: number; h: number; r: number },
  ) => {
    const x = px + 0.5;
    const y = py + 0.5;
    if (x < b.x || y < b.y || x > b.x + b.w || y > b.y + b.h) return false;
    const cx = Math.min(Math.max(x, b.x + b.r), b.x + b.w - b.r);
    const cy = Math.min(Math.max(y, b.y + b.r), b.y + b.h - b.r);
    return (x - cx) ** 2 + (y - cy) ** 2 <= b.r ** 2;
  };
  for (let y = 0; y < o.height; y++)
    for (let x = 0; x < o.width; x++) {
      const i = (y * o.width + x) * 4;
      if (inside(x, y, o.body) && !inside(x, y, o.screen)) {
        data[i] = 20;
        data[i + 1] = 20;
        data[i + 2] = 24;
        data[i + 3] = 255;
      }
    }
  // A "Dynamic Island" inside the opening (opaque, enclosed): must not split the opening.
  for (let y = o.screen.y + 12; y < o.screen.y + 24; y++)
    for (let x = o.width / 2 - 20; x < o.width / 2 + 20; x++) data[(y * o.width + x) * 4 + 3] = 255;
  return encodePngRgba({ width: o.width, height: o.height, data });
}

describe("measuring a bezel's screen opening", () => {
  it("finds the opening's box and corner radius from the alpha (through the PNG reader)", () => {
    const png = syntheticBezel({
      width: 220,
      height: 420,
      body: { x: 6, y: 6, w: 208, h: 408, r: 50 },
      screen: { x: 20, y: 30, w: 180, h: 360, r: 40 },
    });
    const image = decodePngRgba(png);
    expect([image.width, image.height]).toEqual([220, 420]);
    const m = measureBezel(image.data, image.width, image.height);
    expect(m.screen).toEqual({ x: 20, y: 30, width: 180, height: 360 });
    // The radius kept covers every see-through pixel wholly (never a gap under the bezel): at most
    // the drawn 40, a few px less where the pixel grid meets the arc.
    expect(m.screenRadius).toBeLessThanOrEqual(40);
    expect(m.screenRadius).toBeGreaterThanOrEqual(32);
    const r = m.screenRadius;
    for (let y = 30; y < 30 + r; y++)
      for (let x = 20; x < 20 + r; x++) {
        if ((image.data[(y * 220 + x) * 4 + 3] ?? 255) === 255) continue;
        // The see-through pixel's outer corner lies inside the clip's rounded corner.
        expect(Math.hypot(20 + r - x, 30 + r - y)).toBeLessThanOrEqual(r + 1e-9);
      }
    // The border above the opening: 30 − 6 = 24 px.
    expect(m.body).toEqual({ x: -4, y: 6, width: 228, height: 408 });
  });

  it("refuses a picture without an enclosed opening", () => {
    const data = new Uint8Array(50 * 50 * 4).fill(255);
    expect(() => measureBezel(data, 50, 50)).toThrow(/no enclosed screen opening/);
  });
});

describe("the committed manifest", () => {
  it("has Apple's iPhone 18 Pro / Pro Max and iPad Pro bezels with their real screen sizes", () => {
    expect(DEVICE_FRAMES.length).toBeGreaterThanOrEqual(24);
    const pro = findDeviceFrame({ id: "iphone-18-pro-black-portrait" });
    expect(pro).toMatchObject({ width: 1350, height: 2760, model: "iPhone 18 Pro" });
    expect(pro?.screen).toMatchObject({ width: 1206, height: 2622 });
    expect(findDeviceFrame({ id: "iphone-18-pro-max-silver-portrait" })?.screen).toMatchObject({
      width: 1320,
      height: 2868,
    });
    for (const f of DEVICE_FRAMES) {
      expect(f.screen.x).toBeGreaterThan(0);
      expect(f.screen.y).toBeGreaterThan(0);
      expect(f.screen.x + f.screen.width).toBeLessThan(f.width);
      expect(f.screen.y + f.screen.height).toBeLessThan(f.height);
      expect(f.screenRadius).toBeGreaterThan(0);
      expect(f.sha256).toMatch(/^[0-9a-f]{64}$/);
      expect(f.sha1).toMatch(/^[0-9a-f]{40}$/);
      expect(f.file).toBe(`${f.id}.png`);
    }
  });

  it("finds a frame from a casual request", () => {
    expect(findDeviceFrame({})?.id).toBe("iphone-18-pro-black-portrait");
    expect(findDeviceFrame({ model: "iphone pro max", colour: "gümüş" })?.id).toBe(
      "iphone-18-pro-max-silver-portrait",
    );
    expect(
      findDeviceFrame({ model: "iPhone 18 Pro", colour: "bordo", orientation: "yatay" })?.id,
    ).toBe("iphone-18-pro-burgundy-landscape");
    expect(findDeviceFrame({ model: "iPad 13", colour: "Space Black" })?.id).toBe(
      "ipad-pro-m5-13in-space-black-portrait",
    );
    expect(findDeviceFrame({ model: "iPhone", colour: "pembe" })).toBeNull();
    // The owner's Turkish colour names (the chat's "buz mavisi", "uzay siyahı").
    expect(findDeviceFrame({ colour: "buz mavisi" })?.id).toBe("iphone-18-pro-glacier-portrait");
    expect(findDeviceFrame({ model: "iPad 11", colour: "uzay siyahı" })?.id).toBe(
      "ipad-pro-m5-11in-space-black-portrait",
    );
    expect(deviceColourWord("Buz Mavisi")).toBe("glacier");
    expect(deviceColourWord("gümüş")).toBe("silver");
  });

  it("names the device's layer so it can be read back", () => {
    const f = findDeviceFrame({ id: "iphone-18-pro-glacier-portrait" });
    if (!f) throw new Error("no frame");
    expect(deviceFrameLayerName(f)).toBe("Cihaz · iPhone 18 Pro · Glacier");
    expect(parseDeviceFrameLayerName("Cihaz · iPhone 18 Pro · Glacier")).toEqual({
      model: "iPhone 18 Pro",
      colour: "Glacier",
    });
    expect(parseDeviceFrameLayerName("iPhone")).toBeNull();
  });
});

describe("layout", () => {
  const frame = findDeviceFrame({ id: "iphone-18-pro-black-portrait" });
  if (!frame) throw new Error("no frame");

  it("scales the bezel only (aspect kept) and the opening with it", () => {
    const l = layoutDeviceFrame(frame, { x: 100, y: 50, width: 540 });
    expect(l.scale).toBeCloseTo(0.4, 6);
    expect(l.bezel).toEqual({ x: 100, y: 50, width: 540, height: 1104 });
    expect(l.screen).toEqual({ x: 128.8, y: 77.6, width: 482.4, height: 1048.8 });
    expect(l.screenRadius).toBeCloseTo(frame.screenRadius * 0.4, 2);
    // Both sides: fitted inside, centred.
    const fit = layoutDeviceFrame(frame, { x: 0, y: 0, width: 1000, height: 1000 });
    expect(fit.bezel.height).toBe(1000);
    expect(fit.bezel.x).toBeCloseTo((1000 - fit.bezel.width) / 2, 1);
  });

  it("cover-fits a screenshot into the opening (fills, centred, never stretched)", () => {
    const c = coverFit({ width: 1000, height: 1000 }, { width: 400, height: 800 });
    expect(c).toMatchObject({ scale: 0.8, width: 800, height: 800, x: -200, y: 0 });
  });
});

describe("HTML and SVG markup", () => {
  const frame = findDeviceFrame({ id: "iphone-18-pro-black-portrait" });
  if (!frame) throw new Error("no frame");

  it("writes a clean contract group: screenshot in the opening (in %), bezel on top", () => {
    const markup = deviceFrameHtml({
      frame,
      screenshot: "/media/shot-1.png",
      x: 290,
      y: 420,
      width: 500,
      shadow: true,
    });
    expect(markup).toContain('data-device="iphone-18-pro-black-portrait"');
    expect(markup).toContain('src="/brand/device-frames/iphone-18-pro-black-portrait.png"');
    expect(markup.indexOf("device-screen")).toBeLessThan(markup.indexOf("device-bezel"));
    expect(markup).toContain(`left:${Math.round((72 / 1350) * 10000) / 100}%`);
    const html = createSlideHtml({ width: 1080, height: 1350, body: markup });
    expect(sanitizeFindings(html)).toEqual([]);
    const report = lintSlideStatic(html, { width: 1080, height: 1350, brandFonts: ["Inter"] });
    expect(report.issues.filter((i) => i.severity === "error")).toEqual([]);
    expect(detectDeviceFramesInMarkup(html)[0]).toMatchObject({
      source: "markup",
      frameId: "iphone-18-pro-black-portrait",
      layerId: "device",
      model: "iPhone 18 Pro",
    });
  });

  it("writes an SVG group: rounded clip on the screenshot, bezel above", () => {
    const svg = deviceFrameSvg({
      frame,
      screenshot: "/media/shot-1.png",
      x: 100,
      y: 50,
      width: 540,
      shadow: true,
    });
    expect(svg).toContain('<clipPath id="device-screen-clip"><rect x="128.8" y="77.6"');
    expect(svg).toContain('preserveAspectRatio="xMidYMin slice"');
    expect(svg).toContain('href="/brand/device-frames/iphone-18-pro-black-portrait.png"');
    expect(svg).not.toContain('preserveAspectRatio="none"');
    expect(detectDeviceFramesInMarkup(svg)[0]?.frameId).toBe("iphone-18-pro-black-portrait");
  });

  it("tells an engine prompt the geometry of every model", () => {
    const note = deviceFramePromptNote("html", DEVICE_FRAMES);
    expect(note).toContain("iPhone 18 Pro Max portrait: bezel 1470x3000 px");
    expect(note).toContain("/brand/device-frames/");
    expect(deviceFramePromptNote("svg", [])).toBe("");
  });
});

describe("the bezel folder on disk", () => {
  it("serves only the manifest's files that are there; a missing folder serves nothing", async () => {
    const missing = deviceFrameLibrary(null);
    expect(missing.available).toEqual([]);
    expect(
      await createDeviceFrameResolver(missing).resolve(
        "/brand/device-frames/iphone-18-pro-black-portrait.png",
      ),
    ).toBeNull();
    const dir = mkdtempSync(path.join(tmpdir(), "frames-"));
    const one = DEVICE_FRAMES[0];
    if (!one) throw new Error("empty manifest");
    const fake = { ...one, bytes: 12 };
    writeFileSync(path.join(dir, fake.file), new Uint8Array(12));
    const lib = deviceFrameLibrary(dir, [fake, ...DEVICE_FRAMES.slice(1)]);
    expect(lib.available.map((f) => f.id)).toEqual([one.id]);
    expect(lib.missing.length).toBe(DEVICE_FRAMES.length - 1);
    const resolver = createDeviceFrameResolver(lib);
    const hit = await resolver.resolve(`/brand/device-frames/${one.file}`);
    expect(hit?.contentType).toBe("image/png");
    expect(hit?.body.byteLength).toBe(12);
    expect(await resolver.resolve("/brand/device-frames/../secret.png")).toBeNull();
    expect(await resolver.resolve("/brand/logos/logo.png")).toBeNull();
  });
});

// --- recognition -----------------------------------------------------------------------------

function node(n: Partial<CanvasNode> & { id: string; name: string }): CanvasNode {
  return {
    type: "shape",
    wecraType: "ROUNDED_RECTANGLE",
    parent: null,
    bounds: { x: 0, y: 0, w: 100, h: 100 },
    rotation: 0,
    opacity: 1,
    effectiveOpacity: 1,
    visible: true,
    clips: false,
    clip: null,
    fills: [],
    strokes: [],
    strokeWeight: 0,
    mark: null,
    ...n,
  };
}

const imageFill = (image: string, fit: "fill" | "fit" = "fill") => ({
  type: "image" as const,
  image,
  fit,
  size: null,
  opacity: 1,
});

function facts(nodes: CanvasNode[]): CanvasFacts {
  return {
    v: 1,
    editor: "wecra",
    frame: {
      id: "1:1",
      name: "Kare 1",
      width: 1080,
      height: 1350,
      background: "#0A0A0A",
      fills: [],
    },
    nodes,
    fonts: [],
  } as unknown as CanvasFacts;
}

describe("recognising a device in a post", () => {
  it("recognises Gituar's hand-made phone: one tall image layer called iPhone", () => {
    // As in Gituar's Wecra feature posts (06 · Özellik …): a ROUNDED_RECTANGLE "iPhone" filled
    // ("fit") with a cut-out phone picture, bleeding off the slide's bottom.
    const gituar = facts([
      node({
        id: "6:182",
        name: "Halka",
        wecraType: "ELLIPSE",
        bounds: { x: -460, y: 290, w: 2000, h: 2000 },
      }),
      node({
        id: "6:185",
        name: "iPhone",
        type: "image",
        bounds: { x: -40, y: 440, w: 1160, h: 2095 },
        fills: [imageFill("b7f881f2b06b3a833167702181abe0bed7e80db8", "fit")],
      }),
      node({
        id: "6:188",
        name: "Logo",
        type: "image",
        bounds: { x: 72, y: 64, w: 72, h: 72 },
        fills: [imageFill("18473e3d7a553a53a177851a9ad2c94703d367c0")],
      }),
    ]);
    const plain = detectDeviceFramesInFacts(gituar);
    expect(plain).toHaveLength(1);
    expect(plain[0]).toMatchObject({
      source: "mockup-image",
      family: "iphone",
      layerId: "6:185",
      confidence: 0.8,
    });
    // With what Vision read in the picture (a cut-out screenshot): more certain.
    const withInfo = detectDeviceFramesInFacts(gituar, {
      imageInfo: (key) =>
        key.startsWith("b7f881f2")
          ? { isCutout: true, tags: ["document", "screenshot", "consumer_electronics"] }
          : null,
    });
    expect(withInfo[0]?.confidence).toBe(0.9);
    expect(summariseDeviceFrames(withInfo)).toMatchObject({ used: true, family: "iphone" });
  });

  it("recognises Apple's bezel by its image key, Studio's frame by its name, a masked screen", () => {
    const bezel = DEVICE_FRAMES.find((f) => f.id === "iphone-18-pro-silver-portrait");
    if (!bezel) throw new Error("no frame");
    const found = detectDeviceFramesInFacts(
      facts([
        node({
          id: "1:10",
          name: "Görsel",
          type: "image",
          bounds: { x: 600, y: 300, w: 400, h: 818 },
          fills: [imageFill(bezel.sha1, "fit")],
        }),
        node({
          id: "1:20",
          name: "Cihaz · iPhone 18 Pro Max · Black",
          type: "frame",
          wecraType: "FRAME",
          bounds: { x: 60, y: 300, w: 450, h: 918 },
        }),
        node({
          id: "1:21",
          name: "Ekran",
          parent: "1:20",
          type: "image",
          bounds: { x: 83, y: 320, w: 404, h: 878 },
          fills: [imageFill("aaaa")],
        }),
        node({
          id: "1:30",
          name: "Telefon ekranı",
          type: "frame",
          wecraType: "FRAME",
          clips: true,
          bounds: { x: 300, y: 500, w: 320, h: 690 },
        }),
        node({
          id: "1:31",
          name: "Foto",
          parent: "1:30",
          type: "image",
          bounds: { x: 300, y: 500, w: 320, h: 690 },
          fills: [imageFill("bbbb")],
        }),
      ]),
    );
    expect(found.map((d) => [d.source, d.layerId])).toEqual([
      ["named-layer", "1:20"],
      ["bezel-image", "1:10"],
      ["clipped-screen", "1:30"],
    ]);
    expect(found[0]).toMatchObject({
      model: "iPhone 18 Pro Max",
      colour: "Black",
      frameId: "iphone-18-pro-max-black-portrait",
    });
    expect(found[1]).toMatchObject({ frameId: bezel.id, colour: "Silver" });
  });

  it("leaves ordinary photos alone", () => {
    const found = detectDeviceFramesInFacts(
      facts([
        node({
          id: "2:1",
          name: "Ürün fotoğrafı",
          type: "image",
          bounds: { x: 100, y: 300, w: 500, h: 900 },
          fills: [imageFill("cccc")],
        }),
        node({
          id: "2:2",
          name: "Arka plan",
          type: "image",
          bounds: { x: 0, y: 0, w: 1080, h: 1350 },
          fills: [imageFill("dddd")],
        }),
      ]),
      { imageInfo: () => ({ isCutout: false, tags: ["food"] }) },
    );
    expect(found).toEqual([]);
    expect(summariseDeviceFrames(found).used).toBe(false);
  });

  it("reads a code slide's run record and a canvas slide's facts from the stored HTML", () => {
    const record = JSON.stringify({
      texts: [],
      images: [
        {
          id: "device",
          name: "iphone-18-pro-black-portrait",
          kind: "device",
          rect: { x: 0, y: 0, w: 1, h: 1 },
          fit: "contain",
        },
      ],
      slots: [],
      fonts: [],
    }).replace(/"/g, "&quot;");
    const code = `<html><head><meta name="studio:code-record" content="${record}"></head><body><img src="/media/x.png"></body></html>`;
    expect(detectDeviceFramesInSlide(code)[0]?.frameId).toBe("iphone-18-pro-black-portrait");
    expect(detectDeviceFramesInSlide("<html><body><p>Merhaba</p></body></html>")).toEqual([]);
  });
});
