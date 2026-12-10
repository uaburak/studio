// A post's stages in the chat (2026-12-10, Burak's Figma "Sohbette üretim akışı"): which stage is
// at work, and the Wecra design without its picture (its placeholder taken out of its render, its
// fades kept) to draw over the picture's place.
import type { Job } from "@studio/contract";
import { describe, expect, it } from "vitest";
import { keyOut, rowFills, slotFills } from "../../src/renderer/lib/design-overlay.ts";
import { postStage } from "../../src/renderer/lib/turns.ts";

const canvas = (fills: unknown[]) => {
  const json = JSON.stringify({ v: 1, editor: "wecra", frame: { id: "f", fills } });
  const attr = json.replace(/&/g, "&amp;").replace(/"/g, "&quot;");
  return `<!doctype html><html><head><meta name="studio:canvas" content="${attr}"></head></html>`;
};

const FADE = {
  type: "gradient",
  kind: "linear",
  stops: [
    { color: "#FFFFFF", opacity: 1, position: 0 },
    { color: "#FFFFFF", opacity: 0, position: 0.5 },
    { color: "#000000", opacity: 0, position: 0.5 },
    { color: "#000000", opacity: 1, position: 1 },
  ],
  opacity: 1,
};
const PLACEHOLDER = { type: "solid", color: "#8C9189", opacity: 1 };

describe("slotFills", () => {
  it("reads the placeholder and the fades of an empty frame", () => {
    const fills = slotFills(canvas([PLACEHOLDER, FADE]));
    expect(fills?.base).toEqual({ r: 0x8c, g: 0x91, b: 0x89 });
    expect(fills?.fades).toHaveLength(1);
  });

  it("is null once the picture is in, and for a slide that is no Wecra slide", () => {
    expect(slotFills(canvas([{ type: "image", image: "abc" }, FADE]))).toBeNull();
    expect(slotFills("<html><body><main data-artboard></main></body></html>")).toBeNull();
    expect(slotFills(canvas([{ ...PLACEHOLDER, opacity: 0.5 }, FADE]))).toBeNull();
  });
});

describe("rowFills", () => {
  it("is the placeholder under the fades, and the fades alone", () => {
    const fills = slotFills(canvas([PLACEHOLDER, FADE]));
    if (!fills) throw new Error("no fills");
    const top = rowFills(fills, 0);
    expect(top.frame).toEqual({ r: 255, g: 255, b: 255 });
    expect(top.alpha).toBe(1);
    const middle = rowFills(fills, 0.5);
    expect(middle.frame).toEqual({ r: 0x8c, g: 0x91, b: 0x89 });
    expect(middle.alpha).toBe(0);
  });
});

describe("keyOut", () => {
  it("makes the frame's own pixels the fades alone and keeps the design", () => {
    const fills = slotFills(canvas([PLACEHOLDER]));
    if (!fills) throw new Error("no fills");
    // Two pixels: the placeholder, then a black text pixel.
    const data = new Uint8ClampedArray([0x8c, 0x91, 0x89, 255, 0, 0, 0, 255]);
    const share = keyOut(data, 2, 1, fills);
    expect(share).toBe(0.5);
    expect(data[3]).toBe(0);
    expect(Array.from(data.slice(4))).toEqual([0, 0, 0, 255]);
  });
});

const job = (type: string, status: Job["status"]) => ({ id: type, type, status }) as Job;

describe("postStage", () => {
  it("is the first stage with work, in their order", () => {
    expect(postStage([job("content.generate", "running")])).toBe("design");
    expect(
      postStage([job("content.generate", "succeeded"), job("image.generate", "running")]),
    ).toBe("picture");
    expect(
      postStage([
        job("content.generate", "succeeded"),
        job("image.generate", "queued"),
        job("content.check", "running"),
      ]),
    ).toBe("picture");
    expect(postStage([job("image.generate", "succeeded"), job("canvas.apply", "running")])).toBe(
      "checks",
    );
    expect(postStage([job("content.check", "succeeded")])).toBeNull();
  });
});
