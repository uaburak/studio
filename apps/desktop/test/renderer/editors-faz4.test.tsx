// Faz 4 (docs/DENETIM-2026-11-25.md, E1–E15): the SVG and code editors and the shared shell — real
// behaviour of the models, the sessions (drafts, saves, incoming versions) and the pure decisions
// the canvases and the workspace make.
import { CODE_RECORD_META, type ContentVersion, type Job } from "@studio/contract";
import { render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import {
  documentSlots,
  logoPlacement,
  slotOf,
} from "../../src/renderer/features/post-editor/adapter/document-assets.tsx";
import {
  decodeCodeDraft,
  draftEngineOf,
  encodeCodeDraft,
  encodeSvgDraft,
} from "../../src/renderer/features/post-editor/adapter/drafts.ts";
import { handleDocumentKey } from "../../src/renderer/features/post-editor/adapter/keys.ts";
import { clickSelection } from "../../src/renderer/features/post-editor/adapter/selection-overlay.tsx";
import { DocumentToolbar } from "../../src/renderer/features/post-editor/adapter/toolbar.tsx";
import {
  CodeDocument,
  cleanParams,
  normalizeCodeColor,
} from "../../src/renderer/features/post-editor/code/model.ts";
import { CodePostSession } from "../../src/renderer/features/post-editor/code/session.ts";
import { encodeHtmlDraft } from "../../src/renderer/features/post-editor/html/draft.ts";
import { HtmlDocument } from "../../src/renderer/features/post-editor/html/model.ts";
import { HtmlPostSession } from "../../src/renderer/features/post-editor/html/session.ts";
import {
  leadingOffset,
  SvgDocument,
  shiftTransform,
  svgTextOf,
} from "../../src/renderer/features/post-editor/svg/model.ts";
import { SvgPostSession } from "../../src/renderer/features/post-editor/svg/session.ts";
import { chooseEngine } from "../../src/renderer/features/post-editor/workspace.tsx";
import { useWorkspaceStore } from "../../src/renderer/features/post-editor/workspace-store.ts";
import type { Draft, DraftsBridge } from "../../src/shared/drafts.ts";

// --- fixtures --------------------------------------------------------------------------------------

const svgSlide = (body: string, style = "") => `<!doctype html>
<html lang="tr" data-studio-engine="svg">
<head><meta charset="utf-8"><link rel="stylesheet" href="/brand/brand.css">${style}</head>
<body>
  <svg width="1080" height="1350" viewBox="0 0 1080 1350">${body}</svg>
</body>
</html>`;

const LONG = "Toprağınızı kışa hazırlamanın en kolay yolu: hasattan hemen sonra bakım";
const TEXT_SVG = svgSlide(`
    <rect data-layer="bg" x="0" y="0" width="1080" height="1350" fill="#F4EFE4"/>
    <text data-layer="headline" x="72" y="200" font-size="64" class="h" fill="#111">
      <tspan x="72" dy="0">${LONG}</tspan>
      <tspan x="72" dy="1.2em">ikinci <tspan font-weight="800">kalın</tspan> satır</tspan>
    </text>
    <text data-layer="plain" x="72" y="900" font-size="40">Tek satır</text>
    <rect data-slot="ai-image" data-slot-ratio="4:5" data-slot-label="AI görsel" x="96" y="1000" width="400" height="300" rx="24" fill="#ddd"/>
    <g data-layer="mark" transform="rotate(10)"><circle cx="50" cy="50" r="10"/></g>
    <rect data-layer="m" x="10" y="20" width="5" height="5" transform="matrix(1 0 0 1 30 40)"/>`);

function svgDoc(html = TEXT_SVG) {
  return new SvgDocument([{ width: 1080, height: 1350, html }]);
}

function keyOf(doc: SvgDocument, layerId: string): string {
  const walk = (
    nodes: ReturnType<SvgDocument["getSnapshot"]>["slides"][number]["layers"],
  ): string | null => {
    for (const n of nodes) {
      if (n.layerId === layerId || n.name === layerId) return n.key;
      const k = walk(n.children);
      if (k) return k;
    }
    return null;
  };
  const k = walk(doc.getSnapshot().slides[0]?.layers ?? []);
  if (!k) throw new Error(`no ${layerId}`);
  return k;
}

const esc = (v: unknown) => JSON.stringify(v).replace(/&/g, "&amp;").replace(/"/g, "&quot;");
function codeSlide(record: unknown, inputs: unknown = { version: 1, slots: {}, params: {} }) {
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

const HEADLINE = {
  id: "headline",
  text: "BAHAR BAKIMI ŞİMDİ",
  source: "Bahar bakımı\nşimdi",
  rect: { x: 92, y: 180, w: 800, h: 120 },
  baseRect: { x: 72, y: 180, w: 800, h: 120 },
  fontSize: 88,
  color: "rgb(21, 21, 21)",
};

function codeVersion(
  version: number,
  record: unknown,
  params: Record<string, unknown> = {},
): ContentVersion {
  return {
    id: `p1-v${version}`,
    version,
    slides: [
      {
        index: 0,
        width: 1080,
        height: 1350,
        html: codeSlide(record, { version: 1, slots: {}, params }),
        renderedAssetId: "a1",
      },
    ],
  } as unknown as ContentVersion;
}

function svgVersion(version: number, html = TEXT_SVG): ContentVersion {
  return {
    id: `p1-v${version}`,
    version,
    slides: [{ index: 0, width: 1080, height: 1350, html, renderedAssetId: "r1" }],
  } as unknown as ContentVersion;
}

class FakeDrafts implements DraftsBridge {
  stored: Draft | null = null;
  saves = 0;
  async save(draft: Draft) {
    this.saves++;
    this.stored = draft;
  }
  saveSync(draft: Draft) {
    this.stored = draft;
    return true;
  }
  async load() {
    return this.stored;
  }
  async remove() {
    this.stored = null;
  }
}

const content = (currentVersion = 1) => ({
  id: "p1",
  brandId: "b1",
  type: "post" as const,
  title: "Post",
  currentVersion: { version: currentVersion },
});

// --- SVG: text (E7), style (E8), slots and transforms (E10) -----------------------------------------

describe("SVG editor: text lines (E7)", () => {
  it("edits the whole text line by line: nothing is cut, untouched lines keep their runs", () => {
    const doc = svgDoc();
    const key = keyOf(doc, "headline");
    // The full text (not the 48-character layer name), its lines.
    expect(doc.textOf(key)).toBe(`${LONG}\nikinci kalın satır`);
    expect(doc.layer(key)?.name.length).toBeLessThanOrEqual(48);

    // Only the first line changes: the second keeps its bold run.
    doc.setText(key, `Yeni başlık\nikinci kalın satır`);
    const html = doc.slideHtml(0);
    expect(html).toContain('<tspan x="72" dy="0">Yeni başlık</tspan>');
    expect(html).toContain('<tspan font-weight="800">kalın</tspan>');

    // A third line: a tspan like the last one, one line further down.
    doc.setText(key, `Yeni başlık\nikinci kalın satır\nüçüncü`);
    expect(doc.slideHtml(0)).toMatch(/<tspan x="72" dy="1\.2em">üçüncü<\/tspan>/);
    expect(doc.textOf(key)).toBe("Yeni başlık\nikinci kalın satır\nüçüncü");

    // Fewer lines: the extra ones go.
    doc.setText(key, "Tek");
    expect(doc.textOf(key)).toBe("Tek");
    doc.undo();
    doc.undo();
    doc.undo();
    expect(doc.textOf(key)).toBe(`${LONG}\nikinci kalın satır`);
    expect(doc.dirty()).toBe(false);
  });

  it("turns a one-line text into stacked lines", () => {
    const doc = svgDoc();
    const key = keyOf(doc, "plain");
    doc.setText(key, "Bir\nİki");
    const el = new DOMParser()
      .parseFromString(doc.slideHtml(0), "text/html")
      .querySelector('[data-layer="plain"]') as Element;
    expect(svgTextOf(el)).toBe("Bir\nİki");
    expect(el.querySelectorAll("tspan")).toHaveLength(2);
  });
});

describe("SVG editor: properties go into the style (E8)", () => {
  it("writes paint and type into style, drops the attribute and the tspans' own", () => {
    const html = svgSlide(
      `<text data-layer="t" x="10" y="20" fill="#111" class="h"><tspan fill="#f00">a</tspan></text>`,
      "<style>.h { fill: #00ff00; font-family: Georgia; }</style>",
    );
    const doc = svgDoc(html);
    const key = keyOf(doc, "t");
    doc.set([key], { fill: "var(--color-accent)", fontFamily: "Archivo", fontSize: 72 });
    const el = new DOMParser()
      .parseFromString(doc.slideHtml(0), "text/html")
      .querySelector('[data-layer="t"]') as Element;
    expect(el.getAttribute("fill")).toBeNull();
    expect(el.getAttribute("style")).toContain("fill: var(--color-accent)");
    expect(el.getAttribute("style")).toContain('font-family: "Archivo", sans-serif');
    expect(el.getAttribute("style")).toContain("font-size: 72px");
    expect(el.querySelector("tspan")?.getAttribute("fill")).toBeNull();
    // And it reads back what it wrote (the style wins over the attribute).
    expect(doc.read(key).values).toMatchObject({ fill: "var(--color-accent)", fontSize: 72 });
    expect(doc.read(key).tokens.fill).toBe("accent");
  });
});

describe("SVG editor: slots and transforms (E10)", () => {
  it("fills a slot with an <image> of its box and empties it back", () => {
    const doc = svgDoc();
    const slot = keyOf(doc, "ai-image") ?? "";
    expect(doc.layer(slot)?.kind).toBe("slot");
    expect(doc.layer(slot)?.filled).toBe(false);
    doc.placeImage(slot, "/media/as1.jpg", "Tarla");
    const html = doc.slideHtml(0);
    expect(html).toMatch(/<image [^>]*href="\/media\/as1\.jpg"/);
    expect(html).toContain('preserveAspectRatio="xMidYMid slice"');
    expect(html).toContain('data-slot-state="filled"');
    expect(html).toMatch(/<clipPath id="slot-clip-ai-image"><rect [^>]*rx="24"/);
    expect(html).not.toMatch(/<rect [^>]*data-slot="ai-image"[^>]*href=/);
    // Still the slot (same key), now filled; the box and its id stay.
    expect(doc.layer(slot)).toMatchObject({ kind: "slot", filled: true });
    expect(doc.read(slot).values).toMatchObject({ x: 96, y: 1000, width: 400, height: 300 });

    doc.clearSlot(slot);
    const emptied = doc.slideHtml(0);
    expect(emptied).toMatch(/<rect [^>]*data-slot="ai-image"/);
    expect(emptied).toContain('data-slot-state="empty"');
    expect(emptied).not.toContain("slot-clip-ai-image");
    expect(doc.layer(slot)?.filled).toBe(false);
  });

  it("moves keep the transform list's order and read a matrix's offset", () => {
    expect(shiftTransform("rotate(10)", 5, 0)).toBe("translate(5 0) rotate(10)");
    expect(shiftTransform("translate(2 3) rotate(10)", 5, 1)).toBe("translate(7 4) rotate(10)");
    expect(shiftTransform("matrix(1 0 0 1 30 40) scale(2)", 1, 2)).toBe(
      "matrix(1 0 0 1 31 42) scale(2)",
    );
    expect(leadingOffset("matrix(1 0 0 1 30 40)")).toEqual({ x: 30, y: 40 });

    const doc = svgDoc();
    const m = keyOf(doc, "m");
    expect(doc.read(m).values).toMatchObject({ x: 40, y: 60 });
    doc.set([m], { x: 100 });
    expect(doc.read(m).values.x).toBe(100);
    expect(doc.slideHtml(0)).toContain('transform="matrix(1 0 0 1 90 40)"');
    const mark = keyOf(doc, "mark");
    doc.moveBy([mark], 4, 6);
    expect(doc.slideHtml(0)).toContain('transform="translate(4 6) rotate(10)"');
  });
});

// --- shared: selection, nudges, toolbar (E9) --------------------------------------------------------

describe("the canvases' selection and keys (E9)", () => {
  it("selects like a design tool: click, ⇧-click toggles, empty click clears", () => {
    expect(clickSelection([], "a", false)).toEqual(["a"]);
    expect(clickSelection(["a", "b"], "b", false)).toEqual(["a", "b"]); // drag the group
    expect(clickSelection(["a"], "c", false)).toEqual(["c"]);
    expect(clickSelection(["a"], "b", true)).toEqual(["a", "b"]);
    expect(clickSelection(["a", "b"], "a", true)).toEqual(["b"]);
    expect(clickSelection(["a"], null, false)).toEqual([]);
    expect(clickSelection(["a"], null, true)).toEqual(["a"]);
  });

  it("arrow nudges merge into one undo step (SVG and code)", () => {
    const keys = (key: string) => ({
      key,
      code: "",
      metaKey: false,
      ctrlKey: false,
      altKey: false,
      shiftKey: false,
      preventDefault: vi.fn(),
    });
    const doc = svgDoc();
    const key = keyOf(doc, "plain");
    doc.select([key]);
    for (let i = 0; i < 5; i++) handleDocumentKey(doc, keys("ArrowRight"), { readOnly: false });
    expect(doc.read(key).values.x).toBe(77);
    doc.undo();
    expect(doc.read(key).values.x).toBe(72);

    const code = new CodeDocument(codeVersion(1, { texts: [HEADLINE] }).slides as never);
    code.select(["0:headline"]);
    for (let i = 0; i < 3; i++) handleDocumentKey(code, keys("ArrowDown"), { readOnly: false });
    expect(code.params()["0:headline"]).toEqual({ dy: 3 });
    code.undo();
    expect(code.dirty()).toBe(false);
    // ⌫ doesn't remove a program's layer (hidden from Katmanlar instead).
    handleDocumentKey(code, keys("Backspace"), { readOnly: false });
    expect(code.dirty()).toBe(false);
  });

  it("the code editor's toolbar offers only what a program's layers can do", () => {
    const code = new CodeDocument(codeVersion(1, { texts: [HEADLINE] }).slides as never);
    // Wecra's toolbar: Move always; new layers only where the document takes them (undo,
    // duplicate and delete are the keys', as in Wecra).
    const { unmount } = render(<DocumentToolbar doc={code} slide={0} onAddImage={() => {}} />);
    expect(screen.getByRole("button", { name: /^(Move|Taşı)$/ })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /^(Text|Metin)$/ })).toBeNull();
    expect(screen.queryByRole("button", { name: /^(Image|Görsel)$/ })).toBeNull();
    unmount();
    render(<DocumentToolbar doc={svgDoc()} slide={0} onAddImage={() => {}} />);
    expect(screen.getByRole("button", { name: /^(Text|Metin)$/ })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /^(Image|Görsel)$/ })).toBeInTheDocument();
  });
});

