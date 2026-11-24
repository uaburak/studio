// The HTML engine's document: a version's slide HTML as the post editor edits it, in its own
// engine (no conversion to Wecra layers). Each slide is a parsed Document; edits change it in
// place (inline styles as text: style.ts, the design contract's markers, its image slots) and the
// canvas mirrors it into the slide's live frame (mirror.ts).
//
// - Layers: the design contract's `data-layer` elements (their `data-type`: text, image, shape,
//   logo, slot, group — nested in groups). A design without any `data-layer` gets the meaningful
//   elements instead: pictures, inline SVG, text blocks, boxes, containers as groups.
// - Every layer gets a stable `data-studio-id` (when it has none, or a copied one) when the
//   document opens: an attribute added, nothing else touched, and the open document counts as
//   unchanged (its baseline is the document with them).
// - Position is the individual `translate` property, size `width` / `height` in px (the
//   contract: "the editor owns translate, rotate and scale"), so siblings never reflow.
// - Undo / redo: each edit stores the HTML of the slides it changed before and after.
// - What a save sends: the slides whose HTML differs from the baseline; the others stay
//   byte-identical (their renders too).
import type {
  Arrange,
  DocumentSnapshot,
  EditableDocument,
  LayerKind,
  LayerNode,
  NewLayerKind,
  PropertyKey,
  PropertyRead,
  PropertyTokens,
  PropertyValues,
  ShadowValue,
  SlideNode,
} from "../adapter/types.ts";
import {
  colorToken,
  degrees,
  firstFamily,
  fontToken,
  formatColor,
  formatShadows,
  formatTranslate,
  getDeclaration,
  parseColor,
  parseFunctions,
  parseShadows,
  parseTranslate,
  percent,
  px,
  round,
  type Shadow,
  setDeclaration,
  setFunction,
  toHex,
} from "./style.ts";

export const STUDIO_ID = "data-studio-id";

/** Inline markup a text layer may hold (the contract's text-block children). */
const INLINE = new Set([
  "span",
  "br",
  "strong",
  "em",
  "b",
  "i",
  "u",
  "s",
  "small",
  "sup",
  "sub",
  "mark",
  "wbr",
]);
const SKIP = new Set(["script", "style", "template", "meta", "link", "title", "noscript", "head"]);
const TYPES = new Set<LayerKind>(["text", "image", "slot", "logo", "shape", "group"]);

export interface SlideSource {
  html: string;
  width: number;
  height: number;
}

export interface Box {
  x: number;
  y: number;
  width: number;
  height: number;
}

/** What the canvas measures in a slide's live frame (artboard px, computed styles). */
export interface LiveReader {
  box(slide: number, key: string): Box | null;
  style(slide: number, key: string): ((name: string) => string) | null;
}

interface Slide {
  doc: Document;
  width: number;
  height: number;
  /** As stored in the version. */
  original: string;
  /** As opened (or last saved): what "unchanged" is measured against. */
  baseline: string;
  current: string;
}

interface Step {
  label: string;
  before: Map<number, string>;
  after: Map<number, string>;
  selection: readonly string[];
  coalesce: string | null;
  at: number;
}

export function parseHtml(html: string): Document {
  return new DOMParser().parseFromString(html, "text/html");
}

/** The slide document as stored (doctype + `<html>`). */
export function serializeHtml(doc: Document): string {
  return `<!doctype html>\n${doc.documentElement.outerHTML}`;
}

export function artboardOf(doc: Document): Element {
  return doc.querySelector("[data-artboard]") ?? doc.body;
}

const tagOf = (el: Element) => el.tagName.toLowerCase();
const textOf = (el: Element) => (el.textContent ?? "").replace(/\s+/g, " ").trim();
const ownText = (el: Element) =>
  Array.from(el.childNodes).some((n) => n.nodeType === 3 && (n.textContent ?? "").trim() !== "");

function isLogoSrc(src: string | null): boolean {
  return !!src && /\/brand\/logos\//.test(src);
}

/** A contract layer's kind (its `data-type`, else what it is). */
function contractKind(el: Element): LayerKind {
  const t = el.getAttribute("data-type") as LayerKind | null;
  if (t && TYPES.has(t)) return t;
  if (el.hasAttribute("data-slot-state") || el.hasAttribute("data-slot-ratio")) return "slot";
  if (tagOf(el) === "img") return isLogoSrc(el.getAttribute("src")) ? "logo" : "image";
  if (tagOf(el) === "svg") return "shape";
  if (el.querySelector("[data-layer]")) return "group";
  return textOf(el) ? "text" : "shape";
}

/** A meaningful element of a design without layer markers (null: part of something else). */
function inferredKind(el: Element): LayerKind | "wrapper" | null {
  const tag = tagOf(el);
  if (SKIP.has(tag) || INLINE.has(tag)) return null;
  if (tag === "img") return isLogoSrc(el.getAttribute("src")) ? "logo" : "image";
  if (tag === "svg") return "shape";
  const children = Array.from(el.children).filter((c) => !SKIP.has(tagOf(c)));
  if (children.every((c) => INLINE.has(tagOf(c)))) {
    if (ownText(el) || textOf(el)) return "text";
    return "shape";
  }
  return "wrapper";
}

interface Found {
  el: Element;
  kind: LayerKind;
  children: Found[];
}

