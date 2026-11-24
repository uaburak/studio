import { CODE_RECORD_META } from "@studio/contract";
import { describe, expect, it } from "vitest";
import {
  adapterFor,
  editorEngineOf,
} from "../../src/renderer/features/post-editor/adapter/engine.ts";
import { CodeDocument } from "../../src/renderer/features/post-editor/code/model.ts";
import { SvgDocument } from "../../src/renderer/features/post-editor/svg/model.ts";

const SVG_HTML = `<!doctype html>
<html lang="tr" data-studio-engine="svg">
<head><meta charset="utf-8"><link rel="stylesheet" href="/brand/brand.css"></head>
<body>
  <svg width="1080" height="1350" viewBox="0 0 1080 1350">
    <rect data-layer="bg" x="0" y="0" width="1080" height="1350" fill="var(--color-paper)"/>
    <text data-layer="headline" x="72" y="200" font-size="84" font-weight="800" fill="var(--color-ink)">Hasat zamanı</text>
  </svg>
</body>
</html>`;

function codeSlideHtml(record: unknown, inputs: unknown): string {
  const esc = (v: unknown) => JSON.stringify(v).replace(/"/g, "&quot;");
  return `<!doctype html>
<html lang="tr" data-studio-engine="code">
<head>
  <meta name="studio:code-slide" content="1">
  <meta name="${CODE_RECORD_META}" content="${esc(record)}">
  <meta name="studio:code-inputs" content="${esc(inputs)}">
</head>
<body><img src="/media/a1.jpg" width="1080" height="1350" alt=""></body>
</html>`;
}

describe("Dalga B: SVG and Code adapters", () => {
  it("routes svg and code versions to their own adapters", () => {
    const svgVersion = {
      version: 1,
      slides: [{ index: 0, width: 1080, height: 1350, html: SVG_HTML, renderedAssetId: "a1" }],
      editorDocument: null,
    };
    expect(editorEngineOf(svgVersion)).toBe("svg");
    expect(adapterFor("svg")).toBe("svg");

    const codeVersion = {
      version: 1,
      slides: [
        {
          index: 0,
          width: 1080,
          height: 1350,
          html: codeSlideHtml({ texts: [], images: [], slots: [] }, { version: 1, slots: {} }),
          renderedAssetId: "a1",
        },
      ],
      editorDocument: null,
    };
    expect(editorEngineOf(codeVersion)).toBe("code");
    expect(adapterFor("code")).toBe("code");
  });

  it("SvgDocument parses SVG layers, edits properties & text with undo/redo, and tracks changed slides", () => {
    const doc = new SvgDocument([{ width: 1080, height: 1350, html: SVG_HTML }]);
    const snap = doc.getSnapshot();
    expect(snap.slides).toHaveLength(1);
    expect(snap.slides[0]?.layers).toHaveLength(2);
    const headline = snap.slides[0]?.layers[1];
    expect(headline?.kind).toBe("text");
    expect(headline?.name).toBe("Hasat zamanı");
    expect(doc.dirty()).toBe(false);

    doc.setText(headline?.key as string, "Yeni başlık");
    expect(doc.dirty()).toBe(true);
    expect(doc.changedSlides()).toHaveLength(1);
    expect(doc.changedSlides()[0]?.html).toContain("Yeni başlık");

    doc.moveBy([headline?.key as string], 20, -10);
    expect(doc.read(headline?.key as string).values.x).toBe(92);
    expect(doc.read(headline?.key as string).values.y).toBe(190);

    doc.undo();
    expect(doc.read(headline?.key as string).values.x).toBe(72);
    doc.undo();
    expect(doc.dirty()).toBe(false);

    const added = doc.addLayer(0, "shape");
    expect(added).toBeTruthy();
    expect(doc.getSnapshot().slides[0]?.layers).toHaveLength(3);
  });

  it("CodeDocument reads studio:code-record and edits params.json overrides with undo/redo", () => {
    const html = codeSlideHtml(
      {
        texts: [
          {
            id: "headline",
            text: "Kış bakımı",
            rect: { x: 72, y: 180, w: 800, h: 120 },
            fontSize: 88,
            weight: "800",
            family: "Archivo",
            color: "#151515",
          },
        ],
        images: [],
        slots: [],
      },
      { version: 1, slots: {}, params: {} },
    );
    const doc = new CodeDocument([
      { index: 0, width: 1080, height: 1350, html, renderedAssetId: "a1" },
    ]);
    const layer = doc.getSnapshot().slides[0]?.layers[0];
    expect(layer?.key).toBe("0:headline");
    expect(layer?.kind).toBe("text");
    expect(doc.dirty()).toBe(false);

    doc.setText("0:headline", "Bahar bakımı");
    doc.moveBy(["0:headline"], 16, 24);
    doc.set(["0:headline"], { fill: "var(--color-accent)", fontSize: 96 });
    expect(doc.dirty()).toBe(true);
    expect(doc.params()["0:headline"]).toEqual({
      text: "Bahar bakımı",
      dx: 16,
      dy: 24,
      color: "accent",
      fontSize: 96,
    });

    doc.undo();
    doc.undo();
    doc.undo();
    expect(doc.dirty()).toBe(false);
  });
});
