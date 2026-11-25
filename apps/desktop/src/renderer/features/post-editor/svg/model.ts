// The SVG engine's EditableDocument: each slide's stored `<svg>` (inside its HTML wrapper) as the
// shared layer tree (`SlideNode` / `LayerNode`), edited in place with undo / redo and serialized
// back to HTML for `contents.versions.editHtml` (the server sanitises it again).
//
// - Text is edited whole, line by line: a `<text>`'s lines are its line-starting `<tspan>`s (those
//   with x / y / dy), or its own text when it has none. A changed line keeps its tspan's position
//   and drops only that line's inline runs; unchanged lines are left as they were; added lines
//   copy the last line's tspan and step down by its spacing (E7).
// - Paint and type go into the element's `style` (and the presentation attribute is removed), so a
//   class rule or a `style` declaration can't hide the change (E8). A text's own value wins over
//   its tspans' (they lose theirs for that property).
// - A move keeps the transform list's order: it adds to a leading `translate()` / `matrix()` or
//   puts a `translate()` in front (the parent's space); x / y read the same leading offset (E10).
// - A picture for a slot replaces the slot's marker with an `<image>` of the same box (cropped to
//   fill, rounded corners kept by a clip path), as the worker's `fillSvgSlot` does (E10).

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
  SlideNode,
} from "../adapter/types.ts";
import { familyValue, getDeclaration, setDeclaration } from "../html/style.ts";

export interface SvgSlideSource {
  width: number;
  height: number;
  html: string;
}

export interface SvgDocumentOptions {
  /** An emptied slot's fill (the brand's slot colour). */
  slotFill?: string;
}

const SVG_NS = "http://www.w3.org/2000/svg";
export const SVG_STUDIO_ID = "data-studio-id";

const VISUAL_TAGS = new Set([
  "text",
  "rect",
  "circle",
  "ellipse",
  "path",
  "polygon",
  "polyline",
  "line",
  "image",
  "g",
  "use",
]);

/** What a text's own value of these properties replaces on its tspans. */
const TEXT_WIDE = new Set(["fill", "font-family", "font-weight", "font-size", "letter-spacing"]);

interface Entry {
  key: string;
  slide: number;
  el: Element;
  kind: LayerKind;
  layerId: string | null;
  role: string | null;
  parent: string | null;
}

interface Step {
  slides: string[];
  selection: string[];
  label: string;
}

const tagOf = (el: Element) => el.tagName.toLowerCase();

function kindOfSvg(el: Element): LayerKind {
  const tag = tagOf(el);
  if (el.hasAttribute("data-slot")) return "slot";
  if (tag === "text") return "text";
  if (tag === "image") {
    const href = el.getAttribute("href") ?? el.getAttribute("xlink:href") ?? "";
    return el.getAttribute("data-type") === "logo" || /\/brand\/logos\//.test(href)
      ? "logo"
      : "image";
  }
  if (tag === "g") return "group";
  return "shape";
}

// --- text lines -----------------------------------------------------------------------------------

const isTspan = (n: Node): n is Element => n.nodeType === 1 && tagOf(n as Element) === "tspan";
const startsLine = (el: Element) =>
  el.hasAttribute("x") || el.hasAttribute("y") || (el.getAttribute("dy") ?? "").trim() !== "";
const clean = (s: string) => s.replace(/\s+/g, " ").trim();

/** A text's lines: the nodes of each (the first may start with the text's own words). */
function lineGroups(text: Element): Node[][] {
  const groups: Node[][] = [];
  let current: Node[] = [];
  for (const node of Array.from(text.childNodes)) {
    if (isTspan(node) && startsLine(node) && current.some((n) => clean(n.textContent ?? ""))) {
      groups.push(current);
      current = [];
    }
    current.push(node);
  }
  if (current.length || !groups.length) groups.push(current);
  return groups;
}

/** The text of a `<text>`, its lines joined by "\n" (each line's spaces collapsed). */
export function svgTextOf(el: Element): string {
  return lineGroups(el)
    .map((g) => clean(g.map((n) => n.textContent ?? "").join("")))
    .join("\n");
}

function numberOf(v: string | null): number | null {
  if (v === null) return null;
  const n = Number.parseFloat(v.trim().split(/[\s,]+/)[0] ?? "");
  return Number.isFinite(n) ? n : null;
}

