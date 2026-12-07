// Çıktı klasörü (main/output-folder): approved posts and generated pictures written as files to
// the owner's folder, brand by brand and product by product; against a fake API and temporary
// folders (never the owner's real data).
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  baseName,
  captionText,
  dayStamp,
  extensionFor,
  freeStem,
  kindFolder,
  outputDir,
  promptTitle,
  safeSegment,
} from "../../src/main/output-folder/layout.ts";
import { LEDGER_FILE, MAX_PENDING, OutputLedger } from "../../src/main/output-folder/ledger.ts";
import {
  folderNotice,
  folderState,
  imageJobInfo,
  OutputFolder,
  type OutputFolderDeps,
  wantedExport,
} from "../../src/main/output-folder/service.ts";
import { defaultSettings, normalizeSettings } from "../../src/main/settings.ts";
import type { NoticeInput } from "../../src/shared/ipc.ts";

// --- a fake API ----------------------------------------------------------------------------------

interface FakeContent {
  id: string;
  brandId: string;
  type: "post" | "carousel" | "story" | "reel";
  title: string;
  caption: string;
  status: string;
  currentVersion: { id: string; version: number; contentHash: string } | null;
  approval: { versionId: string; contentHash: string; approvedAt: string } | null;
  deletedAt: string | null;
  source: { contentId: string; version: number; kind: "story" | "reel" } | null;
  publishDetails: { firstComment?: string | null } | null;
  clientShare: {
    state: string;
    stale: boolean;
    decidedAt: string | null;
  } | null;
}

interface FakeVersion {
  id: string;
  contentId: string;
  version: number;
  contentHash: string;
  slides: { html: string; width: number; height: number; renderedAssetId: string | null }[];
}

interface FakeJob {
  id: string;
  type: string;
  status: string;
  brandId?: string;
  contentId?: string;
  payload: Record<string, unknown>;
  output?: Record<string, unknown>;
  createdAt: string;
  updatedAt: string;
  finishedAt?: string;
}

const T0 = "2026-12-07T09:00:00.000Z";
const APPROVED = "2026-12-07T10:00:00.000Z";

