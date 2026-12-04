// A post version's Wecra document on the iPhone, drawn by Wecra's engine and exported as the Mac
// exports it: the slide frames as PNG at 2x in the document's colour profile (the desktop's own
// save.ts `captureDocument` / `encodeFrames`), with the canvas facts read at once (the fonts the
// slides use, which of them the engine did not have).
//
//   `renderVersion`  a version from the cloud: its bundle (`editorDocument`), its pictures (the
//                    brand's assets), the brand kit's font files — through the app's API proxy;
//   `renderBundle`   a bundle handed over as bytes with its font files (the pixel test);
//   `buildFixture`   the pixel test's document, made with Wecra's own tools (frames, shapes, texts
//                    in the brand's font and in Inter, a picture), bundled and rendered: on the Mac
//                    (Electron, scripts/wecra-mac-reference.mjs) it is the reference.
import type { ApiClient, BrandProfile, Content, ContentVersion } from "@studio/contract";
import { createApiClient } from "@studio/contract";
import { runTool } from "@/editor/agents/mcpTools";
import type { EditorController } from "@/editor/controller";
import { EMPTY_DOCUMENT } from "@/editor/fixtures";
import type { Message } from "@/engine/codec";
import { openEditor, settle } from "@renderer/features/canvas-runner/engine.ts";
import { headlessToolEnv } from "@renderer/features/canvas-runner/operations.ts";
import {
  blankFrames,
  picturesReady,
  servePictures,
} from "@renderer/features/canvas-runner/run.ts";
import { buildRenderKit, type RenderKit } from "@renderer/features/post-editor/model/brand-kit.ts";
import {
  BundleImages,
  decodeBundle,
  encodeBundle,
  loadBundle,
} from "@renderer/features/post-editor/wecra/bundle.ts";
import { toSfnt } from "@renderer/features/post-editor/wecra/font-files.ts";
import {
  installStudioFonts,
  precedence,
  roleFaces,
} from "@renderer/features/post-editor/wecra/fonts.ts";
import { defaultFontSource, fonts, mergeFaces } from "@/engine/fonts";
import { missingFamilies } from "@renderer/features/post-editor/wecra/missing-fonts.ts";
import { captureDocument, encodeFrames } from "@renderer/features/post-editor/wecra/save.ts";
import { readBrandFonts } from "./fonts.ts";
import { fromBase64, HostError, toBase64 } from "./native.ts";

/**
 * WebKit gives a custom scheme's handler (the app's `studio-wecra://`) no body at all for a
 * request whose body is a Blob or a FormData carrying files: an asset upload (`POST /api/assets`,
 * multipart — the renders, the pictures, the document of a save) would reach the API empty. Such
 * a body is turned into its bytes first, with the multipart encoding and boundary WebKit itself
 * makes for it (`new Response(body)`), which the handler does receive.
 */
export async function withBytesBody(init?: RequestInit): Promise<RequestInit | undefined> {
  const body = init?.body;
  if (!(body instanceof FormData) && !(body instanceof Blob)) return init;
  const encoded = new Response(body);
  const headers = new Headers(init?.headers);
  const type = encoded.headers.get("content-type");
  if (type && !headers.has("content-type")) headers.set("content-type", type);
  return { ...init, headers, body: new Uint8Array(await encoded.arrayBuffer()) };
}

/** The Studio API at the page's origin (the app forwards it with its session). */
export const api: ApiClient = createApiClient({
  baseUrl: "",
  fetch: async (input, init) => fetch(input, await withBytesBody(init)),
});

export async function fetchAsset(assetId: string): Promise<Uint8Array> {
  const res = await fetch(api.assets.contentUrl(assetId));
  if (!res.ok) throw new HostError(`Varlık okunamadı (${res.status}).`);
  return new Uint8Array(await res.arrayBuffer());
}

/** The brand kit whose fonts are installed now. */
let installed: { brandId: string; at: number; kit: RenderKit } | null = null;

