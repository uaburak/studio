// The viewer's zoom on one picture (chat/lightbox.tsx, lightbox-motion.ts, lib/image-decode.ts):
// it starts only once the full picture is decoded, never swaps its source on the way, moves with
// `transform` / `opacity` (and the clip's corners) only, and decodes ahead just a few pictures.
import { act, fireEvent, render, screen } from "@testing-library/react";
import { MotionGlobalConfig } from "motion/react";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { DECODE_WAIT_MS, Lightbox } from "../../src/renderer/components/chat/lightbox.tsx";
import { progressAt, springTrack } from "../../src/renderer/components/chat/lightbox-motion.ts";
import {
  DECODE_LIMIT,
  decodeAhead,
  decodedUrls,
  decodeOnHover,
  HOVER_DELAY_MS,
  isDecoded,
  resetDecoded,
} from "../../src/renderer/lib/image-decode.ts";
import { type Frame, frameTransforms, viewerFrame } from "../../src/renderer/lib/lightbox.ts";
import { useAppStore } from "../../src/renderer/state/app-store.ts";
import { shownBox, stubAnimate, stubDecode } from "./waapi-stub.ts";

const full = (i: number) => `https://media.test/p${i}-1280.webp`;
const tileSrc = (i: number) => `https://media.test/p${i}-640.webp`;
const IMAGES = Array.from({ length: 5 }, (_, i) => ({
  assetId: `p${i}`,
  url: full(i),
  preview: tileSrc(i),
  width: 1080,
  height: 1350,
  caption: `Post ${i + 1}`,
}));

function rect(x: number, y: number, width: number, height: number): DOMRect {
  return {
    x,
    y,
    left: x,
    top: y,
    width,
    height,
    right: x + width,
    bottom: y + height,
    toJSON: () => ({}),
  };
}

/** A Profil-like grid: 3:4 tiles, the picture covering each. */
function Tiles() {
  return (
    <ul>
      {IMAGES.map((image, i) => (
        <li key={image.assetId}>
          <img data-tile={i} src={tileSrc(i)} alt="" />
        </li>
      ))}
    </ul>
  );
}
const tile = (i: number) => document.querySelector(`[data-tile="${i}"]`) as HTMLImageElement;
const root = () => document.querySelector("[data-lightbox-root]") as HTMLElement | null;
const frame = () => screen.getByTestId("lightbox-frame");
const pictures = () => Array.from(frame().querySelectorAll("img"));

function open(index: number) {
  for (const [i] of IMAGES.entries())
    tile(i).getBoundingClientRect = () =>
      rect(40 + (i % 3) * 322, 24 + Math.floor(i / 3) * 429, 320, 427);
  act(() =>
    useAppStore.getState().openLightbox({ images: IMAGES, index, sourceOf: (i) => tile(i) }),
  );
}

let waapi: ReturnType<typeof stubAnimate>;
let decode: ReturnType<typeof stubDecode>;

beforeAll(() => {
  MotionGlobalConfig.skipAnimations = true;
});
afterAll(() => {
  MotionGlobalConfig.skipAnimations = false;
});
beforeEach(() => {
  resetDecoded();
  waapi = stubAnimate();
  decode = stubDecode();
});
afterEach(async () => {
  act(() => useAppStore.setState({ lightbox: null }));
  await act(async () => waapi.finishAll());
  waapi.restore();
  decode.restore();
});