function fakeApi() {
  let clock = 0;
  const contents = new Map<string, { content: FakeContent; seq: number }>();
  const versions = new Map<string, FakeVersion>();
  const jobs: FakeJob[] = [];
  const brands: Record<string, string> = { b1: "Gituar", b2: "Tarla/Bahçe: Ürünler" };
  const products: Record<string, { brandId: string; name: string }> = {
    p1: { brandId: "b1", name: "Boro Gübre" },
    p2: { brandId: "b1", name: "Tohum" },
  };
  const assets = new Map<string, { bytes: Uint8Array; mime: string }>();
  const approvals: { contentId: string; productId: string | null }[] = [];
  const requests: string[] = [];
  const posted: { path: string; body: unknown }[] = [];
  let down = false;
  let jobSeq = 0;

  const json = (status: number, body: unknown) =>
    new Response(JSON.stringify(body), {
      status,
      headers: { "content-type": "application/json" },
    });

  const fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    if (down) throw new TypeError("fetch failed");
    const url = new URL(typeof input === "string" ? input : String(input));
    const path = url.pathname;
    const q = url.searchParams;
    requests.push(`${init?.method ?? "GET"} ${path}${url.search}`);
    const headers = new Headers(init?.headers);
    if (headers.get("X-Studio-Owner") !== "owner-secret") return json(401, {});
    if (init?.method === "POST" && path === "/api/jobs") {
      posted.push({ path, body: JSON.parse(String(init.body)) });
      return json(201, { id: "render-job" });
    }
    if (path === "/api/contents") {
      const since = q.get("updatedSince") ?? "0";
      const after = since === "0" ? -1 : Number(since.slice(1));
      const all = [...contents.values()]
        .filter((c) => (since === "0" ? !c.content.deletedAt : c.seq > after))
        .map((c) => c.content);
      const limit = Number(q.get("limit") ?? 20);
      const offset = Number(q.get("cursor") ?? 0);
      const items = all.slice(offset, offset + limit);
      const more = offset + limit < all.length;
      return json(200, {
        items,
        nextCursor: more ? String(offset + limit) : null,
        ...(offset === 0 ? { syncToken: `t${clock}` } : {}),
      });
    }
    let m = /^\/api\/contents\/([^/]+)$/.exec(path);
    if (m) {
      const found = contents.get(decodeURIComponent(m[1] ?? ""));
      return found ? json(200, found.content) : json(404, {});
    }
    if (path === "/api/content-versions") {
      const ids = (q.get("ids") ?? "").split(",");
      return json(200, { items: ids.map((id) => versions.get(id)).filter(Boolean) });
    }
    if (path === "/api/jobs") {
      const list = jobs
        .filter((j) => !q.get("type") || j.type === q.get("type"))
        .filter((j) => !q.get("status") || j.status === q.get("status"))
        .filter((j) => !q.get("contentId") || j.contentId === q.get("contentId"))
        .sort((a, b) => (a.id < b.id ? 1 : -1));
      const limit = Number(q.get("limit") ?? 20);
      const offset = Number(q.get("cursor") ?? 0);
      return json(200, {
        items: list.slice(offset, offset + limit),
        nextCursor: offset + limit < list.length ? String(offset + limit) : null,
      });
    }
    if (path === "/api/approvals") {
      return json(200, {
        items: approvals.filter((a) => a.contentId === q.get("contentId")),
        nextCursor: null,
      });
    }
    m = /^\/api\/brands\/([^/]+)\/products\/([^/]+)$/.exec(path);
    if (m) {
      const product = products[m[2] ?? ""];
      return product ? json(200, { id: m[2], name: product.name }) : json(404, {});
    }
    m = /^\/api\/brands\/([^/]+)$/.exec(path);
    if (m) {
      const name = brands[m[1] ?? ""];
      return name ? json(200, { id: m[1], name }) : json(404, {});
    }
    m = /^\/api\/assets\/([^/]+)\/content$/.exec(path);
    if (m) {
      const asset = assets.get(decodeURIComponent(m[1] ?? ""));
      return asset
        ? new Response(Buffer.from(asset.bytes), {
            status: 200,
            headers: { "content-type": asset.mime },
          })
        : json(404, {});
    }
    return json(404, {});
  }) as typeof globalThis.fetch;

  function touch(content: FakeContent) {
    clock += 1;
    contents.set(content.id, { content, seq: clock });
  }

  /** A post with one version of `slides` rendered slides (JPEG), approved at `approvedAt`. */
  function addPost(input: {
    id: string;
    type?: FakeContent["type"];
    title?: string;
    caption?: string;
    slides?: number;
    brandId?: string;
    productId?: string;
    approvedAt?: string | null;
    rendered?: boolean;
    video?: string;
  }): FakeContent {
    const type = input.type ?? "post";
    const version = newVersion(input.id, 1, input.slides ?? 1, input.rendered ?? true, input.video);
    const content: FakeContent = {
      id: input.id,
      brandId: input.brandId ?? "b1",
      type,
      title: input.title ?? "Kış kampanyası",
      caption: input.caption ?? "Kışa hazır mısın? #gituar #kış",
      status: input.approvedAt === null ? "draft" : "approved",
      currentVersion: { id: version.id, version: 1, contentHash: version.contentHash },
      approval:
        input.approvedAt === null
          ? null
          : {
              versionId: version.id,
              contentHash: version.contentHash,
              approvedAt: input.approvedAt ?? APPROVED,
            },
      deletedAt: null,
      source: null,
      publishDetails: null,
      clientShare: null,
    };
    if (input.productId) {
      jobs.push({
        id: `job-${String(++jobSeq).padStart(4, "0")}`,
        type: "content.generate",
        status: "succeeded",
        brandId: content.brandId,
        contentId: content.id,
        payload: { brief: "x", productIds: [input.productId] },
        createdAt: T0,
        updatedAt: T0,
      });
    }
    touch(content);
    return content;
  }

  function newVersion(
    contentId: string,
    number: number,
    slides: number,
    rendered: boolean,
    video?: string,
  ): FakeVersion {
    const id = `${contentId}-v${number}`;
    const version: FakeVersion = {
      id,
      contentId,
      version: number,
      contentHash: `${"0".repeat(60)}${String(number).padStart(4, "0")}`,
      slides: Array.from({ length: slides }, (_, i) => {
        const assetId = `${id}-s${i + 1}`;
        assets.set(assetId, {
          bytes: new TextEncoder().encode(`jpeg ${assetId}`),
          mime: "image/jpeg",
        });
        return {
          html: video
            ? `<html><body data-video-asset-id="${video}" data-cover-asset-id="${assetId}"></body></html>`
            : `<html><body>${assetId}</body></html>`,
          width: 1080,
          height: 1350,
          renderedAssetId: rendered ? assetId : null,
        };
      }),
    };
    if (video)
      assets.set(video, { bytes: new TextEncoder().encode(`mp4 ${video}`), mime: "video/mp4" });
    versions.set(id, version);
    return version;
  }

  /** A new version approved again (or only made current: `approvedAt` null). */
  function reapprove(
    id: string,
    input: { slides?: number; approvedAt?: string | null; caption?: string; title?: string } = {},
  ): void {
    const found = contents.get(id);
    if (!found) throw new Error(id);
    const c = found.content;
    const number = (c.currentVersion?.version ?? 0) + 1;
    const version = newVersion(id, number, input.slides ?? 1, true);
    const next: FakeContent = {
      ...c,
      ...(input.caption !== undefined ? { caption: input.caption } : {}),
      ...(input.title !== undefined ? { title: input.title } : {}),
      currentVersion: { id: version.id, version: number, contentHash: version.contentHash },
      approval:
        input.approvedAt === null
          ? null
          : {
              versionId: version.id,
              contentHash: version.contentHash,
              approvedAt: input.approvedAt ?? "2026-12-08T10:00:00.000Z",
            },
    };
    touch(next);
  }

  function change(id: string, patch: Partial<FakeContent>): void {
    const found = contents.get(id);
    if (!found) throw new Error(id);
    touch({ ...found.content, ...patch });
  }

  /** Renders arriving later (the version's `updatedAt` moves: the post comes in the delta again). */
  function render(id: string): void {
    const found = contents.get(id);
    const versionId = found?.content.currentVersion?.id;
    const version = versionId ? versions.get(versionId) : undefined;
    if (!found || !version) throw new Error(id);
    for (const slide of version.slides) slide.renderedAssetId = slide.html.replace(/<[^>]+>/g, "");
    touch(found.content);
  }

  function addImage(input: {
    id: string;
    brandId?: string;
    productIds?: string[];
    prompt?: string;
    mime?: string;
    createdAt?: string;
    finishedAt?: string;
    targetContentId?: string;
  }): FakeJob {
    const assetId = `asset-${input.id}`;
    assets.set(assetId, {
      bytes: new TextEncoder().encode(`png ${assetId}`),
      mime: input.mime ?? "image/png",
    });
    const job: FakeJob = {
      id: input.id,
      type: "image.generate",
      status: "succeeded",
      brandId: input.brandId ?? "b1",
      payload: {
        prompt: input.prompt ?? "Tarlada güneş doğarken gübre torbası, sinematik ışık",
        ...(input.productIds ? { productIds: input.productIds } : {}),
        ...(input.targetContentId ? { targetContentId: input.targetContentId } : {}),
      },
      output: { assetId, mimeType: input.mime ?? "image/png" },
      createdAt: input.createdAt ?? APPROVED,
      updatedAt: input.finishedAt ?? APPROVED,
      finishedAt: input.finishedAt ?? APPROVED,
    };
    jobs.push(job);
    return job;
  }

  return {
    fetch,
    contents,
    versions,
    jobs,
    approvals,
    requests,
    posted,
    assets,
    addPost,
    reapprove,
    change,
    render,
    addImage,
    setDown: (value: boolean) => {
      down = value;
    },
  };
}