// --- code: the model (E1, E2, E5) -------------------------------------------------------------------

describe("code editor: the parameter map", () => {
  it("places a moved layer from where the program put it, also after a re-run (E2)", () => {
    // The render was made with dx 20: rect already has it, baseRect doesn't.
    const doc = new CodeDocument(
      codeVersion(2, { texts: [HEADLINE] }, { "0:headline": { dx: 20 } }).slides as never,
    );
    expect(doc.read("0:headline").values.x).toBe(92);
    doc.moveBy(["0:headline"], 8, 0);
    expect(doc.params()["0:headline"]).toEqual({ dx: 28 });
    expect(doc.read("0:headline").values.x).toBe(100);
    doc.set(["0:headline"], { x: 72 });
    expect(doc.params()["0:headline"]).toBeUndefined(); // back where the program put it
    // A record from before baseRect: the render's move is taken back out.
    const old = new CodeDocument(
      codeVersion(
        2,
        { texts: [{ ...HEADLINE, baseRect: undefined }] },
        { "0:headline": { dx: 20 } },
      ).slides as never,
    );
    expect(old.read("0:headline").values.x).toBe(92);
    old.set(["0:headline"], { x: 112 });
    expect(old.params()["0:headline"]).toEqual({ dx: 40 });
  });

  it("shows a layer hidden in the render and lets it be shown again (E1)", () => {
    const doc = new CodeDocument(
      codeVersion(
        2,
        {
          texts: [HEADLINE],
          hidden: [
            {
              kind: "text",
              id: "text-2",
              source: "Gizli\nmetin",
              rect: { x: 72, y: 400, w: 300, h: 60 },
              baseRect: { x: 72, y: 400, w: 300, h: 60 },
            },
          ],
        },
        { "0:text-2": { hidden: true } },
      ).slides as never,
    );
    const layer = doc.layer("0:text-2");
    expect(layer).toMatchObject({ kind: "text", hidden: true });
    expect(doc.textOf("0:text-2")).toBe("Gizli\nmetin");
    doc.setHidden("0:text-2", false);
    expect(doc.params()["0:text-2"]).toEqual({ hidden: false });
    expect(doc.layer("0:text-2")?.hidden).toBe(false);
    // Not in the picture yet: the canvas previews it where it goes.
    expect(doc.pending("0:text-2")).toMatchObject({ from: null, to: { x: 72, y: 400 } });
  });

  it("keeps values inside the contract and colours the program can draw (E5)", () => {
    expect(normalizeCodeColor("var(--color-accent)")).toBe("accent");
    expect(normalizeCodeColor("rgb(10, 20, 30)")).toBe("#0A141E");
    expect(normalizeCodeColor("#abc")).toBe("#AABBCC");
    expect(normalizeCodeColor("rgba(10, 20, 30, 0.5)")).toBe("rgba(10, 20, 30, 0.5)");
    expect(normalizeCodeColor("ink")).toBe("ink");
    expect(normalizeCodeColor("rgb(oops)")).toBeNull();
    expect(normalizeCodeColor("")).toBeNull();
    expect(
      cleanParams({
        a: { fontSize: 2, dx: 99_999, text: "x".repeat(5000), opacity: 3, color: "rgb(x)" },
        b: {},
      }),
    ).toEqual({ a: { fontSize: 6, dx: 4000, text: "x".repeat(4000), opacity: 1 } });

    const doc = new CodeDocument(codeVersion(1, { texts: [HEADLINE] }).slides as never);
    // The record's own "rgb()" colour reads as hex; setting it back writes hex, never "rgb()".
    expect(doc.read("0:headline").values.fill).toBe("#151515");
    doc.set(["0:headline"], { fill: "rgb(1, 2, 3)", fontSize: 900 });
    expect(doc.params()["0:headline"]).toEqual({ color: "#010203", fontSize: 600 });
    doc.set(["0:headline"], { fill: "not a colour" });
    expect(doc.params()["0:headline"]?.color).toBe("#010203");
    // The text keeps its line breaks; set back to the source, the override goes.
    expect(doc.textOf("0:headline")).toBe("Bahar bakımı\nşimdi");
    doc.setText("0:headline", "Kış\nbakımı");
    expect(doc.params()["0:headline"]?.text).toBe("Kış\nbakımı");
    doc.setText("0:headline", "Bahar bakımı\nşimdi");
    expect(doc.params()["0:headline"]?.text).toBeUndefined();
  });
});

