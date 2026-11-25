// "Wecra dosyasından aktar" (W1–W4, W6) with Wecra's real engine, headless, on a small Wecra file
// written with Wecra's own store code (test/wecra-fixture.ts): a post's document holds only its
// frames, in slide order, side by side, with the component master its instance uses (moved off
// the slides' page), the style the master uses and its picture — the other frames, pages, styles
// and pictures left out. The `canvas.import` job maps frames to posts by number, stores each as a
// `manual_edit` version exactly as the canvas saves one, compares it with the approved image,
// approves it and schedules it again at the same time; a published post is left as it is, and a
// second run changes nothing.
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { decodeMessage } from "@shared/schema/codec";
import type { Content, ContentVersion, Job, Schedule } from "@studio/contract";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { EditorController } from "@/editor/controller";
import { memoryDocumentSource } from "@/editor/documentSource";
import { pageFrames } from "@/editor/exporting";
import { Engine } from "@/engine/Engine";
import { EngineStore } from "@/engine/EngineStore";
import { BUNDLED_FACES, fonts } from "@/engine/fonts";
import { messageToEngine } from "@/store/engineMessage";
import { WecraFiles } from "../../src/main/wecra-files.ts";
import {
  type ImportDeps,
  importCanvasJob,
} from "../../src/renderer/features/canvas-runner/import.ts";
import {
  type BundleImages,
  decodeBundle,
} from "../../src/renderer/features/post-editor/wecra/bundle.ts";
import {
  COMPONENTS_PAGE_NAME,
  extractPost,
  indexWecraDocument,
} from "../../src/renderer/features/wecra-import/extract.ts";
import { FILE_KEY, PAGE_ID, PHOTO, writeFixtureWorkspace } from "../wecra-fixture.ts";

vi.mock("@/editor/exporting", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/editor/exporting")>();
  return {
    ...original,
    encodePixels: async (p: { width: number; height: number }) =>
      new TextEncoder().encode(`png ${p.width}x${p.height}`),
    renderExport: async () => ({ bytes: new TextEncoder().encode("png (waited)") }),
  };
});

const INTER = resolve(
  import.meta.dirname,
  "../../src/renderer/vendor/wecra-editor/src/renderer/src/engine/fonts/InterVariable.ttf",
);
const sha1 = (b: Uint8Array) => createHash("sha1").update(b).digest("hex");

let root: string;
let files: WecraFiles;
let sessions = 70;

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), "studio-wecra-import-"));
  writeFixtureWorkspace(join(root, "Workspace"), sha1);
  files = new WecraFiles({ workspace: join(root, "Workspace"), copies: join(root, "copies") });
  const ttf = new Uint8Array(readFileSync(INTER));
  fonts.setSource({ list: async () => BUNDLED_FACES, read: async () => ttf });
  (globalThis as { createImageBitmap?: unknown }).createImageBitmap = async () => ({
    width: 400,
    height: 500,
    close: () => {},
  });
});
afterAll(() => rmSync(root, { recursive: true, force: true }));

async function headlessEditor(message: unknown, images: BundleImages, fileName = "Post") {
  const source = memoryDocumentSource(message as never, {
    fileName,
    sessionID: ++sessions,
    images,
  });
  const engine = await Engine.create(null, { sessionID: sessions });
  expect(engine.load(await source.load())).toBe(0);
  engine.on("DOCUMENT_CHANGED", (e) =>
    source.onChanges(e.message, { kind: e.kind, label: e.label }),
  );
  const ed = new EditorController(engine, new EngineStore(engine), source);
  return { ed, close: () => engine.destroy() };
}

async function source() {
  const opened = await files.open(FILE_KEY);
  const src = indexWecraDocument(decodeMessage(await files.read(opened.copyId, "document")));
  await files.close(opened.copyId);
  return src;
}

type KNode = {
  guid: { sessionID: number; localID: number };
  name?: string;
  type?: string;
  parentIndex?: { guid: { sessionID: number; localID: number } };
  transform?: { m02: number; m12: number };
};
const k = (g: { sessionID: number; localID: number } | undefined) =>
  g ? `${g.sessionID}:${g.localID}` : "";

