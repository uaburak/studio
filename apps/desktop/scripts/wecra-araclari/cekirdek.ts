// Wecra araçları (marka paketi, `marka-paketi/<marka>/wecra/`): bir post karesini, Studio'nun
// tuvalinin kaydettiği biçimde, DÜZENLENEBİLİR bir Wecra belgesine (`.wecra` paketi, bundle.ts)
// çevirir — iki kaynaktan:
//
//   1. Sahibin Wecra dosyası (Wecra'nın çalışma alanı, yalnızca okunur: `WecraFiles` önce kopyalar):
//      `canvas.import`'un yaptığı gibi `extractPost` yalnızca o kareyi ve kullandıklarını
//      (bileşen ana kopyaları, stiller, görseller) alır.
//   2. Figma panosu (Figma'da kare seçilip ⌘C): Wecra'nın kendi "Figma'dan yapıştır" yolu
//      (`readClipboard` → `archiveMessage` + `decodeFigmaClipboard`, `.fig` içe aktarması gibi
//      dönüştürülür) boş bir belgeye Wecra motoruyla yapıştırılır (`pasteKiwi`). Görsel baytları
//      panoda yoktur (boyalar görselleri SHA-1 ile anar): yerel bir klasörden (`<sha1>` adlı
//      dosyalar; Figma MCP `download_assets` rawImages / imageHash ile doldurulur) eklenir.
//
// Her iki yolda da belge Wecra'nın motoruna yüklenir (yüklenemeyen belge hata verir: şema
// doğrulaması), karenin "facts"ı (katmanlar, metinler, yazı tipleri, renkler; facts.ts) okunur ve
// Studio'nun tuval sürümü slayt HTML'i (design-kit `canvasSlideHtml`) render yer tutucularıyla
// yazılır: içe aktarma betiği (apps/api/scripts/import-brand-bundle.mjs) render PNG'yi yükleyince
// `__RENDER_SRC__` / `__RENDER_SHA256__` yerine koyar. Ürün + arka plan Nano Banana ile tek görsel
// olarak üretilir ve karenin görsel dolgusudur (ya da kareyi dolduran tek görsel katmanıdır):
// olduğu gibi taşınır, ayrıştırılmaz.
//
// Wecra'nın kodu Studio'ya vendored (gitignored) olduğundan bu modül yalnızca vitest altında,
// motor ortamıyla çalışır (vitest.config.ts, run.mjs).

import { decodeFigmaClipboard, isOwnMeta } from "@shared/fig/figmaClipboard";
import { decodeAnySchema } from "@shared/fig/importFig";
import { decodeMessage, encodeMessage } from "@shared/schema/codec";
import { canvasSlideHtml as kitCanvasSlideHtml } from "@studio/design-kit/canvas";
import { EditorController } from "@/editor/controller";
import { memoryDocumentSource } from "@/editor/documentSource";
import { EMPTY_DOCUMENT } from "@/editor/fixtures";
import { archiveMessage, readClipboard } from "@/editor/model/clipboard";
import { svgToMessage } from "@/editor/model/svgImport";
import { Engine } from "@/engine/Engine";
import { EngineStore } from "@/engine/EngineStore";
import { messageToEngine } from "@/store/engineMessage";
import {
  BundleImages,
  encodeBundle,
  imageHashesIn,
} from "../../src/renderer/features/post-editor/wecra/bundle.ts";
import { slideFacts } from "../../src/renderer/features/post-editor/wecra/facts.ts";
import { slideFrames } from "../../src/renderer/features/post-editor/wecra/save.ts";
import {
  extractPost,
  indexWecraDocument,
} from "../../src/renderer/features/wecra-import/extract.ts";

/** Render yer tutucuları (içe aktarma betiği doldurur). */
export const RENDER_SRC = "__RENDER_SRC__";
export const RENDER_SHA256 = "__RENDER_SHA256__";

