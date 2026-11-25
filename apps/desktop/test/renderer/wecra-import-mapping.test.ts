// "Wecra dosyasından aktar" (W3): Wecra frames matched with the brand's posts by the number their
// names start with; carousel extra slides "NN · k/m · …"; what matches nothing reported.
import { describe, expect, it } from "vitest";
import {
  frameNumber,
  type ImportFrame,
  type ImportPost,
  pickPage,
  planImport,
  postNumber,
} from "../../src/renderer/features/wecra-import/mapping.ts";
import { combineDiffs, compareRgba } from "../../src/renderer/features/wecra-import/pixel-diff.ts";

const f = (id: string, name: string, w = 1080, h = 1350, visible = true): ImportFrame => ({
  id,
  name,
  width: w,
  height: h,
  visible,
});
const p = (id: string, title: string, type: ImportPost["type"] = "post"): ImportPost => ({
  id,
  title,
  type,
  status: "scheduled",
});

describe("Wecra import mapping", () => {
  it("reads the numbers of frame names and post titles", () => {
    expect(frameNumber("06 · Özellik · Akora dokun, duy")).toEqual({
      number: 6,
      slide: 1,
      of: null,
    });
    expect(frameNumber("07 · 2/4 · Kapo tablosu")).toEqual({ number: 7, slide: 2, of: 4 });
    expect(frameNumber("15 · 5/5 · C ve Cmaj7")).toEqual({ number: 15, slide: 5, of: 5 });
    expect(frameNumber("X kapak · 1500×500")).toBeNull();
    expect(frameNumber("Kapak · Pro")).toBeNull();
    expect(frameNumber("01 Akorlarla hemen çal")).toBeNull();
    expect(postNumber("03 · Bu haftanın şarkısı · Halil Sezai – Olsun")).toBe(3);
    expect(postNumber("R3 · Ton değiştirme")).toBeNull();
  });

  it("matches by number, orders carousel slides, reports what matches nothing", () => {
    const frames = [
      f("a", "01 · Özellik · Akor kâğıdı"),
      f("b", "06 · Özellik · Akora dokun, duy"),
      f("c", "07 · İpucu · Kapo nasıl çalışır"),
      f("d", "07 · 4/4 · Kapo rehberi"),
      f("e", "07 · 3/4 · Bm barresiz"),
      f("g", "07 · 2/4 · Kapo tablosu"),
      f("h", "X kapak · 1500×500", 1500, 500),
    ];
    const posts = [
      p("p6", "06 · Özellik · Akora dokun, duy"),
      p("p7", "07 · İpucu · Kapo", "carousel"),
      p("r3", "R3 · Ton değiştirme", "reel"),
      p("p9", "09 · Pro · Reklamsız"),
    ];
    const plan = planImport(frames, posts);
    expect(
      plan.matches.map((m) => [m.number, m.post.id, m.frames.map((x) => x.id), m.problem]),
    ).toEqual([
      ["06", "p6", ["b"], null],
      ["07", "p7", ["c", "g", "e", "d"], null],
    ]);
    expect(plan.unmatchedFrames.map((x) => [x.id, x.reason])).toEqual([
      ["h", "Adında post numarası yok."],
      ["a", "01 numaralı post yok."],
    ]);
    expect(plan.unmatchedPosts.map((x) => [x.id, x.reason])).toEqual([
      ["r3", "Başlığında numara yok."],
      ["p9", "Wecra sayfasında 09 yok."],
    ]);
  });

  it("says why frames can't be a post's version as they are", () => {
    const one = (frames: ImportFrame[], type: ImportPost["type"] = "carousel") =>
      planImport(frames, [p("x", "02 · İpucu", type)]).matches[0]?.problem;
    expect(one([f("a", "02 · İpucu"), f("b", "02 · 3/3 · c")])).toMatch(/2\. kare yok/);
    expect(one([f("a", "02 · İpucu"), f("b", "02 · 2/3 · b")])).toMatch(/3\. kare yok/);
    expect(one([f("a", "02 · İpucu"), f("b", "02 · 2/2 · b", 1080, 1080)])).toMatch(/aynı ölçüde/);
    expect(one([f("a", "02 · İpucu"), f("b", "02 · 2/2 · b", 1080, 1350, false)])).toMatch(/gizli/);
    expect(one([f("a", "02 · İpucu"), f("b", "02 · 2/2 · b")], "post")).toMatch(/tek kare/);
    expect(one([f("a", "02 · İpucu")])).toMatch(/en az 2/);
    expect(one([f("a", "02 · İpucu")], "reel")).toMatch(/Reels/);
    expect(one([f("a", "02 · İpucu"), f("b", "02 · 2/2 · b")])).toBeNull();
    // Two posts of one number: neither is guessed.
    const two = planImport([f("a", "05 · a")], [p("x", "05 · a"), p("y", "05 · b")]);
    expect(two.matches).toEqual([]);
    expect(two.unmatchedPosts).toHaveLength(2);
    expect(two.unmatchedFrames[0]?.reason).toMatch(/birden çok post/);
  });

  it("picks the page with the most numbered frames unless one is named", () => {
    const pages = [
      { id: "0:1", name: "Appstore", frames: [f("a", "01 Akorlarla hemen çal")] },
      { id: "5:1", name: "Sosyal medya", frames: [f("b", "01 · a"), f("c", "02 · b")] },
    ];
    expect(pickPage(pages)?.id).toBe("5:1");
    expect(pickPage(pages, "appstore")?.id).toBe("0:1");
    expect(pickPage(pages, "0:1")?.id).toBe("0:1");
    expect(pickPage(pages, "Yok")).toBeNull();
  });

  it("measures the pixel difference over white", () => {
    const white = new Uint8Array([255, 255, 255, 255, 255, 255, 255, 255]);
    const half = new Uint8Array([255, 255, 255, 255, 0, 0, 0, 255]);
    expect(compareRgba(white, white)).toEqual({ meanPercent: 0, changedPercent: 0 });
    expect(compareRgba(white, half)).toEqual({ meanPercent: 50, changedPercent: 50 });
    // A transparent pixel is white.
    expect(compareRgba(white, new Uint8Array([0, 0, 0, 0, 0, 0, 0, 0]))).toEqual({
      meanPercent: 0,
      changedPercent: 0,
    });
    expect(
      combineDiffs([
        { meanPercent: 2, changedPercent: 4 },
        null,
        { meanPercent: 4, changedPercent: 0 },
      ]),
    ).toEqual({
      meanPercent: 3,
      changedPercent: 2,
    });
  });
});
