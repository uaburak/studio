// Açılış ölçümünün fikstürü (run.mjs çağırır): gerçek boyutlarda bir Wecra postu — Wecra'nın
// gerçek motoruyla kurulmuş belge (4 kare: başlık + fotoğraf katmanı), fotoğraflar markanın
// varlıkları (biçim 2: pakette yalnızca başvuru), paketin içinde bir görsel daha (paketi ~1 MB
// yapar), karelerin render'ları, markanın yazı tipi dosyası — ve sahte bulutun JSON yanıtları,
// sözleşmenin şemalarıyla doğrulanmış (`routes.json`).
//
//   ACILIS_FIKSTUR=<klasör> [ACILIS_GORSEL_MB=2] [ACILIS_GORSEL_SAYISI=4] [ACILIS_PAKET_MB=1] \
//     pnpm exec vitest run --config scripts/acilis-olcumu/vitest.config.ts
import { randomBytes } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { deflateSync } from "node:zlib";
import type { WNode } from "@shared/agents/web/convert";
import {
  AuthMe,
  BrandList,
  BrandProfile,
  Brand as BrandSchema,
  ContentList,
  Content as ContentSchema,
  ContentVersionBatch,
  ContentVersionList,
  ContentVersion as ContentVersionSchema,
  computeContentHash,
  WECRA_DOCUMENT_MIME,
} from "@studio/contract";
import { NEUTRAL_BRAND_TOKENS, parseBrandTokens } from "@studio/design-kit/brand";
import { expect, it } from "vitest";
import { EditorController } from "@/editor/controller";
import { memoryDocumentSource } from "@/editor/documentSource";
import { pageFrames } from "@/editor/exporting";
import { EMPTY_DOCUMENT } from "@/editor/fixtures";
import { sha1Hex } from "@/editor/images";
import { Engine } from "@/engine/Engine";
import { EngineStore } from "@/engine/EngineStore";
import {
  BundleImages,
  encodeBundle,
} from "../../src/renderer/features/post-editor/wecra/bundle.ts";
import { sha256Hex } from "../../src/renderer/features/post-editor/wecra/hash.ts";
import {
  finishSlide,
  importSlides,
  slideSpec,
} from "../../src/renderer/features/post-editor/wecra/import.ts";
import { slideFrames } from "../../src/renderer/features/post-editor/wecra/save.ts";
import { canvasSlideHtml } from "../../src/renderer/features/post-editor/wecra/slide-html.ts";

const OUT = process.env.ACILIS_FIKSTUR;
const IMAGE_MB = Number(process.env.ACILIS_GORSEL_MB ?? 2);
const IMAGE_COUNT = Number(process.env.ACILIS_GORSEL_SAYISI ?? 4);
const BUNDLE_MB = Number(process.env.ACILIS_PAKET_MB ?? 1);

const INTER = resolve(
  import.meta.dirname,
  "../../src/renderer/vendor/wecra-editor/src/renderer/src/engine/fonts/Inter-3.19.ttf",
);

export const IDS = {
  brand: "olcum-marka",
  content: "olcum-post",
  version: "olcum-surum-2",
  user: "olcum-kullanici",
  bundle: "olcum-belge",
  font: "olcum-font",
  image: (i: number) => `olcum-gorsel-${i + 1}`,
  render: (i: number) => `olcum-kare-${i + 1}`,
};

// --- PNG ------------------------------------------------------------------------------------------

const CRC_TABLE = Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});

function crc32(bytes: Uint8Array): number {
  let c = 0xffffffff;
  for (const b of bytes) c = (CRC_TABLE[(c ^ b) & 0xff] as number) ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function chunk(type: string, data: Uint8Array): Buffer {
  const head = Buffer.alloc(8);
  head.writeUInt32BE(data.length, 0);
  head.write(type, 4, "ascii");
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([head.subarray(4), data])), 0);
  return Buffer.concat([head, data, crc]);
}

