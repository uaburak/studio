import { describe, expect, it } from "vitest";
import type { PostBox } from "../src/index.ts";
import {
  BrandKit,
  BrandKitPut,
  bandLuminance,
  DEFAULT_POST_LAYOUT,
  fitLogoBox,
  flipFadeStops,
  ImageZone,
  PostLayoutTemplate,
  postFadeStops,
  postFooterLogoBoxes,
  postImageZone,
  postThemeFlip,
  postThemeOfTextColor,
  postTopLogoBox,
  resolvePostLayout,
} from "../src/index.ts";

const L = DEFAULT_POST_LAYOUT;
const px = (share: number) => Math.round(share * L.height);

/** The owner's Figma reference: Product name (1 line, 92 px) + Product type (1 line, 57.6 px). */
const productTexts = [
  { x: 60, y: 150, width: 960, height: 92 },
  { x: 60, y: 282, width: 960, height: 57.6 },
];
const footerLogos = [
  { x: 59, y: 1309.5, width: 195, height: 64 },
  { x: 866, y: 1309, width: 154, height: 65 },
];

describe("ürün postu şablonu: varsayılanlar ve markanın değerleri", () => {
  it("varsayılan Figma değerleridir; kitte verilen alanlar üstüne yazar, gerisi kalır", () => {
    expect(resolvePostLayout(null)).toEqual(DEFAULT_POST_LAYOUT);
    const own = resolvePostLayout(
      PostLayoutTemplate.parse({
        styles: { headline: { fontSize: 80, fontFamily: "Archivo" } },
        footer: { y: 1300 },
        zone: { gapTop: 100 },
      }),
    );
    expect(own.styles.headline).toMatchObject({ fontSize: 80, fontFamily: "Archivo" });
    expect(own.styles.headline.fontStyle).toBe("Bold");
    expect(own.styles.productName).toEqual(L.styles.productName);
    expect(own.footer).toMatchObject({ x: 59, y: 1300, width: 961, slots: L.footer.slots });
    expect(own.zone).toEqual({ ...L.zone, gapTop: 100 });
    // A size under the default minimum lowers the minimum (auto shrink never grows a text).
    expect(
      resolvePostLayout({ styles: { subline: { fontSize: 30 } } }).styles.subline.minFontSize,
    ).toBe(30);
  });

  it("marka kiti şablonu isteğe bağlı taşır; null kaldırmak içindir", () => {
    const put = BrandKitPut.parse({ postLayout: { width: 1080, height: 1350 } });
    expect(put.postLayout).toEqual({ width: 1080, height: 1350 });
    expect(BrandKitPut.parse({ postLayout: null }).postLayout).toBeNull();
    expect(BrandKitPut.parse({}).postLayout).toBeUndefined();
    expect(() => BrandKitPut.parse({ postLayout: { width: 10 } })).toThrow();
    const kit = BrandKit.parse({
      brandId: "brand_1",
      logos: [],
      fonts: [],
      palette: [],
      samples: [],
      notes: "",
      updatedAt: null,
    });
    expect(kit.postLayout).toBeUndefined();
  });
});

describe("ürün kutusu (dinamik bölge)", () => {
  it("iki satırlık ürün düzeninde ürün kutusu seri çizgisinden başlar: y 613–1248, kenarlardan 60 px içeride", () => {
    const zone = postImageZone(L, { texts: productTexts, footerLogos });
    expect(ImageZone.parse(zone)).toEqual(zone);
    expect(px(zone.product.top)).toBe(613);
    expect(px(zone.product.bottom)).toBe(1248);
    expect(Math.round(zone.product.left * 1080)).toBe(60);
    expect(Math.round(zone.product.right * 1080)).toBe(1020);
    expect(zone.overlays).toEqual([
      { kind: "text", box: { top: 0.1042, bottom: 0.2358, left: 0, right: 1 } },
      { kind: "logo", box: { top: 0.909, bottom: 0.9542, left: 0, right: 1 } },
    ]);
  });

  it("metin kısa da olsa uzun da olsa ürün kutusu aynı çizgiden başlar (gridde aynı yükseklik)", () => {
    const twoLineName = [
      { x: 60, y: 150, width: 960, height: 184 },
      { x: 60, y: 374, width: 960, height: 57.6 },
    ];
    const zone = postImageZone(L, { texts: twoLineName, footerLogos });
    expect(px(zone.product.top)).toBe(613);
    const short = postImageZone(L, { texts: productTexts, footerLogos });
    expect(short.product).toEqual(zone.product);
  });

  it("üstte hiçbir şey yoksa ürün yukarı genişler; logo yoksa aşağı", () => {
    const textless = postImageZone(L, { texts: [], footerLogos });
    expect(px(textless.product.top)).toBe(60);
    expect(textless.overlays.map((o) => o.kind)).toEqual(["logo"]);
    const bare = postImageZone(L, { texts: [], footerLogos: [] });
    expect(px(bare.product.bottom)).toBe(1380);
    expect(bare.overlays).toEqual([]);
  });

  it("metinsiz düzende üstteki logo bir logo bandıdır", () => {
    const zone = postImageZone(L, {
      texts: [],
      topLogo: { x: 381.5, y: 92, width: 317, height: 104 },
      footerLogos,
    });
    expect(zone.overlays[0]?.kind).toBe("logo");
    expect(px(zone.product.top)).toBe(196 + 120);
  });

  it("çok kalabalık bir postta bile ürüne en az çeyrek kare kalır", () => {
    const zone = postImageZone(L, {
      texts: [{ x: 60, y: 100, width: 960, height: 1000 }],
      footerLogos,
    });
    expect(zone.product.bottom - zone.product.top).toBeGreaterThanOrEqual(0.2499);
  });
});