export interface Katman {
  /** Derinlik (0: kare). */
  d: number;
  tur: string;
  ad: string;
  /** Görünür dolgular: SOLID, IMAGE:<sha1 ilk 8>, GRADIENT_LINEAR … */
  dolgu: string[];
  metin?: string;
}

export interface WecraBelgesi {
  /** Karenin adı ("44"). */
  ad: string;
  genislik: number;
  yukseklik: number;
  /** `.wecra` paketi (meta.json + document.kiwi + images/). */
  paket: Uint8Array;
  /** Tuval sürümünün slayt HTML'i (render yer tutucularıyla). */
  slaytHtml: string;
  katmanlar: Katman[];
  /** Kullanılan görseller (SHA-1) ve baytı bulunamayanlar. */
  gorseller: string[];
  eksikGorseller: string[];
  /** Karenin kendi dolgusu bir görsel mi (Nano Banana görseli frame fill olarak). */
  kareDolgusuGorsel: boolean;
  /** Kareyi tümüyle kaplayan, görsel dolgulu alt katman adları (Figma'daki "image 5" vb.). */
  tamKaplayanGorselKatmanlar: string[];
  notlar: string[];
}

type KNode = {
  guid?: { sessionID: number; localID: number };
  parentIndex?: { guid?: { sessionID: number; localID: number }; position?: string };
  type?: string;
  name?: string;
  visible?: boolean;
  phase?: string;
  size?: { x: number; y: number };
  transform?: { m02?: number; m12?: number };
  fillPaints?: Array<{
    type?: string;
    visible?: boolean;
    image?: { hash?: ArrayLike<number> };
  }>;
  textData?: { characters?: string };
};

const key = (g: KNode["guid"]) => (g ? `${g.sessionID}:${g.localID}` : "");
const hex = (b: ArrayLike<number>) =>
  Array.from(b, (x) => (x & 0xff).toString(16).padStart(2, "0")).join("");

function paintsOf(n: KNode): string[] {
  return (n.fillPaints ?? [])
    .filter((p) => p.visible !== false)
    .map((p) =>
      p.type === "IMAGE" && p.image?.hash
        ? `IMAGE:${hex(p.image.hash).slice(0, 8)}`
        : String(p.type),
    );
}

/** Bir karenin katman ağacı (Wecra/kiwi düğümleri; sıra: kardeş konumu). */
export function katmanAgaci(nodes: readonly KNode[], frameId: string): Katman[] {
  const children = new Map<string, KNode[]>();
  const byId = new Map<string, KNode>();
  for (const n of nodes) {
    if (n.phase === "REMOVED") continue;
    byId.set(key(n.guid), n);
    const p = key(n.parentIndex?.guid);
    if (!p) continue;
    const list = children.get(p);
    if (list) list.push(n);
    else children.set(p, [n]);
  }
  const out: Katman[] = [];
  const visit = (n: KNode, d: number) => {
    const k: Katman = { d, tur: n.type ?? "?", ad: n.name ?? "", dolgu: paintsOf(n) };
    if (n.type === "TEXT" && n.textData?.characters) k.metin = n.textData.characters;
    out.push(k);
    const kids = [...(children.get(key(n.guid)) ?? [])].sort((a, b) => {
      const pa = a.parentIndex?.position ?? "";
      const pb = b.parentIndex?.position ?? "";
      return pa < pb ? -1 : pa > pb ? 1 : 0;
    });
    for (const c of kids) visit(c, d + 1);
  };
  const root = byId.get(frameId);
  if (root) visit(root, 0);
  return out;
}

