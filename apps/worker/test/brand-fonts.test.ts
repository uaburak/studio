import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { Asset, Brand, BrandKit, BrandProfile } from "@studio/contract";
import { createRenderer, VIRTUAL_ORIGIN } from "@studio/design-kit/render";
import { afterAll, describe, expect, inject, it } from "vitest";
import type { StudioApi } from "../src/api.ts";
import {
  type BrandFontInput,
  fontExtensionFor,
  fontMimeFor,
  SYSTEM_FONT_ASSET_PREFIX,
  systemFontAssetName,
  systemFontAssetPrefix,
  systemFontSlug,
} from "../src/fonts/brand-fonts.ts";
import { CloudFontInstaller } from "../src/fonts/cloud-fonts.ts";
import { isRemoteApi, SystemFontMirror, userInstalledFont } from "../src/fonts/mirror.ts";
import {
  drawnWith,
  isFamily,
  platformFontsOf,
  TURKISH_SAMPLE,
} from "../src/fonts/platform-fonts.ts";
import { type BrandContext, buildBrandContext, loadBrandContext } from "../src/generate/brand.ts";

const here = path.dirname(fileURLToPath(import.meta.url));
const VENTA_FONTS = path.resolve(here, "../../../packages/design-kit/test/fixtures/venta/fonts");
const sha = (b: Uint8Array) => createHash("sha256").update(b).digest("hex");
const tmp = () => mkdtempSync(path.join(tmpdir(), "brand-fonts-"));

const NOW = "2026-12-04T00:00:00.000Z";
const brand = { id: "brand_1", name: "Gituar", slug: "gituar" } as unknown as Brand;

function asset(id: string, filename: string, bytes: Uint8Array, extra: Partial<Asset> = {}): Asset {
  return {
    id,
    brandId: brand.id,
    kind: "font",
    source: "generated",
    objectKey: `brands/${brand.id}/assets/${id}.ttf`,
    mimeType: "font/ttf",
    bytes: bytes.byteLength,
    sha256: sha(bytes),
    width: null,
    height: null,
    durationMs: null,
    originalFilename: filename,
    createdAt: NOW,
    deletedAt: null,
    ...extra,
  } as unknown as Asset;
}

/** Just what the font code calls on the API. */
function fakeApi(init: { assets?: Asset[]; files?: Record<string, Uint8Array>; kit?: BrandKit }) {
  const assets = [...(init.assets ?? [])];
  const files = new Map(Object.entries(init.files ?? {}));
  const calls = { list: [] as unknown[], download: [] as string[], upload: [] as string[] };
  const api = {
    baseUrl: "https://studio.example.com",
    client: {
      assets: {
        list: async (query: { q?: string; kind?: string }) => {
          calls.list.push(query);
          const words = (query.q ?? "").toLowerCase().split(/\s+/).filter(Boolean);
          return {
            items: assets.filter(
              (a) =>
                (!query.kind || a.kind === query.kind) &&
                words.every((w) => (a.originalFilename ?? "").toLowerCase().includes(w)),
            ),
            nextCursor: null,
          };
        },
        upload: async (input: { file: Blob; filename: string; kind: string }) => {
          const bytes = new Uint8Array(await input.file.arrayBuffer());
          const id = `asset_up_${assets.length + 1}`;
          calls.upload.push(input.filename);
          const a = asset(id, input.filename, bytes, { mimeType: input.file.type });
          assets.push(a);
          files.set(id, bytes);
          return a;
        },
      },
      brandKits: {
        get: async () => {
          if (!init.kit) throw Object.assign(new Error("not found"), { status: 404 });
          return init.kit;
        },
      },
    },
    async downloadAsset(id: string) {
      calls.download.push(id);
      const bytes = files.get(id);
      if (!bytes) throw Object.assign(new Error(`asset ${id}: HTTP 404`), { status: 404 });
      return { bytes, contentType: "font/ttf" };
    },
  } as unknown as StudioApi;
  return { api, calls, assets };
}

/** A brand context whose fonts are used by name (`system: true`). */
function systemContext(families: string[]): BrandContext {
  return {
    manifest: { systemFontFamilies: families },
  } as unknown as BrandContext;
}

const kitWith = (fonts: BrandKit["fonts"]): BrandKit => ({
  brandId: brand.id,
  logos: [],
  fonts,
  palette: [],
  samples: [],
  notes: "",
  updatedAt: NOW,
});