/** The slide's layers as a tree (document order: bottom first). */
function findLayers(doc: Document): Found[] {
  const root = artboardOf(doc);
  const contract = !!root.querySelector("[data-layer]");
  const walk = (el: Element, into: Found[]) => {
    const tag = tagOf(el);
    if (SKIP.has(tag)) return;
    if (contract) {
      if (el.hasAttribute("data-layer")) {
        const node: Found = { el, kind: contractKind(el), children: [] };
        into.push(node);
        if (node.kind === "group") for (const c of Array.from(el.children)) walk(c, node.children);
        return;
      }
      for (const c of Array.from(el.children)) walk(c, into);
      return;
    }
    const kind = inferredKind(el);
    if (kind === null) return;
    if (kind !== "wrapper") {
      into.push({ el, kind, children: [] });
      return;
    }
    const node: Found = { el, kind: "group", children: [] };
    for (const c of Array.from(el.children)) walk(c, node.children);
    if (node.children.length === 0) return;
    // A wrapper around one thing is that thing.
    if (node.children.length === 1 && !hasOwnBox(el)) into.push(node.children[0] as Found);
    else into.push(node);
  };
  const out: Found[] = [];
  for (const c of Array.from(root.children)) walk(c, out);
  return out;
}

/** An element that draws something itself (inline background, border, shadow). */
function hasOwnBox(el: Element): boolean {
  const style = el.getAttribute("style") ?? "";
  return /(background|border|box-shadow)\s*:/i.test(style);
}

function flatten(list: Found[], out: Found[] = []): Found[] {
  for (const f of list) {
    out.push(f);
    flatten(f.children, out);
  }
  return out;
}

const KIND_NAME: Record<LayerKind, string> = {
  text: "Metin",
  image: "Görsel",
  slot: "Görsel yuvası",
  logo: "Logo",
  shape: "Şekil",
  group: "Grup",
};

function nameOf(f: Found): string {
  if (f.kind === "text")
    return textOf(f.el).slice(0, 48) || f.el.getAttribute("data-layer") || "Metin";
  return f.el.getAttribute("data-layer") ?? KIND_NAME[f.kind];
}

/** Text typed on the canvas as a text layer's content: inline markup only, blocks as `<br>`. */
export function cleanInlineHtml(html: string, doc: Document): string {
  const box = doc.createElement("div");
  box.innerHTML = html;
  const clean = (parent: Element) => {
    for (const node of Array.from(parent.childNodes)) {
      if (node.nodeType === 3) continue;
      if (node.nodeType !== 1) {
        node.remove();
        continue;
      }
      const el = node as Element;
      const tag = tagOf(el);
      if (SKIP.has(tag)) {
        el.remove();
        continue;
      }
      for (const a of Array.from(el.attributes))
        if (!["style", "class"].includes(a.name) && !a.name.startsWith("data-"))
          el.removeAttribute(a.name);
      clean(el);
      if (INLINE.has(tag)) continue;
      // A block (Enter in some editors) is a line of its own.
      const frag = doc.createDocumentFragment();
      if (el.previousSibling) frag.append(doc.createElement("br"));
      frag.append(...Array.from(el.childNodes));
      el.replaceWith(frag);
    }
  };
  clean(box);
  // A trailing <br> the editor left draws nothing.
  while (box.lastChild && box.lastChild.nodeType === 1 && tagOf(box.lastChild as Element) === "br")
    box.lastChild.remove();
  return box.innerHTML;
}

export interface HtmlDocumentOptions {
  /** Brand colour used for a new shape (a `var(--color-…)` or a hex). */
  newShapeFill?: string;
}

const COALESCE_MS = 900;

export class HtmlDocument implements EditableDocument {
  private slides: Slide[];
  private undoStack: Step[] = [];
  private redoStack: Step[] = [];
  private listeners = new Set<() => void>();
  private changeListeners = new Set<(slides: number[]) => void>();
  private snapshot: DocumentSnapshot;
  private reader: LiveReader | null = null;
  private beforeEdit: (() => void) | null = null;
  private nodes = new Map<string, LayerNode>();
  private elementSlide = new Map<string, number>();
  private counter = 0;
  private applying = false;

  constructor(
    sources: readonly SlideSource[],
    private readonly options: HtmlDocumentOptions = {},
  ) {
    this.slides = sources.map((s) => {
      const doc = parseHtml(s.html);
      return { doc, width: s.width, height: s.height, original: s.html, baseline: "", current: "" };
    });
    this.assignIds();
    for (const s of this.slides) {
      s.current = serializeHtml(s.doc);
      s.baseline = s.current;
    }
    this.snapshot = {
      revision: 0,
      slides: [],
      selection: [],
      canUndo: false,
      canRedo: false,
      undoLabel: null,
      redoLabel: null,
      editing: null,
    };
    this.rebuild();
  }

  // --- subscriptions ----------------------------------------------------------------------------

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  getSnapshot = (): DocumentSnapshot => this.snapshot;

  /** Slides whose document changed (the canvas mirrors them into their frames). */
  onChange(listener: (slides: number[]) => void): () => void {
    this.changeListeners.add(listener);
    return () => this.changeListeners.delete(listener);
  }

  /** The canvas's measurements (null: none — values come from the inline styles). */
  setReader(reader: LiveReader | null): void {
    this.reader = reader;
  }

  /** Runs before every edit (the canvas commits the text being typed first). */
  setBeforeEdit(fn: (() => void) | null): void {
    this.beforeEdit = fn;
  }

  /** The canvas measured again (the Design panel re-reads its values). */
  measured(): void {
    this.snapshot = { ...this.snapshot, revision: this.snapshot.revision + 1 };
    this.emit();
  }

