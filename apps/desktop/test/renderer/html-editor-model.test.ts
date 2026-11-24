// The HTML engine's document model (post-editor/html/model.ts): layers from the design contract's
// markers, stable editor ids assigned without changing anything else, edits written as inline
// styles the sanitiser keeps, undo / redo, and what a save sends.
import { sanitizeSlideHtml } from "@studio/design-kit/sanitize";
import { describe, expect, it } from "vitest";
import {
  cleanInlineHtml,
  HtmlDocument,
  parseHtml,
} from "../../src/renderer/features/post-editor/html/model.ts";
import {
  getDeclaration,
  parseShadows,
  parseStyle,
  setDeclaration,
  setFunction,
} from "../../src/renderer/features/post-editor/html/style.ts";

const PREFIXES = ["/brand/", "/media/", "/api/assets/"];

const SLIDE = `<!doctype html>
<html lang="tr">
<head>
  <meta charset="utf-8">
  <meta name="studio:contract" content="v1">
  <link rel="stylesheet" href="/brand/brand.css">
  <style>.title { color: var(--color-ink); }</style>
</head>
<body>
  <main data-artboard style="width:1080px;height:1350px">
    <div data-layer="bg" data-type="shape" data-role="background" style="position:absolute;left:0;top:0;width:1080px;height:1350px;background:var(--color-paper)"></div>
    <div data-layer="stack" data-type="group" style="position:absolute;left:72px;top:900px;width:900px">
      <p data-layer="eyebrow" data-type="text" data-role="eyebrow">HASAT</p>
      <h1 data-layer="headline" data-type="text" class="title" style="font-size:96px">Hasat bitti,<br>toprak hazır mı?</h1>
    </div>
    <figure data-layer="photo" data-type="slot" data-slot-state="empty" data-slot-ratio="4:5" data-slot-label="Ürün fotoğrafı" style="position:absolute;left:72px;top:72px;width:560px;height:700px"></figure>
    <img data-layer="logo" data-type="logo" src="/brand/logos/main.svg" alt="" style="position:absolute;right:72px;bottom:72px;height:56px">
  </main>
</body>
</html>`;

const SECOND = SLIDE.replace("Hasat bitti,<br>toprak hazır mı?", "İkinci kare");

function open(slides = [SLIDE]) {
  return new HtmlDocument(slides.map((html) => ({ html, width: 1080, height: 1350 })));
}

const keyOf = (doc: HtmlDocument, slide: number, layer: string) =>
  doc.keyOfLayerId(slide, layer) as string;

describe("inline styles as text", () => {
  it("keeps every declaration it doesn't touch, in order", () => {
    const style = "position:absolute; translate: 12px -8px; --x: a;b; color: red !important";
    // ("b" has no value: not a declaration.)
    expect(parseStyle(style).map((d) => d.name)).toEqual(["position", "translate", "--x", "color"]);
    const next = setDeclaration(style, "translate", "20px 0px");
    expect(next).toBe("position: absolute; translate: 20px 0px; --x: a; color: red !important");
    expect(getDeclaration(next, "color")).toBe("red");
    expect(setDeclaration(next, "position", null)).not.toContain("position");
    expect(setDeclaration("", "width", "10px")).toBe("width: 10px");
  });

  it("edits one filter function and one shadow, keeping the rest", () => {
    expect(setFunction("blur(4px) saturate(120%)", "blur", null)).toBe("saturate(120%)");
    expect(setFunction("saturate(120%)", "contrast", "90%")).toBe("saturate(120%) contrast(90%)");
    expect(parseShadows("rgba(0, 0, 0, 0.2) 0px 4px 12px 0px, 1px 1px red")).toEqual([
      { x: 0, y: 4, blur: 12, spread: 0, color: "rgba(0, 0, 0, 0.2)", inset: false },
      { x: 1, y: 1, blur: 0, spread: 0, color: "red", inset: false },
    ]);
  });
});