/** Sets a `<text>`'s lines (see the top: unchanged lines are left alone). */
export function setSvgText(el: Element, value: string): void {
  const doc = el.ownerDocument;
  const lines = value.replace(/\r\n?/g, "\n").split("\n");
  const groups = lineGroups(el);
  const fontSize = numberOf(el.getAttribute("font-size")) ?? 40;
  for (let i = 0; i < Math.max(lines.length, groups.length); i++) {
    const line = lines[i];
    const group = groups[i];
    if (line === undefined) {
      for (const n of group ?? []) n.parentNode?.removeChild(n);
      continue;
    }
    if (group && clean(group.map((n) => n.textContent ?? "").join("")) === clean(line)) continue;
    if (group) {
      const head = group.find((n) => isTspan(n) && startsLine(n)) as Element | undefined;
      if (head && i > 0) {
        head.textContent = line;
        for (const n of group) if (n !== head) n.parentNode?.removeChild(n);
      } else {
        // The first line: the text's own words (and a leading tspan, if it has one).
        const first = group.find((n) => isTspan(n)) as Element | undefined;
        const anchor = group[0] ?? null;
        const replacement =
          first && startsLine(first) ? first : (doc.createTextNode(line) as unknown as Node);
        if (replacement !== first) el.insertBefore(replacement, anchor);
        else (replacement as Element).textContent = line;
        for (const n of group) if (n !== replacement) n.parentNode?.removeChild(n);
      }
      continue;
    }
    // A new line: like the last line's tspan, one line further down.
    const prev = [...el.childNodes].filter(isTspan).filter(startsLine).at(-1) ?? null;
    const tspan =
      (prev?.cloneNode(false) as Element | undefined) ?? doc.createElementNS(SVG_NS, "tspan");
    tspan.removeAttribute(SVG_STUDIO_ID);
    const x = prev?.getAttribute("x") ?? el.getAttribute("x") ?? "0";
    tspan.setAttribute("x", (x.trim().split(/[\s,]+/)[0] as string) || "0");
    const prevY = numberOf(prev?.getAttribute("y") ?? null);
    if (prev && prevY !== null && !prev.hasAttribute("dy")) {
      const tspans = [...el.childNodes].filter(isTspan).filter(startsLine);
      const before = numberOf(tspans.at(-2)?.getAttribute("y") ?? null);
      const step = before !== null && prevY > before ? prevY - before : fontSize * 1.2;
      tspan.setAttribute("y", String(Math.round((prevY + step) * 10) / 10));
    } else {
      tspan.removeAttribute("y");
      const dy = prev?.getAttribute("dy")?.trim();
      tspan.setAttribute("dy", dy && dy !== "0" ? dy : "1.2em");
    }
    tspan.textContent = line;
    if (!prev && i > 0) {
      // The text had no line tspans: its first line becomes one too, so the lines stack.
      const head = doc.createElementNS(SVG_NS, "tspan");
      head.setAttribute("x", (el.getAttribute("x") ?? "0").trim().split(/[\s,]+/)[0] || "0");
      for (const n of Array.from(el.childNodes)) head.appendChild(n);
      el.appendChild(head);
    }
    el.appendChild(tspan);
  }
}

// --- transforms -----------------------------------------------------------------------------------

interface TransformFn {
  fn: string;
  args: number[];
}

function parseTransform(value: string | null): TransformFn[] {
  const out: TransformFn[] = [];
  const re = /([a-zA-Z]+)\s*\(([^)]*)\)/g;
  for (let m = re.exec(value ?? ""); m; m = re.exec(value ?? "")) {
    out.push({
      fn: (m[1] as string).toLowerCase(),
      args: (m[2] as string)
        .trim()
        .split(/[\s,]+/)
        .filter(Boolean)
        .map(Number)
        .map((n) => (Number.isFinite(n) ? n : 0)),
    });
  }
  return out;
}

const r1 = (n: number) => Math.round(n * 100) / 100;

function formatTransform(list: readonly TransformFn[]): string {
  return list.map((t) => `${t.fn}(${t.args.map(r1).join(" ")})`).join(" ");
}

/** The offset a transform list starts with (a leading translate / matrix's e, f). */
export function leadingOffset(value: string | null): { x: number; y: number } {
  const first = parseTransform(value)[0];
  if (first?.fn === "translate") return { x: first.args[0] ?? 0, y: first.args[1] ?? 0 };
  if (first?.fn === "matrix") return { x: first.args[4] ?? 0, y: first.args[5] ?? 0 };
  return { x: 0, y: 0 };
}

