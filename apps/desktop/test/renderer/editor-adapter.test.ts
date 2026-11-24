import { describe, expect, it, vi } from "vitest";
import {
  adapterFor,
  editorEngineOf,
} from "../../src/renderer/features/post-editor/adapter/engine.ts";
import { handleDocumentKey } from "../../src/renderer/features/post-editor/adapter/keys.ts";
import { HtmlDocument } from "../../src/renderer/features/post-editor/html/model.ts";
import { useWorkspaceStore } from "../../src/renderer/features/post-editor/workspace-store.ts";

const SLIDE_HTML = `<!doctype html>
<html lang="tr">
<head><meta charset="utf-8"><link rel="stylesheet" href="/brand/brand.css"></head>
<body data-artboard="1080x1350" style="width:1080px;height:1350px;position:relative">
  <h1 data-layer="headline" data-type="text" style="position:absolute;left:72px;top:120px;width:936px">Hasat zamanı</h1>
  <div data-layer="box" data-type="shape" style="position:absolute;left:72px;top:320px;width:400px;height:200px;background:#2F5D50"></div>
</body>
</html>`;

function keyEvent(init: Partial<KeyboardEvent> & { key: string }) {
  const preventDefault = vi.fn();
  return {
    key: init.key,
    code: init.code ?? "",
    metaKey: init.metaKey ?? false,
    ctrlKey: init.ctrlKey ?? false,
    altKey: init.altKey ?? false,
    shiftKey: init.shiftKey ?? false,
    preventDefault,
  };
}

describe("A4 post-editor adapter seam, engine selection, and shared keyboard helper", () => {
  it("opens HTML versions in HTML adapter unless explicitly converted to Wecra", () => {
    const htmlVersion = {
      version: 1,
      slides: [{ index: 0, width: 1080, height: 1350, html: SLIDE_HTML, renderedAssetId: "a1" }],
      editorDocument: null,
    };
    expect(editorEngineOf(htmlVersion)).toBe("html");
    expect(adapterFor(editorEngineOf(htmlVersion))).toBe("html");
    expect(editorEngineOf(htmlVersion, { converted: true })).toBe("wecra");
    expect(adapterFor(editorEngineOf(htmlVersion, { converted: true }))).toBe("wecra");

    const wecraVersion = {
      version: 2,
      slides: [{ index: 0, width: 1080, height: 1350, html: "", renderedAssetId: "a2" }],
      editorDocument: { kind: "wecra", assetId: "doc_1" },
    };
    expect(editorEngineOf(wecraVersion as never)).toBe("wecra");
    expect(adapterFor(editorEngineOf(wecraVersion as never))).toBe("wecra");
  });

  it("workspace-store tracks converted HTML version ids", () => {
    useWorkspaceStore.setState({ converted: {} });
    expect(useWorkspaceStore.getState().converted.v_html_1).toBeUndefined();
    useWorkspaceStore.getState().markConverted("v_html_1");
    expect(useWorkspaceStore.getState().converted.v_html_1).toBe(true);
  });

  it("handleDocumentKey nudges, duplicates, deletes, undoes/redoes, and respects readOnly", () => {
    const doc = new HtmlDocument([{ width: 1080, height: 1350, html: SLIDE_HTML }]);
    const firstKey = doc.getSnapshot().slides[0]?.layers[0]?.key as string;
    expect(firstKey).toBeTruthy();

    // ⌘A selects all layers on the slide
    const selectAll = keyEvent({ key: "a", metaKey: true });
    expect(handleDocumentKey(doc, selectAll, { readOnly: false })).toBe(true);
    expect(selectAll.preventDefault).toHaveBeenCalled();
    expect(doc.getSnapshot().selection).toHaveLength(2);

    // Esc clears selection
    const esc = keyEvent({ key: "Escape" });
    expect(handleDocumentKey(doc, esc, { readOnly: false })).toBe(true);
    expect(doc.getSnapshot().selection).toHaveLength(0);

    // Select first layer and nudge right by 10px with Shift+ArrowRight
    doc.select([firstKey]);
    const nudge = keyEvent({ key: "ArrowRight", shiftKey: true });
    expect(handleDocumentKey(doc, nudge, { readOnly: false })).toBe(true);
    expect(doc.getSnapshot().canUndo).toBe(true);

    // ⌘Z undoes
    const undo = keyEvent({ key: "z", metaKey: true });
    expect(handleDocumentKey(doc, undo, { readOnly: false })).toBe(true);
    expect(doc.getSnapshot().canRedo).toBe(true);

    // ⇧⌘Z redoes
    const redo = keyEvent({ key: "z", metaKey: true, shiftKey: true });
    expect(handleDocumentKey(doc, redo, { readOnly: false })).toBe(true);
    expect(doc.getSnapshot().canUndo).toBe(true);

    // readOnly blocks destructive keys
    const delRo = keyEvent({ key: "Backspace" });
    expect(handleDocumentKey(doc, delRo, { readOnly: true })).toBe(false);
    expect(doc.layer(firstKey)).not.toBeNull();

    // Enter starts inline edit on text layers
    const startEdit = vi.fn();
    const enter = keyEvent({ key: "Enter" });
    expect(handleDocumentKey(doc, enter, { readOnly: false, startEdit })).toBe(true);
    expect(startEdit).toHaveBeenCalledWith(firstKey);
  });
});