/** The brand's fonts for the next document (as the canvas runner's `prepareFonts`). */
export async function prepareFonts(brandId: string, maxAgeMs = 60_000): Promise<RenderKit> {
  if (installed?.brandId === brandId && Date.now() - installed.at < maxAgeMs) return installed.kit;
  let profile: BrandProfile | null = null;
  try {
    profile = await api.brandProfiles.current(brandId);
  } catch (error) {
    if ((error as { status?: number }).status !== 404) throw error;
  }
  const kit = buildRenderKit(profile);
  installStudioFonts(kit);
  installed = { brandId, at: Date.now(), kit };
  return kit;
}

/**
 * Font files handed over as one brand role's (`family`), read exactly as the brand kit's are
 * (fonts.ts: WOFF / WOFF2 decoded, faces from their tables, listed under the role's family).
 */
async function useFontFiles(
  files: readonly { key: string; base64: string }[],
  family: string,
): Promise<void> {
  const brand = await readBrandFonts(
    await Promise.all(
      files.map(async (f) => ({ key: f.key, bytes: await toSfnt(fromBase64(f.base64)) })),
    ),
  );
  if (brand.notes.length) throw new HostError(`Fontlar okunamadı: ${brand.notes.join(" ")}`);
  const roles = [{ family, system: false, assets: files.map((f) => f.key) }];
  const faces = precedence([], roleFaces(roles, brand));
  fonts.setSource({
    list: async () => mergeFaces(faces, []),
    read: (face) => defaultFontSource.read(face),
  });
  installed = null;
}

export interface RenderedSlide {
  guid: string;
  name: string;
  width: number;
  height: number;
  pixelWidth: number;
  pixelHeight: number;
  png: string;
}

export interface RenderResult {
  slides: RenderedSlide[];
  missingFonts: string[];
  gfx: string;
  timings: Record<string, number>;
  missingImages: number;
}

function gfxOf(ed: EditorController): string {
  try {
    const stats = ed.engine.stats() as Record<string, unknown>;
    return typeof stats.gfx === "string" ? stats.gfx : "?";
  } catch {
    return "?";
  }
}

/** The open document's slides as PNGs (2x), with the families the engine did not have. */
async function exportOpen(
  ed: EditorController,
  timings: Record<string, number>,
): Promise<Omit<RenderResult, "timings" | "missingImages">> {
  let t = performance.now();
  await settle(ed);
  await picturesReady(ed);
  timings.settleMs = Math.round(performance.now() - t);
  t = performance.now();
  const capture = captureDocument(ed);
  const saved = await encodeFrames(ed, capture.captured);
  timings.exportMs = Math.round(performance.now() - t);
  return {
    slides: saved.map((s) => ({
      guid: s.guid,
      name: s.name,
      width: s.width,
      height: s.height,
      pixelWidth: s.pixelWidth,
      pixelHeight: s.pixelHeight,
      png: toBase64(s.png),
    })),
    missingFonts: missingFamilies(capture.facts),
    gfx: gfxOf(ed),
  };
}

/** A version of a post and its Wecra document (the canvas runner's `openVersion`). */
export async function openVersionDocument(
  contentId: string,
  wanted?: number,
): Promise<{
  content: Content;
  version: ContentVersion;
  message: Message;
  images: BundleImages;
  sourceVersion: number | null;
  missing: number;
}> {
  const content = await api.contents.get(contentId);
  const number = wanted ?? content.currentVersion?.version ?? null;
  if (number === null) throw new HostError(`“${content.title}” postunun henüz tasarımı yok.`);
  const version = await api.contents.versions.get(contentId, number);
  if (version.editorDocument?.kind !== "wecra")
    throw new HostError(`v${version.version} tuvalde kaydedilmiş bir sürüm değil (Wecra belgesi yok).`);
  const bundle = await loadBundle(await fetchAsset(version.editorDocument.assetId), fetchAsset);
  return {
    content,
    version,
    message: bundle.message,
    images: bundle.images,
    sourceVersion: bundle.meta.sourceVersion ?? null,
    missing: bundle.missing?.length ?? 0,
  };
}

