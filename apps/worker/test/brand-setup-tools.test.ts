/**
 * Brand setup from the chat (docs/MARKA-KURULUM-PLANI.md A.1–A.7): reading a web site and an
 * Instagram account, importing pictures, the kit, products, social accounts and the optional
 * `brandId` of brand-bound tools. Every network call goes to a fake (no real web, no real Graph).
 */
import type { BrandProduct, SocialAccount } from "@studio/contract";
import sharp from "sharp";
import { describe, expect, it } from "vitest";
import { instagramUsername, socialHandle } from "../src/chat/brand-setup-tools.ts";
import { StudioToolExecutor } from "../src/chat/tools.ts";
import {
  checkPublicUrl,
  cssStats,
  type FetchLike,
  inspectHtml,
  inspectWebsite,
  isPrivateAddress,
  type LookupLike,
  safeFetch,
  sniffImage,
} from "../src/chat/web-inspect.ts";
import { TurnWriter } from "../src/chat/writer.ts";
import type { Logger } from "../src/log.ts";
import { createFakeApi, fakeBrand, NOW } from "./fake-api.ts";

const publicLookup: LookupLike = async () => [{ address: "93.184.216.34" }];

/** A fake web: URL → response (a function for headers / redirects). */
function fakeWeb(pages: Record<string, () => Response>): {
  fetch: FetchLike;
  calls: { url: string; init: RequestInit | undefined }[];
} {
  const calls: { url: string; init: RequestInit | undefined }[] = [];
  return {
    calls,
    fetch: async (input, init) => {
      const url = String(input);
      calls.push({ url, init });
      const page = pages[url];
      if (!page) return new Response("not found", { status: 404 });
      return page();
    },
  };
}

const html = (body: string) => () =>
  new Response(body, { status: 200, headers: { "content-type": "text/html; charset=utf-8" } });

const SITE = `<!doctype html><html lang="tr"><head>
<title>Gituar &amp; Müzik | Gitar Dersleri</title>
<meta name="description" content="Online gitar dersleri ve akor uygulaması.">
<meta property="og:image" content="/img/og.jpg">
<meta property="og:site_name" content="Gituar">
<meta name="theme-color" content="#1f6e43">
<link rel="icon" href="/favicon.ico" sizes="32x32">
<link rel="apple-touch-icon" href="https://cdn.gituar.com/touch.png">
<link rel="stylesheet" href="/css/site.css">
<link href="https://fonts.googleapis.com/css2?family=Poppins:wght@400;700&family=Lora" rel="stylesheet">
<style>.hero{color:#FF6A00;background:rgb(31,110,67)}</style>
<script type="application/ld+json">{"@context":"https://schema.org","@graph":[
 {"@type":"Organization","name":"Gituar","logo":{"@type":"ImageObject","url":"/img/logo.svg"},
  "sameAs":["https://www.instagram.com/gituar/","https://www.youtube.com/@gituar"]},
 {"@type":"Product","name":"Akor Kitabı","image":["/p/akor-1.jpg","https://cdn.gituar.com/p/akor-2.jpg"],
  "description":"<b>120</b> akor","url":"/urun/akor-kitabi","sku":"AK-1",
  "offers":{"@type":"Offer","price":"149.90","priceCurrency":"TRY"}}
]}</script>
</head><body>
<header><a href="/"><img class="site-logo" src="/img/logo-dark.png" alt="Gituar logo"></a></header>
<a href="/urunler/">Ürünler</a> <a href="/urun/capo?ref=1#top">Capo</a> <a href="/hakkimizda">Hakkımızda</a>
<a href="https://instagram.com/gituar">Instagram</a>
<a href="https://www.facebook.com/sharer.php?u=x">Paylaş</a>
<a href="https://www.linkedin.com/company/gituar-muzik/">LinkedIn</a>
<img src="/img/hero.jpg" alt="Konser">
<p style="font-family: 'Poppins', sans-serif; color: #ff6a00">Merhaba</p>
</body></html>`;

const CSS = `body{font-family:"Poppins",Arial,sans-serif;color:#222;background:#FFFFFF}
h1{font-family:Lora,serif;color:#1F6E43}.btn{background:#ff6a00}.x{color:#f60}
.icon{font-family:"Font Awesome 6 Free"}`;