describe("brand font names", () => {
  it("names a mirrored file by its family and file, Turkish letters folded", () => {
    expect(systemFontSlug("Gilroy Semi Bold")).toBe("gilroy-semi-bold");
    expect(systemFontSlug("Işık Sans")).toBe("isik-sans");
    expect(systemFontAssetName("Gilroy", "/Users/b/Library/Fonts/Gilroy Bold.otf")).toBe(
      `${SYSTEM_FONT_ASSET_PREFIX}gilroy--Gilroy-Bold.otf`,
    );
    expect(systemFontAssetPrefix("Gilroy")).toBe("sistem-fontu--gilroy--");
  });

  it("uploads collections as the API's font types and reads the type back from the bytes", () => {
    expect(fontMimeFor("a.ttc")).toBe("font/ttf");
    expect(fontMimeFor("a.OTF")).toBe("font/otf");
    expect(fontMimeFor("a.woff2")).toBe("font/woff2");
    expect(fontMimeFor("a.dfont")).toBeNull();
    const head = (s: string) => new TextEncoder().encode(`${s}....`);
    expect(fontExtensionFor("font/ttf", head("ttcf"))).toBe(".ttc");
    expect(fontExtensionFor("font/ttf", head("OTTO"))).toBe(".otf");
    expect(fontExtensionFor("application/octet-stream", head("wOF2"))).toBe(".woff2");
    expect(fontExtensionFor("font/ttf", new Uint8Array([0, 1, 0, 0]))).toBe(".ttf");
  });

  it("copies only fonts the owner installed, and only for a cloud API", () => {
    expect(userInstalledFont("/Users/b/Library/Fonts/Gilroy.otf", "/Users/b")).toBe(true);
    expect(userInstalledFont("/Library/Fonts/Brand.ttf", "/Users/b")).toBe(true);
    expect(userInstalledFont("/System/Library/Fonts/HelveticaNeue.ttc", "/Users/b")).toBe(false);
    expect(userInstalledFont("/Users/b/Library/Fonts/../../evil.ttf", "/Users/b")).toBe(false);
    expect(isRemoteApi("https://studio-api.burakkoc.net")).toBe(true);
    expect(isRemoteApi("http://127.0.0.1:8787")).toBe(false);
    expect(isRemoteApi("http://localhost:8787")).toBe(false);
    expect(isRemoteApi(undefined)).toBe(false);
  });
});

