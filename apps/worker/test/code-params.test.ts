import { execFile, execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { ContentRenderPayload } from "@studio/contract";
import { describe, expect, it } from "vitest";
import {
  codeSlideHtml,
  parseRunRecord,
  readCodeRecord,
  readCodeSource,
} from "../src/generate/code/document.ts";
import { codeEditPrompt } from "../src/generate/code/prompt.ts";
import { type ContentRenderDeps, executeContentRender } from "../src/render/handler.ts";

const execFileAsync = promisify(execFile);
const ENGINE_DIR = path.resolve(import.meta.dirname, "../code-engine");

describe("Dalga B: Code engine parameter file (params.json) & contract", () => {
  it("ContentRenderPayload accepts codeParams overrides and the expected current version", () => {
    const parsed = ContentRenderPayload.parse({
      version: 2,
      format: "jpeg",
      codeParams: {
        "0:headline": { text: "Yeni başlık", dx: 12, dy: -8, color: "accent", fontSize: 92 },
      },
      expectedCurrentVersion: 2,
    });
    expect(parsed.codeParams?.["0:headline"]?.text).toBe("Yeni başlık");
    expect(parsed.codeParams?.["0:headline"]?.dx).toBe(12);
    expect(parsed.expectedCurrentVersion).toBe(2);
    // The editor clamps to these limits before sending (code/model.ts cleanParams).
    expect(() => ContentRenderPayload.parse({ codeParams: { "0:a": { fontSize: 2 } } })).toThrow();
  });

  it("CodeInputs preserves params through wrapCodeSlide and readCodeSource", () => {
    const html = codeSlideHtml({
      index: 0,
      width: 1080,
      height: 1350,
      lang: "tr",
      src: "/media/asset_1.jpg",
      record: { texts: [], images: [], slots: [], fonts: [] },
      program: "import studio_brand as sb\n",
      inputs: {
        version: 1,
        size: { width: 1080, height: 1350 },
        safeArea: { top: 72, right: 72, bottom: 72, left: 72 },
        slides: { min: 1, max: 1 },
        language: "tr",
        profileVersion: 1,
        pictures: [],
        slots: {},
        params: { "0:headline": { text: "Güncel", dx: 10 } },
      },
    });
    const source = readCodeSource([{ html }]);
    expect(source?.inputs?.params?.["0:headline"]).toEqual({ text: "Güncel", dx: 10 });
  });

  it("keeps the editor's fields of the record: base boxes, the source text, hidden layers (E1, E2)", () => {
    const record = parseRunRecord({
      slides: {
        "1": {
          texts: [
            {
              id: "headline",
              text: "BAŞLIK İKİ SATIR",
              source: "Başlık\nİki satır",
              rect: { x: 100, y: 50, w: 400, h: 120 },
              baseRect: { x: 80, y: 50, w: 400, h: 120 },
              fontSize: 60,
              weight: "700",
              family: "Archivo",
              color: "rgb(0, 0, 0)",
              lines: 2,
            },
          ],
          images: [],
          slots: [],
          hidden: [
            {
              kind: "text",
              id: "text-2",
              text: "Gizli",
              source: "Gizli",
              rect: { x: 80, y: 300, w: 200, h: 60 },
              baseRect: { x: 80, y: 300, w: 200, h: 60 },
            },
            { kind: "bogus", id: "x", rect: {} },
          ],
        },
      },
    });
    const slide = record.slides.get(1);
    expect(slide?.texts[0]).toMatchObject({
      source: "Başlık\nİki satır",
      baseRect: { x: 80, y: 50, w: 400, h: 120 },
    });
    expect(slide?.hidden).toEqual([
      expect.objectContaining({ kind: "text", id: "text-2", source: "Gizli" }),
    ]);
    // Stored in the slide document and read back (the desktop editor reads the same meta).
    const html = codeSlideHtml({
      index: 1,
      width: 1080,
      height: 1350,
      lang: "tr",
      src: "/media/a.jpg",
      record: slide ?? null,
    });
    expect(readCodeRecord(html)?.hidden?.[0]?.id).toBe("text-2");
    expect(readCodeRecord(html)?.texts[0]?.baseRect?.x).toBe(80);
  });

  it("tells a chat revision about the hand edits and keeps them (E4)", () => {
    const prompt = codeEditPrompt({
      brief: {
        title: "t",
        brief: "b",
        contentType: "post",
        platforms: ["instagram"],
        size: { width: 1080, height: 1350 },
        safeArea: { top: 0, right: 0, bottom: 0, left: 0 },
        slides: { min: 1, max: 1 },
        imageSlot: "none",
        imageBrief: null,
        instructions: null,
        date: null,
        pillar: null,
        language: "tr",
        pictures: [],
        timeoutS: 60,
      },
      instruction: "Rengi değiştir",
      baseVersion: 3,
      caption: "",
      imageNames: [],
      program: "import studio_brand as sb\n",
      params: { "0:headline": { text: "Elle yazıldı", dx: 12 } },
    });
    expect(prompt).toContain("<hand_edits>");
    expect(prompt).toContain("Elle yazıldı");
    expect(prompt).toContain("give that layer a new id");
    const without = codeEditPrompt({
      brief: {
        title: "t",
        brief: "b",
        contentType: "post",
        platforms: ["instagram"],
        size: { width: 1080, height: 1350 },
        safeArea: { top: 0, right: 0, bottom: 0, left: 0 },
        slides: { min: 1, max: 1 },
        imageSlot: "none",
        imageBrief: null,
        instructions: null,
        date: null,
        pillar: null,
        language: "tr",
        pictures: [],
        timeoutS: 60,
      },
      instruction: "x",
      baseVersion: 3,
      caption: "",
      imageNames: [],
      program: "p\n",
    });
    expect(without).not.toContain("<hand_edits>");
  });

  it("refuses a code edit made against a version that is no longer the current one (E6)", async () => {
    const html =
      '<!doctype html>\n<html lang="tr" data-studio-engine="code"><head></head><body><img src="/media/a.jpg"></body></html>';
    const version = {
      id: "v2",
      version: 2,
      slides: [{ index: 0, html, width: 1080, height: 1350, renderedAssetId: "a" }],
    };
    let ran = false;
    const deps = {
      api: {
        client: {
          contents: {
            get: async () => ({
              id: "p1",
              brandId: "b1",
              type: "post",
              status: "draft",
              currentVersion: { id: "v3", version: 3, contentHash: "h" },
            }),
            versions: {
              get: async () => {
                ran = true;
                return version;
              },
            },
          },
        },
      },
    } as unknown as ContentRenderDeps;
    await expect(
      executeContentRender({
        deps,
        contentId: "p1",
        payload: ContentRenderPayload.parse({
          version: 2,
          codeParams: { "0:headline": { dx: 4 } },
          expectedCurrentVersion: 2,
        }),
        signal: new AbortController().signal,
      }),
    ).rejects.toThrow(/Bu arada yeni bir sürüm geldi \(v3\)/);
    expect(ran).toBe(true);
  });

  it("studio_brand.py syntax is valid (py_compile)", async () => {
    const py = path.join(ENGINE_DIR, "studio_brand.py");
    const dir = mkdtempSync(path.join(tmpdir(), "studio-py-"));
    const probe = path.join(dir, "check.py");
    writeFileSync(
      probe,
      `import py_compile\npy_compile.compile(${JSON.stringify(py)}, doraise=True)\n`,
    );
    await expect(execFileAsync("python3", [probe])).resolves.toBeDefined();
  });
});

// --- studio_brand with params.json, run for real -----------------------------------------------

/** A Python 3 with Pillow and numpy (the helper's own imports), else null: the tests are skipped. */
function pythonWithImaging(): string | null {
  if (process.platform !== "darwin") return null; // the fonts below are the Mac's own
  try {
    execFileSync("python3", ["-c", "import numpy, PIL"], { stdio: "ignore" });
    return "python3";
  } catch {
    return null;
  }
}
const python = pythonWithImaging();

const PROGRAM = [
  "import sys",
  "sys.path.insert(0, sys.argv[1])",
  "import studio_brand as sb",
  "img = sb.canvas(1, background='paper')",
  "a = sb.text(img, 80, 100, 'Birinci', role='text', size=60, color='ink')",
  "b = sb.text(img, 80, 300, 'İkinci\\nsatır', role='text', size=60, color='ink', uppercase=True)",
  "c = sb.text(img, 80, 600, 'Üçüncü', role='text', size=60, color='ink')",
  "sb.slot(img, 100, 800, 400, 500, ratio='4:5')",
  "sb.save(img)",
  "print(b['h'])",
].join("\n");

async function runHelper(params: Record<string, unknown>) {
  const dir = mkdtempSync(path.join(tmpdir(), "studio-params-"));
  const out = path.join(dir, "out");
  mkdirSync(out);
  const input = {
    artboard: { width: 1080, height: 1350 },
    colors: { paper: "#F4EFE4", ink: "#1E3A2B", accent: "#C0392B" },
    usage: { background: "paper", text: "ink" },
    fonts: { text: { family: "Helvetica Neue", files: [] } },
    slides: { min: 1, max: 1 },
    outputDir: out,
    paramsFile: path.join(dir, "params.json"),
    language: "tr",
  };
  writeFileSync(path.join(dir, "input.json"), JSON.stringify(input));
  writeFileSync(path.join(dir, "params.json"), JSON.stringify(params));
  writeFileSync(path.join(dir, "program.py"), PROGRAM);
  const res = await execFileAsync(python as string, [path.join(dir, "program.py"), ENGINE_DIR], {
    env: { ...process.env, STUDIO_CODE_INPUT: path.join(dir, "input.json") },
  });
  const record = parseRunRecord(JSON.parse(readFileSync(path.join(out, "record.json"), "utf8")));
  const raw = JSON.parse(readFileSync(path.join(out, "record.json"), "utf8")) as {
    warnings: string[];
  };
  return { stdout: res.stdout, slide: record.slides.get(1), warnings: raw.warnings };
}

describe.skipIf(!python)(
  "studio_brand with the editor's params.json (real Python)",
  { timeout: 60_000 },
  () => {
    it("records a hidden layer and keeps the ids after it (E1)", async () => {
      const plain = await runHelper({});
      expect(plain.slide?.texts.map((t) => t.id)).toEqual(["text-1", "text-2", "text-3"]);

      const hidden = await runHelper({ "0:text-2": { hidden: true } });
      // The layer after the hidden one keeps its id (and is drawn); the hidden one is recorded.
      expect(hidden.slide?.texts.map((t) => t.id)).toEqual(["text-1", "text-3"]);
      expect(hidden.slide?.hidden).toEqual([
        expect.objectContaining({ kind: "text", id: "text-2", source: "İkinci\nsatır" }),
      ]);
      // The layout around it stays: the hidden block still reports its size to the program.
      expect(Number(hidden.stdout.trim())).toBeGreaterThan(0);
    });

    it("records where the program put a moved layer (baseRect) and where it is drawn (E2)", async () => {
      const plain = await runHelper({});
      const moved = await runHelper({ "0:text-1": { dx: 20, dy: -10 }, "0:ai-image": { dy: -50 } });
      const before = plain.slide?.texts[0];
      const after = moved.slide?.texts[0];
      expect(after?.rect.x).toBeCloseTo((before?.rect.x ?? 0) + 20, 0);
      expect(after?.baseRect?.x).toBeCloseTo(before?.rect.x ?? 0, 0);
      expect(after?.baseRect?.y).toBeCloseTo(before?.rect.y ?? 0, 0);
      expect(moved.slide?.slots[0]).toMatchObject({
        rect: { y: 750 },
        baseRect: { y: 800 },
      });
    });

    it("draws an rgb() colour, ignores one it can't draw, keeps the text's line breaks (E5)", async () => {
      const res = await runHelper({
        "0:text-1": { color: "rgb(10, 20, 30)" },
        "0:text-3": { color: "nonsense", text: "Üç\nsatır\nmetin" },
      });
      expect(res.slide?.texts[0]?.color).toBe("rgb(10, 20, 30)");
      // The bad colour is reported, the program's colour stays, the run doesn't fail.
      expect(res.slide?.texts[2]?.color).toBe("rgb(30, 58, 43)");
      expect(res.warnings.join(" ")).toMatch(/nonsense.*ignored/);
      expect(res.slide?.texts[2]?.source).toBe("Üç\nsatır\nmetin");
      expect(res.slide?.texts[2]?.lines).toBe(3);
      // The second text was drawn upper-case; its source keeps the case it was given.
      expect(res.slide?.texts[1]?.text).toBe("İKİNCİ SATIR");
      expect(res.slide?.texts[1]?.source).toBe("İkinci\nsatır");
    });
  },
);