  private emit(): void {
    for (const l of this.listeners) l();
  }

  // --- reading ----------------------------------------------------------------------------------

  get slideCount(): number {
    return this.slides.length;
  }

  /** The slide's document (the canvas builds its frame from it). */
  slideDocument(index: number): Document | null {
    return this.slides[index]?.doc ?? null;
  }

  /** The slide's HTML as it is now. */
  html(index: number): string {
    return this.slides[index]?.current ?? "";
  }

  slideSize(index: number): { width: number; height: number } | null {
    const s = this.slides[index];
    return s ? { width: s.width, height: s.height } : null;
  }

  /** The canvas differs from the version (by the slides' HTML). */
  isDirty(): boolean {
    return this.slides.some((s) => s.current !== s.baseline);
  }

  /** The slides a save sends: those changed since the version. */
  changedSlides(): { index: number; html: string }[] {
    return this.slides.flatMap((s, index) =>
      s.current !== s.baseline ? [{ index, html: s.current }] : [],
    );
  }

  /** Every slide as it is now (the draft). */
  currentSlides(): SlideSource[] {
    return this.slides.map((s) => ({ html: s.current, width: s.width, height: s.height }));
  }

  /** The slides as the version has them (unchanged ones kept byte-identical). */
  savedSlides(): SlideSource[] {
    return this.slides.map((s) => ({
      html: s.current === s.baseline ? s.original : s.current,
      width: s.width,
      height: s.height,
    }));
  }

  layer(key: string): LayerNode | null {
    return this.nodes.get(key) ?? null;
  }

  /** The layer's element in the slide's document. */
  element(key: string): Element | null {
    const slide = this.elementSlide.get(key);
    if (slide === undefined) return null;
    return this.slides[slide]?.doc.querySelector(`[${STUDIO_ID}="${cssEscape(key)}"]`) ?? null;
  }

  slideOf(key: string): number | null {
    return this.elementSlide.get(key) ?? null;
  }

  /** The keys from the outermost layer down to `key`. */
  pathTo(key: string): string[] {
    const out: string[] = [];
    let el = this.element(key);
    while (el) {
      const k = el.getAttribute(STUDIO_ID);
      if (k && this.nodes.has(k)) out.unshift(k);
      el = el.parentElement;
    }
    return out;
  }

  /** The key of the layer a slide's `data-layer` id names (the checks' refs). */
  keyOfLayerId(slide: number, layerId: string): string | null {
    const el = this.slides[slide]?.doc.querySelector(`[data-layer="${cssEscape(layerId)}"]`);
    return el?.getAttribute(STUDIO_ID) ?? null;
  }

  // --- the tree -----------------------------------------------------------------------------------

  private assignIds(): void {
    let max = 0;
    for (const s of this.slides)
      for (const el of Array.from(s.doc.querySelectorAll(`[${STUDIO_ID}]`))) {
        const m = /^h(\d+)$/.exec(el.getAttribute(STUDIO_ID) ?? "");
        if (m) max = Math.max(max, Number(m[1]));
      }
    this.counter = max;
    const seen = new Set<string>();
    for (const s of this.slides) {
      for (const f of flatten(findLayers(s.doc))) {
        const id = f.el.getAttribute(STUDIO_ID);
        if (id && !seen.has(id)) {
          seen.add(id);
          continue;
        }
        const next = this.newId();
        f.el.setAttribute(STUDIO_ID, next);
        seen.add(next);
      }
    }
  }

  private newId(): string {
    this.counter += 1;
    return `h${this.counter}`;
  }

  private rebuild(changed?: readonly number[]): void {
    const slides: SlideNode[] = this.slides.map((s, index) => {
      const prev = this.snapshot.slides[index];
      if (changed && !changed.includes(index) && prev) return prev;
      const node = (f: Found): LayerNode => {
        const key = f.el.getAttribute(STUDIO_ID) ?? "";
        return {
          key,
          slide: index,
          name: nameOf(f),
          kind: f.kind,
          layerId: f.el.getAttribute("data-layer"),
          role: f.el.getAttribute("data-role"),
          hidden: f.el.hasAttribute("data-hidden"),
          ...(f.kind === "slot"
            ? { filled: f.el.getAttribute("data-slot-state") === "filled" }
            : {}),
          children: f.children.map(node),
        };
      };
      return {
        index,
        name: `Kare ${index + 1}`,
        width: s.width,
        height: s.height,
        layers: findLayers(s.doc).map(node),
      };
    });
    this.nodes.clear();
    this.elementSlide.clear();
    const index = (list: LayerNode[]) => {
      for (const n of list) {
        if (n.key) {
          this.nodes.set(n.key, n);
          this.elementSlide.set(n.key, n.slide);
        }
        index(n.children);
      }
    };
    for (const s of slides) index(s.layers);
    const top = this.undoStack.at(-1);
    const redo = this.redoStack.at(-1);
    this.snapshot = {
      ...this.snapshot,
      revision: this.snapshot.revision + 1,
      slides,
      selection: this.snapshot.selection.filter((k) => this.nodes.has(k)),
      canUndo: !!top,
      canRedo: !!redo,
      undoLabel: top?.label ?? null,
      redoLabel: redo?.label ?? null,
    };
  }

  // --- selection, text editing -------------------------------------------------------------------

  select(keys: readonly string[]): void {
    const next = keys.filter((k) => this.nodes.has(k));
    const same =
      next.length === this.snapshot.selection.length &&
      next.every((k, i) => this.snapshot.selection[i] === k);
    if (same) return;
    this.snapshot = { ...this.snapshot, selection: next };
    this.emit();
  }