/** `value` moved by (dx, dy) in the parent's space, the list's order kept. */
export function shiftTransform(value: string | null, dx: number, dy: number): string {
  const list = parseTransform(value);
  const first = list[0];
  if (first?.fn === "translate") {
    first.args = [(first.args[0] ?? 0) + dx, (first.args[1] ?? 0) + dy];
  } else if (first?.fn === "matrix" && first.args.length === 6) {
    first.args[4] = (first.args[4] ?? 0) + dx;
    first.args[5] = (first.args[5] ?? 0) + dy;
  } else {
    list.unshift({ fn: "translate", args: [dx, dy] });
  }
  const head = list[0] as TransformFn;
  if (head.fn === "translate" && !head.args[0] && !head.args[1]) list.shift();
  return formatTransform(list);
}

/** An element's own position attributes (before its transform). */
function ownPosition(el: Element): { x: number; y: number } {
  const tag = tagOf(el);
  const at = (n: string) => numberOf(el.getAttribute(n)) ?? 0;
  if (tag === "circle" || tag === "ellipse") return { x: at("cx"), y: at("cy") };
  if (tag === "line") return { x: at("x1"), y: at("y1") };
  return { x: at("x"), y: at("y") };
}

function numAttr(el: Element, name: string): number | undefined {
  return numberOf(el.getAttribute(name)) ?? undefined;
}

/** A paint / type property as drawn: the inline style's, else the attribute's. */
function propOf(el: Element, name: string): string | null {
  return getDeclaration(el.getAttribute("style"), name) ?? el.getAttribute(name);
}

/** Writes a property into the inline style (the attribute goes: E8). */
function writeProp(el: Element, name: string, value: string | null): void {
  const style = setDeclaration(el.getAttribute("style"), name, value);
  if (style) el.setAttribute("style", style);
  else el.removeAttribute("style");
  el.removeAttribute(name);
  if (tagOf(el) === "text" && TEXT_WIDE.has(name)) {
    for (const t of Array.from(el.querySelectorAll("tspan"))) {
      t.removeAttribute(name);
      const s = setDeclaration(t.getAttribute("style"), name, null);
      if (s) t.setAttribute("style", s);
      else t.removeAttribute("style");
    }
  }
}

function tokenOf(val: string | null): string | undefined {
  if (!val) return undefined;
  const m = /var\(--(?:color|font)-([a-z0-9-]+)\)/i.exec(val);
  return m?.[1];
}

function serializeDoc(doc: Document): string {
  return `<!doctype html>\n${doc.documentElement.outerHTML}`;
}

const parse = (html: string) => new DOMParser().parseFromString(html, "text/html");

export class SvgDocument implements EditableDocument {
  private docs: Document[] = [];
  private dims: { width: number; height: number }[] = [];
  private baseline: string[] = [];
  private entries = new Map<string, Entry>();
  private selection: string[] = [];
  private editingKey: string | null = null;
  private revision = 0;
  private undoStack: Step[] = [];
  private redoStack: Step[] = [];
  private listeners = new Set<() => void>();
  private snap: DocumentSnapshot | null = null;
  private nextId = 1;
  private coalescing: { label: string; at: number } | null = null;

  constructor(
    slides: readonly SvgSlideSource[],
    private readonly options: SvgDocumentOptions = {},
  ) {
    for (const s of slides) {
      const doc = parse(s.html);
      this.docs.push(doc);
      this.dims.push({ width: s.width, height: s.height });
      this.assignIds(doc);
      this.baseline.push(serializeDoc(doc));
    }
    this.rebuild();
  }

  private assignIds(doc: Document): void {
    const svg = doc.querySelector("svg");
    if (!svg) return;
    const seen = new Set<string>();
    const walk = (parent: Element) => {
      for (const child of Array.from(parent.children)) {
        const tag = tagOf(child);
        if (!VISUAL_TAGS.has(tag)) continue;
        let id = child.getAttribute(SVG_STUDIO_ID);
        if (!id || seen.has(id) || !/^svg_\d+$/.test(id)) {
          id = `svg_${this.nextId++}`;
          child.setAttribute(SVG_STUDIO_ID, id);
        } else {
          this.nextId = Math.max(this.nextId, Number(id.slice(4)) + 1);
        }
        seen.add(id);
        if (tag === "g") walk(child);
      }
    };
    walk(svg);
  }

