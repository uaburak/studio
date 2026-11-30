// Wecra araçları (scripts/wecra-araclari/cekirdek.ts) Wecra'nın gerçek motoruyla, başsız: bir
// Wecra dosyasındaki tek karenin ve panodaki (Figma zarfında) tek karenin düzenlenebilir Wecra
// belgesine (`.wecra`) çevrilmesi — katman ağacı ve sırası, metinler, karenin görsel dolgusu
// ("ürün + arka plan tek görsel, frame fill": ayrıştırılmaz), görsel baytları (pakette ya da eksik
// olarak raporlanır), slayt HTML'inin render yer tutucuları. Gerçek marka verisi yok.
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { readZip } from "@shared/fig/zip";
import { decodeMessage } from "@shared/schema/codec";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { EditorController } from "@/editor/controller";
import { memoryDocumentSource } from "@/editor/documentSource";
import { encodeClipboardKiwi } from "@/editor/model/clipboard";
import { Engine } from "@/engine/Engine";
import { EngineStore } from "@/engine/EngineStore";
import { BUNDLED_FACES, fonts } from "@/engine/fonts";
import { messageToEngine } from "@/store/engineMessage";
import {
  arkaPlanGorseli,
  figmaPanosuMu,
  figmaPanosundanKare,
  figmaTarifindenKare,
  gorselBoyasi,
  gradyanBoyasi,
  katmanAgaci,
  RENDER_SHA256,
  RENDER_SRC,
  wecraDosyasindanKare,
} from "../../scripts/wecra-araclari/cekirdek.ts";
import { karelerOku } from "../../scripts/wecra-araclari/run.mjs";
import { WecraFiles } from "../../src/main/wecra-files.ts";
import { decodeBundle } from "../../src/renderer/features/post-editor/wecra/bundle.ts";
import { FILE_KEY, PAGE_ID, PHOTO, sha1Bytes, writeFixtureWorkspace } from "../wecra-fixture.ts";

const INTER = resolve(
  import.meta.dirname,
  "../../src/renderer/vendor/wecra-editor/src/renderer/src/engine/fonts/InterVariable.ttf",
);
const sha1 = (b: Uint8Array) => createHash("sha1").update(b).digest("hex");

let root: string;
beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), "studio-wecra-araclari-"));
  writeFixtureWorkspace(join(root, "Workspace"), sha1);
  const ttf = new Uint8Array(readFileSync(INTER));
  fonts.setSource({ list: async () => BUNDLED_FACES, read: async () => ttf });
});
afterAll(() => rmSync(root, { recursive: true, force: true }));

const g = (localID: number, sessionID = 7) => ({ sessionID, localID });
const at = (x: number, y: number) => ({ m00: 1, m01: 0, m02: x, m10: 0, m11: 1, m12: y });
const BG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 3, 1, 4, 1, 5]);

/** Bir post karesi: dolgusu tek görsel (Nano Banana ürün + arka plan), üstünde örtü, metin, logo. */
function postDocument() {
  const node = (n: Record<string, unknown>) => ({ phase: "CREATED", ...n });
  return {
    type: "NODE_CHANGES",
    sessionID: 0,
    nodeChanges: [
      node({ guid: g(0, 0), type: "DOCUMENT", name: "Document" }),
      node({
        guid: g(1),
        type: "CANVAS",
        name: "Post",
        parentIndex: { guid: g(0, 0), position: "a" },
      }),
      node({
        guid: g(2, 0),
        type: "CANVAS",
        name: "Internal Only Canvas",
        parentIndex: { guid: g(0, 0), position: "~" },
        internalOnly: true,
      }),
      node({
        guid: g(10),
        type: "FRAME",
        name: "44",
        parentIndex: { guid: g(1), position: "a" },
        size: { x: 1080, y: 1440 },
        transform: at(0, 0),
        fillPaints: [
          {
            type: "IMAGE",
            image: { hash: sha1Bytes(sha1(BG)) },
            imageScaleMode: "FILL",
            opacity: 1,
            visible: true,
          },
        ],
      }),
      node({
        guid: g(11),
        type: "RECTANGLE",
        name: "Rectangle 1",
        parentIndex: { guid: g(10), position: "a" },
        size: { x: 1080, y: 884 },
        transform: at(0, 0),
        fillPaints: [
          { type: "SOLID", color: { r: 0, g: 0, b: 0, a: 1 }, opacity: 0.4, visible: true },
        ],
      }),
      node({
        guid: g(12),
        type: "TEXT",
        name: "POTASIOL",
        parentIndex: { guid: g(10), position: "b" },
        size: { x: 600, y: 90 },
        transform: at(240, 150),
        textData: { characters: "POTASIOL" },
        fontSize: 80,
        fillPaints: [
          { type: "SOLID", color: { r: 1, g: 1, b: 1, a: 1 }, opacity: 1, visible: true },
        ],
      }),
      node({
        guid: g(13),
        type: "VECTOR",
        name: "marka-logo",
        parentIndex: { guid: g(10), position: "c" },
        size: { x: 342, y: 71 },
        transform: at(59, 1313),
        fillPaints: [
          { type: "SOLID", color: { r: 1, g: 1, b: 1, a: 1 }, opacity: 1, visible: true },
        ],
      }),
    ],
  };
}