  /** The text layer typed into on the canvas (null: none). */
  setEditing(key: string | null): void {
    if (this.snapshot.editing === key) return;
    this.snapshot = { ...this.snapshot, editing: key };
    this.emit();
  }

  // --- edits ------------------------------------------------------------------------------------

  /**
   * Runs `fn` on the slides it names as one undo step; nothing is stored when their HTML didn't
   * change. `coalesce`: merged into the previous step of the same kind made a moment ago.
   */
  private mutate(
    label: string,
    slides: readonly number[],
    fn: () => void,
    options: { coalesce?: string; select?: readonly string[] } = {},
  ): boolean {
    if (!this.applying) this.beforeEdit?.();
    const touched = [...new Set(slides)].filter((i) => this.slides[i]);
    const before = new Map(touched.map((i) => [i, (this.slides[i] as Slide).current]));
    fn();
    const after = new Map<number, string>();
    for (const i of touched) {
      const s = this.slides[i] as Slide;
      const html = serializeHtml(s.doc);
      if (html !== before.get(i)) after.set(i, html);
      s.current = html;
    }
    if (after.size === 0) return false;
    for (const i of before.keys()) if (!after.has(i)) before.delete(i);
    const now = Date.now();
    const top = this.undoStack.at(-1);
    if (
      options.coalesce &&
      top?.coalesce === options.coalesce &&
      now - top.at < COALESCE_MS &&
      [...after.keys()].every((i) => top.after.has(i))
    ) {
      for (const [i, html] of after) top.after.set(i, html);
      top.at = now;
    } else {
      this.undoStack.push({
        label,
        before,
        after,
        selection: this.snapshot.selection,
        coalesce: options.coalesce ?? null,
        at: now,
      });
      if (this.undoStack.length > 200) this.undoStack.shift();
    }
    this.redoStack = [];
    if (options.select) this.snapshot = { ...this.snapshot, selection: options.select };
    this.rebuild([...after.keys()]);
    this.notifyChanged([...after.keys()]);
    return true;
  }

  private notifyChanged(slides: number[]): void {
    this.emit();
    for (const l of this.changeListeners) l(slides);
  }

  private slidesOf(keys: readonly string[]): number[] {
    return keys.flatMap((k) => {
      const s = this.elementSlide.get(k);
      return s === undefined ? [] : [s];
    });
  }

  private eachElement(keys: readonly string[], fn: (el: Element, node: LayerNode) => void): void {
    for (const key of keys) {
      const el = this.element(key);
      const node = this.nodes.get(key);
      if (el && node) fn(el, node);
    }
  }

  undo(): void {
    this.beforeEdit?.();
    const step = this.undoStack.pop();
    if (!step) return;
    this.redoStack.push(step);
    this.restore(step.before, step.selection);
  }

  redo(): void {
    this.beforeEdit?.();
    const step = this.redoStack.pop();
    if (!step) return;
    this.undoStack.push(step);
    this.restore(step.after, this.snapshot.selection);
  }

  private restore(htmls: Map<number, string>, selection: readonly string[]): void {
    for (const [i, html] of htmls) {
      const s = this.slides[i];
      if (!s) continue;
      s.doc = parseHtml(html);
      s.current = html;
    }
    this.snapshot = { ...this.snapshot, selection };
    this.rebuild([...htmls.keys()]);
    this.notifyChanged([...htmls.keys()]);
  }

  /**
   * The version was saved: `stored[i]` is what the server stored for slide i (null: the slide
   * wasn't sent), `sent[i]` what was sent. A sent slide's baseline moves to what was stored; when
   * the canvas still shows what was sent and the server stored it differently (the sanitiser), the
   * slide is reloaded from what was stored. Edits made while the save ran stay unsaved on top.
   */
  rebase(stored: readonly (string | null)[], sent: readonly (string | null)[] = stored): number[] {
    const reloaded: number[] = [];
    this.slides.forEach((s, i) => {
      const html = stored[i] ?? null;
      if (html === null) return;
      s.original = html;
      const storedDoc = parseHtml(html);
      const storedHtml = serializeHtml(storedDoc);
      if (s.current === (sent[i] ?? null) && storedHtml !== s.current) {
        s.doc = storedDoc;
        s.current = storedHtml;
        reloaded.push(i);
      }
      s.baseline = storedHtml;
    });
    if (reloaded.length) {
      this.rebuild(reloaded);
      this.notifyChanged(reloaded);
    } else this.emit();
    return reloaded;
  }

  /** Whatever the canvas holds that isn't in the document yet (the text being typed) goes in. */
  commitPending(): void {
    this.beforeEdit?.();
  }

  /** A draft's slides put on the canvas (one undo step back to the version). */
  applySlides(slides: readonly string[], label = "Taslak"): void {
    const touched = slides.map((_, i) => i).filter((i) => this.slides[i]);
    this.applying = true;
    try {
      this.mutate(label, touched, () => {
        for (const i of touched) {
          const s = this.slides[i] as Slide;
          s.doc = parseHtml(slides[i] as string);
        }
      });
    } finally {
      this.applying = false;
    }
  }

  // --- properties ---------------------------------------------------------------------------------