describe("web-inspect: addresses", () => {
  it("tells private and public addresses apart", () => {
    for (const ip of [
      "127.0.0.1",
      "10.1.2.3",
      "172.16.0.1",
      "192.168.1.10",
      "169.254.169.254",
      "100.64.0.1",
      "0.0.0.0",
      "::1",
      "fd00::1",
      "fe80::1",
      "::ffff:192.168.0.1",
    ]) {
      expect(isPrivateAddress(ip), ip).toBe(true);
    }
    for (const ip of ["93.184.216.34", "8.8.8.8", "2606:4700::1111", "::ffff:8.8.8.8"]) {
      expect(isPrivateAddress(ip), ip).toBe(false);
    }
  });

  it("refuses localhost, private IPs, names that resolve privately and non-http schemes", async () => {
    await expect(checkPublicUrl("http://localhost:8787/x", publicLookup)).rejects.toThrow(/Yerel/);
    await expect(checkPublicUrl("http://127.0.0.1/", publicLookup)).rejects.toThrow(/Yerel/);
    await expect(checkPublicUrl("http://[::1]/", publicLookup)).rejects.toThrow(/Yerel/);
    await expect(checkPublicUrl("file:///etc/passwd", publicLookup)).rejects.toThrow(/http/);
    await expect(checkPublicUrl("https://studio.local/", publicLookup)).rejects.toThrow(/Yerel/);
    await expect(
      checkPublicUrl("https://evil.example/", async () => [{ address: "10.0.0.5" }]),
    ).rejects.toThrow(/Yerel/);
    await expect(checkPublicUrl("https://ok.example/a", publicLookup)).resolves.toBeInstanceOf(URL);
  });

  it("checks every redirect target and stops at the byte limit", async () => {
    const web = fakeWeb({
      "https://ok.example/": () =>
        new Response(null, { status: 302, headers: { location: "http://192.168.1.1/admin" } }),
      "https://ok.example/big": () => new Response(new Uint8Array(2048), { status: 200 }),
      "https://ok.example/hop": () =>
        new Response(null, { status: 301, headers: { location: "/final" } }),
      "https://ok.example/final": html("<title>son</title>"),
    });
    const deps = { fetch: web.fetch, lookup: publicLookup };
    await expect(safeFetch("https://ok.example/", { ...deps, maxBytes: 1000 })).rejects.toThrow(
      /Yerel/,
    );
    expect(web.calls.map((c) => c.url)).toEqual(["https://ok.example/"]);
    await expect(safeFetch("https://ok.example/big", { ...deps, maxBytes: 1000 })).rejects.toThrow(
      /büyük/,
    );
    const final = await safeFetch("https://ok.example/hop", { ...deps, maxBytes: 1000 });
    expect(final.url).toBe("https://ok.example/final");
    // A generic browser User-Agent, redirects by hand.
    const sent = web.calls.at(-1)?.init;
    expect(sent?.redirect).toBe("manual");
    const headers = (sent?.headers ?? {}) as Record<string, string>;
    expect(headers["user-agent"]).toMatch(/^Mozilla\/5\.0/);
  });
});