describe("CloudFontInstaller (the cloud worker)", () => {
  const ttf = new Uint8Array([0, 1, 0, 0, 9, 9, 9, 9]);
  const otherTtf = new Uint8Array([0, 1, 0, 0, 7, 7, 7, 7]);

  function setup(extra: Parameters<typeof fakeApi>[0] = {}) {
    const fake = fakeApi({
      assets: [
        asset("asset_m1", `${systemFontAssetPrefix("Gilroy")}Gilroy-Bold.otf`, ttf),
        // Another family whose slug starts the same way: not Gilroy's.
        asset("asset_m2", `${systemFontAssetPrefix("Gilroy Alt")}GilroyAlt.otf`, otherTtf),
      ],
      files: { asset_m1: ttf, asset_m2: otherTtf, asset_kit: otherTtf },
      ...extra,
    });
    const dir = tmp();
    const logs: string[] = [];
    const installedCalls: string[][] = [];
    let refreshed = 0;
    let t = 0;
    const installer = new CloudFontInstaller({
      dir,
      log: (level, line) => logs.push(`${level}: ${line}`),
      onInstalled: (files) => {
        installedCalls.push(files);
      },
      refreshCache: async () => {
        refreshed++;
      },
      now: () => t,
    });
    const input = (families: string[], kit: BrandKit | null = null): BrandFontInput => ({
      api: fake.api,
      brandId: brand.id,
      context: systemContext(families),
      kit: kit ? { kit, logoExt: {} } : null,
    });
    return {
      ...fake,
      dir,
      logs,
      installedCalls,
      installer,
      input,
      refreshed: () => refreshed,
      advance: (ms: number) => {
        t += ms;
      },
    };
  }

  it("installs the Mac's mirrored files of a by-name family into the fontconfig folder", async () => {
    const s = setup();
    const report = await s.installer.ensure(s.input(["Gilroy"]));
    expect(report.missing).toEqual([]);
    expect(report.installed).toHaveLength(1);
    const file = report.installed[0] as string;
    expect(path.dirname(file)).toBe(path.join(s.dir, brand.id));
    expect(readFileSync(file)).toEqual(Buffer.from(ttf));
    expect(s.calls.download).toEqual(["asset_m1"]);
    expect(s.refreshed()).toBe(1);
    expect(s.installedCalls).toEqual([[file]]);
    // No leftover partial file.
    expect(readdirSync(path.dirname(file)).some((n) => n.endsWith(".part"))).toBe(false);
  });

  it("takes the kit's font file of the same family, and never downloads a file twice", async () => {
    const s = setup({
      kit: kitWith([
        { source: "system", family: "Brand Sans", role: "any", styles: [], licenseNote: "" },
        {
          source: "file",
          assetId: "asset_kit",
          family: "brand  sans",
          role: "any",
          styles: [],
          licenseNote: "",
        },
      ]),
    });
    const first = await s.installer.ensure(s.input(["Brand Sans"]));
    expect(first.missing).toEqual([]);
    expect(s.calls.download).toEqual(["asset_kit"]);
    // A new container session (the cache expired): the file on disk is reused.
    s.advance(10 * 60_000);
    const again = await s.installer.ensure(s.input(["Brand Sans"]));
    expect(again.installed).toEqual([]);
    expect(s.calls.download).toEqual(["asset_kit"]);
    expect(s.installedCalls).toHaveLength(1);
  });

  it("reuses one lookup per brand for a while (a batch of posts costs one list call)", async () => {
    const s = setup();
    await s.installer.ensure(s.input(["Gilroy"]));
    await s.installer.ensure(s.input(["Gilroy"]));
    await s.installer.ensure(s.input(["Gilroy"]));
    expect(s.calls.list).toHaveLength(1);
  });

  it("refuses a file whose bytes do not match the stored SHA-256", async () => {
    const s = setup({ files: { asset_m1: otherTtf } });
    const report = await s.installer.ensure(s.input(["Gilroy"]));
    expect(report.installed).toEqual([]);
    expect(report.missing).toEqual(["Gilroy"]);
    expect(s.logs.join("\n")).toContain("SHA-256 tutmuyor");
  });

  it("says once, in Turkish, when a family is nowhere (Apple's own fonts stay on the Mac)", async () => {
    const s = setup();
    const report = await s.installer.ensure(s.input(["Helvetica Neue", "Gilroy"]));
    expect(report.missing).toEqual(["Helvetica Neue"]);
    s.advance(10 * 60_000);
    await s.installer.ensure(s.input(["Helvetica Neue", "Gilroy"]));
    const warnings = s.logs.filter((l) => l.includes('"Helvetica Neue"'));
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain("yedek font");
  });

  it("does nothing for a brand that uses fonts only as files", async () => {
    const s = setup();
    const report = await s.installer.ensure(s.input([]));
    expect(report).toEqual({ families: [], installed: [], missing: [] });
    expect(s.calls.list).toHaveLength(0);
  });

  it("never fails the job: an API error is a warning", async () => {
    const s = setup();
    (s.api.client.assets as { list: unknown }).list = async () => {
      throw new Error("HTTP 503");
    };
    await expect(s.installer.prepare(s.input(["Gilroy"]))).resolves.toBeUndefined();
    expect(s.logs.join("\n")).toContain("marka fontları hazırlanamadı");
  });
});