  supports(property: PropertyKey, layer: LayerNode): boolean {
    const k = layer.kind;
    switch (property) {
      case "x":
      case "y":
      case "width":
      case "height":
      case "rotation":
      case "opacity":
      case "blendMode":
      case "blur":
        return true;
      case "shadow":
        return true;
      case "radius":
        return k !== "text";
      case "fill":
        return k !== "image" && k !== "logo";
      case "fillCss":
      case "strokeColor":
      case "strokeWidth":
      case "strokeStyle":
      case "backdropBlur":
        return k === "shape" || k === "group" || k === "slot";
      case "brightness":
      case "contrast":
      case "saturate":
      case "grayscale":
        // The contract: logos are never recoloured with filters.
        return k === "image" || k === "shape" || k === "group" || k === "slot";
      case "objectFit":
        return k === "image";
      case "fontFamily":
      case "fontWeight":
      case "fontSize":
      case "lineHeight":
      case "letterSpacing":
      case "textAlign":
      case "textTransform":
      case "italic":
        return k === "text";
      default:
        return false;
    }
  }

  /** A property as drawn: the live frame's computed style, else the element's inline style. */
  private getter(key: string, el: Element): (name: string) => string | null {
    const slide = this.elementSlide.get(key) ?? 0;
    const live = this.reader?.style(slide, key) ?? null;
    const inline = el.getAttribute("style");
    return (name: string) => {
      const own = getDeclaration(inline, name) ?? getDeclaration(inline, SHORTHAND[name] ?? "");
      if (live) {
        const v = live(name);
        if (v !== "" && v != null) return v;
      }
      return own;
    };
  }

  read(key: string): PropertyRead {
    const el = this.element(key);
    const node = this.nodes.get(key);
    const values: PropertyValues = {};
    const tokens: PropertyTokens = {};
    if (!el || !node) return { values, tokens };
    const slide = this.elementSlide.get(key) ?? 0;
    const get = this.getter(key, el);
    const inline = el.getAttribute("style");
    const box = this.reader?.box(slide, key) ?? null;
    const t = parseTranslate(getDeclaration(inline, "translate"));
    values.x = round(box?.x ?? (px(getDeclaration(inline, "left")) ?? 0) + t.x);
    values.y = round(box?.y ?? (px(getDeclaration(inline, "top")) ?? 0) + t.y);
    values.width = round(box?.width ?? px(get("width")) ?? 0);
    values.height = round(box?.height ?? px(get("height")) ?? 0);
    values.rotation = round(degrees(getDeclaration(inline, "rotate") ?? get("rotate")) ?? 0);
    const opacity = Number(get("opacity") ?? 1);
    values.opacity = Number.isFinite(opacity) ? round(opacity * 100, 1) : 100;
    values.blendMode = get("mix-blend-mode") ?? "normal";
    values.radius = round(px(get("border-top-left-radius") ?? get("border-radius")) ?? 0);

    const text = node.kind === "text";
    const fillName = text ? "color" : "background-color";
    const fillInline =
      getDeclaration(inline, text ? "color" : "background-color") ??
      (text ? null : getDeclaration(inline, "background"));
    const fillTok = colorToken(fillInline);
    if (fillTok) tokens.fill = fillTok;
    const fillColor = parseColor(get(fillName) ?? (text ? null : get("background")));
    values.fill =
      fillColor && fillColor.a > 0
        ? fillColor.a < 1
          ? formatColor(fillColor)
          : toHex(fillColor)
        : null;
    if (!text) {
      const image = get("background-image");
      values.fillCss =
        image && image !== "none" ? (getDeclaration(inline, "background") ?? image) : null;
    }
    const strokeWidth = px(get("border-top-width") ?? get("border-width"));
    const strokeStyle = get("border-top-style") ?? get("border-style") ?? "none";
    values.strokeWidth = strokeStyle === "none" ? 0 : round(strokeWidth ?? 0);
    values.strokeStyle = strokeStyle;
    const strokeColor = parseColor(get("border-top-color") ?? get("border-color"));
    values.strokeColor = strokeColor ? toHex(strokeColor) : null;
    const strokeTok = colorToken(getDeclaration(inline, "border-color"));
    if (strokeTok) tokens.strokeColor = strokeTok;

    const shadow = firstShadow(get(text ? "text-shadow" : "box-shadow"));
    values.shadow = shadow;
    const filters = parseFunctions(get("filter"));
    const fnValue = (fn: string) => filters.find((f) => f.fn === fn)?.arg ?? null;
    values.blur = round(px(fnValue("blur")) ?? 0);
    values.brightness = round(percent(fnValue("brightness")) ?? 100);
    values.contrast = round(percent(fnValue("contrast")) ?? 100);
    values.saturate = round(percent(fnValue("saturate")) ?? 100);
    values.grayscale = round(percent(fnValue("grayscale")) ?? 0);
    const backdrop = parseFunctions(get("backdrop-filter"));
    values.backdropBlur = round(px(backdrop.find((f) => f.fn === "blur")?.arg) ?? 0);

    if (text) {
      const familyInline = getDeclaration(inline, "font-family");
      const famTok = fontToken(familyInline);
      if (famTok) tokens.fontFamily = famTok;
      values.fontFamily = famTok
        ? `var(--font-${famTok})`
        : (firstFamily(get("font-family")) ?? "");
      const weight = get("font-weight");
      values.fontWeight =
        weight === "bold" ? 700 : weight === "normal" || !weight ? 400 : Number(weight);
      const size = px(get("font-size")) ?? 16;
      values.fontSize = round(size);
      const lh = get("line-height");
      values.lineHeight =
        !lh || lh === "normal"
          ? null
          : px(lh) !== null && /px\s*$/.test(lh)
            ? round(((px(lh) as number) / size) * 100, 1)
            : /%\s*$/.test(lh)
              ? Number(lh.replace("%", ""))
              : round(Number(lh) * 100, 1);
      const ls = get("letter-spacing");
      values.letterSpacing =
        !ls || ls === "normal"
          ? 0
          : /em\s*$/.test(ls)
            ? round(Number.parseFloat(ls) * 100, 1)
            : round(((px(ls) ?? 0) / size) * 100, 1);
      values.textAlign = normalizeAlign(get("text-align"));
      values.textTransform = get("text-transform") ?? "none";
      values.italic = (get("font-style") ?? "normal") !== "normal";
    }
    if (node.kind === "image") values.objectFit = get("object-fit") ?? "fill";
    return { values, tokens };
  }