describe("frame geometry", () => {
  const layout = { x: 427, y: 64, width: 586, height: 732.5 };

  it("shows a frame with the clip box and an evenly scaled picture covering it", () => {
    // A 3:4 tile of a 4:5 picture: the crop is the tile's.
    const box: Frame = { x: 362, y: 453, width: 320, height: 427, radius: [0, 0, 0, 0] };
    const t = frameTransforms(layout, box);
    const [tx, ty, sx, sy] = (/translate\((.+)px, (.+)px\) scale\((.+), (.+)\)/.exec(t.clip) ?? [])
      .slice(1)
      .map(Number);
    // The clip box lands on the frame's box.
    expect(layout.x + (tx ?? 0)).toBeCloseTo(box.x, 2);
    expect(layout.y + (ty ?? 0)).toBeCloseTo(box.y, 2);
    expect(layout.width * (sx ?? 0)).toBeCloseTo(box.width, 2);
    expect(layout.height * (sy ?? 0)).toBeCloseTo(box.height, 2);
    // The picture, inside it, is scaled evenly on screen (no stretch) and covers the box, centred.
    const [u, v, psx, psy] = (
      /translate\((.+)px, (.+)px\) scale\((.+), (.+)\)/.exec(t.picture) ?? []
    )
      .slice(1)
      .map(Number);
    const scaleX = (sx ?? 0) * (psx ?? 0);
    const scaleY = (sy ?? 0) * (psy ?? 0);
    expect(scaleX).toBeCloseTo(scaleY, 3);
    expect(scaleX).toBeCloseTo(t.scale, 3);
    const left = box.x + (u ?? 0) * (sx ?? 0);
    const top = box.y + (v ?? 0) * (sy ?? 0);
    expect(left).toBeLessThanOrEqual(box.x + 0.01);
    expect(top).toBeLessThanOrEqual(box.y + 0.01);
    expect(left + layout.width * scaleX).toBeGreaterThanOrEqual(box.x + box.width - 0.01);
    expect(top + layout.height * scaleY).toBeGreaterThanOrEqual(box.y + box.height - 0.01);
    expect(left + (layout.width * scaleX) / 2).toBeCloseTo(box.x + box.width / 2, 2);
  });

  it("keeps the corners round on screen and lands on identity", () => {
    const box: Frame = { x: 100, y: 100, width: 200, height: 300, radius: [12, 12, 0, 0] };
    const t = frameTransforms(layout, box);
    const [rx, ry] = t.radius[0].split(" ").map((s) => Number.parseFloat(s));
    expect((rx ?? 0) * (box.width / layout.width)).toBeCloseTo(12, 3);
    expect((ry ?? 0) * (box.height / layout.height)).toBeCloseTo(12, 3);
    expect(t.radius[2]).toBe("0px 0px");
    const rest = frameTransforms(layout, viewerFrame(layout));
    expect(rest.clip).toBe("translate(0px, 0px) scale(1, 1)");
    expect(rest.picture).toBe("translate(0px, 0px) scale(1, 1)");
  });

  it("samples springs from 0 to 1 (motion's own curve)", () => {
    const track = springTrack({ visualDuration: 0.24, bounce: 0 });
    expect(track.points[0]).toBe(0);
    expect(track.points.at(-1)).toBe(1);
    expect(track.ms).toBeGreaterThan(150);
    expect(track.ms).toBeLessThan(1200);
    for (let i = 1; i < track.points.length; i++)
      expect(track.points[i] ?? 0).toBeGreaterThanOrEqual((track.points[i - 1] ?? 0) - 1e-9);
    expect(progressAt(track, track.ms / 2)).toBeGreaterThan(0.5);
  });
});