// --- drafts (E11) ----------------------------------------------------------------------------------

describe("drafts of the SVG and code editors (E11)", () => {
  it("knows whose a draft is", () => {
    expect(draftEngineOf(encodeSvgDraft(["<p>"]))).toBe("svg");
    expect(draftEngineOf(encodeCodeDraft({}))).toBe("code");
    expect(draftEngineOf(encodeHtmlDraft([]))).toBe("html");
    expect(draftEngineOf(new Uint8Array([0x50, 0x4b, 3, 4]))).toBe("wecra");
    expect(decodeCodeDraft(encodeCodeDraft({ "0:a": { dx: 1 } }))).toEqual({ "0:a": { dx: 1 } });
  });

  function svgSession(drafts: FakeDrafts, editHtml = vi.fn()) {
    return new SvgPostSession({
      api: { contents: { versions: { editHtml } }, jobs: { get: vi.fn() } } as never,
      content: () => content(),
      refresh: async () => {},
      drafts,
      draftMs: 0,
    });
  }

  it("writes the SVG edits to the draft and puts them back when the post opens again", async () => {
    const drafts = new FakeDrafts();
    const first = svgSession(drafts);
    await first.open(svgVersion(1));
    const doc = first.getState().document as SvgDocument;
    doc.setText(keyOf(doc, "plain"), "Taslak metni");
    expect(first.getState().dirty).toBe(true);
    first.saveDraftSync(); // ⌘Q / the window closing
    expect(draftEngineOf(drafts.stored?.bundle)).toBe("svg");
    expect(drafts.stored?.baseVersion).toBe(1);

    const again = svgSession(drafts);
    await again.open(svgVersion(1));
    expect(again.getState().draft).toMatchObject({ kind: "restored", baseVersion: 1 });
    expect(again.getState().dirty).toBe(true);
    const restored = again.getState().document as SvgDocument;
    expect(restored.textOf(keyOf(restored, "plain"))).toBe("Taslak metni");
    // "Vazgeç": the version as it is, the draft gone.
    await again.discardDraft();
    expect(again.getState().dirty).toBe(false);
    expect(drafts.stored).toBeNull();
  });

  it("offers another engine's draft and never overwrites it", async () => {
    const drafts = new FakeDrafts();
    drafts.stored = {
      contentId: "p1",
      baseVersion: 1,
      baseVersionId: "p1-v1",
      savedAt: 1,
      baseHash: null,
      docHash: null,
      bundle: encodeHtmlDraft([{ html: "<p>x</p>", width: 1, height: 1 }]),
    };
    const s = svgSession(drafts);
    await s.open(svgVersion(1));
    expect(s.getState().draft).toMatchObject({ kind: "offer", reason: "engine", engine: "html" });
    expect(s.getState().readOnly).toBe(true);
    await s.writeDraft(true);
    expect(draftEngineOf(drafts.stored?.bundle)).toBe("html");
  });

  it("opening an older version keeps the edits as the draft; a newer one asks first", async () => {
    const drafts = new FakeDrafts();
    const s = svgSession(drafts);
    await s.open(svgVersion(2));
    const doc = s.getState().document as SvgDocument;
    doc.setText(keyOf(doc, "plain"), "v2 üstünde");
    await s.open(svgVersion(1)); // looking at an older version
    expect(drafts.stored?.baseVersion).toBe(2);
    expect(s.getState().version).toBe(1);
    await s.open(svgVersion(2)); // back: the draft comes back
    const back = s.getState().document as SvgDocument;
    expect(back.textOf(keyOf(back, "plain"))).toBe("v2 üstünde");
    await s.open(svgVersion(3)); // a newer one while editing
    expect(s.getState().incoming).toEqual({ version: 3 });
    expect(s.getState().version).toBe(2);
    await s.resolveIncoming("theirs");
    expect(s.getState().version).toBe(3);
    expect(s.getState().draft).toMatchObject({ kind: "offer", reason: "older", baseVersion: 2 });
  });

  it("parks the edits in the draft when the shell moves to another engine (E13)", async () => {
    const drafts = new FakeDrafts();
    const editHtml = vi.fn();
    const s = svgSession(drafts, editHtml);
    await s.open(svgVersion(1));
    const doc = s.getState().document as SvgDocument;
    doc.setText(keyOf(doc, "plain"), "Park");
    await s.park();
    expect(editHtml).not.toHaveBeenCalled(); // no version just by looking elsewhere
    expect(draftEngineOf(drafts.stored?.bundle)).toBe("svg");
  });
});