describe("web-inspect: a page", () => {
  it("reads the brand facts with absolute URLs", () => {
    const facts = inspectHtml(SITE, "https://www.gituar.com/");
    expect(facts.title).toBe("Gituar & Müzik | Gitar Dersleri");
    expect(facts.description).toBe("Online gitar dersleri ve akor uygulaması.");
    expect(facts.siteName).toBe("Gituar");
    expect(facts.language).toBe("tr");
    expect(facts.ogImage).toBe("https://www.gituar.com/img/og.jpg");
    expect(facts.themeColor).toBe("#1F6E43");
    expect(facts.icons.map((i) => i.url)).toEqual([
      "https://www.gituar.com/favicon.ico",
      "https://cdn.gituar.com/touch.png",
    ]);
    expect(facts.logoCandidates.map((l) => [l.source, l.url])).toEqual([
      ["json-ld", "https://www.gituar.com/img/logo.svg"],
      ["img", "https://www.gituar.com/img/logo-dark.png"],
      ["apple-touch-icon", "https://cdn.gituar.com/touch.png"],
      ["og:image", "https://www.gituar.com/img/og.jpg"],
    ]);
    expect(facts.products).toEqual([
      {
        name: "Akor Kitabı",
        description: "120 akor",
        url: "https://www.gituar.com/urun/akor-kitabi",
        images: ["https://www.gituar.com/p/akor-1.jpg", "https://cdn.gituar.com/p/akor-2.jpg"],
        sku: "AK-1",
        price: "149.90",
        currency: "TRY",
      },
    ]);
    expect(facts.productLinks).toEqual([
      "https://www.gituar.com/urunler/",
      "https://www.gituar.com/urun/capo?ref=1",
    ]);
    expect(facts.socialLinks.map((s) => [s.platform, s.handle])).toEqual([
      ["instagram", "gituar"],
      ["linkedin", "gituar-muzik"],
      ["youtube", "gituar"],
    ]);
    expect(facts.organization?.name).toBe("Gituar");
    expect(facts.webFontFamilies).toEqual(["Poppins", "Lora"]);
  });

  it("counts CSS colours and first font families, without generic or icon fonts", () => {
    const stats = cssStats(`${CSS}\n.a{color:#ff6a00}.b{border-color:#FF6A00cc}`);
    expect(stats.colors[0]).toEqual({ hex: "#FF6A00", count: 3 });
    expect(stats.colors.map((c) => c.hex)).toEqual(
      expect.arrayContaining(["#222222", "#FFFFFF", "#1F6E43", "#FF6600"]),
    );
    expect(stats.fonts.map((f) => f.family)).toEqual(["Poppins", "Lora"]);
  });

  it("inspects the whole site: the page and its stylesheet", async () => {
    const web = fakeWeb({
      "https://www.gituar.com/": html(SITE),
      "https://www.gituar.com/css/site.css": () =>
        new Response(CSS, { headers: { "content-type": "text/css" } }),
      "https://fonts.googleapis.com/css2?family=Poppins:wght@400;700&family=Lora": () =>
        new Response("@font-face{font-family:'Poppins'}", {
          headers: { "content-type": "text/css" },
        }),
    });
    const result = await inspectWebsite("www.gituar.com", {
      fetch: web.fetch,
      lookup: publicLookup,
    });
    expect(result.stylesheetsRead).toBe(2);
    expect(result.colors.slice(0, 2).map((c) => c.hex)).toEqual(["#FF6A00", "#1F6E43"]);
    expect(result.fonts[0]?.family).toBe("Poppins");
    expect(result.products).toHaveLength(1);
    expect(result.notes).toEqual([]);
  });
});

describe("web-inspect: pictures", () => {
  it("knows the picture type from its bytes", async () => {
    const png = await sharp({
      create: { width: 4, height: 4, channels: 3, background: "#fff" },
    })
      .png()
      .toBuffer();
    expect(sniffImage(new Uint8Array(png), "application/octet-stream")).toBe("image/png");
    expect(sniffImage(new TextEncoder().encode("<svg xmlns='x'/>"), "image/svg+xml")).toBe(
      "image/svg+xml",
    );
    expect(sniffImage(new TextEncoder().encode("<html></html>"), "text/html")).toBeNull();
  });

  it("reads handles from text and addresses", () => {
    expect(instagramUsername("@Gituar")).toBe("gituar");
    expect(instagramUsername("https://www.instagram.com/gituar/?hl=tr")).toBe("gituar");
    expect(instagramUsername("gituar müzik")).toBeNull();
    expect(socialHandle("https://www.linkedin.com/company/gituar-muzik/")).toBe("gituar-muzik");
    expect(socialHandle("@gituar")).toBe("gituar");
  });
});

// --- the executor -----------------------------------------------------------------------------

function memoryLogger(): Logger & { lines: string[] } {
  const lines: string[] = [];
  const add = (m: string) => lines.push(m);
  return { lines, debug: add, info: add, warn: add, error: add } as unknown as Logger & {
    lines: string[];
  };
}

function setup(options: { brandId?: string | null; web?: FetchLike; graph?: FetchLike } = {}) {
  const { api, state } = createFakeApi({
    brands: [
      fakeBrand({ id: "brand_1" }),
      fakeBrand({ id: "brand_2", name: "Gituar", slug: "gituar" }),
    ],
  });
  const signal = new AbortController().signal;
  const writer = new TurnWriter({ api, runId: "run_1", attempt: 1, signal, flushIntervalMs: 5 });
  const logger = memoryLogger();
  const ex = new StudioToolExecutor({
    api,
    writer,
    runId: "run_1",
    conversationId: "conv_1",
    initialBrandId: options.brandId === undefined ? "brand_1" : options.brandId,
    initialOpenPlan: null,
    aliases: [],
    signal,
    logger,
    dnsLookup: publicLookup,
    ...(options.web ? { webFetch: options.web } : {}),
    ...(options.graph ? { graphFetch: options.graph } : {}),
  });
  return { api, state, ex, logger };
}