// --- the service under test ----------------------------------------------------------------------

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) {
    try {
      chmodSync(root, 0o700);
    } catch {
      // already gone
    }
    rmSync(root, { recursive: true, force: true });
  }
});

function temp(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  roots.push(dir);
  return dir;
}

function setup(
  options: { folder?: string | null; stateDir?: string; api?: ReturnType<typeof fakeApi> } = {},
) {
  const api = options.api ?? fakeApi();
  const stateDir = options.stateDir ?? temp("studio-out-state-");
  const out = options.folder === null ? "" : (options.folder ?? temp("studio-out-"));
  const notices: NoticeInput[] = [];
  const logs: string[] = [];
  const clock = { now: new Date(T0) };
  const settings = { folder: out };
  let apiUp = true;
  const timers: { fn: () => void; ms: number }[] = [];
  const deps: OutputFolderDeps = {
    stateDir,
    folder: () => settings.folder,
    target: () => (apiUp ? { port: 8790, ownerSecret: "owner-secret" } : null),
    post: (notice) => notices.push(notice),
    log: (message) => logs.push(message),
    fetch: api.fetch,
    now: () => clock.now,
    setTimer: (fn, ms) => {
      const timer = { fn, ms };
      timers.push(timer);
      return timer;
    },
    clearTimer: (handle) => {
      const i = timers.indexOf(handle as { fn: () => void; ms: number });
      if (i >= 0) timers.splice(i, 1);
    },
  };
  const service = new OutputFolder(deps);
  // The notebook begins at T0; later looks happen later.
  clock.now = new Date("2026-12-07T12:00:00.000Z");
  return {
    api,
    stateDir,
    out,
    service,
    notices,
    logs,
    clock,
    settings,
    timers,
    setApiUp: (value: boolean) => {
      apiUp = value;
    },
  };
}

/** Every file under `dir`, relative, sorted. */
function tree(dir: string): string[] {
  const out: string[] = [];
  const walk = (d: string, rel: string) => {
    for (const entry of readdirSync(d, { withFileTypes: true })) {
      const key = rel ? `${rel}/${entry.name}` : entry.name;
      if (entry.isDirectory()) walk(join(d, entry.name), key);
      else out.push(key);
    }
  };
  if (existsSync(dir)) walk(dir, "");
  return out.sort();
}

const read = (path: string) => readFileSync(path, "utf8");

// --- layout --------------------------------------------------------------------------------------

