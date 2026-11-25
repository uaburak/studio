/**
 * The series profile's features and build (docs/PLAN-2026-11-25-seri-instagram.md, S1–S3): the
 * ground of a canvas slide (gradients, full-bleed layers, photos), device frames, the headline,
 * categories from titles and badges, pixel facts of image-only posts, the vision read (parsed,
 * cached per version), and the profile built from a mixed feed.
 */
import type { CanvasFacts, CanvasNode } from "@studio/design-kit/canvas";
import { canvasSlideHtml } from "@studio/design-kit/canvas";
import sharp from "sharp";
import { describe, expect, it } from "vitest";
import { canvasFacts, textOf } from "../../../packages/design-kit/test/canvas-fixture.ts";
import { slideFromCanvas } from "../src/generate/craft/series.ts";
import {
  canvasGround,
  categoryFromBadges,
  categoryFromTitle,
  deviceModel,
  groundClass,
  groundFromImage,
  imageStats,
  parseVisionRead,
  postFeatures,
  type SeriesVisionRead,
  slideFeatures,
} from "../src/generate/craft/series-features.ts";
import {
  computeSeriesProfile,
  isImageOnlySlide,
  type RawSeriesPost,
} from "../src/generate/craft/series-profile-build.ts";

const W = 1080;
const H = 1350;

function frame(facts: CanvasFacts, fills: CanvasFacts["frame"]["fills"]): CanvasFacts {
  const solid = fills.find((f) => f.type === "solid");
  return {
    ...facts,
    frame: { ...facts.frame, fills, background: solid?.type === "solid" ? solid.color : null },
  };
}

const node = (o: Partial<CanvasNode> & Pick<CanvasNode, "id" | "name" | "type">): CanvasNode => ({
  wecraType: "ROUNDED_RECTANGLE",
  parent: null,
  bounds: { x: 0, y: 0, w: 10, h: 10 },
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
  ...o,
});

const imageFill = {
  type: "image",
  image: "c".repeat(40),
  fit: "fill",
  size: null,
  opacity: 1,
} as const;

/** A Gituar-like cover: ground, headline lines, a badge, optionally an iPhone. */
function cover(o: {
  ground: "dark" | "light";
  phone?: boolean;
  lines?: number;
  badge?: string;
}): CanvasFacts {
  const base = canvasFacts((nodes) => [
    node({
      id: "9:1",
      name: "Başlık",
      type: "text",
      wecraType: "TEXT",
      bounds: { x: 72, y: 176, w: 936, h: 119 * (o.lines ?? 2) },
      text: textOf({
        characters: o.lines === 1 ? "Olsun" : "Akora\ndokun",
        size: 100,
        lines: Array.from({ length: o.lines ?? 2 }, (_, i) => ({
          x: 72,
          y: 176 + i * 119,
          w: 400,
          h: 119,
          from: 0,
          to: 5,
        })),
      }),
    }),
    node({
      id: "9:2",
      name: "Sütun adı",
      type: "text",
      wecraType: "TEXT",
      bounds: { x: 870, y: 85, w: 110, h: 31 },
      text: textOf({ characters: o.badge ?? "ÖZELLİK", size: 26 }),
    }),
    node({
      id: "9:3",
      name: "Cihazında çevrimdışı",
      type: "text",
      wecraType: "TEXT",
      bounds: { x: 72, y: 1000, w: 600, h: 40 },
      text: textOf({ characters: "Cihazında çevrimdışı", size: 30 }),
    }),
    ...(o.phone
      ? [
          node({
            id: "9:4",
            name: "iPhone",
            type: "image",
            bounds: { x: -40, y: 440, w: 1160, h: 2095 },
            fills: [imageFill],
          }),
        ]
      : []),
    ...nodes.filter((n) => n.name === "logo"),
  ]);
  return o.ground === "dark"
    ? frame(base, [
        { type: "solid", color: "#0A0A0A", opacity: 1 },
        {
          type: "gradient",
          kind: "radial",
          stops: [
            { color: "#3A3A3C", opacity: 0.9, position: 0 },
            { color: "#3A3A3C", opacity: 0, position: 1 },
          ],
          opacity: 1,
        },
      ])
    : frame(base, [
        {
          type: "gradient",
          kind: "radial",
          stops: [
            { color: "#FFFFFF", opacity: 1, position: 0 },
            { color: "#ECECEE", opacity: 1, position: 1 },
          ],
          opacity: 1,
        },
      ]);
}

