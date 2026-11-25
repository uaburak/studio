// The Wecra engine's design loop on the canvas runner (`canvas.session`) with Wecra's real
// engine, headless: a session opens a blank document with the post's frames, lists Wecra's own
// tools (their schemas, with Studio's `assetId` pictures), runs them one call at a time on the
// live document (effects, blend modes, letter spacing … read back), refuses what would break the
// post (layers loose on the page, a slide frame deleted, editor commands), changes the slide
// count within the brief's range, reviews the slides (safe area, overflow, missing fonts, a text
// over the picture area), answers Wecra's skills, and stores the document as the post's
// `generated` version — once, and only while the post is where the session started.
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { MCP_INSTRUCTIONS } from "@shared/agents/prompts";
import { TOOL_BY_NAME } from "@shared/agents/tools";
import type {
  CanvasSessionCallOutput,
  CanvasSessionCheckOutput,
  Content,
  ContentVersion,
  Job,
} from "@studio/contract";
import { readCanvas } from "@studio/design-kit/canvas";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { EditorController } from "@/editor/controller";
import { memoryDocumentSource } from "@/editor/documentSource";
import { Engine } from "@/engine/Engine";
import { EngineStore } from "@/engine/EngineStore";
import { BUNDLED_FACES, fonts } from "@/engine/fonts";
import type { CanvasRunnerDeps } from "../../src/renderer/features/canvas-runner/run.ts";
import {
  closeAllSessions,
  openSessions,
  runSessionJob,
  SESSION_IDLE_MS,
  sessionGuard,
} from "../../src/renderer/features/canvas-runner/session.ts";
import { withAssetIds } from "../../src/renderer/features/canvas-runner/tool-surface.ts";
import type { BundleImages } from "../../src/renderer/features/post-editor/wecra/bundle.ts";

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
const PHOTO = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]);
const TOKEN_HASH = "a".repeat(64);

let sessions = 400;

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

function fakeRunner(options: { type?: Content["type"]; current?: number } = {}) {
  const assets = new Map<string, Uint8Array>([["photo-1", PHOTO]]);
  const calls: { type: string; input: Record<string, unknown> }[] = [];
  const state = { current: options.current ?? 0, type: options.type ?? "post" };
  const versions = new Map<number, ContentVersion>();
  let n = 0;
  const content = (): Content =>
    ({
      id: "p1",
      brandId: "b1",
      type: state.type,
      title: "Hasat",
      status: "draft",
      targetPlatforms: ["instagram"],
      currentVersion: state.current ? { version: state.current } : null,
    }) as never;
  const api = {
    contents: {
      get: async () => content(),
      versions: {
        get: async (_id: string, number: number) => {
          const v = versions.get(number);
          if (!v) throw new Error(`no v${number}`);
          return v;
        },
        create: async (_id: string, input: Record<string, unknown>) => {
          calls.push({ type: "version", input });
          state.current += 1;
          const v = { ...input, id: `v${state.current}`, version: state.current } as never;
          versions.set(state.current, v);
          return v;
        },
      },
    },
    assets: {
      upload: async (input: { file: Blob; filename?: string; kind?: string }) => {
        const id = `asset-${++n}`;
        assets.set(id, new Uint8Array(await input.file.arrayBuffer()));
        calls.push({ type: "upload", input: { id, name: input.filename, kind: input.kind } });
        return { id } as never;
      },
      contentUrl: (id: string) => `/api/assets/${id}/content`,
    },
    jobs: {
      create: async (input: Record<string, unknown>) => {
        calls.push({ type: "job", input });
        return { id: `check-${calls.length}` } as never;
      },
    },
  };
  const prepared: string[] = [];
  const deps: CanvasRunnerDeps = {
    api: api as never,
    fetchAsset: async (id) => {
      const bytes = assets.get(id);
      if (!bytes) throw new Error(`no asset ${id}`);
      return bytes;
    },
    prepareFonts: async (brandId) => {
      prepared.push(brandId);
    },
    openEditor: async (message, images, fileName) => headlessEditor(message, images, fileName),
    settle: async (ed) => {
      await fonts.settled();
      ed.engine.pump();
    },
  };
  return { deps, calls, state, prepared };
}

const job = (payload: Record<string, unknown>): Job =>
  ({
    id: "job-s",
    type: "canvas.session",
    status: "running",
    payload,
    brandId: "b1",
    contentId: "p1",
    createdAt: "2026-11-24T10:00:00.000Z",
    updatedAt: "2026-11-24T10:00:00.000Z",
  }) as Job;