  private rebuild(): void {
    this.entries.clear();
    const slides: SlideNode[] = this.docs.map((doc, i) => {
      const dim = this.dims[i] as { width: number; height: number };
      const svg = doc.querySelector("svg");
      if (svg) this.assignIds(doc);
      return {
        index: i,
        name: `Kare ${i + 1}`,
        width: dim.width,
        height: dim.height,
        layers: svg ? this.buildNodes(svg, i, null) : [],
      };
    });
    this.selection = this.selection.filter((k) => this.entries.has(k));
    if (this.editingKey && !this.entries.has(this.editingKey)) this.editingKey = null;
    this.snap = {
      revision: ++this.revision,
      slides,
      selection: [...this.selection],
      canUndo: this.undoStack.length > 0,
      canRedo: this.redoStack.length > 0,
      undoLabel: this.undoStack.at(-1)?.label ?? null,
      redoLabel: this.redoStack.at(-1)?.label ?? null,
      editing: this.editingKey,
    };
  }

  private buildNodes(parent: Element, slide: number, parentKey: string | null): LayerNode[] {
    const out: LayerNode[] = [];
    for (const child of Array.from(parent.children)) {
      const tag = tagOf(child);
      if (!VISUAL_TAGS.has(tag)) continue;
      const key = child.getAttribute(SVG_STUDIO_ID) as string;
      const kind = kindOfSvg(child);
      const layerId = child.getAttribute("data-layer") ?? child.getAttribute("id");
      const role = child.getAttribute("data-role");
      this.entries.set(key, { key, slide, el: child, kind, layerId, role, parent: parentKey });
      const display = propOf(child, "display");
      const hidden = display?.trim() === "none" || propOf(child, "visibility") === "hidden";
      const text = kind === "text" ? clean(svgTextOf(child)) : "";
      out.push({
        key,
        slide,
        name: text ? text.slice(0, 48) : (layerId ?? child.getAttribute("data-slot") ?? tag),
        kind,
        layerId,
        role,
        hidden,
        ...(kind === "slot"
          ? {
              filled:
                child.getAttribute("data-slot-state") === "filled" ||
                (tag === "image" && !!child.getAttribute("href")),
            }
          : {}),
        children: tag === "g" ? this.buildNodes(child, slide, key) : [],
      });
    }
    return out;
  }

  private emit(): void {
    this.rebuild();
    for (const l of this.listeners) l();
  }

  /** One undo step (`coalesce`: merged into the last one of the same label within a second). */
  private capture(label: string, coalesce = false): void {
    const now = Date.now();
    if (
      coalesce &&
      this.coalescing?.label === label &&
      now - this.coalescing.at < 1000 &&
      this.undoStack.at(-1)?.label === label
    ) {
      this.coalescing.at = now;
      return;
    }
    this.coalescing = coalesce ? { label, at: now } : null;
    this.undoStack.push({
      slides: this.docs.map(serializeDoc),
      selection: [...this.selection],
      label,
    });
    if (this.undoStack.length > 100) this.undoStack.shift();
    this.redoStack = [];
  }

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  getSnapshot = (): DocumentSnapshot => {
    if (!this.snap) this.rebuild();
    return this.snap as DocumentSnapshot;
  };

  // --- the version, the draft -------------------------------------------------------------------

  dirty(): boolean {
    return this.docs.some((d, i) => serializeDoc(d) !== this.baseline[i]);
  }

  get slideCount(): number {
    return this.docs.length;
  }

  slideHtml(index: number): string {
    const d = this.docs[index];
    return d ? serializeDoc(d) : "";
  }

  /** Every slide as it is now (the draft). */
  currentSlides(): string[] {
    return this.docs.map(serializeDoc);
  }

  changedSlides(): { index: number; html: string }[] {
    const out: { index: number; html: string }[] = [];
    this.docs.forEach((d, i) => {
      const html = serializeDoc(d);
      if (html !== this.baseline[i]) out.push({ index: i, html });
    });
    return out;
  }

  /** A draft's slides on the canvas (one undo step back to the version). */
  applySlides(slides: readonly string[], label = "Taslak"): void {
    this.capture(label);
    slides.forEach((html, i) => {
      if (!this.docs[i]) return;
      const doc = parse(html);
      this.assignIds(doc);
      this.docs[i] = doc;
    });
    this.emit();
  }