describe("Fade", () => {
  const edges = { topBottom: 339.6, footerTop: 1309 };

  it("koyu tema: 0 siyah → 0.33 saydam … 0.82 saydam → 1 siyah", () => {
    const stops = postFadeStops(L, "dark", edges);
    expect(stops).toEqual([
      { color: "#000000FF", position: 0 },
      { color: "#00000000", position: 0.3296 },
      { color: "#00000000", position: 0.8201 },
      { color: "#000000FF", position: 1 },
    ]);
  });

  it("açık tema: üstte beyaz (0.38'e kadar), alt geçiş yine siyah, α 0.9", () => {
    const stops = postFadeStops(L, "light", edges);
    expect(stops?.map((s) => s.color)).toEqual([
      "#FFFFFFFF",
      "#FFFFFF00",
      "#00000000",
      "#000000E6",
    ]);
    expect(stops?.[1]?.position).toBeCloseTo(0.38, 2);
  });

  it("üstte bir şey yoksa üst geçiş, logo yoksa alt geçiş, ikisi de yoksa katman yok", () => {
    expect(postFadeStops(L, "dark", { topBottom: null, footerTop: 1309 })).toHaveLength(2);
    expect(postFadeStops(L, "dark", { topBottom: 340, footerTop: null })).toHaveLength(2);
    expect(postFadeStops(L, "dark", { topBottom: null, footerTop: null })).toBeNull();
  });
});

describe("resim yerleştikten sonra tema", () => {
  it("açık planlanan post koyu bir üst bantta koyuya, koyu planlanan parlak bantta açığa döner", () => {
    expect(postThemeFlip("light", 0.05)).toBe("dark");
    expect(postThemeFlip("light", 0.6)).toBeNull();
    expect(postThemeFlip("dark", 0.7)).toBe("light");
    expect(postThemeFlip("dark", 0.3)).toBeNull();
    expect(postThemeFlip("dark", Number.NaN)).toBeNull();
  });

  it("metnin rengi temasını söyler", () => {
    expect(postThemeOfTextColor("#000000")).toBe("light");
    expect(postThemeOfTextColor("#FFFFFF")).toBe("dark");
    expect(postThemeOfTextColor(null)).toBeNull();
  });

  it("bantın ortalama parlaklığı yalnızca bandın piksellerinden ölçülür", () => {
    // 2×4: the top half white, the bottom half black.
    const w = 2;
    const h = 4;
    const data = new Uint8ClampedArray(w * h * 4);
    for (let y = 0; y < h; y++)
      for (let x = 0; x < w; x++) {
        const v = y < 2 ? 255 : 0;
        data.set([v, v, v, 255], (y * w + x) * 4);
      }
    expect(bandLuminance(data, w, h, { top: 0, bottom: 0.5 })).toBeCloseTo(1);
    expect(bandLuminance(data, w, h, { top: 0.5, bottom: 1 })).toBeCloseTo(0);
    expect(bandLuminance(data, w, h, { top: 0, bottom: 1 })).toBeCloseTo(0.5);
  });

  it("Fade'in yalnızca üst renkleri çevrilir; saydamlık ve konumlar kalır", () => {
    const dark = postFadeStops(L, "dark", { topBottom: 339.6, footerTop: 1309 }) ?? [];
    const flipped = flipFadeStops(dark, "light");
    expect(flipped.map((s) => s.color)).toEqual([
      "#FFFFFFFF",
      "#FFFFFF00",
      "#00000000",
      "#000000FF",
    ]);
    expect(flipped.map((s) => s.position)).toEqual(dark.map((s) => s.position));
  });
});

describe("logo yuvaları ve sığdırma", () => {
  it("logo oranıyla sığar: yükseklik kutununki, dar kutuda genişlik; hizaya yaslı", () => {
    const box = { x: 0, y: 0, width: 304, height: 64 };
    const partner = fitLogoBox({ width: 283.82, height: 93.15 }, box, "left");
    expect(partner).toMatchObject({ x: 0, height: 64 });
    expect(partner.width).toBeCloseTo((64 * 283.82) / 93.15, 1);
    const corteva = fitLogoBox({ width: 449.29, height: 89.95 }, box, "right");
    expect(corteva.width).toBe(304);
    expect(corteva.x + corteva.width).toBe(304);
    expect(corteva.y + corteva.height / 2).toBeCloseTo(32, 2);
    expect(fitLogoBox({ width: 0, height: 0 }, box)).toEqual(box);
  });

  it("alt şerit üçe bölünür, logolar çakışmaz; tek logo ortada; üst logo ortalı", () => {
    const all = postFooterLogoBoxes(L, { left: "a", center: "b", right: "c" });
    expect(all.map((b) => b.align)).toEqual(["left", "center", "right"]);
    const [a, b, c] = all.map((x) => x.box) as [PostBox, PostBox, PostBox];
    expect(a.x).toBe(0);
    expect(c.x + c.width).toBe(L.footer.width);
    expect(a.x + a.width).toBeLessThan(b.x);
    expect(b.x + b.width).toBeLessThan(c.x);
    expect(all.map((x) => x.box.height)).toEqual([64, 65, 65]);
    const [alone] = postFooterLogoBoxes(L, { right: "c" });
    expect(alone?.align).toBe("center");
    const top = postTopLogoBox(L);
    expect(top).toMatchObject({ y: L.topLogo.y, height: L.topLogo.height, width: 540, x: 270 });
  });
});