/** Karenin dolgusu görsel mi; kareyi tümüyle kaplayan görsel dolgulu doğrudan alt katmanlar. */
export function arkaPlanGorseli(
  nodes: readonly KNode[],
  frameId: string,
): { kareDolgusuGorsel: boolean; tamKaplayan: string[] } {
  const frame = nodes.find((n) => key(n.guid) === frameId);
  const w = frame?.size?.x ?? 0;
  const h = frame?.size?.y ?? 0;
  const kareDolgusuGorsel = !!frame && paintsOf(frame).some((p) => p.startsWith("IMAGE"));
  const tamKaplayan = nodes
    .filter(
      (n) =>
        n.phase !== "REMOVED" &&
        n.visible !== false &&
        key(n.parentIndex?.guid) === frameId &&
        paintsOf(n).some((p) => p.startsWith("IMAGE")) &&
        (n.transform?.m02 ?? 0) <= 1 &&
        (n.transform?.m12 ?? 0) <= 1 &&
        (n.transform?.m02 ?? 0) + (n.size?.x ?? 0) >= w - 1 &&
        (n.transform?.m12 ?? 0) + (n.size?.y ?? 0) >= h - 1,
    )
    .map((n) => n.name ?? "");
  return { kareDolgusuGorsel, tamKaplayan };
}

let sessions = 900;

/** Belgeyi Wecra motoruna yükler (0 değilse belge geçersizdir) ve düzenleyiciyi verir. */
async function motorda(message: unknown, images: BundleImages, fileName: string) {
  const source = memoryDocumentSource(message as never, {
    fileName,
    sessionID: ++sessions,
    images,
  });
  const engine = await Engine.create(null, { sessionID: sessions });
  const status = engine.load(await source.load());
  if (status !== 0) {
    engine.destroy();
    throw new Error(`Wecra motoru belgeyi yükleyemedi (kod ${status}).`);
  }
  engine.on("DOCUMENT_CHANGED", (e) =>
    source.onChanges(e.message, { kind: e.kind, label: e.label }),
  );
  const ed = new EditorController(engine, new EngineStore(engine), source);
  return { ed, engine, close: () => engine.destroy() };
}

/** Düzenleyicideki tek karenin belgesi → paket + slayt HTML + rapor. */
function belgeyiPaketle(
  ed: EditorController,
  engine: Engine,
  images: BundleImages,
  notlar: string[],
): WecraBelgesi {
  const slides = slideFrames(ed);
  if (slides.length !== 1)
    throw new Error(`Belgede 1 kare bekleniyordu, ${slides.length} kare var.`);
  const slide = slides[0] as (typeof slides)[number];
  const document = engine.encodeDocumentKiwi();
  const message = decodeMessage(document) as { nodeChanges?: KNode[] };
  const nodes = message.nodeChanges ?? [];
  const used = [...imageHashesIn(message)].sort();
  const eksikGorseller = used.filter((h) => !images.map.has(h));
  const facts = slideFacts(ed, slide.guid);
  const slaytHtml = facts
    ? kitCanvasSlideHtml({ facts, src: RENDER_SRC, sha256: RENDER_SHA256, sourceVersion: null })
    : "";
  if (!facts) notlar.push("Karenin facts'ı okunamadı: slayt HTML'i tek görsel olarak yazılacak.");
  const bg = arkaPlanGorseli(nodes, slide.guid);
  return {
    ad: slide.name,
    genislik: slide.width,
    yukseklik: slide.height,
    paket: encodeBundle(document, images, slides, null),
    slaytHtml,
    katmanlar: katmanAgaci(nodes, slide.guid),
    gorseller: used,
    eksikGorseller,
    kareDolgusuGorsel: bg.kareDolgusuGorsel,
    tamKaplayanGorselKatmanlar: bg.tamKaplayan,
    notlar,
  };
}