  set(keys: readonly string[], values: PropertyValues, label = "Özellik"): void {
    // A width set with a colour wins over the colour's default width.
    const entries = (Object.entries(values) as [PropertyKey, unknown][]).sort(
      (a, b) => Number(a[0] === "strokeWidth") - Number(b[0] === "strokeWidth"),
    );
    if (!entries.length || !keys.length) return;
    // x / y are moves (the live box says from where).
    const moves = keys.map((k) => {
      const box = this.reader?.box(this.elementSlide.get(k) ?? 0, k);
      return {
        key: k,
        dx: values.x !== undefined && box ? values.x - box.x : 0,
        dy: values.y !== undefined && box ? values.y - box.y : 0,
      };
    });
    const before = keys.map((k) => this.read(k));
    this.mutate(label, this.slidesOf(keys), () => {
      keys.forEach((key, i) => {
        const el = this.element(key);
        const node = this.nodes.get(key);
        if (!el || !node) return;
        const move = moves[i];
        if (move && (move.dx || move.dy)) translateBy(el, move.dx, move.dy);
        for (const [prop, value] of entries) {
          if (prop === "x" || prop === "y") continue;
          if (!this.supports(prop, node)) continue;
          applyProperty(el, node, prop, value, before[i] as PropertyRead, this.getter(key, el));
        }
      });
    });
  }

  moveBy(
    keys: readonly string[],
    dx: number,
    dy: number,
    options: { coalesce?: boolean } = {},
  ): void {
    if (!dx && !dy) return;
    const top = topmost(keys, this);
    this.mutate(
      "Taşı",
      this.slidesOf(top),
      () => this.eachElement(top, (el) => translateBy(el, dx, dy)),
      options.coalesce ? { coalesce: `nudge:${top.join(",")}` } : {},
    );
  }

  /**
   * A resize on the canvas: the box moved by `dx` / `dy` (translate) and its CSS size is now
   * `width` / `height` px (undefined: left as it is — a text's height follows its words).
   */
  resize(key: string, change: { dx: number; dy: number; width?: number; height?: number }): void {
    const slide = this.elementSlide.get(key);
    if (slide === undefined) return;
    this.mutate("Boyutlandır", [slide], () => {
      const el = this.element(key);
      if (!el) return;
      translateBy(el, change.dx, change.dy);
      let style = el.getAttribute("style");
      if (change.width !== undefined)
        style = setDeclaration(style, "width", `${round(Math.max(1, change.width))}px`);
      if (change.height !== undefined)
        style = setDeclaration(style, "height", `${round(Math.max(1, change.height))}px`);
      if (style) el.setAttribute("style", style);
    });
  }

  /** A text layer's content typed on the canvas. */
  setText(key: string, html: string): void {
    const slide = this.elementSlide.get(key);
    if (slide === undefined) return;
    const doc = this.slides[slide]?.doc as Document;
    const clean = cleanInlineHtml(html, doc);
    this.applying = true;
    try {
      this.mutate("Metni değiştir", [slide], () => {
        const el = this.element(key);
        if (el && el.innerHTML !== clean) el.innerHTML = clean;
      });
    } finally {
      this.applying = false;
    }
  }

  setHidden(key: string, hidden: boolean): void {
    this.mutate(hidden ? "Katmanı gizle" : "Katmanı göster", this.slidesOf([key]), () =>
      this.eachElement([key], (el) => {
        if (hidden) el.setAttribute("data-hidden", "");
        else el.removeAttribute("data-hidden");
      }),
    );
  }

  remove(keys: readonly string[]): void {
    const top = topmost(keys, this);
    this.mutate("Sil", this.slidesOf(top), () => this.eachElement(top, (el) => el.remove()), {
      select: [],
    });
  }

  duplicate(keys: readonly string[]): string[] {
    const top = topmost(keys, this);
    const copies: string[] = [];
    this.mutate(
      "Çoğalt",
      this.slidesOf(top),
      () =>
        this.eachElement(top, (el) => {
          const copy = el.cloneNode(true) as Element;
          const doc = el.ownerDocument;
          const taken = new Set(
            Array.from(doc.querySelectorAll("[data-layer]"), (e) => e.getAttribute("data-layer")),
          );
          for (const e of [copy, ...Array.from(copy.querySelectorAll("*"))]) {
            if (e.hasAttribute(STUDIO_ID)) e.setAttribute(STUDIO_ID, this.newId());
            const layerId = e.getAttribute("data-layer");
            if (layerId) {
              const id = uniqueLayerId(layerId, taken);
              taken.add(id);
              e.setAttribute("data-layer", id);
            }
          }
          translateBy(copy, 24, 24);
          el.after(copy);
          const key = copy.getAttribute(STUDIO_ID);
          if (key) copies.push(key);
        }),
      {},
    );
    if (copies.length) this.select(copies);
    return copies;
  }