const SID = "session-1234";

async function open(deps: CanvasRunnerDeps, extra: Record<string, unknown> = {}) {
  return (await runSessionJob(
    job({
      action: "open",
      sessionId: SID,
      tokenHash: TOKEN_HASH,
      slides: 1,
      width: 1080,
      height: 1350,
      generateJobId: "gen-1",
      ...extra,
    }),
    deps,
  )) as { frameIds: string[]; sessionId: string };
}

async function call(deps: CanvasRunnerDeps, tool: string, args: Record<string, unknown>) {
  return (await runSessionJob(
    job({ action: "call", sessionId: SID, tool, args }),
    deps,
  )) as CanvasSessionCallOutput;
}

const text = (out: CanvasSessionCallOutput) =>
  out.content
    .filter((c): c is { type: "text"; text: string } => c.type === "text")
    .map((c) => c.text)
    .join("\n");

beforeAll(() => {
  const ttf = new Uint8Array(readFileSync(INTER));
  fonts.setSource({ list: async () => BUNDLED_FACES, read: async () => ttf });
  (globalThis as { createImageBitmap?: unknown }).createImageBitmap = async () => ({
    width: 400,
    height: 500,
    close: () => {},
  });
});

afterEach(() => closeAllSessions());

describe("canvas.session (the Wecra engine's design loop)", () => {
  it("lists Wecra's own tools with their schemas, Wecra's instructions and skills", async () => {
    const { deps } = fakeRunner();
    await open(deps);
    const out = (await runSessionJob(job({ action: "tools", sessionId: SID }), deps)) as {
      tools: { name: string; inputSchema: Record<string, unknown>; description: string }[];
      instructions: string;
      skills: { name: string }[];
    };
    const names = out.tools.map((t) => t.name);
    for (const name of [
      "create_nodes",
      "update_nodes",
      "set_properties",
      "get_metadata",
      "get_design_context",
      "get_screenshot",
      "create_effect_style",
      "create_text_style",
      "apply_style",
      "create_variable",
      "describe_schema",
      "get_skill",
      "set_slide_count",
      "check_design",
    ])
      expect(names, name).toContain(name);
    // Not a post's: motion, prototypes, the Social board, files, app settings.
    for (const name of ["animate", "add_interaction", "new_post", "create_file", "set_app_setting"])
      expect(names).not.toContain(name);
    // Wecra's own schema (every effect type, blend modes …), pictures by asset id.
    const create = out.tools.find((t) => t.name === "create_nodes");
    const wecra = TOOL_BY_NAME.get("create_nodes");
    expect(JSON.stringify(create?.inputSchema)).toContain("effects");
    expect(JSON.stringify(create?.inputSchema)).toContain("blendMode");
    expect(JSON.stringify(create?.inputSchema).length).toBeGreaterThan(
      JSON.stringify(wecra?.inputSchema).length * 0.9,
    );
    const place = out.tools.find((t) => t.name === "place_image");
    expect(Object.keys(place?.inputSchema.properties as object)).toContain("assetId");
    expect(Object.keys(place?.inputSchema.properties as object)).not.toContain("path");
    expect(out.instructions).toBe(MCP_INSTRUCTIONS);
    expect(out.skills.map((s) => s.name)).toContain("canvas-design");
  });

  it("swaps a picture's file path and bytes for the brand's asset id in any schema", () => {
    const schema = withAssetIds({
      type: "object",
      properties: {
        image: {
          type: "object",
          description: "`path` — a file",
          properties: { path: { type: "string" }, data: { type: "string" }, scaleMode: {} },
        },
      },
    }) as { properties: { image: { properties: Record<string, unknown>; description: string } } };
    expect(Object.keys(schema.properties.image.properties)).toEqual(["assetId", "scaleMode"]);
    expect(schema.properties.image.description).toContain("assetId");
  });

  it("designs on the live document with Wecra's tools and reads effects, blend and type back", async () => {
    const { deps } = fakeRunner();
    const opened = await open(deps);
    expect(opened.frameIds).toHaveLength(1);
    const made = await call(deps, "create_nodes", {
      parentId: "frame:1",
      nodes: [
        {
          type: "RECTANGLE",
          name: "Kart",
          x: 80,
          y: 400,
          width: 920,
          height: 600,
          fills: "#F4EFE4",
          cornerRadius: 32,
          blendMode: "MULTIPLY",
          effects: [
            { type: "DROP_SHADOW", color: "#00000040", offset: { x: 0, y: 12 }, radius: 24 },
          ],
        },
        {
          type: "TEXT",
          name: "Başlık",
          characters: "Hasat zamanı",
          x: 80,
          y: 160,
          width: 920,
          fontFamily: "Inter",
          fontStyle: "Bold",
          fontSize: 96,
          letterSpacing: -2,
          textAutoResize: "HEIGHT",
        },
      ],
    });
    expect(made.ok, text(made)).toBe(true);
    const review = (await runSessionJob(
      job({ action: "check", sessionId: SID }),
      deps,
    )) as CanvasSessionCheckOutput;
    const layers = review.slides[0]?.layers as Record<string, unknown>[];
    const card = layers.find((l) => l.name === "Kart") as Record<string, unknown>;
    expect(card.blendMode).toBe("MULTIPLY");
    expect(JSON.stringify(card.effects)).toContain("DROP_SHADOW");
    expect(card.cornerRadius).toBe(32);
    const title = layers.find((l) => l.name === "Başlık") as { text: Record<string, unknown> };
    expect(title.text).toMatchObject({ font: "Inter Bold", size: 96, letterSpacing: -2 });
    expect(review.slides[0]?.fonts).toEqual([{ font: "Inter Bold", uses: 1, resolved: true }]);
    expect(review.problems.filter((p) => p.blocking)).toEqual([]);
    // Wecra's own read back works on the session's document too.
    const meta = await call(deps, "get_metadata", { nodeId: opened.frameIds[0] });
    expect(text(meta)).toContain("Başlık");
  });

  it("finds what must be fixed: overflow, the safe area, a missing font, text on the picture area", async () => {
    const { deps } = fakeRunner({ type: "story" });
    await open(deps, { width: 1080, height: 1920 });
    await call(deps, "create_nodes", {
      parentId: "frame:1",
      nodes: [
        { type: "RECTANGLE", name: "AI görsel", x: 80, y: 600, width: 920, height: 700 },
        {
          type: "TEXT",
          name: "Üst yazı",
          characters: "Bugün",
          x: 80,
          y: 40,
          fontFamily: "Inter",
          fontSize: 48,
          textAutoResize: "WIDTH_AND_HEIGHT",
        },
        {
          type: "TEXT",
          name: "Uzun",
          characters: "Çok uzun bir metin ".repeat(20),
          x: 80,
          y: 400,
          width: 300,
          height: 60,
          fontFamily: "Inter",
          fontSize: 40,
          textAutoResize: "NONE",
        },
        {
          type: "TEXT",
          name: "Yok yazı",
          characters: "Merhaba",
          x: 120,
          y: 700,
          fontFamily: "Studio Missing Sans",
          fontSize: 40,
          textAutoResize: "WIDTH_AND_HEIGHT",
        },
        {
          type: "TEXT",
          name: "Minik",
          characters: "küçük",
          x: 120,
          y: 1500,
          fontFamily: "Inter",
          fontSize: 14,
          textAutoResize: "WIDTH_AND_HEIGHT",
        },
      ],
    });
    const review = (await runSessionJob(
      job({ action: "check", sessionId: SID }),
      deps,
    )) as CanvasSessionCheckOutput;
    const kinds = (name: string) =>
      review.problems.filter((p) => p.name === name && p.blocking).map((p) => p.kind);
    expect(kinds("Üst yazı")).toContain("outside_safe_area");
    expect(kinds("Uzun")).toContain("text_overflow");
    expect(kinds("Yok yazı")).toEqual(
      expect.arrayContaining(["missing_font", "text_on_picture_area"]),
    );
    expect(kinds("Minik")).toContain("text_too_small");
  });

  it("refuses what would break the post and keeps the slide frames", async () => {
    const { deps } = fakeRunner();
    const { frameIds } = await open(deps);
    const loose = await call(deps, "create_nodes", {
      nodes: [{ type: "FRAME", name: "Yeni kare", width: 100, height: 100 }],
    });
    expect(loose.ok).toBe(false);
    expect(text(loose)).toContain("parentId");
    const gone = await call(deps, "delete_nodes", { nodeIds: ["frame:1"] });
    expect(gone.ok).toBe(false);
    expect(text(gone)).toContain("set_slide_count");
    expect((await call(deps, "run_command", { command: "select-all" })).ok).toBe(false);
    expect((await call(deps, "run_command", { engineCommand: "DELETE_PAGE" })).ok).toBe(false);
    expect((await call(deps, "animate", {})).ok).toBe(false);
    expect(
      sessionGuard("reparent_nodes", { nodeIds: ["1:2"], parentId: "0:1" }, ["5:5"], "0:1"),
    ).toContain("slide frame");
    // A frame resized by a write is said back at once (and blocks the version until fixed).
    const resized = await call(deps, "update_nodes", {
      updates: [{ nodeId: frameIds[0], width: 900 }],
    });
    expect(text(resized)).toContain("every slide is 1080×1350");
    const review = (await runSessionJob(
      job({ action: "check", sessionId: SID }),
      deps,
    )) as CanvasSessionCheckOutput;
    expect(review.problems.some((p) => p.kind === "slide_frame" && p.blocking)).toBe(true);
  });

  it("changes the slide count within the brief's range", async () => {
    const { deps } = fakeRunner({ type: "carousel" });
    await open(deps, { slides: 3, minSlides: 3, maxSlides: 6 });
    const more = await call(deps, "set_slide_count", { count: 5 });
    expect(more.ok).toBe(true);
    expect(more.frameIds).toHaveLength(5);
    expect((await call(deps, "set_slide_count", { count: 8 })).ok).toBe(false);
    const fewer = await call(deps, "set_slide_count", { count: 3 });
    expect(fewer.frameIds).toHaveLength(3);
    // The new frames are the post's slides: `frame:5` was one, `frame:3` still is.
    const onThird = await call(deps, "update_nodes", {
      updates: [{ nodeId: "frame:3", fills: "#102030" }],
    });
    expect(onThird.ok, text(onThird)).toBe(true);
  });

  it("answers Wecra's skills, as Wecra's main process does", async () => {
    const { deps } = fakeRunner();
    await open(deps);
    const skill = await call(deps, "get_skill", { name: "canvas-design" });
    expect(text(skill)).toMatch(/^<skill name="canvas-design">/);
    expect((await call(deps, "get_skill", { name: "social-campaign" })).ok).toBe(false);
  });

  it("stores the document as the post's generated version, once, and ends the session", async () => {
    const { deps, calls, prepared } = fakeRunner();
    await open(deps);
    await call(deps, "update_nodes", { updates: [{ nodeId: "frame:1", fills: "#F4EFE4" }] });
    await call(deps, "create_nodes", {
      parentId: "frame:1",
      nodes: [
        {
          type: "TEXT",
          name: "Başlık",
          characters: "Hasat",
          x: 120,
          y: 200,
          fontFamily: "Inter",
          fontStyle: "Bold",
          fontSize: 80,
        },
        {
          type: "RECTANGLE",
          name: "Foto",
          x: 120,
          y: 500,
          width: 400,
          height: 500,
          image: { assetId: "photo-1" },
        },
      ],
    });
    const out = (await runSessionJob(
      job({ action: "commit", sessionId: SID, note: "Wecra ile üretildi (Marka)." }),
      deps,
    )) as { version: number; slides: number };
    expect(out).toMatchObject({ version: 1, slides: 1 });
    const version = calls.find((c) => c.type === "version")?.input as Record<string, unknown>;
    expect(version).toMatchObject({
      origin: "generated",
      note: "Wecra ile üretildi (Marka).",
      jobId: "gen-1",
    });
    expect(version.editorDocument).toMatchObject({ kind: "wecra" });
    const slides = version.slides as { html: string }[];
    const facts = readCanvas(slides[0]?.html);
    expect(facts.kind).toBe("facts");
    expect(openSessions()).toBe(0);
    expect(prepared.every((b) => b === "b1")).toBe(true);
    await expect(
      runSessionJob(job({ action: "call", sessionId: SID, tool: "get_metadata", args: {} }), deps),
    ).rejects.toThrow("oturumu bulunamadı");
  });

  it("waits for the next call as long as the worker's loop may think (capped), then ends", async () => {
    const { deps } = fakeRunner();
    const timers = vi.spyOn(globalThis, "setTimeout");
    try {
      await open(deps, { idleMs: 25 * 60_000 });
      expect(timers.mock.calls.some(([, ms]) => ms === 25 * 60_000)).toBe(true);
      closeAllSessions();
      timers.mockClear();
      await open(deps);
      expect(timers.mock.calls.some(([, ms]) => ms === SESSION_IDLE_MS)).toBe(true);
      expect(SESSION_IDLE_MS).toBeGreaterThanOrEqual(30 * 60_000);
      closeAllSessions();
      await expect(open(deps, { idleMs: 24 * 60 * 60_000 })).rejects.toThrow();
      expect(openSessions()).toBe(0);
    } finally {
      timers.mockRestore();
    }
  });

  it("gives back the places of designs nobody will finish before a new one opens", async () => {
    const { deps } = fakeRunner();
    const running = new Set(["gen-b", "gen-c"]);
    (deps.api as { jobs: Record<string, unknown> }).jobs.get = async (id: string) => {
      if (id === "gen-gone") throw Object.assign(new Error("not found"), { status: 404 });
      return { id, status: running.has(id) ? "running" : "failed" } as never;
    };
    // A retried generation: its earlier attempt's design ends, the new one takes its place.
    await open(deps, { sessionId: "session-a1", generateJobId: "gen-a" });
    await open(deps, { sessionId: "session-a2", generateJobId: "gen-a" });
    expect(openSessions()).toBe(1);
    // A full canvas: the design whose job failed gives its place back; running ones stay.
    await open(deps, { sessionId: "session-b", generateJobId: "gen-b" });
    await open(deps, { sessionId: "session-c", generateJobId: "gen-c" });
    expect(openSessions()).toBe(3);
    await open(deps, { sessionId: "session-d", generateJobId: "gen-d" });
    expect(openSessions()).toBe(3);
    // Every job running: the canvas is full and says so.
    running.add("gen-d");
    await expect(open(deps, { sessionId: "session-e", generateJobId: "gen-e" })).rejects.toThrow(
      /3 tasarım sürüyor/,
    );
    // A job the API no longer knows gives its place back too.
    running.delete("gen-d");
    closeAllSessions();
    await open(deps, { sessionId: "session-x", generateJobId: "gen-gone" });
    await open(deps, { sessionId: "session-b2", generateJobId: "gen-b" });
    await open(deps, { sessionId: "session-c2", generateJobId: "gen-c" });
    await open(deps, { sessionId: "session-f", generateJobId: "gen-f" });
    expect(openSessions()).toBe(3);
  });

  it("waits for a place on a full canvas (turn handed on, progress said) instead of failing", async () => {
    const { deps: base } = fakeRunner();
    (base.api as { jobs: Record<string, unknown> }).jobs.get = async (id: string) =>
      ({ id, status: "running" }) as never;
    const progress: string[] = [];
    let yields = 0;
    const controller = new AbortController();
    const deps: CanvasRunnerDeps = {
      ...base,
      signal: controller.signal,
      progress: (_v, message) => progress.push(message),
      yieldTurn: async (pause) => {
        yields++;
        await pause;
      },
    };
    for (const s of ["b", "c", "d"])
      await open(deps, { sessionId: `session-${s}`, generateJobId: `gen-${s}` });
    expect(openSessions()).toBe(3);
    let settled = false;
    const waiting = open(deps, { sessionId: "session-e", generateJobId: "gen-e" }).finally(() => {
      settled = true;
    });
    await vi.waitFor(() => expect(yields).toBe(1));
    expect(settled).toBe(false);
    expect(progress).toContain("Mac'teki tuvalde 3 tasarım sürüyor; yer açılması bekleniyor");
    // Never the failure the worker reads as "full" (isCanvasBusy) while it waits.
    expect(progress.some((m) => /şu an \d+ tasarım sürüyor/.test(m))).toBe(false);
    // A design ends (through its own call, while the open had handed its turn on): the open goes on.
    await runSessionJob(job({ action: "close", sessionId: "session-b" }), deps);
    await expect(waiting).resolves.toMatchObject({ sessionId: "session-e" });
    expect(openSessions()).toBe(3);

    // The worker gave up (the job's cancel): the wait ends at once, nothing opened.
    const cancelled = open(deps, { sessionId: "session-f", generateJobId: "gen-f" });
    await vi.waitFor(() => expect(yields).toBe(2));
    controller.abort();
    await expect(cancelled).rejects.toThrow("İptal edildi.");
    expect(openSessions()).toBe(3);
  });

  it("stores nothing when the post moved on meanwhile", async () => {
    const { deps, state } = fakeRunner();
    await open(deps);
    state.current = 1;
    await expect(runSessionJob(job({ action: "commit", sessionId: SID }), deps)).rejects.toThrow(
      "Post değişti",
    );
  });
});