describe("series features (S1)", () => {
  it("classifies grounds, gradients and full-bleed layers included", () => {
    expect(groundClass("#0A0A0A")).toBe("dark");
    expect(groundClass("#ECECEE")).toBe("light");
    expect(groundClass("#0A84FF")).toBe("colour");
    expect(groundClass("#3A3A3C")).toBe("dark");
    expect(canvasGround(cover({ ground: "dark" }))).toEqual({ ground: "dark", color: "#0A0A0A" });
    // A gradient-only frame: classified from the composite, its colour the composite.
    expect(canvasGround(cover({ ground: "light" })).ground).toBe("light");
    // A full-bleed picture is a photo ground; a device frame never is.
    const photo = canvasFacts((nodes) => [
      node({
        id: "1",
        name: "Foto",
        type: "image",
        bounds: { x: 0, y: 0, w: W, h: H },
        fills: [imageFill],
      }),
      ...nodes,
    ]);
    expect(canvasGround(photo)).toEqual({ ground: "photo", color: null });
    expect(canvasGround(cover({ ground: "dark", phone: true })).ground).toBe("dark");
  });

  it("finds device frames by layer name (never by a text), and the headline's form and place", () => {
    const phone = cover({ ground: "dark", phone: true });
    const f = slideFeatures(slideFromCanvas(phone), { facts: phone });
    expect(f.device).toEqual({ present: true, model: "iPhone" });
    expect(f.photo).toBe(false);
    expect(f.headline).toEqual({ form: "stack", place: "top" });
    const plain = cover({ ground: "light", lines: 1 });
    const g = slideFeatures(slideFromCanvas(plain), { facts: plain });
    expect(g.device.present).toBe(false); // "Cihazında çevrimdışı" is a text
    expect(g.headline?.form).toBe("single");
    expect(g.badges).toContain("ÖZELLİK");
    // A mockup group named like a device, with the screenshot inside.
    const group = canvasFacts((nodes) => [
      node({
        id: "g",
        name: "Telefon mockup",
        type: "group",
        wecraType: "GROUP",
        bounds: { x: 300, y: 300, w: 480, h: 980 },
      }),
      node({
        id: "s",
        name: "Ekran görüntüsü",
        type: "image",
        parent: "g",
        bounds: { x: 320, y: 320, w: 440, h: 940 },
        fills: [imageFill],
      }),
      ...nodes,
    ]);
    expect(slideFeatures(slideFromCanvas(group), { facts: group }).device.present).toBe(true);
    expect(deviceModel("iPhone 17 Pro Max çerçeve")).toBe("iPhone 17 Pro Max");
  });

  it("reads the category from a numbered title or a badge naming a known category", () => {
    expect(categoryFromTitle("06 · Özellik · Akora dokun, duy")).toBe("Özellik");
    expect(categoryFromTitle("R3 · Reels · Ton değiştirme")).toBe("Reels");
    expect(categoryFromTitle("Akora Dokun, Sesini Duy")).toBeNull();
    expect(categoryFromTitle("Kapo · nasıl · çalışır")).toBeNull();
    const cats = [
      { key: "ozellik", label: "Özellik" },
      { key: "bu haftanin sarkisi", label: "Bu haftanın şarkısı" },
    ];
    expect(categoryFromBadges(["Gituar", "ÖZELLİK"], cats)).toBe("Özellik");
    expect(categoryFromBadges(["• BU HAFTA"], cats)).toBe("Bu haftanın şarkısı");
    expect(categoryFromBadges(["Em", "G"], cats)).toBeNull();
  });

  it("reads an image-only post's ground from its pixels", async () => {
    const flat = await sharp({
      create: { width: 270, height: 338, channels: 3, background: "#F2F2F3" },
    })
      .composite([
        {
          input: await sharp({
            create: { width: 150, height: 60, channels: 3, background: "#111111" },
          })
            .png()
            .toBuffer(),
          left: 60,
          top: 120,
        },
      ])
      .png()
      .toBuffer();
    const stats = await imageStats(new Uint8Array(flat));
    expect(stats && groundFromImage(stats)).toMatchObject({ ground: "light" });
    // A busy picture (coarse patches of very different colours, as a photo's edge has).
    const noise = Buffer.alloc(270 * 338 * 3);
    const palette = [
      [20, 40, 30],
      [230, 200, 150],
      [90, 140, 210],
      [250, 250, 245],
      [60, 30, 20],
    ];
    for (let y = 0; y < 338; y++)
      for (let x = 0; x < 270; x++) {
        const c = palette[
          (Math.floor(x / 24) * 3 + Math.floor(y / 24) * 7) % palette.length
        ] as number[];
        noise.set(c, (y * 270 + x) * 3);
      }
    const photo = await sharp(noise, { raw: { width: 270, height: 338, channels: 3 } })
      .png()
      .toBuffer();
    const ps = await imageStats(new Uint8Array(photo));
    expect(ps && groundFromImage(ps).ground).toBe("photo");
    expect(await imageStats(new Uint8Array([1, 2, 3]))).toBeNull();
  });

  it("accepts only a well-formed vision read", () => {
    expect(parseVisionRead({ ground: "dark" })).toBeNull();
    expect(
      parseVisionRead({
        ground: "light",
        device: true,
        deviceModel: "iPhone",
        photo: false,
        headlineForm: "stack",
        headlinePlace: "top",
        textAmount: "low",
        badge: " ÖZELLİK ",
      }),
    ).toMatchObject({ device: true, badge: "ÖZELLİK", headlineForm: "stack" });
  });

  it("builds the record of a canvas post", () => {
    const facts = cover({ ground: "dark", phone: true });
    const f = postFeatures({
      contentId: "c1",
      version: 2,
      title: "06 · Özellik · Akora dokun, duy",
      type: "post",
      status: "scheduled",
      at: "2026-11-30T17:00:00.000Z",
      dated: true,
      slides: 1,
      thumbnailAssetId: "a1",
      archetype: null,
      measured: slideFromCanvas(facts),
      facts,
    });
    expect(f).toMatchObject({
      source: "canvas",
      ground: "dark",
      device: { present: true },
      category: "Özellik",
      categorySource: "title",
      vision: false,
    });
  });
});