describe("çıktı klasörü düzeni", () => {
  it("makes safe folder and file names", () => {
    expect(safeSegment("Gituar", "Marka")).toBe("Gituar");
    expect(safeSegment("Tarla/Bahçe: Ürünler", "Marka")).toBe("Tarla-Bahçe- Ürünler");
    expect(safeSegment("..gizli", "x")).toBe("gizli");
    expect(safeSegment("  ../../etc  ", "x")).toBe("etc");
    expect(safeSegment("Sonda nokta.", "x")).toBe("Sonda nokta");
    expect(safeSegment("a\u0000b\nc", "x")).toBe("a b c");
    expect(safeSegment("", "Genel")).toBe("Genel");
    expect(safeSegment("...", "Genel")).toBe("Genel");
    expect(safeSegment("ş".repeat(200), "x")).toHaveLength(80);
    // Composed and decomposed Turkish letters are the same name.
    expect(safeSegment("Gübre", "x")).toBe("Gübre");
  });

  it("puts brand, product (or Genel) and the type's folder in order", () => {
    expect(outputDir("/o", "Gituar", "Boro Gübre", "post")).toBe("/o/Gituar/Boro Gübre/Postlar");
    expect(outputDir("/o", "Gituar", null, "carousel")).toBe("/o/Gituar/Genel/Postlar");
    expect(outputDir("/o", "Gituar", "", "reel")).toBe("/o/Gituar/Genel/Reels");
    expect(outputDir("/o", "", null, "story")).toBe("/o/Marka/Genel/Story");
    expect(kindFolder("image")).toBe("Görseller");
  });

  it("names a file by the day in this Mac's time zone and the title", () => {
    // 22:30 UTC is the next day in Istanbul (the tests' time zone).
    expect(dayStamp(new Date("2026-12-07T22:30:00.000Z"))).toBe("2026-12-08");
    expect(baseName(new Date(APPROVED), "Kış: kampanya?")).toBe("2026-12-07 Kış- kampanya-");
    expect(baseName(new Date(APPROVED), "", "AI görsel")).toBe("2026-12-07 AI görsel");
  });

  it("numbers a taken name like the post export does", () => {
    const taken = new Set(["/d/a.jpg", "/d/a 2.txt"]);
    expect(freeStem("/d", "a", [".jpg", ".txt"], (p) => taken.has(p))).toBe("/d/a 3");
    expect(freeStem("/d", "b", [".jpg", ".txt"], (p) => taken.has(p))).toBe("/d/b");
    expect(freeStem("/d", "a", [""], () => true)).toBeNull();
  });

  it("writes the caption, the first comment, extensions and prompt titles", () => {
    expect(captionText({ caption: "Merhaba #kış" })).toBe("Merhaba #kış\n");
    expect(captionText({ caption: " ", firstComment: "#etiket" })).toBe(
      "(Açıklama yok)\n\nİlk yorum:\n#etiket\n",
    );
    expect(extensionFor("image/png", "jpg")).toBe("png");
    expect(extensionFor("image/jpeg; charset=binary", "png")).toBe("jpg");
    expect(extensionFor(null, "mp4")).toBe("mp4");
    expect(promptTitle("kısa")).toBe("kısa");
    expect(
      promptTitle("Tarlada güneş doğarken gübre torbası, sinematik ışık ve sıcak tonlar"),
    ).toBe("Tarlada güneş doğarken gübre torbası, sinematik ışık ve");
  });
});

describe("ne yazılır", () => {
  const since = new Date(T0);
  const base = {
    id: "c1",
    brandId: "b1",
    type: "post" as const,
    title: "t",
    caption: "c",
    currentVersion: { id: "v2", version: 2, contentHash: "h2" },
  };

  it("an owner's approval after the notebook began, its approved version", () => {
    const want = wantedExport(
      { ...base, approval: { versionId: "v2", contentHash: "h2", approvedAt: APPROVED } },
      since,
    );
    expect(want).toMatchObject({ versionId: "v2", contentHash: "h2", by: "owner" });
    expect(want?.at.toISOString()).toBe(APPROVED);
  });

  it("not a draft, an approval from before, or a post in the trash", () => {
    expect(wantedExport({ ...base, approval: null }, since)).toBeNull();
    expect(
      wantedExport(
        {
          ...base,
          approval: { versionId: "v2", contentHash: "h2", approvedAt: "2026-12-01T00:00:00Z" },
        },
        since,
      ),
    ).toBeNull();
    expect(
      wantedExport(
        {
          ...base,
          deletedAt: APPROVED,
          approval: { versionId: "v2", contentHash: "h2", approvedAt: APPROVED },
        },
        since,
      ),
    ).toBeNull();
  });

  it("a customer's approval of the current version (not one of an older version)", () => {
    const share = {
      mode: "approval" as const,
      sharedAt: T0,
      decisionSource: "client" as const,
      automatic: false,
      visible: true,
      unansweredNotes: 0,
    };
    const ok = wantedExport(
      {
        ...base,
        approval: null,
        clientShare: { ...share, state: "approved", stale: false, decidedAt: APPROVED },
      },
      since,
    );
    expect(ok).toMatchObject({ versionId: "v2", by: "client" });
    expect(
      wantedExport(
        {
          ...base,
          approval: null,
          clientShare: { ...share, state: "approved", stale: true, decidedAt: APPROVED },
        },
        since,
      ),
    ).toBeNull();
    expect(
      wantedExport(
        {
          ...base,
          approval: null,
          clientShare: { ...share, state: "pending", stale: false, decidedAt: null },
        },
        since,
      ),
    ).toBeNull();
  });

  it("a new caption is a new signature (the .txt is written again)", () => {
    const approval = { versionId: "v2", contentHash: "h2", approvedAt: APPROVED };
    const a = wantedExport({ ...base, approval }, since);
    const b = wantedExport({ ...base, caption: "yeni", approval }, since);
    expect(a?.signature).not.toBe(b?.signature);
  });

  it("reads a finished picture job loosely", () => {
    expect(
      imageJobInfo({
        id: "j1",
        type: "image.generate",
        status: "succeeded",
        brandId: "b1",
        payload: {
          prompt: "p",
          approval: { kind: "product_image", productId: "p9", contentId: "c9" },
        },
        output: { assetId: "a1", mimeType: "image/png" },
        createdAt: T0,
        updatedAt: APPROVED,
      }),
    ).toMatchObject({ assetId: "a1", productId: "p9", contentId: "c9", finishedAt: APPROVED });
    expect(
      imageJobInfo({
        id: "j2",
        type: "image.generate",
        status: "failed",
        brandId: "b1",
        payload: {},
        createdAt: T0,
        updatedAt: T0,
      }),
    ).toBeNull();
  });
});

// --- writing -------------------------------------------------------------------------------------