describe("the zoom starts on the full picture", () => {
  it("does not start before the full picture is decoded, then starts on it", async () => {
    render(
      <>
        <Tiles />
        <Lightbox />
      </>,
    );
    open(2);
    // Waiting: nothing shows, nothing moves, the thumbnail stays.
    expect(root()).not.toHaveAttribute("data-started");
    expect(root()?.style.visibility).toBe("hidden");
    expect(tile(2).style.visibility).toBe("");
    expect(waapi.calls).toHaveLength(0);
    expect(decode.requested).toContain(full(2));
    await act(async () => decode.resolve(full(2)));
    expect(root()).toHaveAttribute("data-started");
    expect(tile(2).style.visibility).toBe("hidden");
    // The full picture alone, from the first frame; its flight starts at the thumbnail.
    expect(pictures().map((p) => p.getAttribute("src"))).toEqual([full(2)]);
    expect(frame().querySelector("[data-lightbox-preview]")).toBeNull();
    expect(pictures()[0]?.getAttribute("decoding")).toBe("sync");
    const box = shownBox(frame());
    expect(box.x).toBeCloseTo(40 + 2 * 322, 1);
    expect(box.width).toBeCloseTo(320, 1);
    expect(waapi.calls.some((c) => c.el === frame())).toBe(true);
  });

  it("opens at once on a picture decoded ahead (hovered)", async () => {
    render(
      <>
        <Tiles />
        <Lightbox />
      </>,
    );
    const ready = decodeAhead(full(1));
    await act(async () => {
      decode.resolve(full(1));
      await ready;
    });
    expect(isDecoded(full(1))).toBe(true);
    open(1);
    expect(root()).toHaveAttribute("data-started");
    expect(pictures().map((p) => p.getAttribute("src"))).toEqual([full(1)]);
  });

  it("keeps one source from the first frame to the last: open, land, close", async () => {
    render(
      <>
        <Tiles />
        <Lightbox />
      </>,
    );
    open(0);
    await act(async () => decode.resolve(full(0)));
    const picture = pictures()[0];
    expect(picture?.getAttribute("src")).toBe(full(0));
    // Landed: the same element, the same source — nothing swapped in.
    await act(async () => waapi.finishAll());
    expect(pictures()).toEqual([picture]);
    expect(picture?.getAttribute("src")).toBe(full(0));
    // Closing flies the same picture home.
    fireEvent.keyDown(window, { key: "Escape" });
    expect(pictures()).toEqual([picture]);
    expect(frame().querySelector("[data-lightbox-preview]")).toBeNull();
    const home = waapi.calls
      .filter((c) => c.el === frame() && !c.cancelled && "transform" in (c.frames[0] ?? {}))
      .at(-1);
    // From the fitted frame back to the tile (3:4 crop of a 4:5 picture).
    expect(home?.frames[0]?.transform).toBe("translate(0px, 0px) scale(1, 1)");
    expect(home?.frames.at(-1)?.transform).not.toBe("translate(0px, 0px) scale(1, 1)");
    await act(async () => waapi.finishAll());
    expect(root()).toBeNull();
    expect(tile(0).style.visibility).toBe("");
  });

  it("not decoded in time: starts on the thumbnail, the full picture fades in over it", async () => {
    render(
      <>
        <Tiles />
        <Lightbox />
      </>,
    );
    open(3);
    await act(async () => {
      await new Promise((r) => setTimeout(r, DECODE_WAIT_MS + 30));
    });
    expect(root()).toHaveAttribute("data-started");
    const stand = frame().querySelector("[data-lightbox-preview]");
    const sharp = frame().querySelector("[data-lightbox-picture]") as HTMLImageElement;
    expect(stand).toHaveAttribute("src", tileSrc(3));
    expect(sharp.style.opacity).toBe("0");
    await act(async () => decode.resolve(full(3)));
    const fade = waapi.calls.find((c) => c.el === sharp && "opacity" in (c.frames[0] ?? {}));
    expect(fade?.frames.at(-1)?.opacity).toBe("1");
    await act(async () => waapi.finishAll());
    expect(frame().querySelector("[data-lightbox-preview]")).toBeNull();
    expect(frame().querySelector("[data-lightbox-picture]")).toBe(sharp);
    expect(sharp.style.opacity).toBe("1");
  });
});