describe("a post's document out of a Wecra file", () => {
  it("keeps the post's frames, the master its instance uses (off the slides), the style and the picture", async () => {
    const src = await source();
    const out = extractPost(src, { pageId: PAGE_ID, frameIds: ["5:10"] });
    const nodes = out.message.nodeChanges as unknown as KNode[];
    const names = nodes.map((n) => n.name);
    expect(names).toEqual(
      expect.arrayContaining([
        "01 · Özellik · Akor",
        "Rozet",
        "Fotoğraf",
        "Başlık",
        "Bileşen",
        "Rozet metni",
        "Marka/Turuncu",
      ]),
    );
    for (const gone of [
      "02 · İpucu · Kapo nasıl",
      "02 · 2/2 · Tablo",
      "X kapak · 1500×500",
      "Kaynak",
      "Arka plan",
      "Marka/Kullanılmayan",
    ])
      expect(names).not.toContain(gone);
    const pages = nodes.filter((n) => n.type === "CANVAS").map((n) => n.name);
    expect(pages).toEqual(["Sosyal medya", COMPONENTS_PAGE_NAME, "Internal Only Canvas"]);
    const master = nodes.find((n) => n.name === "Bileşen");
    const componentsPage = nodes.find((n) => n.name === COMPONENTS_PAGE_NAME);
    expect(k(master?.parentIndex?.guid)).toBe(k(componentsPage?.guid));
    expect(out.images).toEqual([sha1(PHOTO)]);
    expect(out.pulled).toBe(2); // the master, the style
    expect(out.dangling).toBe(1); // the prototype link to post 02

    // Wecra's engine opens it on the post's page: one slide, the instance resolved.
    const { ed, close } = await headlessEditor(
      messageToEngine(out.message as never),
      new (await import("../../src/renderer/features/post-editor/wecra/bundle.ts")).BundleImages(),
    );
    try {
      expect(ed.store.page).toBe(PAGE_ID);
      expect(pageFrames(ed).map((f) => f.name)).toEqual(["01 · Özellik · Akor"]);
      const instance = ed.engine.readNode("5:11", { childIds: true }) as {
        childIds?: string[];
      } | null;
      expect(instance).not.toBeNull();
    } finally {
      close();
    }
  });

  it("lays a carousel's frames side by side in slide order", async () => {
    const src = await source();
    const out = extractPost(src, { pageId: PAGE_ID, frameIds: ["5:20", "5:21"] });
    const frames = (out.message.nodeChanges as unknown as KNode[]).filter(
      (n) => k(n.parentIndex?.guid) === PAGE_ID,
    );
    expect(frames.map((n) => [n.name, n.transform?.m02, n.transform?.m12])).toEqual([
      ["02 · İpucu · Kapo nasıl", 0, 0],
      ["02 · 2/2 · Tablo", 1200, 0],
    ]);
    expect(out.images).toEqual([]);
    expect(nodeNames(out)).not.toContain(COMPONENTS_PAGE_NAME);
  });
});

const nodeNames = (out: { message: { nodeChanges?: unknown[] } }) =>
  (out.message.nodeChanges as KNode[]).map((n) => n.name);

// --- the job ------------------------------------------------------------------------------------

const SIZE = { width: 1080, height: 1350 };
const FUTURE = "2030-01-15T09:00:00.000Z";