describe("onaylanan içerikler klasöre yazılır", () => {
  it("a post: <Marka>/<Ürün>/Postlar/<tarih> <başlık>.jpg and its caption", async () => {
    const t = setup();
    t.api.addPost({ id: "c1", productId: "p1" });
    const report = await t.service.run();
    expect(report).toMatchObject({ api: true, folder: "ready", waiting: 0 });
    expect(tree(t.out)).toEqual([
      "Gituar/Boro Gübre/Postlar/2026-12-07 Kış kampanyası.jpg",
      "Gituar/Boro Gübre/Postlar/2026-12-07 Kış kampanyası.txt",
    ]);
    const dir = join(t.out, "Gituar", "Boro Gübre", "Postlar");
    expect(read(join(dir, "2026-12-07 Kış kampanyası.jpg"))).toBe("jpeg c1-v1-s1");
    expect(read(join(dir, "2026-12-07 Kış kampanyası.txt"))).toBe(
      "Kışa hazır mısın? #gituar #kış\n",
    );
    // The notebook knows it: the next look writes nothing.
    expect((await t.service.run()).written).toEqual([]);
    expect(
      JSON.parse(read(join(t.stateDir, LEDGER_FILE))).entries["content:c1"].paths,
    ).toHaveLength(2);
  });

  it("a carousel: a folder with 01.jpg, 02.jpg … and açıklama.txt", async () => {
    const t = setup();
    t.api.addPost({ id: "c1", type: "carousel", slides: 3, title: "Hasat 1/3" });
    await t.service.run();
    expect(tree(t.out)).toEqual([
      "Gituar/Genel/Postlar/2026-12-07 Hasat 1-3/01.jpg",
      "Gituar/Genel/Postlar/2026-12-07 Hasat 1-3/02.jpg",
      "Gituar/Genel/Postlar/2026-12-07 Hasat 1-3/03.jpg",
      "Gituar/Genel/Postlar/2026-12-07 Hasat 1-3/açıklama.txt",
    ]);
    expect(read(join(t.out, "Gituar/Genel/Postlar/2026-12-07 Hasat 1-3/03.jpg"))).toBe(
      "jpeg c1-v1-s3",
    );
  });

  it("a reel's video and a story, each in its own folder", async () => {
    const t = setup();
    t.api.addPost({ id: "r1", type: "reel", title: "Tanıtım", video: "vid-1", productId: "p2" });
    t.api.addPost({ id: "s1", type: "story", title: "Bugün" });
    await t.service.run();
    expect(tree(t.out)).toEqual([
      "Gituar/Genel/Story/2026-12-07 Bugün.jpg",
      "Gituar/Genel/Story/2026-12-07 Bugün.txt",
      "Gituar/Tohum/Reels/2026-12-07 Tanıtım.mp4",
      "Gituar/Tohum/Reels/2026-12-07 Tanıtım.txt",
    ]);
    expect(read(join(t.out, "Gituar/Tohum/Reels/2026-12-07 Tanıtım.mp4"))).toBe("mp4 vid-1");
  });

  it("the product comes from a picture approval or the post it was converted from", async () => {
    const t = setup();
    t.api.addPost({ id: "src", approvedAt: null, productId: "p2" });
    const story = t.api.addPost({ id: "c2", type: "story", title: "Dönüşüm" });
    t.api.change("c2", { source: { contentId: "src", version: 1, kind: "story" } });
    t.api.addPost({ id: "c3", title: "Onaylı görsel" });
    t.api.approvals.push({ contentId: "c3", productId: "p1" });
    expect(story.id).toBe("c2");
    await t.service.run();
    expect(tree(t.out)).toEqual([
      "Gituar/Boro Gübre/Postlar/2026-12-07 Onaylı görsel.jpg",
      "Gituar/Boro Gübre/Postlar/2026-12-07 Onaylı görsel.txt",
      "Gituar/Tohum/Story/2026-12-07 Dönüşüm.jpg",
      "Gituar/Tohum/Story/2026-12-07 Dönüşüm.txt",
    ]);
  });

  it("drafts, older approvals and a customer's approval of an old version are not written", async () => {
    const t = setup();
    t.api.addPost({ id: "draft", approvedAt: null });
    t.api.addPost({ id: "old", approvedAt: "2026-11-30T10:00:00.000Z" });
    const c = t.api.addPost({ id: "stale", approvedAt: null });
    t.api.change(c.id, {
      clientShare: { state: "approved", stale: true, decidedAt: APPROVED },
    });
    await t.service.run();
    expect(tree(t.out)).toEqual([]);
    // The customer approves the current version: written.
    t.api.change(c.id, {
      clientShare: { state: "approved", stale: false, decidedAt: APPROVED },
    });
    await t.service.run();
    expect(tree(t.out)).toEqual([
      "Gituar/Genel/Postlar/2026-12-07 Kış kampanyası.jpg",
      "Gituar/Genel/Postlar/2026-12-07 Kış kampanyası.txt",
    ]);
  });

  it("never writes over another post's file or a file already there", async () => {
    const t = setup();
    const dir = join(t.out, "Gituar", "Genel", "Postlar");
    mkdirSync(dir, { recursive: true });
    // The owner's own file with the same name.
    writeFileSync(join(dir, "2026-12-07 Kış kampanyası.jpg"), "sahibin dosyası");
    t.api.addPost({ id: "c1" });
    t.api.addPost({ id: "c2" });
    await t.service.run();
    expect(read(join(dir, "2026-12-07 Kış kampanyası.jpg"))).toBe("sahibin dosyası");
    expect(tree(dir)).toEqual([
      "2026-12-07 Kış kampanyası 2.jpg",
      "2026-12-07 Kış kampanyası 2.txt",
      "2026-12-07 Kış kampanyası 3.jpg",
      "2026-12-07 Kış kampanyası 3.txt",
      "2026-12-07 Kış kampanyası.jpg",
    ]);
    // c1's files are deleted by the owner; c3 must still not take c1's name (c1 may come back).
    rmSync(join(dir, "2026-12-07 Kış kampanyası 2.jpg"));
    rmSync(join(dir, "2026-12-07 Kış kampanyası 2.txt"));
    t.api.addPost({ id: "c3" });
    await t.service.run();
    expect(existsSync(join(dir, "2026-12-07 Kış kampanyası 4.jpg"))).toBe(true);
    expect(existsSync(join(dir, "2026-12-07 Kış kampanyası 2.jpg"))).toBe(false);
  });

  it("approved again: its own files are updated, no second copy, others untouched", async () => {
    const t = setup();
    t.api.addPost({ id: "c1", type: "carousel", slides: 3, title: "Seri" });
    t.api.addPost({ id: "c2", title: "Komşu" });
    await t.service.run();
    const folder = join(t.out, "Gituar/Genel/Postlar/2026-12-07 Seri");
    expect(tree(folder)).toEqual(["01.jpg", "02.jpg", "03.jpg", "açıklama.txt"]);
    // A new version with two slides and a new caption, approved the next day.
    t.api.reapprove("c1", { slides: 2, caption: "Yeni metin #seri" });
    t.clock.now = new Date("2026-12-08T12:00:00.000Z");
    const report = await t.service.run();
    expect(report.written).toHaveLength(3);
    expect(tree(t.out)).toEqual([
      "Gituar/Genel/Postlar/2026-12-07 Komşu.jpg",
      "Gituar/Genel/Postlar/2026-12-07 Komşu.txt",
      "Gituar/Genel/Postlar/2026-12-07 Seri/01.jpg",
      "Gituar/Genel/Postlar/2026-12-07 Seri/02.jpg",
      "Gituar/Genel/Postlar/2026-12-07 Seri/açıklama.txt",
    ]);
    expect(read(join(folder, "01.jpg"))).toBe("jpeg c1-v2-s1");
    expect(read(join(folder, "açıklama.txt"))).toBe("Yeni metin #seri\n");
    // A single post approved again with a new caption only: the .txt changes, same names.
    t.api.change("c2", {
      caption: "Komşu metni",
      approval: {
        versionId: "c2-v1",
        contentHash: `${"0".repeat(60)}0001`,
        approvedAt: "2026-12-09T09:00:00.000Z",
      },
    });
    await t.service.run();
    expect(read(join(t.out, "Gituar/Genel/Postlar/2026-12-07 Komşu.txt"))).toBe("Komşu metni\n");
    expect(tree(t.out)).toHaveLength(5);
  });

  it("missing renders are asked for once and written when they arrive", async () => {
    const t = setup();
    t.api.addPost({ id: "c1", rendered: false });
    let report = await t.service.run();
    expect(report.written).toEqual([]);
    expect(report.waiting).toBe(1);
    expect(t.api.posted).toEqual([
      {
        path: "/api/jobs",
        body: { type: "content.render", contentId: "c1", payload: { format: "jpeg", version: 1 } },
      },
    ]);
    await t.service.run();
    expect(t.api.posted).toHaveLength(1);
    t.api.render("c1");
    report = await t.service.run();
    expect(report.waiting).toBe(0);
    expect(tree(t.out)).toEqual([
      "Gituar/Genel/Postlar/2026-12-07 Kış kampanyası.jpg",
      "Gituar/Genel/Postlar/2026-12-07 Kış kampanyası.txt",
    ]);
  });
});