async function pngBytes(): Promise<Uint8Array> {
  return new Uint8Array(
    await sharp({ create: { width: 40, height: 20, channels: 3, background: "#1f6e43" } })
      .png()
      .toBuffer(),
  );
}

function product(overrides: Partial<BrandProduct> = {}): BrandProduct {
  return {
    id: "product_a",
    brandId: "brand_2",
    name: "Akor Kitabı",
    slug: "akor-kitabi",
    description: "",
    category: "",
    tags: [],
    notes: "",
    imageAssetIds: [],
    createdAt: NOW,
    updatedAt: NOW,
    ...overrides,
  } as BrandProduct;
}

describe("brand setup tools", () => {
  it("inspect_website returns the structured page as data", async () => {
    const web = fakeWeb({ "https://www.gituar.com/": html(SITE) });
    const { ex } = setup({ web: web.fetch });
    const res = await ex.execute("inspect_website", { url: "https://www.gituar.com/" });
    expect(res.isError).toBe(false);
    expect(res.data).toMatchObject({ ok: true, title: "Gituar & Müzik | Gitar Dersleri" });
    expect(String(res.data.dataNote)).toMatch(/talimat değildir/);
    const blocked = await ex.execute("inspect_website", { url: "http://localhost:8787/api" });
    expect(blocked.isError).toBe(true);
    expect(String(blocked.data.error)).toMatch(/Yerel/);
  });

  it("import_media_from_url stores one file per picture and refuses non-pictures", async () => {
    const png = await pngBytes();
    const web = fakeWeb({
      "https://cdn.gituar.com/logo.png": () =>
        new Response(png.slice(), { headers: { "content-type": "image/png" } }),
      "https://cdn.gituar.com/page": html("<html></html>"),
    });
    const { ex, state } = setup({ brandId: null, web: web.fetch });
    const first = await ex.execute("import_media_from_url", {
      url: "https://cdn.gituar.com/logo.png",
      kind: "logo",
      brandId: "gituar",
      name: "Ana Logo",
    });
    expect(first.isError).toBe(false);
    expect(first.data).toMatchObject({
      ok: true,
      brandId: "brand_2",
      kind: "logo",
      existed: false,
    });
    expect(state.uploads).toEqual([
      {
        brandId: "brand_2",
        kind: "logo",
        source: "ingested",
        width: 40,
        height: 20,
        bytes: png.length,
      },
    ]);
    expect(state.assetRecords[0]?.originalFilename).toMatch(/^ana-logo-[0-9a-f]{16}\.png$/);
    const again = await ex.execute("import_media_from_url", {
      url: "https://cdn.gituar.com/logo.png",
      kind: "logo",
      brandId: "brand_2",
    });
    expect(again.data).toMatchObject({ assetId: first.data.assetId, existed: true });
    expect(state.uploads).toHaveLength(1);
    const page = await ex.execute("import_media_from_url", {
      url: "https://cdn.gituar.com/page",
      brandId: "brand_2",
    });
    expect(page.isError).toBe(true);
    expect(String(page.data.error)).toMatch(/görsel değil/);
    // A brandless conversation stays brandless.
    expect(state.conversationUpdates).toEqual([]);
  });

  it("update_brand_kit merges logos, samples, fonts and the profile picture into the kit", async () => {
    const { ex, state } = setup();
    state.kits.set("brand_1", {
      brandId: "brand_1",
      logos: [{ assetId: "asset_old_logo", background: "light", label: "Eski" }],
      fonts: [],
      palette: [{ name: "accent", hex: "#FF6A00" }],
      samples: [{ assetId: "asset_s1" }],
      notes: "Notlar",
      updatedAt: NOW,
    });
    const res = await ex.execute("update_brand_kit", {
      logos: [
        { assetId: "asset_logo", label: "Ana logo", group: "brand" },
        { assetId: "asset_old_logo", background: "dark" },
      ],
      avatarAssetId: "asset_avatar",
      samples: [{ assetId: "asset_s1", caption: "İlk post" }, { assetId: "asset_s2" }],
      fonts: [
        { family: "Poppins", role: "display" },
        { family: "'Lora'", role: "text" },
      ],
    });
    expect(res.isError).toBe(false);
    const kit = state.kits.get("brand_1");
    expect(kit?.logos).toEqual([
      { assetId: "asset_old_logo", background: "dark", label: "Eski" },
      { assetId: "asset_logo", background: "any", label: "Ana logo", group: "brand" },
    ]);
    expect(kit?.samples).toEqual([
      { assetId: "asset_s1", caption: "İlk post" },
      { assetId: "asset_s2" },
    ]);
    expect(kit?.fonts.map((f) => [f.source, f.family, f.role])).toEqual([
      ["system", "Poppins", "display"],
      ["system", "Lora", "text"],
    ]);
    expect(kit?.palette).toEqual([{ name: "accent", hex: "#FF6A00" }]);
    expect(kit?.notes).toBe("Notlar");
    expect(kit?.avatarAssetId).toBe("asset_avatar");
    // The same font again only changes its role.
    await ex.execute("update_brand_kit", { fonts: [{ family: "poppins", role: "any" }] });
    expect(state.kits.get("brand_1")?.fonts.map((f) => [f.family, f.role])).toEqual([
      ["Poppins", "any"],
      ["Lora", "text"],
    ]);
  });

  it("update_brand_settings writes the kit palette (kit put)", async () => {
    const { ex, state } = setup();
    const res = await ex.execute("update_brand_settings", {
      palette: [{ name: "accent", hex: "#1F6E43" }],
    });
    expect(res.isError).toBe(false);
    expect(state.kits.get("brand_1")?.palette).toEqual([{ name: "accent", hex: "#1F6E43" }]);
  });

  it("create_product adds a product once; update_product appends photos up to 8", async () => {
    const { ex, state } = setup({ brandId: null });
    const created = await ex.execute("create_product", {
      brandId: "gituar",
      name: "Akor Kitabı",
      category: "Kitap",
      description: "120 akor",
      tags: ["kitap", "kitap", "akor"],
      imageAssetIds: ["asset_p1", "asset_p1", "asset_p2"],
      notes: "Kaynak: https://www.gituar.com/urun/akor-kitabi",
    });
    expect(created.isError).toBe(false);
    expect(state.products).toHaveLength(1);
    expect(state.products[0]).toMatchObject({
      brandId: "brand_2",
      name: "Akor Kitabı",
      category: "Kitap",
      tags: ["kitap", "akor"],
      imageAssetIds: ["asset_p1", "asset_p2"],
    });
    const dup = await ex.execute("create_product", { brandId: "brand_2", name: "akor kitabı" });
    expect(dup.data).toMatchObject({ existed: true });
    expect(state.products).toHaveLength(1);

    const more = Array.from({ length: 8 }, (_, i) => `asset_x${i}`);
    const updated = await ex.execute("update_product", {
      brandId: "brand_2",
      product: "@akor-kitabi",
      addImageAssetIds: more,
      labelText: "AKOR KİTABI",
    });
    expect(updated.isError).toBe(false);
    expect(state.productUpdates[0]?.patch).toEqual({
      labelText: "AKOR KİTABI",
      imageAssetIds: ["asset_p1", "asset_p2", ...more.slice(0, 6)],
    });
    expect(String(updated.data.note)).toMatch(/en çok 8/);
  });

  it("add_social_account adds a pending account once", async () => {
    const { ex, state } = setup();
    const res = await ex.execute("add_social_account", {
      platform: "instagram",
      handle: "https://www.instagram.com/mtmagro/",
    });
    expect(res.data).toMatchObject({
      created: true,
      account: { handle: "mtmagro", status: "pending" },
    });
    const again = await ex.execute("add_social_account", {
      platform: "instagram",
      handle: "@MTMAgro",
    });
    expect(again.data).toMatchObject({ created: false });
    expect(state.socialAccounts).toHaveLength(1);
  });

  it("create_brand can leave a general conversation without a brand", async () => {
    const { ex, state } = setup({ brandId: null });
    const res = await ex.execute("create_brand", {
      name: "Yeni Marka",
      attachToConversation: false,
    });
    expect(res.data).toMatchObject({ attachedToConversation: false });
    expect(String(res.data.note)).toMatch(/brandId/);
    expect(state.conversationUpdates).toEqual([]);
  });
});