function fakeStudio() {
  const assets = new Map<string, Uint8Array>([["old-1", new Uint8Array([1])]]);
  const calls: { type: string; input: unknown }[] = [];
  let n = 0;
  const version = (contentId: string, v: number, extra: Partial<ContentVersion>): ContentVersion =>
    ({
      id: `${contentId}-v${v}`,
      contentId,
      version: v,
      origin: "manual_edit",
      contentHash: String(v).repeat(64).slice(0, 64),
      slideCount: 1,
      note: "Burak'ın hazır görseli",
      jobId: null,
      createdAt: "2026-11-20T10:00:00.000Z",
      updatedAt: "2026-11-20T10:00:00.000Z",
      slides: [
        { html: '<img src="/media/old-1.png">', ...SIZE, renderedAssetId: "old-1", layers: null },
      ],
      editorDocument: null,
      ...extra,
    }) as ContentVersion;
  const posts = new Map<string, Content>();
  const versions = new Map<string, ContentVersion[]>();
  const schedules: Schedule[] = [];
  const add = (id: string, title: string, type: Content["type"], status: Content["status"]) => {
    const v1 = version(id, 1, {});
    versions.set(id, [v1]);
    posts.set(id, {
      id,
      brandId: "b1",
      type,
      title,
      status,
      currentVersion: { id: v1.id, version: 1, contentHash: v1.contentHash },
      approval: { versionId: v1.id, contentHash: v1.contentHash, approvedAt: v1.createdAt },
    } as Content);
  };
  add("p1", "01 · Özellik · Akor kâğıdı", "post", "scheduled");
  add("p2", "02 · İpucu · İlk dört akor", "carousel", "published");
  add("r3", "R3 · Ton değiştirme", "reel", "scheduled");
  schedules.push({
    id: "s1",
    contentId: "p1",
    brandId: "b1",
    platform: "instagram",
    socialAccountId: "acc-ig",
    versionId: "p1-v1",
    contentHash: "1".repeat(64),
    scheduledAt: FUTURE,
    status: "pending",
    cancelledAt: null,
    createdAt: "2026-11-20T10:00:00.000Z",
    updatedAt: "2026-11-20T10:00:00.000Z",
  } as Schedule);
  const page = <T>(items: T[]) => ({ items, nextCursor: null });
  const api = {
    contents: {
      list: async () => page([...posts.values()]),
      get: async (id: string) => structuredClone(posts.get(id) as Content),
      approve: async (id: string, input: { hash: string; acknowledgeChecks?: boolean }) => {
        calls.push({ type: "approve", input: { id, ...input } });
        const post = posts.get(id) as Content;
        if (post.currentVersion?.contentHash !== input.hash) throw new Error("hash_mismatch");
        post.status = "approved";
        post.approval = {
          versionId: post.currentVersion.id,
          contentHash: input.hash,
          approvedAt: FUTURE,
        };
        return post;
      },
      versions: {
        get: async (id: string, v: number) =>
          versions.get(id)?.find((x) => x.version === v) as ContentVersion,
        list: async (id: string) => page(versions.get(id) ?? []),
        create: async (id: string, input: Record<string, unknown>) => {
          calls.push({ type: "version", input: { id, ...input } });
          const list = versions.get(id) as ContentVersion[];
          const ids = input.renderedAssetIds as string[];
          const v = version(id, list.length + 1, {
            origin: input.origin as ContentVersion["origin"],
            note: input.note as string,
            contentHash: `${"f".repeat(63)}${list.length + 1}`,
            createdAt: new Date().toISOString(),
            slides: (input.slides as { html: string; width: number; height: number }[]).map(
              (s, i) => ({
                ...s,
                renderedAssetId: ids[i] ?? null,
                layers: null,
              }),
            ),
            editorDocument: input.editorDocument as ContentVersion["editorDocument"],
          });
          list.push(v);
          const post = posts.get(id) as Content;
          // As the API: the new version is current, the approval goes, pending schedules cancel.
          post.currentVersion = { id: v.id, version: v.version, contentHash: v.contentHash };
          post.status = "draft";
          post.approval = null;
          for (const s of schedules)
            if (s.contentId === id && s.status === "pending") {
              s.status = "cancelled";
              s.cancelledAt = new Date().toISOString();
            }
          return v;
        },
      },
    },
    schedules: {
      list: async (q: { contentId: string; status: string }) =>
        page(schedules.filter((s) => s.contentId === q.contentId && s.status === q.status)),
      create: async (input: Record<string, unknown>) => {
        calls.push({ type: "schedule", input });
        const s = {
          ...(schedules[0] as Schedule),
          ...input,
          id: `s${schedules.length + 1}`,
          status: "pending",
        } as Schedule;
        schedules.push(s);
        (posts.get(input.contentId as string) as Content).status = "scheduled";
        return s;
      },
    },
    jobs: {
      create: async (input: Record<string, unknown>) => {
        calls.push({ type: "job", input });
        return { id: `check-${calls.length}` } as Job;
      },
      get: async (id: string) => ({ id, status: "succeeded" }) as Job,
    },
    assets: {
      list: async () => page([]),
      upload: async (input: { file: Blob; filename?: string; kind?: string; source?: string }) => {
        const id = `asset-${++n}`;
        assets.set(id, new Uint8Array(await input.file.arrayBuffer()));
        calls.push({
          type: "upload",
          input: { id, name: input.filename, kind: input.kind, source: input.source },
        });
        return { id } as never;
      },
      contentUrl: (id: string) => `/api/assets/${id}/content`,
    },
  };
  const deps: ImportDeps = {
    api: api as never,
    fetchAsset: async (id) => {
      const bytes = assets.get(id);
      if (!bytes) throw new Error(`no asset ${id}`);
      return bytes;
    },
    prepareFonts: async () => {},
    openEditor: async (message, images, fileName) => headlessEditor(message, images, fileName),
    settle: async (ed) => {
      await fonts.settled();
      ed.engine.pump();
    },
    wecraFiles: files,
    // The old image white, the new render a quarter dark (what the diff reads).
    decodeImage: async (bytes, width, height) => {
      const px = new Uint8ClampedArray(width * height * 4).fill(255);
      if (bytes.length > 1) for (let i = 0; i < px.length / 4; i += 4) px.fill(0, i * 4, i * 4 + 3);
      return px;
    },
    sleep: async () => {},
  };
  return { deps, calls, posts, versions, schedules, assets };
}