/** Belgeyi motorda açar, kareyi seçip panoya yazılacak HTML'i (Figma zarfı) üretir. */
async function panoHtml(): Promise<string> {
  const source = memoryDocumentSource(messageToEngine(postDocument() as never), { sessionID: 41 });
  const engine = await Engine.create(null, { sessionID: 41 });
  try {
    expect(engine.load(await source.load())).toBe(0);
    new EditorController(engine, new EngineStore(engine), source);
    engine.setSelection(["7:10"]);
    const bytes = engine.encodeSelectionKiwi();
    expect(bytes).not.toBeNull();
    return encodeClipboardKiwi(bytes as Uint8Array, { fileKey: "test" })["text/html"] as string;
  } finally {
    engine.destroy();
  }
}

describe("Wecra dosyasından tek kare", () => {
  it("yalnızca o kare, görseli pakette, slayt HTML'i render yer tutucularıyla", async () => {
    const files = new WecraFiles({ workspace: join(root, "Workspace"), copies: join(root, "c") });
    const opened = await files.open(FILE_KEY);
    try {
      const b = await wecraDosyasindanKare({
        document: await files.read(opened.copyId, "document"),
        pageId: PAGE_ID,
        frameId: "5:10",
        gorsel: async (h) =>
          opened.images.includes(h) ? files.read(opened.copyId, `image:${h}`) : null,
      });
      expect(b.ad).toBe("01 · Özellik · Akor");
      expect([b.genislik, b.yukseklik]).toEqual([1080, 1350]);
      expect(b.katmanlar[0]).toMatchObject({ d: 0, tur: "FRAME", ad: "01 · Özellik · Akor" });
      expect(b.katmanlar.map((k) => k.ad)).toEqual(expect.arrayContaining(["Fotoğraf", "Başlık"]));
      expect(b.katmanlar.find((k) => k.ad === "Başlık")?.metin).toBe("Akorlar");
      expect(b.gorseller).toEqual([sha1(PHOTO)]);
      expect(b.eksikGorseller).toEqual([]);
      const decoded = decodeBundle(b.paket);
      expect(decoded.meta.slides).toHaveLength(1);
      expect(decoded.images.map.get(sha1(PHOTO))).toEqual(PHOTO);
      expect(b.slaytHtml).toContain(RENDER_SRC);
      expect(b.slaytHtml).toContain(RENDER_SHA256);
    } finally {
      await files.close(opened.copyId);
    }
  });
});