/** Wecra dosyasından tek kare (yalnızca okunur kaynak: `WecraFiles` kopyası). */
export async function wecraDosyasindanKare(o: {
  /** `WecraFiles.read(copyId, "document")` sonucu. */
  document: Uint8Array;
  /** Görsel baytları (SHA-1 → bayt; yoksa null). */
  gorsel: (sha1: string) => Promise<Uint8Array | null>;
  pageId: string;
  frameId: string;
}): Promise<WecraBelgesi> {
  const src = indexWecraDocument(decodeMessage(o.document));
  const extracted = extractPost(src, { pageId: o.pageId, frameIds: [o.frameId] });
  const images = new BundleImages();
  const notlar: string[] = [];
  for (const sha1 of extracted.images) {
    const bytes = await o.gorsel(sha1);
    if (bytes) images.map.set(sha1, bytes);
  }
  if (extracted.dangling)
    notlar.push(
      `${extracted.dangling} başvuru dışarıda kalan katmanlara gidiyor (prototip bağı vb.).`,
    );
  const { ed, engine, close } = await motorda(
    messageToEngine(extracted.message as never),
    images,
    "Post",
  );
  try {
    return belgeyiPaketle(ed, engine, images, notlar);
  } finally {
    close();
  }
}

/** Panodaki metin (public.html) Figma (ya da Wecra) katmanı taşıyor mu: `(figma)…(/figma)`. */
export function figmaPanosuMu(html: string | null | undefined): boolean {
  return !!html && /\(figma\)[A-Za-z0-9+/=]{16,}\(\/figma\)/.test(html);
}