/** An RGB PNG of `width`×`height` whose pixels are noise (as large as a photo of that size). */
function noisePng(width: number, height: number): Uint8Array {
  const row = width * 3 + 1;
  const raw = Buffer.alloc(row * height);
  for (let y = 0; y < height; y++) {
    raw[y * row] = 0;
    randomBytes(width * 3).copy(raw, y * row + 1);
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 2;
  return new Uint8Array(
    Buffer.concat([
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
      chunk("IHDR", ihdr),
      chunk("IDAT", deflateSync(raw, { level: 1 })),
      chunk("IEND", new Uint8Array()),
    ]),
  );
}

/** A noise PNG of about `mb` megabytes, 1080 px wide. */
function pngOfSize(mb: number): Uint8Array {
  const height = Math.max(1, Math.round((mb * 1024 * 1024) / (1080 * 3)));
  return noisePng(1080, height);
}

// --- the document -----------------------------------------------------------------------------------

const box = (i: number, tag: string, rest: Partial<WNode>): WNode =>
  ({
    kind: "box",
    i,
    tag,
    x: 0,
    y: 0,
    w: 0,
    h: 0,
    d: "block",
    pos: "absolute",
    pad: [0, 0, 0, 0],
    bw: [0, 0, 0, 0],
    mar: [0, 0, 0, 0],
    rad: [0, 0, 0, 0],
    gap: [0, 0],
    sh: [],
    c: {},
    children: [],
    ...rest,
  }) as WNode;

const text = (i: number, chars: string, x: number, y: number, w: number, h: number): WNode =>
  ({
    kind: "text",
    chars,
    x,
    y,
    w,
    h,
    lines: 1,
    ci: i,
    c: { fg: "#151515" },
    ts: { font: '"Inter", sans-serif', size: 64, weight: 700, lh: 72, ls: 0, align: "left" },
    children: [],
  }) as WNode;

/** A slide as Wecra's walker captures it: a background, a headline, a photo box. */
function slideTree(n: number): { tree: WNode; layers: string[] } {
  const layers = ["", "baslik", "fotograf", "rozet"];
  const tree = box(0, "main", {
    w: 1080,
    h: 1350,
    pos: "relative",
    c: { bg: "#f1f1ee" },
    children: [
      box(1, "h1", {
        x: 72,
        y: 96,
        w: 936,
        h: 72,
        children: [text(1, `Ölçüm karesi ${n + 1}`, 72, 96, 600, 72)],
      }),
      box(2, "div", { x: 0, y: 260, w: 1080, h: 820, c: { bg: "#d9d9d6" } }),
      box(3, "div", {
        x: 880,
        y: 1160,
        w: 120,
        h: 120,
        rad: [60, 60, 60, 60],
        c: { bg: "#2f5d50" },
      }),
    ],
  });
  return { tree, layers };
}

const hexBytes = (hex: string) =>
  Array.from({ length: hex.length / 2 }, (_, i) =>
    Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16),
  );

const imagePaint = (sha1: string) => ({
  type: "IMAGE",
  image: { hash: hexBytes(sha1) },
  imageScaleMode: "FILL",
  opacity: 1,
  visible: true,
});