/** `renderVersion {contentId, version?}` (see the top). */
export async function renderVersion(params: Record<string, unknown>): Promise<RenderResult> {
  const timings: Record<string, number> = {};
  const contentId = String(params.contentId ?? "");
  if (!contentId) throw new HostError("contentId gerekli.");
  let t = performance.now();
  const opened = await openVersionDocument(
    contentId,
    typeof params.version === "number" ? params.version : undefined,
  );
  timings.loadMs = Math.round(performance.now() - t);
  t = performance.now();
  await prepareFonts(opened.content.brandId);
  timings.fontsMs = Math.round(performance.now() - t);
  t = performance.now();
  const editor = await openEditor(opened.message, opened.images, opened.content.title);
  timings.openMs = Math.round(performance.now() - t);
  try {
    servePictures(editor.ed);
    const out = await exportOpen(editor.ed, timings);
    return { ...out, timings, missingImages: opened.missing };
  } finally {
    editor.close();
  }
}

/** `renderBundle {bundle, fonts: [{key, base64}], family}` (see the top). */
export async function renderBundle(params: Record<string, unknown>): Promise<RenderResult> {
  const timings: Record<string, number> = {};
  const bytes = fromBase64(String(params.bundle ?? ""));
  const files = (params.fonts as { key: string; base64: string }[] | undefined) ?? [];
  const family = typeof params.family === "string" ? params.family : "Inter";
  let t = performance.now();
  await useFontFiles(files, family);
  timings.fontsMs = Math.round(performance.now() - t);
  const decoded = decodeBundle(bytes);
  if (decoded.pending.length) throw new HostError("Bu belgenin görselleri varlık olarak tutuluyor.");
  t = performance.now();
  const editor = await openEditor(decoded.message, decoded.images, "Sınama");
  timings.openMs = Math.round(performance.now() - t);
  try {
    servePictures(editor.ed);
    const out = await exportOpen(editor.ed, timings);
    return { ...out, timings, missingImages: 0 };
  } finally {
    editor.close();
  }
}

/** A picture for the fixture: a gradient with circles (the same pixels in every browser). */
async function fixturePicture(): Promise<Uint8Array> {
  const w = 600;
  const h = 400;
  const canvas = new OffscreenCanvas(w, h);
  const g = canvas.getContext("2d");
  if (!g) throw new HostError("2D tuval yok.");
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x += 4) {
      const r = Math.round((x / w) * 255);
      const b = Math.round((y / h) * 255);
      g.fillStyle = `rgb(${r},${120},${b})`;
      g.fillRect(x, y, 4, 1);
    }
  }
  g.fillStyle = "#ffffff";
  g.fillRect(40, 40, 160, 160);
  g.fillStyle = "#101010";
  g.fillRect(400, 220, 160, 140);
  const blob = await canvas.convertToBlob({ type: "image/png" });
  return new Uint8Array(await blob.arrayBuffer());
}

function toolFailed(result: { isError?: boolean; content: { type: string; text?: string }[] }) {
  if (!result.isError) return null;
  return result.content
    .filter((c) => c.type === "text")
    .map((c) => c.text)
    .join(" ")
    .slice(0, 500);
}

/**
 * `buildFixture {fonts: [{key, base64}], family}`: the pixel test's document — two 1080×1350
 * frames with shapes, texts (the brand's family and Inter, Turkish letters) and a picture — its
 * bundle and its render.
 */
export async function buildFixture(params: Record<string, unknown>): Promise<
  RenderResult & { bundle: string }