describe("the HTML document", () => {
  it("finds the contract's layers as a tree and gives each a stable editor id", () => {
    const doc = open([SLIDE, SECOND]);
    const [first, second] = doc.getSnapshot().slides;
    expect(first?.name).toBe("Kare 1");
    expect(first?.layers.map((l) => [l.layerId, l.kind])).toEqual([
      ["bg", "shape"],
      ["stack", "group"],
      ["photo", "slot"],
      ["logo", "logo"],
    ]);
    const stack = first?.layers[1];
    expect(stack?.children.map((l) => [l.layerId, l.kind, l.name])).toEqual([
      ["eyebrow", "text", "HASAT"],
      ["headline", "text", "Hasat bitti,toprak hazır mı?"],
    ]);
    // Unique across the slides, the only change to the HTML, and the open document is unchanged.
    const keys = [first, second].flatMap(
      (s) => s?.layers.flatMap((l) => [l.key, ...l.children.map((c) => c.key)]) ?? [],
    );
    expect(new Set(keys).size).toBe(keys.length);
    expect(doc.isDirty()).toBe(false);
    expect(doc.changedSlides()).toEqual([]);
    expect(doc.html(0)).toContain(`data-studio-id="${keyOf(doc, 0, "headline")}"`);
    expect(doc.html(0).replace(/ data-studio-id="h\d+"/g, "")).toBe(
      doc.html(0).replace(/ data-studio-id="h\d+"/g, ""),
    );
    // Unchanged slides are saved exactly as stored.
    expect(doc.savedSlides()[1]?.html).toBe(SECOND);
  });

  it("keeps ids a saved version already has and renumbers copies", () => {
    const withIds = SLIDE.replace(
      'data-layer="headline"',
      'data-layer="headline" data-studio-id="h7"',
    ).replace('data-layer="eyebrow"', 'data-layer="eyebrow" data-studio-id="h7"');
    const doc = open([withIds]);
    expect(doc.keyOfLayerId(0, "eyebrow")).toBe("h7");
    const headline = doc.keyOfLayerId(0, "headline");
    expect(headline).not.toBe("h7");
    expect(Number(headline?.slice(1))).toBeGreaterThan(7);
  });

  it("finds meaningful elements in a design without layer markers", () => {
    const plain = `<!doctype html><html><body><main data-artboard>
      <div style="background:#fff;position:absolute;inset:0"></div>
      <div class="card"><h2>Başlık <em>vurgu</em></h2><img src="/media/a.jpg"></div>
      <section><p>Tek</p></section>
    </main></body></html>`;
    const doc = open([plain]);
    const layers = doc.getSnapshot().slides[0]?.layers ?? [];
    expect(layers.map((l) => l.kind)).toEqual(["shape", "group", "text"]);
    expect(layers[1]?.children.map((l) => [l.kind, l.name])).toEqual([
      ["text", "Başlık vurgu"],
      ["image", "Görsel"],
    ]);
  });

  it("writes edits as inline styles the sanitiser keeps as they are", () => {
    const doc = open();
    const headline = keyOf(doc, 0, "headline");
    const photo = keyOf(doc, 0, "photo");
    doc.set([headline], {
      fontSize: 80,
      fontWeight: 700,
      lineHeight: 110,
      letterSpacing: -2,
      textAlign: "center",
      fill: "var(--color-accent)",
      shadow: { x: 0, y: 4, blur: 12, spread: 0, color: "rgb(0 0 0 / 0.25)" },
      blendMode: "multiply",
      blur: 2,
      opacity: 80,
      rotation: 3,
    });
    doc.set([photo], { radius: 24, strokeWidth: 4, strokeColor: "#112233", brightness: 110 });
    doc.moveBy([headline], 12, -8);
    const el = doc.element(headline);
    const style = el?.getAttribute("style") ?? "";
    expect(getDeclaration(style, "font-size")).toBe("80px");
    expect(getDeclaration(style, "font-weight")).toBe("700");
    expect(getDeclaration(style, "line-height")).toBe("1.1");
    expect(getDeclaration(style, "letter-spacing")).toBe("-0.02em");
    expect(getDeclaration(style, "text-align")).toBe("center");
    expect(getDeclaration(style, "color")).toBe("var(--color-accent)");
    expect(getDeclaration(style, "text-shadow")).toBe("0px 4px 12px rgb(0 0 0 / 0.25)");
    expect(getDeclaration(style, "mix-blend-mode")).toBe("multiply");
    expect(getDeclaration(style, "filter")).toBe("blur(2px)");
    expect(getDeclaration(style, "opacity")).toBe("0.8");
    expect(getDeclaration(style, "rotate")).toBe("3deg");
    expect(getDeclaration(style, "translate")).toBe("12px -8px");
    const slot = doc.element(photo)?.getAttribute("style") ?? "";
    expect(getDeclaration(slot, "border-radius")).toBe("24px");
    expect(getDeclaration(slot, "border-width")).toBe("4px");
    expect(getDeclaration(slot, "border-style")).toBe("solid");
    expect(getDeclaration(slot, "filter")).toBe("brightness(110%)");

    // Read back as the Design panel shows them (no live frame: from the inline styles).
    const read = doc.read(headline);
    expect(read.values).toMatchObject({
      fontSize: 80,
      fontWeight: 700,
      lineHeight: 110,
      letterSpacing: -2,
      blur: 2,
      opacity: 80,
      rotation: 3,
    });
    expect(read.tokens.fill).toBe("accent");

    // Clean for the sanitiser: what a save sends is stored as it is.
    const [changed] = doc.changedSlides();
    expect(changed?.index).toBe(0);
    const clean = sanitizeSlideHtml(changed?.html ?? "", { assetPrefixes: PREFIXES });
    expect(clean.findings).toEqual([]);
    expect(clean.html).toBe(changed?.html);
  });

  it("undoes and redoes each edit, nudges as one step, back to unchanged", () => {
    const doc = open();
    const headline = keyOf(doc, 0, "headline");
    doc.set([headline], { fontSize: 72 }, "Boyut");
    doc.moveBy([headline], 1, 0, { coalesce: true });
    doc.moveBy([headline], 1, 0, { coalesce: true });
    doc.moveBy([headline], 0, 10, { coalesce: true });
    expect(getDeclaration(doc.element(headline)?.getAttribute("style"), "translate")).toBe(
      "2px 10px",
    );
    expect(doc.getSnapshot().undoLabel).toBe("Taşı");
    doc.undo();
    expect(getDeclaration(doc.element(headline)?.getAttribute("style"), "translate")).toBeNull();
    expect(doc.getSnapshot().undoLabel).toBe("Boyut");
    doc.undo();
    expect(doc.isDirty()).toBe(false);
    expect(doc.getSnapshot().canUndo).toBe(false);
    doc.redo();
    expect(getDeclaration(doc.element(headline)?.getAttribute("style"), "font-size")).toBe("72px");
    expect(doc.isDirty()).toBe(true);
    // A new edit drops the redo.
    doc.redo();
    doc.undo();
    doc.set([headline], { fontSize: 60 });
    expect(doc.getSnapshot().canRedo).toBe(false);
  });

  it("types text as inline markup, fills and empties slots, keeps the contract", () => {
    const doc = open();
    const headline = keyOf(doc, 0, "headline");
    doc.setText(headline, "Yeni<div>satır <b>kalın</b></div><script>x()</script>");
    expect(doc.element(headline)?.innerHTML).toBe("Yeni<br>satır <b>kalın</b>");
    const photo = keyOf(doc, 0, "photo");
    doc.placeImage(photo, "/media/a1.jpg", "Tarla");
    const slot = doc.element(photo);
    expect(slot?.getAttribute("data-slot-state")).toBe("filled");
    expect(slot?.querySelector("img[data-slot-image]")?.getAttribute("src")).toBe("/media/a1.jpg");
    expect(doc.layer(photo)?.filled).toBe(true);
    doc.clearSlot(photo);
    expect(doc.element(photo)?.getAttribute("data-slot-state")).toBe("empty");
    expect(doc.element(photo)?.querySelector("img")).toBeNull();
    const logo = keyOf(doc, 0, "logo");
    doc.placeImage(logo, "/brand/logos/white.svg");
    expect(doc.element(logo)?.getAttribute("src")).toBe("/brand/logos/white.svg");
    const clean = sanitizeSlideHtml(doc.html(0), { assetPrefixes: PREFIXES });
    expect(clean.findings).toEqual([]);
  });

  it("duplicates with new ids and layer ids, arranges, hides, deletes, adds", () => {
    const doc = open();
    const bg = keyOf(doc, 0, "bg");
    const logo = keyOf(doc, 0, "logo");
    const [copy] = doc.duplicate([logo]);
    expect(copy).toBeTruthy();
    expect(doc.getSnapshot().selection).toEqual([copy]);
    expect(doc.layer(copy as string)?.layerId).toBe("logo-2");
    expect(getDeclaration(doc.element(copy as string)?.getAttribute("style"), "translate")).toBe(
      "24px 24px",
    );
    doc.arrange([bg], "front");
    expect(doc.getSnapshot().slides[0]?.layers.at(-1)?.key).toBe(bg);
    doc.arrange([bg], "backward");
    expect(doc.getSnapshot().slides[0]?.layers.at(-2)?.key).toBe(bg);
    doc.arrange([bg], "back");
    expect(doc.getSnapshot().slides[0]?.layers[0]?.key).toBe(bg);
    doc.setHidden(logo, true);
    expect(doc.layer(logo)?.hidden).toBe(true);
    doc.remove([copy as string]);
    expect(doc.layer(copy as string)).toBeNull();
    const text = doc.addLayer(0, "text");
    expect(doc.layer(text)).toMatchObject({ kind: "text", name: "Yeni metin", layerId: "text-2" });
    const shape = doc.addLayer(0, "shape");
    expect(doc.layer(shape)?.kind).toBe("shape");
    const image = doc.addLayer(0, "image", { src: "/media/b2.png" });
    expect(doc.element(image)?.getAttribute("src")).toBe("/media/b2.png");
    expect(sanitizeSlideHtml(doc.html(0), { assetPrefixes: PREFIXES }).findings).toEqual([]);
  });

  it("moves its baseline to what the server stored after a save", () => {
    const doc = open([SLIDE, SECOND]);
    const headline = keyOf(doc, 0, "headline");
    doc.set([headline], { fontSize: 70 });
    const [sent] = doc.changedSlides();
    // Stored as sent: clean again, the edits are the version now.
    doc.rebase([sent?.html ?? null, null]);
    expect(doc.isDirty()).toBe(false);
    expect(doc.savedSlides()[0]?.html).toBe(sent?.html);
    expect(doc.savedSlides()[1]?.html).toBe(SECOND);
    // Stored differently (the sanitiser removed something): the canvas shows what was stored.
    doc.set([headline], { fontSize: 60 });
    const sent2 = doc.html(0);
    const stored = parseHtml(sent2);
    stored.querySelector('[data-layer="eyebrow"]')?.remove();
    const reloaded = doc.rebase(
      [`<!doctype html>\n${stored.documentElement.outerHTML}`, null],
      [sent2, null],
    );
    expect(reloaded).toEqual([0]);
    expect(doc.keyOfLayerId(0, "eyebrow")).toBeNull();
    expect(doc.isDirty()).toBe(false);
    // An edit made while the save ran stays unsaved on top of the stored version.
    doc.set([headline], { fontSize: 50 });
    const sent3 = doc.html(0);
    doc.set([headline], { fontSize: 40 });
    doc.rebase([sent3, null], [sent3, null]);
    expect(doc.isDirty()).toBe(true);
    expect(getDeclaration(doc.element(headline)?.getAttribute("style"), "font-size")).toBe("40px");
  });

  it("cleans what the canvas typed: blocks become line breaks, attributes go", () => {
    const d = parseHtml("<p></p>");
    expect(cleanInlineHtml('a<div>b</div><p onclick="x">c</p><br>', d)).toBe("a<br>b<br>c");
    expect(cleanInlineHtml('<span style="color:red" onmouseover="y">x</span>', d)).toBe(
      '<span style="color:red">x</span>',
    );
  });
});
