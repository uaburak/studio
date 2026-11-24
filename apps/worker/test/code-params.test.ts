import { execFile } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { ContentRenderPayload } from "@studio/contract";
import { describe, expect, it } from "vitest";
import { codeSlideHtml, readCodeSource } from "../src/generate/code/document.ts";

const execFileAsync = promisify(execFile);

describe("Dalga B: Code engine parameter file (params.json) & contract", () => {
  it("ContentRenderPayload accepts codeParams overrides", () => {
    const parsed = ContentRenderPayload.parse({
      version: 2,
      format: "jpeg",
      codeParams: {
        "0:headline": { text: "Yeni başlık", dx: 12, dy: -8, color: "accent", fontSize: 92 },
      },
    });
    expect(parsed.codeParams?.["0:headline"]?.text).toBe("Yeni başlık");
    expect(parsed.codeParams?.["0:headline"]?.dx).toBe(12);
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

  it("studio_brand.py syntax is valid (py_compile)", async () => {
    const py = path.resolve(import.meta.dirname, "../code-engine/studio_brand.py");
    const dir = mkdtempSync(path.join(tmpdir(), "studio-py-"));
    const probe = path.join(dir, "check.py");
    writeFileSync(
      probe,
      `import py_compile\npy_compile.compile(${JSON.stringify(py)}, doraise=True)\n`,
    );
    await expect(execFileAsync("python3", [probe])).resolves.toBeDefined();
  });
});