// --- code saves (E3, E6) ----------------------------------------------------------------------------

describe("code editor saves", () => {
  function codeSession(o: { jobs: Job[]; refresh?: () => Promise<void>; drafts?: FakeDrafts }) {
    const create = vi.fn(async (_input: unknown) => o.jobs[0] as Job);
    let reads = 0;
    const get = vi.fn(async () => o.jobs[Math.min(++reads, o.jobs.length - 1)] as Job);
    const session = new CodePostSession({
      api: { jobs: { create, get } } as never,
      content: () => content(1),
      refresh: o.refresh ?? (async () => {}),
      drafts: o.drafts ?? new FakeDrafts(),
      draftMs: 0,
      pollMs: 1,
    });
    return { session, create, get };
  }
  const job = (status: Job["status"], extra: Partial<Job> = {}) =>
    ({ id: "j1", status, type: "content.render", ...extra }) as Job;

  it("keeps the edits when the program fails, says why and keeps them in the draft (E3)", async () => {
    const drafts = new FakeDrafts();
    const { session, create } = codeSession({
      jobs: [
        job("queued"),
        job("running", { progressMessage: "Kod motoru için Python ortamı hazırlanıyor" }),
        job("failed", {
          error: "Kod motorunun programı düzenleyicideki değişikliklerle yeniden çalıştırılamadı",
        }),
      ],
      drafts,
    });
    await session.open(codeVersion(1, { texts: [HEADLINE] }));
    const doc = session.getState().document as CodeDocument;
    doc.moveBy(["0:headline"], 10, 0);
    expect(await session.save()).toBe(false);
    expect(create).toHaveBeenCalledTimes(1);
    expect(session.getState()).toMatchObject({ dirty: true, saving: false });
    expect(session.getState().saveError).toMatch(/yeniden çalıştırılamadı/);
    expect(doc.dirty()).toBe(true);
    expect(decodeCodeDraft(drafts.stored?.bundle as Uint8Array)).toEqual({
      "0:headline": { dx: 10 },
    });
  });

  it("sends the whole map and the version it was made against; clean once the version exists (E6)", async () => {
    const refresh = vi.fn(async () => {});
    const { session, create } = codeSession({
      jobs: [job("queued"), job("succeeded")],
      refresh,
    });
    await session.open(codeVersion(1, { texts: [HEADLINE] }, { "0:headline": { dx: 20 } }));
    const doc = session.getState().document as CodeDocument;
    doc.setText("0:headline", "Yeni");
    expect(await session.save()).toBe(true);
    expect(create.mock.calls[0]?.[0]).toMatchObject({
      type: "content.render",
      payload: {
        version: 1,
        expectedCurrentVersion: 1,
        codeParams: { "0:headline": { dx: 20, text: "Yeni" } },
      },
    });
    expect(session.getState().dirty).toBe(false);
    expect(refresh).toHaveBeenCalled();
  });

  it("“Benimkini kaydet” saves on top of the newer version it was told about (E6)", async () => {
    const { session, create } = codeSession({ jobs: [job("succeeded")] });
    await session.open(codeVersion(1, { texts: [HEADLINE] }));
    (session.getState().document as CodeDocument).moveBy(["0:headline"], 0, 5);
    await session.open(codeVersion(3, { texts: [HEADLINE] }));
    expect(session.getState().incoming).toEqual({ version: 3 });
    expect(await session.resolveIncoming("mine")).toBe(true);
    expect(create.mock.calls[0]?.[0]).toMatchObject({
      payload: { version: 1, expectedCurrentVersion: 3 },
    });
  });
});