describe("Figma panosundan tek kare", () => {
  it("frame fill = tek görsel: karenin dolgusu olarak kalır, ayrı ürün/arka plan katmanı yok", async () => {
    const html = await panoHtml();
    expect(figmaPanosuMu(html)).toBe(true);
    const b = await figmaPanosundanKare({
      html,
      gorsel: async (h) => (h === sha1(BG) ? BG : null),
    });
    expect(b.ad).toBe("44");
    expect(b.kareDolgusuGorsel).toBe(true);
    expect(b.tamKaplayanGorselKatmanlar).toEqual([]);
    // Sıra: kare, örtü, metin, logo — Figma'daki gibi; fazladan katman yok.
    expect(b.katmanlar.map((k) => [k.d, k.tur, k.ad])).toEqual([
      [0, "FRAME", "44"],
      [1, "RECTANGLE", "Rectangle 1"],
      [1, "TEXT", "POTASIOL"],
      [1, "VECTOR", "marka-logo"],
    ]);
    expect(b.katmanlar[0]?.dolgu).toEqual([`IMAGE:${sha1(BG).slice(0, 8)}`]);
    expect(b.eksikGorseller).toEqual([]);
    const decoded = decodeBundle(b.paket);
    expect(decoded.images.map.get(sha1(BG))).toEqual(BG);
    const names = (
      decodeMessage(readZipDocument(b.paket)) as { nodeChanges: { name?: string }[] }
    ).nodeChanges.map((n) => n.name);
    expect(names).toContain("POTASIOL");
  });

  it("görsel baytı yoksa belge yine yazılır, görsel eksik olarak raporlanır", async () => {
    const b = await figmaPanosundanKare({ html: await panoHtml(), gorsel: async () => null });
    expect(b.eksikGorseller).toEqual([sha1(BG)]);
    expect(decodeBundle(b.paket).meta.slides).toHaveLength(1);
  });

  it("Figma katmanı taşımayan pano reddedilir", async () => {
    expect(figmaPanosuMu("<p>merhaba</p>")).toBe(false);
    await expect(
      figmaPanosundanKare({ html: "<p>x</p>", gorsel: async () => null }),
    ).rejects.toThrow(/Figma katmanı yok/);
  });
});

describe("Figma tarifinden tek kare (pano yokken: Figma MCP tasarım bağlamı)", () => {
  const LOGO = `<svg width="200" height="40" viewBox="0 0 200 40" fill="none" xmlns="http://www.w3.org/2000/svg"><g id="logo"><path d="M0 0H80V40H0Z" fill="#FBBB0E"/><path d="M100 0H200V40H100Z" fill="#FFFFFF"/></g></svg>`;
  const tarif = {
    ad: "44",
    metinRengi: "#FFFFFF",
    dolgu: [
      { tip: "gorsel" as const, sha1: sha1(BG), w: 1, h: 1.185, l: 0, t: 0.0002 },
      {
        tip: "gradient" as const,
        yon: 180 as const,
        duraklar: [
          [0.8, "#000000", 0],
          [1, "#000000", 1],
        ] as [number, string, number][],
      },
    ],
    metinler: [
      { ad: "BAŞLIK", metin: "BAŞLIK", stil: "Bold", boyut: 72, dx: 0, y: 258, buyuk: true, z: 1 },
      { ad: "Alt satır", metin: "Alt satır", stil: "Medium", boyut: 54, dx: 0.5, y: 358, z: 3 },
    ],
    logolar: [{ ad: "venta-logo", svg: "logo.svg", x: 440, y: 128, w: 200, h: 40, z: 2 }],
  };

  it("kare dolgusu tek görsel (+ örtü gradyanı), metinler ve logo ayrı katman, Figma sırasıyla", async () => {
    const b = await figmaTarifindenKare({
      tarif,
      svgOku: () => LOGO,
      gorsel: async (h) => (h === sha1(BG) ? BG : null),
    });
    expect([b.ad, b.genislik, b.yukseklik]).toEqual(["44", 1080, 1440]);
    expect(b.kareDolgusuGorsel).toBe(true);
    expect(b.tamKaplayanGorselKatmanlar).toEqual([]);
    expect(b.katmanlar[0]?.dolgu).toEqual([`IMAGE:${sha1(BG).slice(0, 8)}`, "GRADIENT_LINEAR"]);
    expect(b.katmanlar.filter((k) => k.d === 1).map((k) => [k.tur, k.ad])).toEqual([
      ["TEXT", "BAŞLIK"],
      ["FRAME", "venta-logo"],
      ["TEXT", "Alt satır"],
    ]);
    // Logo, Wecra'nın SVG içe aktarıcısıyla düzenlenebilir vektörler.
    expect(b.katmanlar.filter((k) => k.d >= 2 && k.tur === "VECTOR").length).toBeGreaterThanOrEqual(
      2,
    );
    expect(b.eksikGorseller).toEqual([]);
    expect(decodeBundle(b.paket).images.map.get(sha1(BG))).toEqual(BG);
    expect(b.slaytHtml).toContain('data-font="Matter"');
    expect(b.slaytHtml).toContain("BAŞLIK");
  });

  it("görsel kırpma ve gradyan dönüşümleri", () => {
    const sha = "ab".repeat(20);
    const p = gorselBoyasi({ tip: "gorsel", sha1: sha, w: 1.0409, h: 1.1042, l: -0.0209, t: 0 });
    expect(p.imageScaleMode).toBe("STRETCH");
    expect(p.transform?.m00).toBeCloseTo(1 / 1.0409);
    expect(p.transform?.m02).toBeCloseTo(0.0209 / 1.0409);
    expect(gorselBoyasi({ tip: "gorsel", sha1: sha, cover: true }).imageScaleMode).toBe("FILL");
    const stops: [number, string, number][] = [
      [0.8, "#000000", 0],
      [1, "#000000", 1],
    ];
    // 180°: t = (y - 0.8) / 0.2.
    const g180 = gradyanBoyasi({ tip: "gradient", yon: 180, duraklar: stops });
    const t = (y: number) => g180.transform.m01 * y + g180.transform.m02;
    expect(t(0.8)).toBeCloseTo(0);
    expect(t(1)).toBeCloseTo(1);
    // 0°: aşağıdan yukarı; y = 0.2'de (alttan 0.8) 0, üst kenarda 1.
    const g0 = gradyanBoyasi({ tip: "gradient", yon: 0, duraklar: stops });
    const t0 = (y: number) => g0.transform.m01 * y + g0.transform.m02;
    expect(t0(0.2)).toBeCloseTo(0);
    expect(t0(0)).toBeCloseTo(1);
    expect(g0.stops.map((s) => s.position)).toEqual([0, 1]);
  });

  it("görsel baytı yoksa eksik olarak raporlanır", async () => {
    const b = await figmaTarifindenKare({ tarif, svgOku: () => LOGO, gorsel: async () => null });
    expect(b.eksikGorseller).toEqual([sha1(BG)]);
  });
});

