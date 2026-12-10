import { describe, expect, it } from "vitest";
import {
  cropBox,
  cropTransform,
  placedBox,
  resizedBox,
} from "../../src/renderer/features/post-editor/wecra/crop.tsx";

const layer = { w: 1080, h: 1440 };

describe("resim kırpma geometrisi", () => {
  it("Fill'den Crop'a geçince resim olduğu gibi kalır (taşan kısım ortalı)", () => {
    // A 4:3 picture covers a 3:4 layer: its height fits, its sides hang over equally.
    const box = placedBox("FILL", layer, { w: 2000, h: 1500 });
    expect(box).toEqual({ x: -420, y: 0, w: 1920, h: 1440 });
    const fit = placedBox("FIT", layer, { w: 2000, h: 1500 });
    expect(fit).toEqual({ x: 0, y: 315, w: 1080, h: 810 });
  });

  it("kutu ↔ dönüşüm gidiş dönüşü aynı kutuyu verir", () => {
    const box = { x: -420, y: 30, w: 1920, h: 1440 };
    const t = cropTransform(box, layer);
    // The layer's left edge shows the picture 420 / 1920 in.
    expect(t.m02).toBeCloseTo(420 / 1920, 6);
    expect(t.m00).toBeCloseTo(1080 / 1920, 6);
    const back = cropBox(t, layer);
    expect(back.x).toBeCloseTo(box.x, 6);
    expect(back.y).toBeCloseTo(box.y, 6);
    expect(back.w).toBeCloseTo(box.w, 6);
    expect(back.h).toBeCloseTo(box.h, 6);
  });

  it("köşeden boyutlandırma: karşı köşe sabit, oran korunur", () => {
    const start = { x: 0, y: 0, w: 400, h: 300 };
    const grown = resizedBox(start, "se", { x: 800, y: 500 });
    expect(grown).toEqual({ x: 0, y: 0, w: 800, h: 600 });
    const fromTopLeft = resizedBox(start, "nw", { x: 200, y: 150 });
    expect(fromTopLeft).toEqual({ x: 200, y: 150, w: 200, h: 150 });
  });
});