// --- the shell (E12, E13) ---------------------------------------------------------------------------

describe("the shell across engines", () => {
  it("remembers a conversion to Wecra on this Mac (E12)", () => {
    localStorage.clear();
    useWorkspaceStore.setState({ converted: {} });
    useWorkspaceStore.getState().markConverted("p1-v4");
    expect(JSON.parse(localStorage.getItem("studio.post-workspace.converted") ?? "{}")).toEqual({
      "p1-v4": "1",
    });
    useWorkspaceStore.setState({ converted: {} });
    useWorkspaceStore.getState().reload();
    expect(useWorkspaceStore.getState().converted["p1-v4"]).toBe(true);
  });

  it("keeps the edits' engine for a newer version of another engine until the user picks (E13)", () => {
    const v = (version: number) => ({ id: `v${version}`, version });
    // No edits: the shown version's engine.
    expect(
      chooseEngine({
        last: "html",
        target: "svg",
        dirty: false,
        sessionVersion: 2,
        version: v(3),
        released: null,
      }),
    ).toBe("svg");
    // Edits and a newer version from another engine (a chat revision): ask in the edits' engine.
    expect(
      chooseEngine({
        last: "html",
        target: "svg",
        dirty: true,
        sessionVersion: 2,
        version: v(3),
        released: null,
      }),
    ).toBe("html");
    // "Yeni sürümü aç": released.
    expect(
      chooseEngine({
        last: "html",
        target: "svg",
        dirty: true,
        sessionVersion: 2,
        version: v(3),
        released: "v3",
      }),
    ).toBe("svg");
    // An older version is just looked at (the edits stay as the draft).
    expect(
      chooseEngine({
        last: "html",
        target: "svg",
        dirty: true,
        sessionVersion: 2,
        version: v(1),
        released: null,
      }),
    ).toBe("svg");
  });
});