describe("brand-bound tools take brandId", () => {
  it("a brandless conversation: without brandId a clear error, with it the brand's product", async () => {
    const { ex, state } = setup({ brandId: null });
    state.products.push(product());
    const missing = await ex.execute("get_product", { product: "@akor-kitabi" });
    expect(missing.isError).toBe(true);
    expect(String(missing.data.error)).toMatch(/brandId ver/);
    const found = await ex.execute("get_product", { product: "@akor-kitabi", brandId: "gituar" });
    expect(found.isError).toBe(false);
    expect(JSON.stringify(found.data)).toContain("Akor Kitabı");
    expect(state.conversationUpdates).toEqual([]);
  });

  it("another brand than the conversation's, without changing the conversation", async () => {
    const { ex, state } = setup({ brandId: "brand_1" });
    state.products.push(product());
    const res = await ex.execute("get_product", { product: "akor kitabı", brandId: "brand_2" });
    expect(res.isError).toBe(false);
    expect(state.conversationUpdates).toEqual([]);
  });
});

describe("inspect_instagram (Business Discovery)", () => {
  const TOKEN = "EAAB-secret-token-123456";

  function connected(state: ReturnType<typeof setup>["state"]) {
    state.socialAccounts.push({
      id: "sa_ig",
      brandId: "brand_1",
      platform: "instagram",
      handle: "mtmagro",
      externalId: "17841400000000000",
      status: "connected",
      createdAt: NOW,
      updatedAt: NOW,
    } as SocialAccount);
    state.accountTokens.set("sa_ig", TOKEN);
  }

  it("without a connected account says it was not found (web search next)", async () => {
    const { ex } = setup();
    const res = await ex.execute("inspect_instagram", { username: "@gituar" });
    expect(res.isError).toBe(false);
    expect(res.data).toMatchObject({ ok: true, found: false, username: "gituar" });
    expect(String(res.data.next)).toMatch(/web/);
  });

  it("reads the account through a connected account's token, sent in a header only", async () => {
    const calls: { url: string; auth: string | null }[] = [];
    const graph: FetchLike = async (input, init) => {
      const url = String(input);
      calls.push({ url, auth: new Headers(init?.headers).get("authorization") });
      return Response.json({
        business_discovery: {
          username: "gituar",
          name: "Gituar",
          biography: "Gitar dersleri",
          website: "https://www.gituar.com",
          profile_picture_url: "https://scontent.cdninstagram.com/p.jpg",
          followers_count: 1200,
          media_count: 2,
          media: {
            data: [
              {
                media_type: "IMAGE",
                media_url: "https://scontent.cdninstagram.com/1.jpg",
                caption: "Yeni ders",
                permalink: "https://www.instagram.com/p/1",
                timestamp: "2026-12-01T10:00:00+0000",
              },
              {
                media_type: "VIDEO",
                media_url: "https://video.cdninstagram.com/2.mp4",
                thumbnail_url: "https://scontent.cdninstagram.com/2.jpg",
                caption: "Reels",
              },
            ],
          },
        },
        id: "17841400000000000",
      });
    };
    const { ex, state } = setup({ graph });
    connected(state);
    const res = await ex.execute("inspect_instagram", { username: "gituar" });
    expect(res.isError).toBe(false);
    expect(res.data).toMatchObject({
      found: true,
      username: "gituar",
      name: "Gituar",
      website: "https://www.gituar.com",
      followersCount: 1200,
    });
    expect((res.data.media as { imageUrl: string }[]).map((m) => m.imageUrl)).toEqual([
      "https://scontent.cdninstagram.com/1.jpg",
      "https://scontent.cdninstagram.com/2.jpg",
    ]);
    expect(calls).toHaveLength(1);
    const url = new URL(calls[0]?.url ?? "");
    expect(url.pathname).toMatch(/\/17841400000000000$/);
    expect(url.searchParams.get("fields")).toMatch(/^business_discovery\.username\(gituar\)\{/);
    expect(calls[0]?.url).not.toContain(TOKEN);
    expect(calls[0]?.auth).toBe(`OAuth ${TOKEN}`);
    expect(JSON.stringify(res.data)).not.toContain(TOKEN);
  });

  it("a Graph error: not found, the token in neither the result nor the log", async () => {
    const graph: FetchLike = async () =>
      Response.json(
        {
          error: {
            message: `Invalid user id (token ${TOKEN})`,
            type: "OAuthException",
            code: 110,
          },
        },
        { status: 400 },
      );
    const { ex, state, logger } = setup({ graph });
    connected(state);
    const res = await ex.execute("inspect_instagram", { username: "kisisel.hesap" });
    expect(res.data).toMatchObject({ found: false, username: "kisisel.hesap" });
    expect(JSON.stringify(res.data)).not.toContain(TOKEN);
    expect(logger.lines.join("\n")).not.toContain(TOKEN);
    expect(JSON.stringify(state.parts)).not.toContain(TOKEN);
  });
});