describe("series profile build (S1–S3)", () => {
  const html = (facts: CanvasFacts) =>
    canvasSlideHtml({ facts, src: "/media/x.png", sha256: "0".repeat(64) });
  const imageHtml =
    '<!doctype html><html><body><main data-artboard><img data-layer="image" data-type="image" src="/media/x.jpg"></main></body></html>';

  function feed(): RawSeriesPost[] {
    const cats = ["Topluluk", "İlham", "Özellik", "İpucu"];
    const posts: RawSeriesPost[] = Array.from({ length: 12 }, (_, i) => {
      const category = cats[i % 4] as string;
      const facts = cover({
        ground: i % 2 ? "dark" : "light",
        phone: category === "Özellik",
        badge: category.toLocaleUpperCase("tr-TR"),
      });
      return {
        contentId: `c${String(i + 1).padStart(2, "0")}`,
        version: 1,
        title: `${String(i + 2).padStart(2, "0")} · ${category} · Konu`,
        type: "post",
        status: "scheduled",
        at: new Date(Date.UTC(2026, 11, 1 + i, 17)).toISOString(),
        dated: true,
        caption: null,
        pillar: null,
        archetype: null,
        slides: [{ html: html(facts), width: W, height: H, renderedAssetId: `r${i}` }],
      };
    });
    // The oldest post is an image-only one (a manual image): pixels + vision.
    posts.unshift({
      contentId: "c00",
      version: 3,
      title: "01 · Topluluk · Eski post",
      type: "post",
      status: "published",
      at: "2026-11-30T17:00:00.000Z",
      dated: true,
      caption: null,
      pillar: null,
      archetype: null,
      slides: [{ html: imageHtml, width: W, height: H, renderedAssetId: "img" }],
    });
    // Stories and reels are not part of the feed.
    posts.push({ ...(posts[1] as RawSeriesPost), contentId: "story", type: "story" });
    return posts;
  }

  it("measures canvas covers, reads image-only ones by pixels and vision, finds the rhythm", async () => {
    expect(isImageOnlySlide(imageHtml)).toBe(true);
    const dark = new Uint8Array(
      await sharp({ create: { width: 100, height: 125, channels: 3, background: "#0B0B0B" } })
        .png()
        .toBuffer(),
    );
    let visionCalls = 0;
    const vision = async (): Promise<SeriesVisionRead> => {
      visionCalls++;
      return {
        ground: "dark",
        device: false,
        deviceModel: null,
        photo: false,
        headlineForm: "stack",
        headlinePlace: "top",
        textAmount: "medium",
        badge: null,
      };
    };
    const built = await computeSeriesProfile(feed(), {
      image: async (id) => (id === "img" ? dark : null),
      vision,
    });
    const { profile } = built;
    expect(profile.posts).toHaveLength(13);
    expect(profile.posts[0]).toMatchObject({
      contentId: "c00",
      source: "image",
      ground: "dark",
      vision: true,
      category: "Topluluk",
    });
    expect(built.visionCalls).toBe(1);
    const ground = profile.rhythm.find((r) => r.attribute === "ground");
    expect(ground).toMatchObject({ kind: "alternate", confidence: 1 });
    expect(profile.families.find((f) => f.id === "device")?.count).toBe(3);
    expect(profile.rhythm.find((r) => r.category === "Özellik")?.sequence).toEqual(["device"]);

    // A recompute keeps the vision read of an unchanged version (no second call).
    const again = await computeSeriesProfile(feed(), {
      image: async (id) => (id === "img" ? dark : null),
      vision,
      previous: profile.posts,
    });
    expect(again.visionCalls).toBe(0);
    expect(again.reused).toBe(1);
    expect(visionCalls).toBe(1);
    expect(again.profile.posts[0]?.ground).toBe("dark");
  });
});
