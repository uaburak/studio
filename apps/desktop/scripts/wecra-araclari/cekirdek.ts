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

/** Testler için: bir mesajı kiwi baytlarına çevirir. */
export const kiwi = (m: unknown) => encodeMessage(m as never);