it("açılış ölçümünün fikstürünü yazar", async () => {
  if (!OUT) throw new Error("ACILIS_FIKSTUR (çıktı klasörü) gerekli.");
  const assetsDir = join(OUT, "assets");
  mkdirSync(assetsDir, { recursive: true });
  const assets: Record<string, { mimeType: string; bytes: number }> = {};
  const putAsset = (id: string, bytes: Uint8Array, mimeType: string) => {
    writeFileSync(join(assetsDir, id), bytes);
    assets[id] = { mimeType, bytes: bytes.byteLength };
  };

  // Wecra's editor without its view, on a blank document; the slides imported as the import does.
  const images = new BundleImages();
  const source = memoryDocumentSource(structuredClone(EMPTY_DOCUMENT), { sessionID: 7, images });
  const engine = await Engine.create(null, { sessionID: 7 });
  expect(engine.load(await source.load())).toBe(0);
  const ed = new EditorController(engine, new EngineStore(engine), source);
  const size = { width: 1080, height: 1350 };
  const captured = Array.from({ length: IMAGE_COUNT }, (_, n) => {
    const { tree, layers } = slideTree(n);
    const { spec, fonts } = slideSpec(tree, (i) => layers[i] || null, n);
    return { index: n, ...size, spec: finishSlide(spec, n, size), fonts, missing: [] };
  });
  await importSlides(ed, captured);
  const frames = pageFrames(ed);
  expect(frames).toHaveLength(IMAGE_COUNT);

  // The photos: assets of the brand (the bundle refers to them).
  for (let n = 0; n < IMAGE_COUNT; n++) {
    const png = pngOfSize(IMAGE_MB);
    const sha1 = await sha1Hex(png);
    putAsset(IDS.image(n), png, "image/png");
    images.link(sha1, {
      assetId: IDS.image(n),
      sha256: await sha256Hex(png),
      mimeType: "image/png",
      bytes: png.byteLength,
    });
    const frame = frames[n] as { ref: string };
    const photo = (
      engine.readNodes([frame.ref], { subtree: true, fields: ["name"] }) as {
        guid: string;
        name?: string;
      }[]
    ).find((node) => node.name === "fotograf");
    if (!photo) throw new Error("fotoğraf katmanı yok");
    engine.setProps([photo.guid], { fillPaints: [imagePaint(sha1)] } as never);
  }
  // A picture kept inside the bundle (not an asset): the bundle is about BUNDLE_MB.
  if (BUNDLE_MB > 0.05) {
    const inside = pngOfSize(BUNDLE_MB - 0.02);
    const sha1 = await images.put(inside);
    const badge = (
      engine.readNodes([(frames[0] as { ref: string }).ref], {
        subtree: true,
        fields: ["name"],
      }) as { guid: string; name?: string }[]
    ).find((node) => node.name === "rozet");
    if (!badge) throw new Error("rozet katmanı yok");
    engine.setProps([badge.guid], { fillPaints: [imagePaint(sha1)] } as never);
  }
  const document = engine.encodeDocumentKiwi();
  const slides = slideFrames(ed);
  const bundle = encodeBundle(document, images, slides, null);
  putAsset(IDS.bundle, bundle, WECRA_DOCUMENT_MIME);
  engine.destroy();

  // The renders (the board's tiles, the version's slides).
  const now = new Date().toISOString();
  const versionSlides = [];
  for (let n = 0; n < IMAGE_COUNT; n++) {
    const png = noisePng(270, 338);
    putAsset(IDS.render(n), png, "image/png");
    versionSlides.push({
      html: canvasSlideHtml({
        src: `/media/${IDS.render(n)}.png`,
        sha256: await sha256Hex(png),
        width: 1080,
        height: 1350,
        facts: null,
      }),
      width: 1080,
      height: 1350,
      renderedAssetId: IDS.render(n),
    });
  }
  putAsset(IDS.font, new Uint8Array(readFileSync(INTER)), "font/ttf");

  const contentHash = await computeContentHash(versionSlides);
  const brand = BrandSchema.parse({
    id: IDS.brand,
    name: "Ölçüm Markası",
    slug: "olcum-markasi",
    defaultLanguage: "tr",
    status: "active",
    createdAt: now,
    updatedAt: now,
    defaultEngine: null,
    imageStylePreset: "",
    seriesConsistency: "strict",
  });
  const tokens = {
    ...structuredClone(NEUTRAL_BRAND_TOKENS),
    id: "olcum",
    name: "Ölçüm",
    status: "approved",
    font: {
      display: {
        family: "Inter",
        files: ["fonts/inter.ttf"],
        fallback: "sans-serif",
        default: { weight: 700, leading: 1.0 },
      },
      text: {
        family: "Inter",
        files: ["fonts/inter.ttf"],
        fallback: "sans-serif",
        default: { weight: 400, leading: 1.38 },
      },
    },
    fileAssets: { "fonts/inter.ttf": IDS.font },
  };
  parseBrandTokens(tokens);
  const profile = BrandProfile.parse({
    id: "olcum-profil",
    brandId: IDS.brand,
    version: 1,
    status: "approved",
    isCurrent: true,
    tokens,
    designRules: "",
    voice: "",
    createdAt: now,
    updatedAt: now,
    approvedAt: now,
  });
  const versionRef = { id: IDS.version, version: 2, contentHash, updatedAt: now };
  const content = ContentSchema.parse({
    id: IDS.content,
    brandId: IDS.brand,
    type: "carousel",
    title: "Açılış ölçümü",
    brief: "",
    status: "draft",
    targetPlatforms: ["instagram"],
    caption: "Ölçüm postu.",
    currentVersion: versionRef,
    approval: null,
    createdAt: now,
    updatedAt: now,
    deletedAt: null,
    templateId: null,
    source: null,
    publishDetails: null,
    pendingApprovals: 0,
    clientShare: null,
  });
  const summary = {
    id: IDS.version,
    contentId: IDS.content,
    version: 2,
    origin: "manual_edit",
    contentHash,
    slideCount: IMAGE_COUNT,
    note: "Tuvalde düzenlendi.",
    jobId: null,
    design: null,
    createdAt: now,
    updatedAt: now,
  };
  const version = ContentVersionSchema.parse({
    ...summary,
    slides: versionSlides,
    editorDocument: { kind: "wecra", assetId: IDS.bundle, format: 2 },
  });
  const me = AuthMe.parse({
    user: {
      id: IDS.user,
      tenantId: "00000000-0000-7000-8000-000000000001",
      email: "olcum@example.com",
      name: "Ölçüm",
      role: "member",
      status: "active",
      brandIds: [IDS.brand],
      createdAt: now,
      updatedAt: now,
    },
    session: {
      id: "olcum-oturum",
      deviceName: "Ölçüm Mac",
      platform: "macos",
      createdAt: now,
      lastSeenAt: now,
      expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
      current: true,
    },
    access: {
      role: "member",
      roleLabel: "Admin",
      allBrands: false,
      brands: [{ id: IDS.brand, name: brand.name }],
      capabilities: ["studio"],
    },
  });
  const routes: Record<string, unknown> = {
    "/api/auth/me": me,
    "/api/brands": BrandList.parse({ items: [brand], nextCursor: null }),
    [`/api/brands/${IDS.brand}`]: brand,
    [`/api/brands/${IDS.brand}/profiles/current`]: profile,
    "/api/contents": ContentList.parse({ items: [content], nextCursor: null }),
    [`/api/contents/${IDS.content}`]: content,
    [`/api/contents/${IDS.content}/versions`]: ContentVersionList.parse({
      items: [summary],
      nextCursor: null,
    }),
    [`/api/contents/${IDS.content}/versions/2`]: version,
    "/api/content-versions": ContentVersionBatch.parse({ items: [version] }),
  };
  writeFileSync(join(OUT, "routes.json"), `${JSON.stringify(routes, null, 2)}\n`);
  writeFileSync(join(OUT, "assets.json"), `${JSON.stringify(assets, null, 2)}\n`);
  writeFileSync(
    join(OUT, "ozet.json"),
    `${JSON.stringify(
      {
        ids: { ...IDS, image: undefined, render: undefined },
        bundleBytes: bundle.byteLength,
        imageBytes: Array.from({ length: IMAGE_COUNT }, (_, n) => assets[IDS.image(n)]?.bytes),
      },
      null,
      2,
    )}\n`,
  );
});