  /**
   * The version was saved: `stored[i]` is what the server stored for slide i (null: not sent),
   * `sent[i]` what was sent. A slide still showing what was sent is reloaded from what was stored
   * (the sanitiser may have changed it); edits made meanwhile stay unsaved on top.
   */
  rebase(stored: readonly (string | null)[], sent: readonly (string | null)[]): void {
    stored.forEach((html, i) => {
      if (html === null || !this.docs[i]) return;
      const doc = parse(html);
      this.assignIds(doc);
      const storedHtml = serializeDoc(doc);
      if (serializeDoc(this.docs[i] as Document) === sent[i]) this.docs[i] = doc;
      this.baseline[i] = storedHtml;
    });
    this.emit();
  }

  // --- reading ----------------------------------------------------------------------------------

  layer(key: string): LayerNode | null {
    const walk = (nodes: readonly LayerNode[]): LayerNode | null => {
      for (const n of nodes) {
        if (n.key === key) return n;
        const found = walk(n.children);
        if (found) return found;
      }
      return null;
    };
    for (const s of this.getSnapshot().slides) {
      const found = walk(s.layers);
      if (found) return found;
    }
    return null;
  }

  slideOf(key: string): number | null {
    return this.entries.get(key)?.slide ?? null;
  }

  /** The layer's keys from the slide's top level down to it. */
  pathTo(key: string): string[] {
    const out: string[] = [];
    for (let k: string | null = key; k; k = this.entries.get(k)?.parent ?? null) out.unshift(k);
    return this.entries.has(key) ? out : [];
  }

  /** The layer a node of the slide's document belongs to (its own element, or an ancestor's). */
  keyOfElement(el: Element | null): string | null {
    for (let e: Element | null = el; e; e = e.parentElement) {
      const k = e.getAttribute(SVG_STUDIO_ID);
      if (k && this.entries.has(k)) return k;
    }
    return null;
  }

  /** A text layer's whole text, its lines joined by "\n". */
  textOf(key: string): string {
    const e = this.entries.get(key);
    return e?.kind === "text" ? svgTextOf(e.el) : "";
  }

  supports(property: PropertyKey, layer: LayerNode): boolean {
    if (property === "x" || property === "y" || property === "opacity") return true;
    if (layer.kind === "text")
      return [
        "fill",
        "fontFamily",
        "fontWeight",
        "fontSize",
        "letterSpacing",
        "textAlign",
      ].includes(property);
    const tag = this.entries.get(layer.key)?.el.tagName.toLowerCase();
    if (layer.kind === "shape" || (layer.kind === "slot" && tag !== "image"))
      return [
        ...(tag === "rect" ? ["width", "height", "radius"] : []),
        "fill",
        "strokeColor",
        "strokeWidth",
      ].includes(property);
    if (layer.kind === "image" || layer.kind === "logo" || layer.kind === "slot")
      return ["width", "height"].includes(property);
    return false;
  }

  read(key: string): PropertyRead {
    const entry = this.entries.get(key);
    if (!entry) return { values: {}, tokens: {} };
    const { el } = entry;
    const own = ownPosition(el);
    const off = leadingOffset(el.getAttribute("transform"));
    const fill = propOf(el, "fill");
    const stroke = propOf(el, "stroke");
    const fontFamily = propOf(el, "font-family") ?? undefined;
    const fontSize = numberOf(propOf(el, "font-size"));
    const fontWeight = numberOf(propOf(el, "font-weight"));
    const opacity = numberOf(propOf(el, "opacity"));
    const spacing = numberOf(propOf(el, "letter-spacing"));
    const anchor = propOf(el, "text-anchor");
    const values: PropertyValues = {
      x: Math.round(own.x + off.x),
      y: Math.round(own.y + off.y),
      ...(numAttr(el, "width") !== undefined ? { width: numAttr(el, "width") } : {}),
      ...(numAttr(el, "height") !== undefined ? { height: numAttr(el, "height") } : {}),
      ...(numAttr(el, "rx") !== undefined ? { radius: numAttr(el, "rx") } : {}),
      opacity: opacity !== null ? Math.round(opacity * 100) : 100,
      fill: fill && fill !== "none" ? fill : null,
      strokeColor: stroke && stroke !== "none" ? stroke : null,
      ...(numberOf(propOf(el, "stroke-width")) !== null
        ? { strokeWidth: numberOf(propOf(el, "stroke-width")) as number }
        : {}),
      ...(fontFamily ? { fontFamily } : {}),
      ...(fontSize !== null ? { fontSize } : {}),
      ...(fontWeight !== null ? { fontWeight } : {}),
      ...(entry.kind === "text"
        ? {
            textAlign: anchor === "middle" ? "center" : anchor === "end" ? "right" : "left",
            letterSpacing:
              spacing !== null && fontSize ? Math.round((spacing / fontSize) * 1000) / 10 : 0,
          }
        : {}),
    };
    const tokens: PropertyTokens = {
      ...(tokenOf(fill) ? { fill: tokenOf(fill) } : {}),
      ...(tokenOf(stroke) ? { strokeColor: tokenOf(stroke) } : {}),
      ...(tokenOf(fontFamily ?? null) ? { fontFamily: tokenOf(fontFamily ?? null) } : {}),
    };
    return { values, tokens };
  }