describe("katman ağacı ve arka plan görseli (saf)", () => {
  const k = (id: number, parent: number | null, extra: Record<string, unknown> = {}) => ({
    guid: g(id),
    ...(parent === null
      ? {}
      : { parentIndex: { guid: g(parent), position: String(extra.pos ?? "a") } }),
    ...extra,
  });
  it("kardeş sırası konuma göre; bilinmeyen tür ve kaldırılmış düğüm sorun çıkarmaz", () => {
    const nodes = [
      k(1, null, { type: "FRAME", name: "Kare", size: { x: 100, y: 100 } }),
      k(3, 1, { type: "TEXT", name: "B", pos: "b", textData: { characters: "ikinci" } }),
      k(2, 1, { type: "WIDGET_X", name: "A", pos: "a" }),
      k(4, 1, { type: "TEXT", name: "Silinen", pos: "c", phase: "REMOVED" }),
    ];
    expect(katmanAgaci(nodes, "7:1").map((x) => [x.d, x.tur, x.ad, x.metin])).toEqual([
      [0, "FRAME", "Kare", undefined],
      [1, "WIDGET_X", "A", undefined],
      [1, "TEXT", "B", "ikinci"],
    ]);
    expect(katmanAgaci(nodes, "9:9")).toEqual([]);
  });
  it("kareyi tümüyle kaplayan görsel katman (Figma'daki 'image 5') bulunur", () => {
    const img = { type: "IMAGE", visible: true, image: { hash: [1, 2, 3] } };
    const nodes = [
      k(1, null, { type: "FRAME", name: "Kare", size: { x: 1080, y: 1440 } }),
      k(2, 1, {
        type: "ROUNDED_RECTANGLE",
        name: "image 5",
        size: { x: 1165, y: 1553 },
        transform: { m02: -47, m12: -43 },
        fillPaints: [img],
      }),
      k(3, 1, {
        type: "ROUNDED_RECTANGLE",
        name: "küçük",
        size: { x: 100, y: 100 },
        transform: { m02: 10, m12: 10 },
        fillPaints: [img],
      }),
    ];
    expect(arkaPlanGorseli(nodes, "7:1")).toEqual({
      kareDolgusuGorsel: false,
      tamKaplayan: ["image 5"],
    });
  });
  it("kare listesi okunur (ad=id)", () => {
    expect(karelerOku("39=1:2, 3:4")).toEqual([{ ad: "39", id: "1:2" }, { id: "3:4" }]);
  });
});

function readZipDocument(paket: Uint8Array): Uint8Array {
  // decodeBundle mesajı motor biçimine çevirir; kiwi baytları için paketi yeniden açarız.
  return (readZip(paket).find((e) => e.name === "document.kiwi") as { data: Uint8Array }).data;
}