describe("API ile üretilen görseller", () => {
  it("are written as soon as they are made, under their product's Görseller", async () => {
    const t = setup();
    t.api.addImage({ id: "j1", productIds: ["p1"] });
    t.api.addImage({ id: "j2", prompt: "Sade bir arka plan", mime: "image/jpeg" });
    await t.service.run();
    expect(tree(t.out)).toEqual([
      "Gituar/Boro Gübre/Görseller/2026-12-07 Tarlada güneş doğarken gübre torbası, sinematik ışık.png",
      "Gituar/Genel/Görseller/2026-12-07 Sade bir arka plan.jpg",
    ]);
    // Twice the same picture is never written twice.
    await t.service.run();
    expect(tree(t.out)).toHaveLength(2);
  });

  it("a picture made for a post is named after the post; failed and older jobs are left out", async () => {
    const t = setup();
    t.api.addPost({ id: "c1", approvedAt: null, title: "Ekim ayı" });
    t.api.addImage({ id: "j1", targetContentId: "c1" });
    t.api.addImage({
      id: "j0",
      createdAt: "2026-12-01T10:00:00.000Z",
      finishedAt: "2026-12-01T10:05:00.000Z",
    });
    t.api.jobs.push({
      id: "j9",
      type: "image.generate",
      status: "failed",
      brandId: "b1",
      payload: {},
      createdAt: APPROVED,
      updatedAt: APPROVED,
    });
    await t.service.run();
    expect(tree(t.out)).toEqual(["Gituar/Genel/Görseller/2026-12-07 Ekim ayı.png"]);
  });
});