const job = (payload: Record<string, unknown>): Job =>
  ({
    id: "import-1",
    type: "canvas.import",
    status: "running",
    payload,
    brandId: "b1",
    createdAt: FUTURE,
    updatedAt: FUTURE,
  }) as Job;

describe("the canvas runner's canvas.import", () => {
  it("reports the mapping on a dry run and changes nothing", async () => {
    const { deps, calls } = fakeStudio();
    const out = await importCanvasJob(job({ fileKey: FILE_KEY }), deps);
    expect(out.dryRun).toBe(true);
    expect(out.page).toEqual({ id: PAGE_ID, name: "Sosyal medya" });
    expect(out.matches.map((m) => [m.number, m.contentId, m.frames.length, m.action])).toEqual([
      ["01", "p1", 1, "import"],
      ["02", "p2", 2, "skip"],
    ]);
    expect(out.matches[1]?.reason).toMatch(/Yayımlanmış/);
    expect(out.unmatchedFrames.map((f) => f.name)).toEqual(["X kapak · 1500×500", "Bileşen"]);
    expect(out.unmatchedPosts.map((p) => p.contentId)).toEqual(["r3"]);
    expect(out.notes.join(" ")).toMatch(/son kısmı okunamadı/);
    expect(calls).toEqual([]);
  });

  it("imports, compares, approves and schedules again; a second run changes nothing", async () => {
    const { deps, calls, posts, versions, schedules, assets } = fakeStudio();
    const out = await importCanvasJob(job({ fileKey: FILE_KEY, dryRun: false }), deps);
    const p1 = out.matches.find((m) => m.contentId === "p1");
    expect(p1?.action).toBe("imported");
    expect(p1?.result).toMatchObject({
      version: 2,
      approved: true,
      checkStatus: "succeeded",
      schedules: [{ platform: "instagram", scheduledAt: FUTURE, scheduleId: "s2" }],
      images: { total: 1, missing: 0 },
    });
    expect(p1?.result?.diff).toMatchObject({ againstVersion: 1, meanPercent: 25 });
    expect(out.summary).toEqual({ matched: 2, imported: 1, approved: 1, skipped: 1, failed: 0 });

    // The version as the canvas saves one: manual_edit, the note, the bundle with its picture.
    const created = versions.get("p1")?.[1] as ContentVersion;
    expect(created.origin).toBe("manual_edit");
    expect(created.note).toMatch(
      /^Wecra'dan aktarıldı: Fikstür \/ 01 · Özellik · Akor \(#[0-9a-f]{12}\)$/,
    );
    const bundle = decodeBundle(
      assets.get(created.editorDocument?.assetId as string) as Uint8Array,
    );
    expect(bundle.meta.slides.map((s) => s.name)).toEqual(["01 · Özellik · Akor"]);
    expect(Object.keys(bundle.meta.assets ?? {})).toEqual([sha1(PHOTO)]);
    const uploads = calls
      .filter((c) => c.type === "upload")
      .map((c) => (c.input as { kind: string; name: string }).name);
    expect(uploads.filter((u) => u.startsWith("tuval-gorseli"))).toHaveLength(1);
    expect(calls.find((c) => c.type === "approve")?.input).toMatchObject({
      id: "p1",
      acknowledgeChecks: true,
    });
    expect(posts.get("p1")?.status).toBe("scheduled");
    expect(
      schedules.filter((s) => s.status === "pending").map((s) => [s.id, s.versionId === "p1-v1"]),
    ).toEqual([["s2", true]]);
    // The published post: no version, nothing changed.
    expect(versions.get("p2")).toHaveLength(1);
    expect(posts.get("p2")?.status).toBe("published");

    const again = await importCanvasJob(job({ fileKey: FILE_KEY, dryRun: false }), deps);
    expect(again.matches.find((m) => m.contentId === "p1")).toMatchObject({
      action: "skip",
      reason: "Zaten aktarıldı (v2).",
    });
    expect(versions.get("p1")).toHaveLength(2);
  });

  it("finishes an earlier run that stopped before approving", async () => {
    const { deps, posts, schedules } = fakeStudio();
    await importCanvasJob(job({ fileKey: FILE_KEY, dryRun: false, approve: false }), deps);
    expect(posts.get("p1")?.status).toBe("draft");
    expect(schedules.filter((s) => s.status === "pending")).toEqual([]);
    const out = await importCanvasJob(job({ fileKey: FILE_KEY, dryRun: false }), deps);
    expect(out.matches[0]).toMatchObject({
      action: "imported",
      result: { approved: true, version: 2 },
    });
    expect(posts.get("p1")?.status).toBe("scheduled");
    expect(schedules.filter((s) => s.status === "pending")).toHaveLength(1);
  });
});