  // --- editing ----------------------------------------------------------------------------------

  select(keys: readonly string[]): void {
    this.selection = keys.filter((k) => this.entries.has(k));
    this.emit();
  }

  setEditing(key: string | null): void {
    this.editingKey = key && this.entries.has(key) ? key : null;
    this.emit();
  }

  /** A text layer's whole text ("\n" between lines). */
  setText(key: string, text: string): void {
    const entry = this.entries.get(key);
    if (entry?.kind !== "text") return;
    if (svgTextOf(entry.el) === text.replace(/\r\n?/g, "\n").split("\n").map(clean).join("\n"))
      return;
    this.capture("Metni düzenle");
    setSvgText(entry.el, text);
    this.emit();
  }

  private targets(keys: readonly string[]): Entry[] {
    return keys.map((k) => this.entries.get(k)).filter((e): e is Entry => Boolean(e));
  }

  set(keys: readonly string[], values: PropertyValues, label = "Özellik düzenle"): void {
    const targets = this.targets(keys);
    if (!targets.length) return;
    this.capture(label);
    for (const { el } of targets) {
      if (values.x !== undefined || values.y !== undefined) {
        const now = this.read(el.getAttribute(SVG_STUDIO_ID) as string).values;
        const dx = values.x !== undefined ? values.x - (now.x ?? 0) : 0;
        const dy = values.y !== undefined ? values.y - (now.y ?? 0) : 0;
        if (dx || dy)
          el.setAttribute("transform", shiftTransform(el.getAttribute("transform"), dx, dy));
        if (!el.getAttribute("transform")) el.removeAttribute("transform");
      }
      if (values.width !== undefined) el.setAttribute("width", String(Math.max(1, values.width)));
      if (values.height !== undefined)
        el.setAttribute("height", String(Math.max(1, values.height)));
      if (values.radius !== undefined) {
        el.setAttribute("rx", String(Math.max(0, values.radius)));
        el.setAttribute("ry", String(Math.max(0, values.radius)));
      }
      if (values.opacity !== undefined)
        writeProp(el, "opacity", String(Math.max(0, Math.min(1, values.opacity / 100))));
      if (values.fill !== undefined) writeProp(el, "fill", values.fill ?? "none");
      if (values.strokeColor !== undefined) writeProp(el, "stroke", values.strokeColor ?? "none");
      if (values.strokeWidth !== undefined)
        writeProp(el, "stroke-width", String(Math.max(0, values.strokeWidth)));
      if (values.fontFamily !== undefined)
        writeProp(
          el,
          "font-family",
          values.fontFamily.startsWith("var(") || values.fontFamily.includes(",")
            ? values.fontFamily
            : familyValue(values.fontFamily),
        );
      if (values.fontSize !== undefined)
        writeProp(el, "font-size", `${Math.max(1, values.fontSize)}px`);
      if (values.fontWeight !== undefined) writeProp(el, "font-weight", String(values.fontWeight));
      if (values.letterSpacing !== undefined) {
        const size = numberOf(propOf(el, "font-size")) ?? 40;
        writeProp(el, "letter-spacing", `${r1((values.letterSpacing / 100) * size)}px`);
      }
      if (values.textAlign !== undefined)
        writeProp(
          el,
          "text-anchor",
          values.textAlign === "center" ? "middle" : values.textAlign === "right" ? "end" : "start",
        );
    }
    this.emit();
  }

  moveBy(keys: readonly string[], dx: number, dy: number, options?: { coalesce?: boolean }): void {
    if (!dx && !dy) return;
    const targets = this.targets(keys);
    if (!targets.length) return;
    this.capture("Taşı", options?.coalesce === true);
    for (const { el } of targets) {
      const next = shiftTransform(el.getAttribute("transform"), dx, dy);
      if (next) el.setAttribute("transform", next);
      else el.removeAttribute("transform");
    }
    this.emit();
  }