  arrange(keys: readonly string[], to: Arrange): void {
    const top = topmost(keys, this);
    const label = {
      forward: "Öne getir",
      backward: "Geri gönder",
      front: "En öne getir",
      back: "En arkaya gönder",
    }[to];
    this.mutate(label, this.slidesOf(top), () =>
      this.eachElement(top, (el) => {
        const parent = el.parentElement;
        if (!parent) return;
        if (to === "forward") {
          const next = el.nextElementSibling;
          if (next) next.after(el);
        } else if (to === "backward") {
          const prev = el.previousElementSibling;
          if (prev) prev.before(el);
        } else if (to === "front") parent.append(el);
        else parent.prepend(el);
      }),
    );
  }

  placeImage(key: string, src: string, alt = ""): void {
    const node = this.nodes.get(key);
    if (!node) return;
    if (node.kind === "slot") {
      this.mutate("Yuvayı doldur", this.slidesOf([key]), () =>
        this.eachElement([key], (el) => fillSlot(el, src, alt)),
      );
    } else if (node.kind === "image" || node.kind === "logo") {
      this.mutate("Görseli değiştir", this.slidesOf([key]), () =>
        this.eachElement([key], (el) => {
          el.setAttribute("src", src);
          if (alt || !el.hasAttribute("alt")) el.setAttribute("alt", alt);
        }),
      );
    }
  }

  clearSlot(key: string): void {
    if (this.nodes.get(key)?.kind !== "slot") return;
    this.mutate("Yuvayı boşalt", this.slidesOf([key]), () =>
      this.eachElement([key], (el) => {
        el.querySelectorAll("img[data-slot-image]").forEach((img) => {
          img.remove();
        });
        el.setAttribute("data-slot-state", "empty");
      }),
    );
  }

  addLayer(
    slide: number,
    kind: NewLayerKind,
    options: { src?: string; alt?: string } = {},
  ): string {
    const s = this.slides[slide];
    if (!s) return "";
    const doc = s.doc;
    const root = artboardOf(doc);
    const contract = !!root.querySelector("[data-layer]");
    const key = this.newId();
    const w =
      kind === "text" ? Math.round(s.width * 0.6) : Math.round(Math.min(s.width, s.height) * 0.3);
    const h = kind === "text" ? null : w;
    const left = Math.round((s.width - w) / 2);
    const top = Math.round((s.height - (h ?? 80)) / 2);
    const el =
      kind === "text"
        ? doc.createElement("p")
        : kind === "image"
          ? doc.createElement("img")
          : doc.createElement("div");
    const taken = new Set(
      Array.from(doc.querySelectorAll("[data-layer]"), (e) => e.getAttribute("data-layer")),
    );
    if (contract) {
      el.setAttribute("data-layer", uniqueLayerId(kind === "shape" ? "shape" : kind, taken));
      el.setAttribute("data-type", kind);
    }
    el.setAttribute(STUDIO_ID, key);
    let style = `position: absolute; left: ${left}px; top: ${top}px; width: ${w}px`;
    if (kind === "text") {
      style += "; margin: 0; font-size: 48px; line-height: 1.2";
      el.textContent = "Yeni metin";
    } else if (kind === "shape") {
      style += `; height: ${h}px; background: ${this.options.newShapeFill ?? "#D9D9D9"}`;
    } else {
      style += "; height: auto";
      el.setAttribute("src", options.src ?? "");
      el.setAttribute("alt", options.alt ?? "");
    }
    el.setAttribute("style", style);
    this.mutate(
      kind === "text" ? "Metin ekle" : kind === "image" ? "Görsel ekle" : "Şekil ekle",
      [slide],
      () => root.append(el),
      { select: [key] },
    );
    return key;
  }
}

/** Longhands read from a shorthand written inline (no live frame: tests, before load). */
const SHORTHAND: Record<string, string> = {
  "border-top-left-radius": "border-radius",
  "background-color": "background",
  "border-top-width": "border-width",
  "border-top-style": "border-style",
  "border-top-color": "border-color",
};

function normalizeAlign(v: string | null): string {
  if (v === "start" || !v) return "left";
  if (v === "end") return "right";
  if (v === "-webkit-center") return "center";
  return v;
}