// --- waiting -------------------------------------------------------------------------------------

describe("klasör yokken bekletme", () => {
  it("no folder chosen: nothing crashes, a notice says so once a day, and it is written later", async () => {
    const t = setup({ folder: null });
    t.api.addPost({ id: "c1" });
    t.api.addImage({ id: "j1" });
    const report = await t.service.run();
    expect(report).toMatchObject({ folder: "unset", waiting: 2, written: [] });
    expect(t.notices).toEqual([
      {
        id: "output-folder:unset:2026-12-07",
        title: "Çıktı klasörü seçilmedi",
        body: "2 çıktı bekliyor. Ayarlar'dan bir çıktı klasörü seçince oraya kaydedilir.",
        route: "settings:advanced",
      },
    ]);
    // The waiting work is in the notebook (it survives a restart).
    expect(Object.keys(JSON.parse(read(join(t.stateDir, LEDGER_FILE))).pending)).toHaveLength(2);
    const chosen = temp("studio-out-chosen-");
    t.settings.folder = chosen;
    const later = await t.service.run();
    expect(later.written).toHaveLength(3);
    expect(later.waiting).toBe(0);
    expect(tree(chosen)).toEqual([
      "Gituar/Genel/Görseller/2026-12-07 Tarlada güneş doğarken gübre torbası, sinematik ışık.png",
      "Gituar/Genel/Postlar/2026-12-07 Kış kampanyası.jpg",
      "Gituar/Genel/Postlar/2026-12-07 Kış kampanyası.txt",
    ]);
  });

  it("a folder that went away (an external disk) is never created again; it waits for it", async () => {
    const parent = temp("studio-out-disk-");
    const disk = join(parent, "Harici Disk", "Studio Çıktılar");
    const t = setup({ folder: disk });
    t.api.addPost({ id: "c1" });
    const report = await t.service.run();
    expect(report).toMatchObject({ folder: "missing", waiting: 1 });
    expect(existsSync(join(parent, "Harici Disk"))).toBe(false);
    expect(t.notices[0]).toMatchObject({
      id: "output-folder:missing:2026-12-07",
      title: "Çıktı klasörü bulunamadı",
    });
    expect(t.notices[0]?.body).toContain("“Studio Çıktılar” klasörüne ulaşılamıyor");
    // The disk is back.
    mkdirSync(disk, { recursive: true });
    expect((await t.service.run()).written).toHaveLength(2);
    expect(tree(disk)).toHaveLength(2);
  });

  it("a folder it may not write to: the notice says so, nothing is lost", async () => {
    const t = setup();
    t.api.addPost({ id: "c1" });
    // The brand's folder exists and is read-only.
    const brand = join(t.out, "Gituar");
    mkdirSync(brand);
    chmodSync(brand, 0o500);
    const report = await t.service.run();
    expect(report.written).toEqual([]);
    expect(report.waiting).toBe(1);
    expect(t.notices[0]).toMatchObject({
      id: "output-folder:unwritable:2026-12-07",
      title: "Çıktı klasörüne yazılamıyor",
    });
    chmodSync(brand, 0o700);
    expect((await t.service.run()).written).toHaveLength(2);
  });

  it("the whole folder read-only is seen before writing", () => {
    const dir = temp("studio-out-ro-");
    chmodSync(dir, 0o500);
    expect(folderState(dir)).toEqual({
      kind: "unwritable",
      root: dir,
      reason: "Klasöre yazma izni yok",
    });
    expect(folderState("")).toEqual({ kind: "unset" });
    expect(folderState("göreli/yol")).toEqual({ kind: "missing", root: "göreli/yol" });
    expect(folderNotice({ kind: "unset" }, 3, "2026-12-07").body).toContain("3 çıktı bekliyor");
  });

  it("the API down: no crash, the work stays", async () => {
    const t = setup();
    t.api.addPost({ id: "c1" });
    t.setApiUp(false);
    expect(await t.service.run()).toMatchObject({ api: false, written: [] });
    t.setApiUp(true);
    t.api.setDown(true);
    expect(await t.service.run()).toMatchObject({ api: false, written: [] });
    t.api.setDown(false);
    expect((await t.service.run()).written).toHaveLength(2);
  });

  it("another folder chosen later: the earlier files stay, new ones go to the new folder", async () => {
    const t = setup();
    t.api.addPost({ id: "c1", title: "İlk" });
    await t.service.run();
    const first = t.out;
    const second = temp("studio-out-second-");
    t.settings.folder = second;
    t.api.addPost({ id: "c2", title: "İkinci" });
    await t.service.run();
    expect(tree(first)).toEqual([
      "Gituar/Genel/Postlar/2026-12-07 İlk.jpg",
      "Gituar/Genel/Postlar/2026-12-07 İlk.txt",
    ]);
    expect(tree(second)).toEqual([
      "Gituar/Genel/Postlar/2026-12-07 İkinci.jpg",
      "Gituar/Genel/Postlar/2026-12-07 İkinci.txt",
    ]);
    // Approved again after the change: written to the new folder; the old copy is not touched.
    t.api.reapprove("c1");
    await t.service.run();
    expect(tree(first)).toHaveLength(2);
    expect(tree(second)).toContain("Gituar/Genel/Postlar/2026-12-08 İlk.jpg");
  });
});