describe("compositor-only motion", () => {
  it("animates transform, opacity and the clip's corners only; the layout never changes", async () => {
    render(
      <>
        <Tiles />
        <Lightbox />
      </>,
    );
    open(1);
    await act(async () => decode.resolve(full(1)));
    const f = frame();
    const layout = [f.style.left, f.style.top, f.style.width, f.style.height];
    await act(async () => waapi.finishAll());
    expect([f.style.left, f.style.top, f.style.width, f.style.height]).toEqual(layout);
    // Zoom in and out, drag a little (springs back), page, close.
    fireEvent.keyDown(window, { key: " " });
    await act(async () => waapi.finishAll());
    fireEvent.keyDown(window, { key: "Escape" });
    await act(async () => waapi.finishAll());
    fireEvent.pointerDown(f, { pointerId: 1, button: 0, clientX: 600, clientY: 400 });
    fireEvent.pointerMove(f, { pointerId: 1, clientX: 600, clientY: 440 });
    fireEvent.pointerUp(f, { pointerId: 1, clientX: 600, clientY: 440 });
    await act(async () => waapi.finishAll());
    expect([f.style.left, f.style.top, f.style.width, f.style.height]).toEqual(layout);
    await act(async () => decode.resolve(full(2)));
    fireEvent.keyDown(window, { key: "ArrowRight" });
    await act(async () => waapi.finishAll());
    fireEvent.keyDown(window, { key: "Escape" });
    await act(async () => waapi.finishAll());
    const allowed = new Set([
      "transform",
      "opacity",
      "borderTopLeftRadius",
      "borderTopRightRadius",
      "borderBottomRightRadius",
      "borderBottomLeftRadius",
    ]);
    const animated = waapi.properties();
    expect(animated.has("transform")).toBe(true);
    expect(animated.has("opacity")).toBe(true);
    for (const property of animated) expect(allowed).toContain(property);
    // The corners move only while the crop morphs (the open and the close), never on a drag,
    // a zoom or a slide.
    const cornerRuns = waapi.calls.filter((c) => "borderTopLeftRadius" in (c.frames[0] ?? {}));
    expect(cornerRuns.length).toBeLessThanOrEqual(2);
  });
});

describe("decoding ahead", () => {
  it("decodes the shown picture and its two neighbours only", async () => {
    render(
      <>
        <Tiles />
        <Lightbox />
      </>,
    );
    open(2);
    await act(async () => decode.resolve(full(2)));
    expect(new Set(decode.requested)).toEqual(new Set([full(1), full(2), full(3)]));
    // Paging on: the next neighbour joins, the far ones are never asked for.
    await act(async () => decode.resolve(full(3)));
    fireEvent.keyDown(window, { key: "ArrowRight" });
    expect(decode.requested).toContain(full(4));
    expect(decode.requested).not.toContain(full(0));
  });

  it("keeps only the most recent few decoded", async () => {
    const urls = Array.from(
      { length: DECODE_LIMIT + 4 },
      (_, i) => `https://media.test/x${i}.webp`,
    );
    for (const url of urls) void decodeAhead(url);
    expect(decodedUrls()).toEqual(urls.slice(-DECODE_LIMIT));
  });

  it("a tile decodes its picture when the pointer rests on it or presses it", async () => {
    const url = "https://media.test/hover.webp";
    const other = "https://media.test/passed.webp";
    render(
      <>
        <button type="button" {...decodeOnHover(url)}>
          a
        </button>
        <button type="button" {...decodeOnHover(other)}>
          b
        </button>
      </>,
    );
    const [rest, pass] = screen.getAllByRole("button");
    // Passing over a tile decodes nothing.
    fireEvent.pointerEnter(pass as HTMLElement);
    fireEvent.pointerLeave(pass as HTMLElement);
    fireEvent.pointerEnter(rest as HTMLElement);
    expect(decode.requested).toEqual([]);
    await act(async () => {
      await new Promise((r) => setTimeout(r, HOVER_DELAY_MS + 20));
    });
    expect(decode.requested).toEqual([url]);
    // A press decodes at once.
    fireEvent.pointerDown(pass as HTMLElement);
    expect(decode.requested).toEqual([url, other]);
  });
});