async function inflateRaw(data: Uint8Array): Promise<Uint8Array> {
  const stream = new Blob([data as BlobPart])
    .stream()
    .pipeThrough(new DecompressionStream("deflate-raw"));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

/** Figma panosundan (⌘C ile kopyalanmış tek kare) Wecra belgesi. */
export async function figmaPanosundanKare(o: {
  /** Panonun `public.html` içeriği. */
  html: string;
  /** Görsel baytları SHA-1 ile (Figma imageRef = SHA-1). */
  gorsel: (sha1: string) => Promise<Uint8Array | null>;
}): Promise<WecraBelgesi & { figmaDosyasi: string | null; ayrilanOrnekler: number }> {
  const payload = readClipboard((type) => (type === "text/html" ? o.html : null));
  if (payload?.kind !== "archive") throw new Error("Panoda Figma katmanı yok.");
  let report: { images: string[]; detached: number; fileKey?: string } | null = null;
  const bytes = await archiveMessage(payload.archive, {
    inflate: inflateRaw,
    zstd: async (d) => (await import("fzstd")).decompress(d),
    convert: (schema, message) => {
      if (isOwnMeta(payload.meta)) return decodeAnySchema(schema, message).message;
      const decoded = decodeFigmaClipboard(schema, message, payload.meta);
      report = decoded.report;
      return decoded.message;
    },
  });
  if (!bytes) throw new Error("Panodaki Figma verisi çözülemedi.");
  const images = new BundleImages();
  const notlar: string[] = [];
  const { ed, engine, close } = await motorda(EMPTY_DOCUMENT, images, "Post");
  try {
    const status = engine.pasteKiwi(bytes, {});
    if (status !== 0 && status !== undefined) notlar.push(`Yapıştırma kodu ${String(status)}.`);
    const used = imageHashesIn(decodeMessage(engine.encodeDocumentKiwi()));
    for (const sha1 of used) {
      const b = await o.gorsel(sha1);
      if (b) images.map.set(sha1, b);
    }
    const r = report as { images: string[]; detached: number; fileKey?: string } | null;
    if (r?.detached)
      notlar.push(
        `${r.detached} örnek (instance) ana bileşeni panoda olmadığı için kare olarak geldi.`,
      );
    const belge = belgeyiPaketle(ed, engine, images, notlar);
    return { ...belge, figmaDosyasi: r?.fileKey ?? null, ayrilanOrnekler: r?.detached ?? 0 };
  } finally {
    close();
  }
}

// --- 3. kaynak: Figma tarifi (Figma MCP get_design_context'ten çıkarılmış kare tarifi) ------------
//
// Pano kapalıyken (Figma'da seçim/⌘C yok) kare, Figma MCP'nin verdiği tasarım bağlamından yazılan
// küçük bir tariften kurulur: karenin dolguları (görseller CSS yüzdeleriyle ya da "cover", gradyan
// örtüler), metinler (Matter ailesi, stil, boyut, renk, ortalı, büyük harf) ve logolar (Figma'nın
// SVG'si → Wecra'nın kendi SVG içe aktarıcısıyla düzenlenebilir vektör katmanları). Ürün + arka
// plan görseli karenin dolgusudur (frame fill); ayrı katman yapılmaz.

export interface TarifGorsel {
  tip: "gorsel";
  sha1: string;
  /** object-fit: cover (Figma "Fill"). */
  cover?: boolean;
  /** CSS: görselin kareye göre genişliği/yüksekliği ve sol/üst konumu (1 = %100). */
  w?: number;
  h?: number;
  l?: number;
  t?: number;
}
export interface TarifGradyan {
  tip: "gradient";
  /** CSS açısı: 0 = aşağıdan yukarı, 180 = yukarıdan aşağı. */
  yon: 0 | 180;
  /** [CSS konumu (0–1+), renk #RRGGBB, opaklık]. */
  duraklar: [number, string, number][];
}
export interface TarifMetin {
  ad: string;
  metin: string;
  aile?: string;
  stil: string;
  boyut: number;
  /** Kare ortasından yatay kayma (ortalı metin) ve üst kenar. */
  dx: number;
  y: number;
  buyuk?: boolean;
  renk?: string;
  /** Katman sırası (küçük olan altta). */
  z?: number;
}
export interface TarifLogo {
  ad: string;
  svg: string;
  x: number;
  y: number;
  w: number;
  h: number;
  z?: number;
}
export interface KareTarifi {
  ad: string;
  genislik?: number;
  yukseklik?: number;
  metinRengi?: string;
  dolgu: (TarifGorsel | TarifGradyan)[];
  metinler: TarifMetin[];
  logolar: TarifLogo[];
}

const rgb = (hex: string, a = 1) => {
  const n = Number.parseInt(hex.replace("#", ""), 16);
  return { r: ((n >> 16) & 255) / 255, g: ((n >> 8) & 255) / 255, b: (n & 255) / 255, a };
};
const hexBytes = (h: string) =>
  Uint8Array.from(h.match(/../g) as string[], (x) => Number.parseInt(x, 16));

/** Figma/Wecra görsel boyası: "cover" → FILL; CSS kırpma → STRETCH + görsel dönüşümü. */
export function gorselBoyasi(g: TarifGorsel) {
  const base = { type: "IMAGE", image: { hash: hexBytes(g.sha1) }, opacity: 1, visible: true };
  if (g.cover || g.w === undefined || g.h === undefined) return { ...base, imageScaleMode: "FILL" };
  const w = g.w;
  const h = g.h;
  return {
    ...base,
    imageScaleMode: "STRETCH",
    // Kare (0–1) → görsel (0–1): görünen pencere.
    transform: {
      m00: 1 / w,
      m01: 0,
      m02: -(g.l ?? 0) / w,
      m10: 0,
      m11: 1 / h,
      m12: -(g.t ?? 0) / h,
    },
  };
}

/** CSS doğrusal gradyan (0°/180°) → Figma/Wecra GRADIENT_LINEAR (duraklar 0–1'e ölçeklenir). */
export function gradyanBoyasi(g: TarifGradyan) {
  const first = g.duraklar[0] as [number, string, number];
  const last = g.duraklar[g.duraklar.length - 1] as [number, string, number];
  const span = last[0] - first[0] || 1;
  // t = (p - p0) / span; p = y (180°) ya da 1 - y (0°).
  const s = 1 / span;
  const row =
    g.yon === 180
      ? { m00: 0, m01: s, m02: -first[0] * s }
      : { m00: 0, m01: -s, m02: (1 - first[0]) * s };
  return {
    type: "GRADIENT_LINEAR",
    opacity: 1,
    visible: true,
    stops: g.duraklar.map(([p, c, a]) => ({ color: rgb(c, a), position: (p - first[0]) / span })),
    transform: { ...row, m10: 1, m11: 0, m12: 0 },
  };
}

/** Tarifin belgesi (kiwi biçiminde düğümler + SVG logoların motor biçimindeki düğümleri). */
export function tariftenMesaj(tarif: KareTarifi, svgOku: (rel: string) => string) {
  const W = tarif.genislik ?? 1080;
  const H = tarif.yukseklik ?? 1440;
  const S = 7;
  let next = 100;
  const g = (localID: number, sessionID = S) => ({ sessionID, localID });
  const at = (x: number, y: number) => ({ m00: 1, m01: 0, m02: x, m10: 0, m11: 1, m12: y });
  // Dolgular: görseller sırayla (alttan üste), CSS'te önce yazılan gradyan en üstte.
  const images = tarif.dolgu.filter((d): d is TarifGorsel => d.tip === "gorsel").map(gorselBoyasi);
  const grads = tarif.dolgu
    .filter((d): d is TarifGradyan => d.tip === "gradient")
    .map(gradyanBoyasi)
    .reverse();
  const frameId = g(10);
  const kiwiNodes: Record<string, unknown>[] = [
    { guid: g(0, 0), phase: "CREATED", type: "DOCUMENT", name: "Document" },
    {
      guid: g(1),
      phase: "CREATED",
      type: "CANVAS",
      name: "Post",
      parentIndex: { guid: g(0, 0), position: "a" },
    },
    {
      guid: g(2, 0),
      phase: "CREATED",
      type: "CANVAS",
      name: "Internal Only Canvas",
      parentIndex: { guid: g(0, 0), position: "~" },
      internalOnly: true,
    },
    {
      guid: frameId,
      phase: "CREATED",
      type: "FRAME",
      name: tarif.ad,
      parentIndex: { guid: g(1), position: "a" },
      size: { x: W, y: H },
      transform: at(0, 0),
      fillPaints: [...images, ...grads],
      strokeWeight: 1,
      strokeAlign: "INSIDE",
    },
  ];
  type Item =
    | { z: number; i: number; kind: "metin"; m: TarifMetin }
    | { z: number; i: number; kind: "logo"; l: TarifLogo };
  const items: Item[] = [
    ...tarif.metinler.map((m, i) => ({ z: m.z ?? 10 + i, i, kind: "metin" as const, m })),
    ...tarif.logolar.map((l, i) => ({ z: l.z ?? 20 + i, i, kind: "logo" as const, l })),
  ].sort((a, b) => a.z - b.z || a.i - b.i);
  const pos = (i: number) => String.fromCharCode(66 + i); // B, C, D … (kardeş sırası)
  const engineExtra: Record<string, unknown>[] = [];
  const blobs: string[] = [];
  const notlar: string[] = [];
  const frameKey = `${S}:10`;
  items.forEach((it, i) => {
    if (it.kind === "metin") {
      const m = it.m;
      const w = Math.min(W - 40, 1000);
      // Figma'daki gibi tek satır, ortalı; satır yüksekliği "normal" (Matter: ~1.2 em).
      kiwiNodes.push({
        guid: g(next++),
        phase: "CREATED",
        type: "TEXT",
        name: m.ad,
        parentIndex: { guid: frameId, position: pos(i) },
        size: { x: w, y: Math.round(m.boyut * 1.2) },
        transform: at(W / 2 + m.dx - w / 2, m.y),
        fillPaints: [
          {
            type: "SOLID",
            color: rgb(m.renk ?? tarif.metinRengi ?? "#FFFFFF"),
            opacity: 1,
            visible: true,
          },
        ],
        textData: { characters: m.metin },
        fontName: { family: m.aile ?? "Matter", style: m.stil, postscript: "" },
        fontSize: m.boyut,
        textAlignHorizontal: "CENTER",
        textAutoResize: "HEIGHT",
        ...(m.buyuk ? { textCase: "UPPER" } : {}),
      });
      return;
    }
    const l = it.l;
    const svg = svgToMessage(svgOku(l.svg), { x: 0, y: 0 }, { frame: true });
    if (!svg.message) {
      notlar.push(`${l.ad}: SVG çizim içermiyor, atlandı.`);
      return;
    }
    if (svg.skipped.text || svg.skipped.images)
      notlar.push(
        `${l.ad}: SVG'deki ${svg.skipped.text} metin / ${svg.skipped.images} görsel alınamadı.`,
      );
    const remap = new Map<string, string>();
    type SvgNode = {
      guid: string;
      parentIndex: { guid: string; position: string };
      vectorData?: { vectorNetworkBlob?: number; [k: string]: unknown };
      [k: string]: unknown;
    };
    const msg = svg.message as unknown as { nodeChanges: SvgNode[]; blobs?: string[] };
    for (const n of msg.nodeChanges) remap.set(n.guid, `${S}:${next++}`);
    const blobBase = blobs.length;
    blobs.push(...(msg.blobs ?? []));
    const top = (msg as { clipboardSelectionRegions?: { nodes: string[] }[] })
      .clipboardSelectionRegions?.[0]?.nodes[0];
    for (const n of msg.nodeChanges) {
      const isTop = n.guid === top;
      const out: SvgNode = {
        ...n,
        guid: remap.get(n.guid),
        parentIndex: isTop
          ? { guid: frameKey, position: pos(i) }
          : { ...n.parentIndex, guid: remap.get(n.parentIndex.guid) ?? n.parentIndex.guid },
      };
      if (isTop) {
        out.name = l.ad;
        out.transform = { m00: 1, m01: 0, m02: l.x, m10: 0, m11: 1, m12: l.y };
        out.size = { x: l.w, y: l.h };
      }
      if (out.vectorData && typeof out.vectorData.vectorNetworkBlob === "number")
        out.vectorData = {
          ...out.vectorData,
          vectorNetworkBlob: out.vectorData.vectorNetworkBlob + blobBase,
        };
      engineExtra.push(out);
    }
  });
  const engineDoc = messageToEngine({
    type: "NODE_CHANGES",
    sessionID: 0,
    nodeChanges: kiwiNodes,
  } as never) as {
    nodeChanges: unknown[];
    blobs?: string[];
  };
  return {
    message: {
      ...engineDoc,
      nodeChanges: [...engineDoc.nodeChanges, ...engineExtra],
      ...(blobs.length ? { blobs: [...(engineDoc.blobs ?? []), ...blobs] } : {}),
    },
    images: images.map((p) => hex(p.image.hash)),
    notlar,
  };
}

/** Figma tarifinden tek kare Wecra belgesi (motora yüklenerek doğrulanır). */
export async function figmaTarifindenKare(o: {
  tarif: KareTarifi;
  svgOku: (rel: string) => string;
  gorsel: (sha1: string) => Promise<Uint8Array | null>;
}): Promise<WecraBelgesi> {
  const { message, images: used, notlar } = tariftenMesaj(o.tarif, o.svgOku);
  const images = new BundleImages();
  for (const sha1 of used) {
    const b = await o.gorsel(sha1);
    if (b) images.map.set(sha1, b);
  }
  const { ed, engine, close } = await motorda(message, images, "Post");
  try {
    return belgeyiPaketle(ed, engine, images, notlar);
  } finally {
    close();
  }
}

/** Testler için: bir mesajı kiwi baytlarına çevirir. */
export const kiwi = (m: unknown) => encodeMessage(m as never);