  setHidden(key: string, hidden: boolean): void {
    const entry = this.entries.get(key);
    if (!entry) return;
    this.capture(hidden ? "Gizle" : "Göster");
    entry.el.removeAttribute("display");
    const style = setDeclaration(entry.el.getAttribute("style"), "display", hidden ? "none" : null);
    if (style) entry.el.setAttribute("style", style);
    else entry.el.removeAttribute("style");
    this.emit();
  }

  remove(keys: readonly string[]): void {
    const targets = this.targets(keys);
    if (!targets.length) return;
    this.capture("Sil");
    for (const { el } of targets) el.remove();
    this.selection = this.selection.filter((k) => !keys.includes(k));
    this.emit();
  }

  duplicate(keys: readonly string[]): string[] {
    const targets = this.targets(keys);
    if (!targets.length) return [];
    this.capture("Çoğalt");
    const created: string[] = [];
    for (const { el } of targets) {
      const clone = el.cloneNode(true) as Element;
      for (const e of [clone, ...Array.from(clone.querySelectorAll(`[${SVG_STUDIO_ID}]`))])
        e.removeAttribute(SVG_STUDIO_ID);
      const key = `svg_${this.nextId++}`;
      clone.setAttribute(SVG_STUDIO_ID, key);
      clone.removeAttribute("id");
      clone.setAttribute("transform", shiftTransform(clone.getAttribute("transform"), 24, 24));
      el.after(clone);
      created.push(key);
    }
    this.selection = created;
    this.emit();
    return created;
  }

  arrange(keys: readonly string[], to: Arrange): void {
    const targets = this.targets(keys);
    if (!targets.length) return;
    this.capture("Sırala");
    const visual = (n: Element | null) => !!n && VISUAL_TAGS.has(tagOf(n));
    for (const { el } of targets) {
      const parent = el.parentElement;
      if (!parent) continue;
      if (to === "front") parent.appendChild(el);
      else if (to === "back") {
        const first = Array.from(parent.children).find(visual) ?? null;
        if (first && first !== el) parent.insertBefore(el, first);
      } else if (to === "forward") {
        let next = el.nextElementSibling;
        while (next && !visual(next)) next = next.nextElementSibling;
        next?.after(el);
      } else {
        let prev = el.previousElementSibling;
        while (prev && !visual(prev)) prev = prev.previousElementSibling;
        prev?.before(el);
      }
    }
    this.emit();
  }

  /** A picture into a slot (its marker becomes an `<image>`), or a picture's file replaced. */
  placeImage(key: string, src: string, alt?: string): void {
    const entry = this.entries.get(key);
    if (!entry) return;
    const { el } = entry;
    if (entry.kind === "image" || entry.kind === "logo" || tagOf(el) === "image") {
      this.capture(entry.kind === "slot" ? "Yuvayı doldur" : "Görseli değiştir");
      el.setAttribute("href", src);
      el.removeAttribute("xlink:href");
      if (entry.kind === "slot") el.setAttribute("data-slot-state", "filled");
      this.emit();
      return;
    }
    if (entry.kind !== "slot") return;
    this.capture("Yuvayı doldur");
    const doc = el.ownerDocument;
    const image = doc.createElementNS(SVG_NS, "image");
    const skip = new Set([
      "fill",
      "stroke",
      "stroke-width",
      "rx",
      "ry",
      "data-slot-state",
      "style",
    ]);
    for (const a of Array.from(el.attributes))
      if (!skip.has(a.name)) image.setAttribute(a.name, a.value);
    const rx = el.getAttribute("rx") ?? el.getAttribute("ry");
    if (rx && !el.hasAttribute("clip-path")) {
      const clipId = `slot-clip-${(el.getAttribute("data-slot") ?? key).replace(/[^A-Za-z0-9_-]/g, "") || key}`;
      doc.getElementById(clipId)?.remove();
      const clip = doc.createElementNS(SVG_NS, "clipPath");
      clip.setAttribute("id", clipId);
      const box = doc.createElementNS(SVG_NS, "rect");
      for (const n of ["x", "y", "width", "height", "rx", "ry"]) {
        const v = el.getAttribute(n);
        if (v !== null) box.setAttribute(n, v);
      }
      clip.appendChild(box);
      el.before(clip);
      image.setAttribute("clip-path", `url(#${clipId})`);
      image.setAttribute("data-slot-radius", rx);
    }
    image.setAttribute("preserveAspectRatio", "xMidYMid slice");
    image.setAttribute("data-slot-state", "filled");
    image.setAttribute("href", src);
    if (alt) image.setAttribute("aria-label", alt);
    el.replaceWith(image);
    this.emit();
  }