describe("SystemFontMirror (the Mac worker)", () => {
  const files: Record<string, Uint8Array> = {
    "/Users/b/Library/Fonts/Gilroy-Bold.otf": new Uint8Array([79, 84, 84, 79, 1]),
    "/Users/b/Library/Fonts/Gilroy-Regular.otf": new Uint8Array([79, 84, 84, 79, 2]),
    "/System/Library/Fonts/HelveticaNeue.ttc": new Uint8Array([116, 116, 99, 102]),
  };

  function setup(existing: Asset[] = []) {
    const fake = fakeApi({ assets: existing });
    const logs: string[] = [];
    const mirror = new SystemFontMirror({
      locate: async (family) =>
        family === "Gilroy"
          ? ["/Users/b/Library/Fonts/Gilroy-Bold.otf", "/Users/b/Library/Fonts/Gilroy-Regular.otf"]
          : family === "Helvetica Neue"
            ? ["/System/Library/Fonts/HelveticaNeue.ttc"]
            : [],
      allowFile: (f) => userInstalledFont(f, "/Users/b"),
      readBytes: async (f) => files[f] as Uint8Array,
      fileSize: async (f) => (files[f] as Uint8Array).byteLength,
      log: (level, line) => logs.push(`${level}: ${line}`),
    });
    const input = (families: string[]): BrandFontInput => ({
      api: fake.api,
      brandId: brand.id,
      context: systemContext(families),
      kit: null,
    });
    return { ...fake, logs, mirror, input };
  }

  it("copies the installed family's files once, as generated font assets the cloud finds", async () => {
    const s = setup();
    await s.mirror.prepare(s.input(["Gilroy", "Helvetica Neue", "Not Installed"]));
    await s.mirror.flush();
    expect(s.calls.upload).toEqual([
      "sistem-fontu--gilroy--Gilroy-Bold.otf",
      "sistem-fontu--gilroy--Gilroy-Regular.otf",
    ]);
    expect(s.assets.every((a) => a.kind === "font" && a.source === "generated")).toBe(true);
    expect(s.assets.map((a) => a.mimeType)).toEqual(["font/otf", "font/otf"]);
    // Apple's Helvetica Neue never leaves the Mac.
    expect(s.logs.join("\n")).toContain("Apple'ın kendi fontu");

    // The next post of the brand: nothing again (once per worker run).
    await s.mirror.prepare(s.input(["Gilroy"]));
    await s.mirror.flush();
    expect(s.calls.upload).toHaveLength(2);
  });

  it("does not send a file the brand's media already has (same SHA-256)", async () => {
    const stored = asset(
      "asset_old",
      "sistem-fontu--gilroy--Gilroy-Bold.otf",
      files["/Users/b/Library/Fonts/Gilroy-Bold.otf"] as Uint8Array,
    );
    const s = setup([stored]);
    await s.mirror.prepare(s.input(["Gilroy"]));
    await s.mirror.flush();
    expect(s.calls.upload).toEqual(["sistem-fontu--gilroy--Gilroy-Regular.otf"]);
  });

  it("the cloud installer finds what the Mac mirrored (end to end through the media)", async () => {
    const s = setup();
    await s.mirror.prepare(s.input(["Gilroy"]));
    await s.mirror.flush();
    const dir = tmp();
    const installer = new CloudFontInstaller({ dir, log: () => {}, refreshCache: async () => {} });
    const report = await installer.ensure({
      api: s.api,
      brandId: brand.id,
      context: systemContext(["Gilroy"]),
      kit: null,
    });
    expect(report.missing).toEqual([]);
    expect(report.installed.map((f) => path.extname(f))).toEqual([".otf", ".otf"]);
  });
});

describe("loadBrandContext runs the brand font step", () => {
  it("hands the built context (and the kit it read) to the provider", async () => {
    const seen: BrandFontInput[] = [];
    const kit = kitWith([
      { source: "system", family: "Gilroy", role: "any", styles: [], licenseNote: "" },
    ]);
    const api = {
      baseUrl: "https://studio.example.com",
      client: {
        brands: { get: async () => brand },
        brandProfiles: {
          current: async () => {
            throw Object.assign(new Error("none"), { status: 404 });
          },
        },
        brandKits: { get: async () => kit },
        assets: { get: async () => ({}) },
      },
      downloadAsset: async () => ({ bytes: new Uint8Array(), contentType: "x" }),
    } as unknown as StudioApi;
    const context = await loadBrandContext({
      api,
      brandId: brand.id,
      cacheDir: tmp(),
      fonts: { prepare: async (input) => void seen.push(input) },
    });
    expect(seen).toHaveLength(1);
    expect(seen[0]?.context).toBe(context);
    expect(seen[0]?.kit?.kit).toBe(kit);
    expect(context.manifest.systemFontFamilies).toEqual(["Gilroy"]);
  });
});

// --- Turkish text drawn with the brand's font (real Chromium) ---------------------------------

const chromiumOk = inject("chromiumAvailable");