> {
  const files = (params.fonts as { key: string; base64: string }[] | undefined) ?? [];
  const family = typeof params.family === "string" ? params.family : "Inter";
  await useFontFiles(files, family);
  const images = new BundleImages();
  const editor = await openEditor(structuredClone(EMPTY_DOCUMENT), images, "Sınama");
  const { ed } = editor;
  servePictures(ed);
  try {
    const frames = await blankFrames(ed, 2, { width: 1080, height: 1350 });
    const env = headlessToolEnv(ed);
    try {
      const first = await runTool(env, "create_nodes", {
        parentId: frames[0],
        nodes: [
          { type: "RECTANGLE", name: "Zemin", x: 0, y: 0, width: 1080, height: 1350, fills: "#F4EFE6" },
          {
            type: "RECTANGLE",
            name: "Görsel",
            x: 90,
            y: 560,
            width: 900,
            height: 600,
            cornerRadius: 48,
            fills: "#CCCCCC",
          },
          {
            type: "TEXT",
            name: "Başlık",
            x: 90,
            y: 110,
            width: 900,
            characters: "Çağrı şimdi: İstanbul'da ışık",
            fontFamily: family,
            fontStyle: "Bold",
            fontSize: 84,
            fills: "#1B1B1B",
            textAutoResize: "HEIGHT",
          },
          {
            type: "TEXT",
            name: "Alt başlık",
            x: 90,
            y: 380,
            width: 900,
            characters: "Öğle arası %20 indirim — Gümüş, ünlü, göğüs",
            fontFamily: "Inter",
            fontStyle: "Medium",
            fontSize: 40,
            fills: "#5A4632",
            textAutoResize: "HEIGHT",
          },
          { type: "ELLIPSE", name: "Daire", x: 820, y: 1180, width: 140, height: 140, fills: "#E4572E" },
        ],
      });
      const err1 = toolFailed(first);
      if (err1) throw new HostError(`Sınama belgesi kurulamadı: ${err1}`);
      const picture = await fixturePicture();
      const ids = (first as { touched?: string[] }).touched ?? [];
      const target = ids.find((id) => {
        const node = ed.engine.readNode(id, { fields: ["name"] }) as { name?: string } | null;
        return node?.name === "Görsel";
      });
      if (target) {
        const placed = await runTool(env, "place_image", {
          nodeId: target,
          data: toBase64(picture),
          scaleMode: "FILL",
          name: "Görsel",
        });
        const err2 = toolFailed(placed);
        if (err2) throw new HostError(`Sınama görseli yerleşmedi: ${err2}`);
      }
      const second = await runTool(env, "create_nodes", {
        parentId: frames[1],
        nodes: [
          { type: "RECTANGLE", name: "Zemin", x: 0, y: 0, width: 1080, height: 1350, fills: "#1F2A44" },
          {
            type: "TEXT",
            name: "Metin",
            x: 120,
            y: 420,
            width: 840,
            characters: "Sığ, güzel, ölçülü.\nİki satır; Ş ğ ü ı İ ö ç.",
            fontFamily: family,
            fontStyle: "Regular",
            fontSize: 64,
            fills: "#FFFFFF",
            textAutoResize: "HEIGHT",
            textAlignHorizontal: "CENTER",
          },
          {
            type: "RECTANGLE",
            name: "Çizgi",
            x: 340,
            y: 900,
            width: 400,
            height: 8,
            fills: "#F2C14E",
          },
        ],
      });
      const err3 = toolFailed(second);
      if (err3) throw new HostError(`Sınama belgesi kurulamadı: ${err3}`);
    } finally {
      env.dispose();
    }
    const timings: Record<string, number> = {};
    const out = await exportOpen(ed, timings);
    const capture = captureDocument(ed);
    const bundle = encodeBundle(capture.document, images, capture.slides, null);
    return { ...out, timings, missingImages: 0, bundle: toBase64(bundle) };
  } finally {
    editor.close();
  }
}

/** What the page can do here (WebGL 2, WebGPU, Wasm, secure context). */
export function probe(): Record<string, unknown> {
  const canvas = document.createElement("canvas");
  let webgl2 = false;
  let renderer = "";
  try {
    const gl = canvas.getContext("webgl2");
    webgl2 = !!gl;
    if (gl) {
      const info = gl.getExtension("WEBGL_debug_renderer_info");
      renderer = String(
        info ? gl.getParameter(info.UNMASKED_RENDERER_WEBGL) : gl.getParameter(gl.RENDERER),
      );
      gl.getExtension("WEBGL_lose_context")?.loseContext();
    }
  } catch {
    webgl2 = false;
  }
  return {
    secureContext: window.isSecureContext,
    subtle: typeof crypto?.subtle?.digest === "function",
    webgl2,
    renderer,
    webgpu: "gpu" in navigator,
    wasm: typeof WebAssembly === "object",
    offscreenCanvas: typeof OffscreenCanvas === "function",
    decompressionStream: typeof DecompressionStream === "function",
    userAgent: navigator.userAgent,
    devicePixelRatio: window.devicePixelRatio,
  };
}