  /** A filled slot back to its empty marker (the brand's slot colour). */
  clearSlot(key: string): void {
    const entry = this.entries.get(key);
    if (entry?.kind !== "slot" || tagOf(entry.el) !== "image") return;
    this.capture("Yuvayı boşalt");
    const { el } = entry;
    const doc = el.ownerDocument;
    const rect = doc.createElementNS(SVG_NS, "rect");
    const skip = new Set([
      "href",
      "xlink:href",
      "preserveAspectRatio",
      "preserveaspectratio",
      "clip-path",
      "aria-label",
      "data-slot-radius",
    ]);
    for (const a of Array.from(el.attributes))
      if (!skip.has(a.name)) rect.setAttribute(a.name, a.value);
    const radius = el.getAttribute("data-slot-radius");
    const clip = /url\(#([^)]+)\)/.exec(el.getAttribute("clip-path") ?? "")?.[1];
    if (radius) {
      rect.setAttribute("rx", radius);
      if (clip) doc.getElementById(clip)?.remove();
    } else if (el.hasAttribute("clip-path"))
      rect.setAttribute("clip-path", el.getAttribute("clip-path") as string);
    rect.setAttribute("fill", this.options.slotFill ?? "#ECECE8");
    rect.setAttribute("data-slot-state", "empty");
    el.replaceWith(rect);
    this.emit();
  }

  addLayer(slide: number, kind: NewLayerKind, options?: { src?: string; alt?: string }): string {
    const doc = this.docs[slide];
    const svg = doc?.querySelector("svg");
    if (!doc || !svg) return "";
    this.capture("Katman ekle");
    const key = `svg_${this.nextId++}`;
    let el: Element;
    if (kind === "text") {
      el = doc.createElementNS(SVG_NS, "text");
      el.setAttribute("x", "96");
      el.setAttribute("y", "220");
      el.setAttribute(
        "style",
        "font-size: 64px; font-weight: 700; fill: var(--color-ink, #151515)",
      );
      el.textContent = "Yeni metin";
    } else if (kind === "image" && options?.src) {
      el = doc.createElementNS(SVG_NS, "image");
      el.setAttribute("x", "96");
      el.setAttribute("y", "240");
      el.setAttribute("width", "400");
      el.setAttribute("height", "400");
      el.setAttribute("preserveAspectRatio", "xMidYMid meet");
      el.setAttribute("href", options.src);
      if (/\/brand\/logos\//.test(options.src)) el.setAttribute("data-type", "logo");
    } else {
      el = doc.createElementNS(SVG_NS, "rect");
      el.setAttribute("x", "96");
      el.setAttribute("y", "240");
      el.setAttribute("width", "320");
      el.setAttribute("height", "180");
      el.setAttribute("rx", "16");
      el.setAttribute("style", "fill: var(--color-accent, #2F5D50)");
    }
    el.setAttribute(SVG_STUDIO_ID, key);
    svg.appendChild(el);
    this.selection = [key];
    this.emit();
    return key;
  }

  /** A picture layer placed at a box (a logo, a Medya drop). */
  addImageAt(
    slide: number,
    src: string,
    box: { x: number; y: number; width: number; height: number },
  ): string {
    const key = this.addLayer(slide, "image", { src });
    const el = this.entries.get(key)?.el;
    if (!el) return key;
    el.setAttribute("x", String(Math.round(box.x)));
    el.setAttribute("y", String(Math.round(box.y)));
    el.setAttribute("width", String(Math.round(box.width)));
    el.setAttribute("height", String(Math.round(box.height)));
    this.emit();
    return key;
  }

  undo(): void {
    const prev = this.undoStack.pop();
    if (!prev) return;
    this.coalescing = null;
    this.redoStack.push({
      slides: this.docs.map(serializeDoc),
      selection: [...this.selection],
      label: prev.label,
    });
    this.restore(prev);
  }

  redo(): void {
    const next = this.redoStack.pop();
    if (!next) return;
    this.coalescing = null;
    this.undoStack.push({
      slides: this.docs.map(serializeDoc),
      selection: [...this.selection],
      label: next.label,
    });
    this.restore(next);
  }

  private restore(step: Step): void {
    this.docs = step.slides.map(parse);
    this.selection = [...step.selection];
    this.emit();
  }
}