function cssEscape(value: string): string {
  return value.replace(/["\\]/g, "\\$&");
}

function uniqueLayerId(base: string, taken: Set<string | null>): string {
  const stem = base.replace(/-\d+$/, "");
  for (let n = 2; n < 1000; n++) {
    const id = `${stem}-${n}`.slice(0, 48);
    if (!taken.has(id)) return id;
  }
  return `${stem}-${Date.now() % 100000}`;
}

/** The selected layers without the ones inside another selected layer. */
function topmost(keys: readonly string[], doc: HtmlDocument): string[] {
  const set = new Set(keys);
  return keys.filter(
    (k) =>
      !doc
        .pathTo(k)
        .slice(0, -1)
        .some((p) => set.has(p)),
  );
}

function translateBy(el: Element, dx: number, dy: number): void {
  if (!dx && !dy) return;
  const style = el.getAttribute("style");
  const t = parseTranslate(getDeclaration(style, "translate"));
  el.setAttribute("style", setDeclaration(style, "translate", formatTranslate(t.x + dx, t.y + dy)));
}

function firstShadow(value: string | null): ShadowValue | null {
  const first = parseShadows(value)[0];
  if (!first || "raw" in first) return null;
  const color = parseColor(first.color);
  return {
    x: first.x,
    y: first.y,
    blur: first.blur,
    spread: first.spread,
    color: color ? formatColor(color) : first.color,
  };
}

function fillSlot(el: Element, src: string, alt: string): void {
  const doc = el.ownerDocument;
  for (const img of Array.from(el.querySelectorAll("img[data-slot-image]"))) img.remove();
  // Empty-slot content (text, placeholder markup) goes: a filled slot holds the picture only.
  el.textContent = "";
  const img = doc.createElement("img");
  img.setAttribute("data-slot-image", "");
  img.setAttribute("src", src);
  img.setAttribute("alt", alt || el.getAttribute("data-slot-label") || "");
  el.append(img);
  el.setAttribute("data-slot-state", "filled");
}

/** Writes one Design panel property on `el` (inline style; text as the contract wants it). */
function applyProperty(
  el: Element,
  node: LayerNode,
  prop: PropertyKey,
  value: unknown,
  before: PropertyRead,
  get: (name: string) => string | null,
): void {
  let style = el.getAttribute("style");
  const set = (name: string, v: string | null) => {
    style = setDeclaration(style, name, v);
  };
  const num = typeof value === "number" && Number.isFinite(value) ? value : null;
  const text = node.kind === "text";
  switch (prop) {
    case "width":
      if (num !== null) set("width", `${round(Math.max(1, num))}px`);
      break;
    case "height":
      if (num !== null) set("height", `${round(Math.max(1, num))}px`);
      break;
    case "rotation":
      if (num !== null) set("rotate", Math.abs(num) < 0.01 ? null : `${round(num)}deg`);
      break;
    case "opacity":
      if (num !== null) set("opacity", String(round(Math.max(0, Math.min(100, num)) / 100, 3)));
      break;
    case "radius":
      if (num !== null) set("border-radius", `${round(Math.max(0, num))}px`);
      break;
    case "blendMode":
      if (typeof value === "string") set("mix-blend-mode", value);
      break;
    case "fill":
      if (text) set("color", typeof value === "string" ? value : null);
      else if (typeof value === "string") set("background", value);
      else set("background", "none");
      break;
    case "fillCss":
      if (!text)
        set("background", typeof value === "string" && value.trim() ? value.trim() : "none");
      break;
    case "strokeColor":
      if (typeof value === "string") {
        set("border-color", value);
        if ((before.values.strokeWidth ?? 0) === 0) {
          set("border-width", "2px");
          set("border-style", "solid");
        }
      }
      break;
    case "strokeWidth":
      if (num !== null) {
        set("border-width", `${round(Math.max(0, num))}px`);
        if (num > 0 && (before.values.strokeStyle ?? "none") === "none")
          set("border-style", "solid");
        if (num <= 0) set("border-style", "none");
      }
      break;
    case "strokeStyle":
      if (typeof value === "string") set("border-style", value);
      break;
    case "shadow": {
      const name = text ? "text-shadow" : "box-shadow";
      const list = parseShadows(get(name));
      const v = value as ShadowValue | null;
      if (!v) {
        list.shift();
        set(name, formatShadows(list, text) ?? "none");
      } else {
        const next: Shadow = { ...v, inset: false };
        if (list.length && !("raw" in (list[0] as object))) list[0] = next;
        else list.unshift(next);
        set(name, formatShadows(list, text));
      }
      break;
    }
    case "blur":
    case "brightness":
    case "contrast":
    case "saturate":
    case "grayscale": {
      if (num === null) break;
      const neutral = prop === "blur" || prop === "grayscale" ? 0 : 100;
      const base = get("filter");
      const arg =
        Math.abs(num - neutral) < 0.01
          ? null
          : prop === "blur"
            ? `${round(Math.max(0, num))}px`
            : `${round(Math.max(0, num))}%`;
      const fn = prop === "saturate" ? "saturate" : prop;
      const next = setFunction(base && base !== "none" ? base : null, fn, arg);
      set("filter", next ?? (base && base !== "none" ? "none" : null));
      break;
    }
    case "backdropBlur": {
      if (num === null) break;
      const base = get("backdrop-filter");
      const next = setFunction(
        base && base !== "none" ? base : null,
        "blur",
        num > 0 ? `${round(num)}px` : null,
      );
      set("backdrop-filter", next ?? (base && base !== "none" ? "none" : null));
      break;
    }
    case "fontFamily":
      if (typeof value === "string" && value) set("font-family", value);
      break;
    case "fontWeight":
      if (num !== null) set("font-weight", String(Math.round(num)));
      break;
    case "fontSize":
      if (num !== null) set("font-size", `${round(Math.max(1, num))}px`);
      break;
    case "lineHeight":
      set("line-height", num === null ? "normal" : String(round(num / 100, 3)));
      break;
    case "letterSpacing":
      if (num !== null)
        set("letter-spacing", Math.abs(num) < 0.01 ? "0" : `${round(num / 100, 4)}em`);
      break;
    case "textAlign":
    case "textTransform":
      if (typeof value === "string")
        set(prop === "textAlign" ? "text-align" : "text-transform", value);
      break;
    case "italic":
      set("font-style", value ? "italic" : "normal");
      break;
    case "objectFit":
      if (typeof value === "string") set("object-fit", value);
      break;
    default:
      break;
  }
  if (style) el.setAttribute("style", style);
  else el.removeAttribute("style");
}