describe("açılışta yakalama", () => {
  it("approvals and pictures made while the app was closed are written on the next start", async () => {
    const api = fakeApi();
    const stateDir = temp("studio-out-state-");
    const out = temp("studio-out-");
    const first = setup({ api, stateDir, folder: out });
    api.addPost({ id: "c1", title: "Açıkken" });
    await first.service.run();
    first.service.stop();
    const looked = api.requests.length;
    // The app is closed: the owner approves on the iPhone, a customer approves, a picture is made.
    api.addPost({ id: "c2", title: "iPhone'dan" });
    const c3 = api.addPost({ id: "c3", title: "Müşteriden", approvedAt: null });
    api.change(c3.id, { clientShare: { state: "approved", stale: false, decidedAt: APPROVED } });
    api.addImage({ id: "j1", productIds: ["p1"] });
    // The next start: a new service on the same state folder.
    const second = setup({ api, stateDir, folder: out });
    await second.service.run();
    expect(tree(out)).toEqual([
      "Gituar/Boro Gübre/Görseller/2026-12-07 Tarlada güneş doğarken gübre torbası, sinematik ışık.png",
      "Gituar/Genel/Postlar/2026-12-07 Açıkken.jpg",
      "Gituar/Genel/Postlar/2026-12-07 Açıkken.txt",
      "Gituar/Genel/Postlar/2026-12-07 Müşteriden.jpg",
      "Gituar/Genel/Postlar/2026-12-07 Müşteriden.txt",
      "Gituar/Genel/Postlar/2026-12-07 iPhone'dan.jpg",
      "Gituar/Genel/Postlar/2026-12-07 iPhone'dan.txt",
    ]);
    // Only what changed since the last look was asked for (the token was kept).
    const lists = api.requests.slice(looked).filter((r) => r.startsWith("GET /api/contents?"));
    expect(lists).toEqual(["GET /api/contents?updatedSince=t1&limit=100"]);
  });

  it("the first start begins a notebook: earlier approvals are not copied", async () => {
    const api = fakeApi();
    api.addPost({ id: "old", approvedAt: "2026-12-07T08:00:00.000Z" });
    const t = setup({ api });
    await t.service.run();
    expect(tree(t.out)).toEqual([]);
    expect(JSON.parse(read(join(t.stateDir, LEDGER_FILE))).since).toBe(T0);
  });

  it("a broken notebook starts again; the waiting list is bounded", () => {
    const stateDir = temp("studio-out-state-");
    writeFileSync(join(stateDir, LEDGER_FILE), "{bozuk");
    const ledger = OutputLedger.at(stateDir, new Date(T0));
    expect(ledger.since.toISOString()).toBe(T0);
    for (let i = 0; i < MAX_PENDING + 3; i++) {
      ledger.addPending(`content:c${i}`, {
        kind: "content",
        id: `c${i}`,
        since: new Date(Date.parse(T0) + i * 1000).toISOString(),
        attempts: 0,
      });
    }
    expect(ledger.pendingCount).toBe(MAX_PENDING);
    expect(ledger.pending("content:c0")).toBeUndefined();
    expect(ledger.pending(`content:c${MAX_PENDING + 2}`)).toBeDefined();
  });

  it('the setting: "" until a folder is chosen, kept as it was saved', () => {
    const defaults = defaultSettings("/repo");
    expect(defaults.outputFolder).toBe("");
    expect(normalizeSettings({}, defaults).outputFolder).toBe("");
    expect(normalizeSettings({ outputFolder: 42 }, defaults).outputFolder).toBe("");
    expect(
      normalizeSettings({ outputFolder: "/Volumes/Disk/Çıktılar" }, defaults).outputFolder,
    ).toBe("/Volumes/Disk/Çıktılar");
  });
});

describe("iş akışı dürtüleri", () => {
  it("an approval, a customer's decision, a new picture or a reconnect start a look soon", async () => {
    const t = setup();
    t.service.start();
    expect(t.timers.map((x) => x.ms)).toEqual([0]);
    // The first look at once; then only the safety-net poll is due.
    t.timers.splice(0)[0]?.fn();
    await new Promise((r) => setTimeout(r, 20));
    expect(t.timers.map((x) => x.ms)).toEqual([60_000]);
    t.timers.splice(0);
    t.service.listener.changed?.(["conversations"]);
    t.service.listener.job?.({ id: "j", type: "chat.turn", status: "succeeded", payload: {} });
    t.service.listener.job?.({ id: "j", type: "image.generate", status: "running", payload: {} });
    expect(t.timers).toEqual([]);
    t.service.listener.changed?.(["contents"]);
    t.service.listener.changed?.(["client-shares"]);
    t.service.listener.job?.({ id: "j", type: "image.generate", status: "succeeded", payload: {} });
    t.service.listener.connected?.();
    // Debounced: one look.
    expect(t.timers.map((x) => x.ms)).toEqual([1_500]);
    t.api.addPost({ id: "c1" });
    const timer = t.timers.splice(0)[0];
    timer?.fn();
    await new Promise((r) => setTimeout(r, 20));
    expect(tree(t.out)).toHaveLength(2);
    // After the look, the safety-net poll is due.
    expect(t.timers.map((x) => x.ms)).toEqual([60_000]);
    t.service.stop();
    expect(t.timers).toEqual([]);
  });
});