// --- HTML: the conversion's version (E12), the pictures (E14) ------------------------------------

const HTML_SLIDE = `<!doctype html>
<html lang="tr">
<head><meta charset="utf-8"><link rel="stylesheet" href="/brand/brand.css"></head>
<body data-artboard="1080x1350" style="width:1080px;height:1350px;position:relative">
  <h1 data-layer="headline" data-type="text" style="position:absolute;left:72px;top:120px;width:936px">Hasat zamanı</h1>
  <figure data-layer="photo" data-type="slot" data-slot-state="empty" data-slot-label="Ürün fotoğrafı" style="position:absolute;left:72px;top:400px;width:560px;height:700px"></figure>
</body>
</html>`;

describe("the HTML editor's pictures and conversion", () => {
  it("lists the slots, finds the slot under a layer, fills it and puts the logo at the margin (E14)", () => {
    const doc = new HtmlDocument([{ html: HTML_SLIDE, width: 1080, height: 1350 }]);
    const photo = doc.keyOfLayerId(0, "photo") as string;
    expect(documentSlots(doc)).toEqual([
      { key: photo, slide: 0, label: expect.any(String), filled: false },
    ]);
    expect(slotOf(doc, photo)).toBe(photo);
    expect(slotOf(doc, doc.keyOfLayerId(0, "headline"))).toBeNull();
    doc.placeImage(photo, "/media/as1.jpg", "Ürün");
    expect(documentSlots(doc)[0]?.filled).toBe(true);
    const kit = { tokens: { space: { margin: 64 }, components: { signOff: { logoHeight: 50 } } } };
    expect(logoPlacement(kit as never, { width: 1080, height: 1350 }, 3)).toEqual({
      x: 64,
      y: 1236,
      width: 150,
      height: 50,
    });
  });

  it("knows the version a save made, so “Wecra'da düzenle” converts that one (E12)", async () => {
    const v1 = {
      id: "p1-v1",
      version: 1,
      slides: [{ index: 0, width: 1080, height: 1350, html: HTML_SLIDE, renderedAssetId: "r1" }],
    } as unknown as ContentVersion;
    const editHtml = vi.fn(async () => ({
      version: { ...v1, id: "p1-v2", version: 2 },
      unchanged: false,
      sanitized: [],
      jobId: null,
    }));
    const session = new HtmlPostSession({
      api: { contents: { versions: { editHtml } }, jobs: { get: vi.fn() } } as never,
      content: () => content(),
      refresh: async () => {},
      draftMs: 0,
    });
    await session.open(v1);
    expect(session.versionId).toBe("p1-v1");
    const doc = session.getState().document as HtmlDocument;
    doc.setHidden(doc.keyOfLayerId(0, "headline") as string, true);
    expect(await session.flush()).toBe(true);
    expect(session.versionId).toBe("p1-v2");
  });
});