describe.skipIf(!chromiumOk || !existsSync(VENTA_FONTS))(
  "Turkish letters are drawn with the brand font, not a fallback",
  () => {
    const renderer = createRenderer();
    afterAll(() => renderer.close());

    /** A brand whose text font comes as files (latin + latin-ext subsets, like Fontsource). */
    function montserratContext(api: StudioApi): BrandContext {
      const profile = {
        version: 3,
        status: "approved",
        designRules: "",
        voice: "",
        tokens: {
          id: "venta",
          name: "Venta",
          version: "3",
          color: { paper: "#FFFFFF", ink: "#151515", accent: "#2F5D50" },
          font: {
            display: {
              family: "Montserrat",
              files: [
                "fonts/montserrat-latin-wght-normal.woff2",
                "fonts/montserrat-latin-ext-wght-normal.woff2",
              ],
              axes: { wght: [100, 900] },
              fallback: "serif",
            },
            text: {
              family: "Montserrat",
              files: [
                "fonts/montserrat-latin-wght-normal.woff2",
                "fonts/montserrat-latin-ext-wght-normal.woff2",
              ],
              axes: { wght: [100, 900] },
              fallback: "serif",
            },
          },
          type: { headline: { font: "display", size: 72, weight: 800, leading: 1.05 } },
          space: { margin: 72, scale: [8, 16, 24] },
          radius: {},
          logos: {},
          usage: { background: "paper", text: "ink", accent: "accent" },
          fileAssets: {
            "fonts/montserrat-latin-wght-normal.woff2": "asset_latin",
            "fonts/montserrat-latin-ext-wght-normal.woff2": "asset_latin_ext",
          },
        },
      } as unknown as BrandProfile;
      return buildBrandContext({ brand, profile, api, cacheDir: tmp() });
    }

    it("every glyph of the Turkish sample comes from Montserrat (latin + latin-ext files)", async () => {
      const bytes = {
        asset_latin: new Uint8Array(
          readFileSync(path.join(VENTA_FONTS, "montserrat-latin-wght-normal.woff2")),
        ),
        asset_latin_ext: new Uint8Array(
          readFileSync(path.join(VENTA_FONTS, "montserrat-latin-ext-wght-normal.woff2")),
        ),
      };
      const fake = fakeApi({ files: bytes });
      const context = montserratContext(fake.api);
      expect(context.mode).toBe("approved");
      const browser = await renderer.browser();
      const page = await browser.newPage({ javaScriptEnabled: false });
      try {
        await page.route("**/*", async (route) => {
          const url = new URL(route.request().url());
          if (url.origin !== VIRTUAL_ORIGIN) return route.abort("blockedbyclient");
          if (url.pathname === "/post.html") {
            return route.fulfill({
              status: 200,
              headers: { "content-type": "text/html; charset=utf-8" },
              body: `<!doctype html><html lang="tr"><head><meta charset="utf-8"><link rel="stylesheet" href="/brand/brand.css"></head>
<body><h1 id="t" class="ts-headline">${TURKISH_SAMPLE}</h1></body></html>`,
            });
          }
          const res = await context.resolver.resolve(url.pathname);
          if (!res) return route.fulfill({ status: 404, body: "" });
          return route.fulfill({
            status: 200,
            headers: { "content-type": res.contentType },
            body: Buffer.from(res.body),
          });
        });
        await page.goto(`${VIRTUAL_ORIGIN}/post.html`, { waitUntil: "load" });
        await page.evaluate("document.fonts.ready");
        const fonts = await platformFontsOf(page, "#t");
        // Both subsets were needed: ç ö ü are Latin-1, ğ ı İ ş are Latin Extended-A.
        expect(fake.calls.download.sort()).toEqual(["asset_latin", "asset_latin_ext"]);
        expect(fonts.length).toBeGreaterThan(0);
        expect(drawnWith(fonts, "Montserrat")).toBe(true);
        expect(fonts.every((f) => f.isCustomFont)).toBe(true);
        const glyphs = fonts.reduce((n, f) => n + f.glyphCount, 0);
        expect(glyphs).toBeGreaterThanOrEqual(TURKISH_SAMPLE.replace(/\s/g, "").length);
      } finally {
        await page.close();
      }
    });

    it("without the latin-ext file the Turkish letters fall back (the check really tells)", async () => {
      const fake = fakeApi({
        files: {
          asset_latin: new Uint8Array(
            readFileSync(path.join(VENTA_FONTS, "montserrat-latin-wght-normal.woff2")),
          ),
        },
      });
      const context = montserratContext(fake.api);
      const browser = await renderer.browser();
      const page = await browser.newPage({ javaScriptEnabled: false });
      try {
        await page.route("**/*", async (route) => {
          const url = new URL(route.request().url());
          if (url.origin !== VIRTUAL_ORIGIN) return route.abort("blockedbyclient");
          if (url.pathname === "/post.html") {
            return route.fulfill({
              status: 200,
              headers: { "content-type": "text/html; charset=utf-8" },
              body: `<!doctype html><html lang="tr"><head><meta charset="utf-8"><link rel="stylesheet" href="/brand/brand.css"></head>
<body><h1 id="t" class="ts-headline">ğışİ</h1></body></html>`,
            });
          }
          const res = await context.resolver.resolve(url.pathname);
          if (!res) return route.fulfill({ status: 404, body: "" });
          return route.fulfill({
            status: 200,
            headers: { "content-type": res.contentType },
            body: Buffer.from(res.body),
          });
        });
        await page.goto(`${VIRTUAL_ORIGIN}/post.html`, { waitUntil: "load" });
        await page.evaluate("document.fonts.ready");
        const fonts = await platformFontsOf(page, "#t");
        expect(drawnWith(fonts, "Montserrat")).toBe(false);
        expect(fonts.some((f) => !isFamily(f, "Montserrat") && f.glyphCount > 0)).toBe(true);
      } finally {
        await page.close();
      }
    });
  },
);
