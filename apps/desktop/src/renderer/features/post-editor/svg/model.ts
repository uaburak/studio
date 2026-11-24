// The SVG engine's EditableDocument (Dalga B): parses each slide's stored `<svg>` inside its
// HTML wrapper into the shared layer tree (`SlideNode` / `LayerNode`), edits SVG attributes and
// inline styles cleanly with undo/redo, and serializes changed slides back to HTML for
// `contents.versions.editHtml`.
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

export interface SvgSlideSource {
  width: number;
  height: number;
  html: string;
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
]);

interface Entry {
  key: string;
  slide: number;
  el: Element;
  kind: LayerKind;
  layerId: string | null;
  role: string | null;
}

interface Snapshot {
  slides: string[];
  selection: string[];
  label: string;
}

function kindOfSvg(el: Element): LayerKind {
  const tag = el.tagName.toLowerCase();
  if (tag === "text") return "text";
  if (tag === "image") return el.getAttribute("data-type") === "logo" ? "logo" : "image";
  if (el.hasAttribute("data-slot")) return "slot";
  if (tag === "g") return "group";
  return "shape";
}

function nameOfSvg(el: Element, kind: LayerKind): string {
  const layerId = el.getAttribute("data-layer") ?? el.getAttribute("id");
  if (kind === "text") {
    const txt = (el.textContent ?? "").replace(/\s+/g, " ").trim();
    if (txt) return txt.slice(0, 48);
  }
  if (layerId) return layerId;
  return el.tagName.toLowerCase();
}

function parseTranslateAttr(transform: string | null): { x: number; y: number } {
  if (!transform) return { x: 0, y: 0 };
  const m = /translate\(\s*([+-]?\d*\.?\d+)(?:[\s,]+([+-]?\d*\.?\d+))?\s*\)/i.exec(transform);
  if (!m) return { x: 0, y: 0 };
  return { x: Number(m[1]) || 0, y: Number(m[2] ?? 0) || 0 };
}

function setTranslateAttr(el: Element, x: number, y: number): void {
  const cur = el.getAttribute("transform") ?? "";
  const cleaned = cur
    .replace(/translate\(\s*[+-]?\d*\.?\d+(?:[\s,]+[+-]?\d*\.?\d+)?\s*\)/gi, "")
    .trim();
  const tr = `translate(${Math.round(x * 10) / 10} ${Math.round(y * 10) / 10})`;
  el.setAttribute("transform", cleaned ? `${tr} ${cleaned}` : tr);
}

function tokenOf(val: string | null): string | undefined {
  if (!val) return undefined;
  const m = /var\(--(?:color|font)-([a-z0-9-]+)\)/i.exec(val);
  return m?.[1];
}

function numAttr(el: Element, name: string): number | undefined {
  const v = el.getAttribute(name);
  if (v === null || v === "") return undefined;
  const n = Number.parseFloat(v);
  return Number.isFinite(n) ? n : undefined;
}

function serializeDoc(doc: Document): string {
  return `<!doctype html>\n${doc.documentElement.outerHTML}`;
}

export class SvgDocument implements EditableDocument {
  private docs: Document[] = [];
  private dims: { width: number; height: number }[] = [];
  private initialHtml: string[] = [];
  private entries = new Map<string, Entry>();
  private selection: string[] = [];
  private editingKey: string | null = null;
  private revision = 0;
  private undoStack: Snapshot[] = [];
  private redoStack: Snapshot[] = [];
  private listeners = new Set<() => void>();
  private snap: DocumentSnapshot | null = null;
  private nextId = 1;

  constructor(slides: readonly SvgSlideSource[]) {
    this.load(slides);
  }

  private load(slides: readonly SvgSlideSource[]): void {
    const parser = new DOMParser();
    this.docs = [];
    this.dims = [];
    this.initialHtml = [];
    for (const s of slides) {
      const doc = parser.parseFromString(s.html, "text/html");
      this.docs.push(doc);
      this.dims.push({ width: s.width, height: s.height });
      this.assignIds(doc);
      this.initialHtml.push(serializeDoc(doc));
    }
    this.rebuild();
  }

  private assignIds(doc: Document): void {
    const svg = doc.querySelector("svg");
    if (!svg) return;
    const seen = new Set<string>();
    const walk = (parent: Element) => {
      for (const child of Array.from(parent.children)) {
        const tag = child.tagName.toLowerCase();
        if (!VISUAL_TAGS.has(tag)) continue;
        let id = child.getAttribute(SVG_STUDIO_ID);
        if (!id || seen.has(id)) {
          id = `svg_${this.nextId++}`;
          child.setAttribute(SVG_STUDIO_ID, id);
        }
        seen.add(id);
        if (tag === "g") walk(child);
      }
    };
    walk(svg);
  }

  private rebuild(): void {
    this.entries.clear();
    const slides: SlideNode[] = [];
    for (let i = 0; i < this.docs.length; i++) {
      const doc = this.docs[i] as Document;
      const dim = this.dims[i] as { width: number; height: number };
      const svg = doc.querySelector("svg");
      const layers = svg ? this.buildNodes(svg, i) : [];
      slides.push({
        index: i,
        name: `Kare ${i + 1}`,
        width: dim.width,
        height: dim.height,
        layers,
      });
    }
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

  private buildNodes(parent: Element, slide: number): LayerNode[] {
    const out: LayerNode[] = [];
    for (const child of Array.from(parent.children)) {
      const tag = child.tagName.toLowerCase();
      if (!VISUAL_TAGS.has(tag)) continue;
      let key = child.getAttribute(SVG_STUDIO_ID);
      if (!key) {
        key = `svg_${this.nextId++}`;
        child.setAttribute(SVG_STUDIO_ID, key);
      }
      const kind = kindOfSvg(child);
      const layerId = child.getAttribute("data-layer") ?? child.getAttribute("id");
      const role = child.getAttribute("data-role");
      this.entries.set(key, { key, slide, el: child, kind, layerId, role });
      const hidden =
        child.getAttribute("display") === "none" ||
        (child as HTMLElement).style?.display === "none";
      const children = tag === "g" ? this.buildNodes(child, slide) : [];
      out.push({
        key,
        slide,
        name: nameOfSvg(child, kind),
        kind,
        layerId,
        role,
        hidden,
        children,
      });
    }
    return out;
  }

  private emit(): void {
    this.rebuild();
    for (const l of this.listeners) l();
  }

  private capture(label: string): void {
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

  dirty(): boolean {
    return this.docs.some((d, i) => serializeDoc(d) !== this.initialHtml[i]);
  }

  slideHtml(index: number): string {
    const d = this.docs[index];
    return d ? serializeDoc(d) : "";
  }

  changedSlides(): { index: number; html: string }[] {
    const out: { index: number; html: string }[] = [];
    for (let i = 0; i < this.docs.length; i++) {
      const html = serializeDoc(this.docs[i] as Document);
      if (html !== this.initialHtml[i]) out.push({ index: i, html });
    }
    return out;
  }

  setBaseline(): void {
    this.initialHtml = this.docs.map(serializeDoc);
    this.emit();
  }

  layer(key: string): LayerNode | null {
    const snap = this.getSnapshot();
    const walk = (nodes: readonly LayerNode[]): LayerNode | null => {
      for (const n of nodes) {
        if (n.key === key) return n;
        const found = walk(n.children);
        if (found) return found;
      }
      return null;
    };
    for (const s of snap.slides) {
      const found = walk(s.layers);
      if (found) return found;
    }
    return null;
  }

  supports(property: PropertyKey, layer: LayerNode): boolean {
    if (property === "x" || property === "y" || property === "opacity") return true;
    if (layer.kind === "text") {
      return [
        "fill",
        "fontFamily",
        "fontWeight",
        "fontSize",
        "letterSpacing",
        "textAlign",
      ].includes(property);
    }
    if (layer.kind === "shape" || layer.kind === "slot") {
      return ["width", "height", "fill", "strokeColor", "strokeWidth", "radius"].includes(property);
    }
    if (layer.kind === "image" || layer.kind === "logo") {
      return ["width", "height"].includes(property);
    }
    return false;
  }

  read(key: string): PropertyRead {
    const entry = this.entries.get(key);
    if (!entry) return { values: {}, tokens: {} };
    const { el } = entry;
    const tr = parseTranslateAttr(el.getAttribute("transform"));
    const x = (numAttr(el, "x") ?? numAttr(el, "cx") ?? 0) + tr.x;
    const y = (numAttr(el, "y") ?? numAttr(el, "cy") ?? 0) + tr.y;
    const fill = el.getAttribute("fill") ?? (el as HTMLElement).style?.fill ?? null;
    const stroke = el.getAttribute("stroke") ?? (el as HTMLElement).style?.stroke ?? null;
    const fontFamily =
      el.getAttribute("font-family") ?? (el as HTMLElement).style?.fontFamily ?? undefined;
    const fontSize = numAttr(el, "font-size");
    const fontWeight = numAttr(el, "font-weight");
    const opacityRaw = numAttr(el, "opacity");
    const anchor = el.getAttribute("text-anchor");
    const textAlign = anchor === "middle" ? "center" : anchor === "end" ? "right" : "left";

    const values: PropertyValues = {
      x: Math.round(x),
      y: Math.round(y),
      ...(numAttr(el, "width") !== undefined ? { width: numAttr(el, "width") } : {}),
      ...(numAttr(el, "height") !== undefined ? { height: numAttr(el, "height") } : {}),
      ...(numAttr(el, "rx") !== undefined ? { radius: numAttr(el, "rx") } : {}),
      opacity: opacityRaw !== undefined ? Math.round(opacityRaw * 100) : 100,
      fill: fill && fill !== "none" ? fill : null,
      strokeColor: stroke && stroke !== "none" ? stroke : null,
      ...(numAttr(el, "stroke-width") !== undefined
        ? { strokeWidth: numAttr(el, "stroke-width") }
        : {}),
      ...(fontFamily ? { fontFamily } : {}),
      ...(fontSize !== undefined ? { fontSize } : {}),
      ...(fontWeight !== undefined ? { fontWeight } : {}),
      ...(entry.kind === "text" ? { textAlign } : {}),
    };
    const tokens: PropertyTokens = {
      ...(tokenOf(fill) ? { fill: tokenOf(fill) } : {}),
      ...(tokenOf(stroke) ? { strokeColor: tokenOf(stroke) } : {}),
      ...(tokenOf(fontFamily ?? null) ? { fontFamily: tokenOf(fontFamily ?? null) } : {}),
    };
    return { values, tokens };
  }

  select(keys: readonly string[]): void {
    const next = keys.filter((k) => this.entries.has(k));
    this.selection = next;
    this.emit();
  }

  setEditing(key: string | null): void {
    this.editingKey = key && this.entries.has(key) ? key : null;
    this.emit();
  }

  setText(key: string, text: string): void {
    const entry = this.entries.get(key);
    if (!entry || entry.kind !== "text") return;
    if (entry.el.textContent === text) return;
    this.capture("Metni düzenle");
    entry.el.textContent = text;
    this.emit();
  }

  set(keys: readonly string[], values: PropertyValues, label = "Özellik düzenle"): void {
    const targets = keys.map((k) => this.entries.get(k)).filter((e): e is Entry => Boolean(e));
    if (!targets.length) return;
    this.capture(label);
    for (const { el } of targets) {
      if (values.x !== undefined || values.y !== undefined) {
        const cur = parseTranslateAttr(el.getAttribute("transform"));
        const baseX = numAttr(el, "x") ?? numAttr(el, "cx") ?? 0;
        const baseY = numAttr(el, "y") ?? numAttr(el, "cy") ?? 0;
        const nx = values.x !== undefined ? values.x - baseX : cur.x;
        const ny = values.y !== undefined ? values.y - baseY : cur.y;
        setTranslateAttr(el, nx, ny);
      }
      if (values.width !== undefined) el.setAttribute("width", String(Math.max(1, values.width)));
      if (values.height !== undefined)
        el.setAttribute("height", String(Math.max(1, values.height)));
      if (values.radius !== undefined) {
        el.setAttribute("rx", String(Math.max(0, values.radius)));
        el.setAttribute("ry", String(Math.max(0, values.radius)));
      }
      if (values.opacity !== undefined)
        el.setAttribute("opacity", String(Math.max(0, Math.min(1, values.opacity / 100))));
      if (values.fill !== undefined) el.setAttribute("fill", values.fill ?? "none");
      if (values.strokeColor !== undefined) el.setAttribute("stroke", values.strokeColor ?? "none");
      if (values.strokeWidth !== undefined)
        el.setAttribute("stroke-width", String(Math.max(0, values.strokeWidth)));
      if (values.fontFamily !== undefined) el.setAttribute("font-family", values.fontFamily);
      if (values.fontSize !== undefined) el.setAttribute("font-size", String(values.fontSize));
      if (values.fontWeight !== undefined)
        el.setAttribute("font-weight", String(values.fontWeight));
      if (values.textAlign !== undefined) {
        el.setAttribute(
          "text-anchor",
          values.textAlign === "center" ? "middle" : values.textAlign === "right" ? "end" : "start",
        );
      }
    }
    this.emit();
  }

  moveBy(keys: readonly string[], dx: number, dy: number): void {
    if (!dx && !dy) return;
    const targets = keys.map((k) => this.entries.get(k)).filter((e): e is Entry => Boolean(e));
    if (!targets.length) return;
    this.capture("Taşı");
    for (const { el } of targets) {
      const cur = parseTranslateAttr(el.getAttribute("transform"));
      setTranslateAttr(el, cur.x + dx, cur.y + dy);
    }
    this.emit();
  }

  setHidden(key: string, hidden: boolean): void {
    const entry = this.entries.get(key);
    if (!entry) return;
    this.capture(hidden ? "Gizle" : "Göster");
    if (hidden) entry.el.setAttribute("display", "none");
    else entry.el.removeAttribute("display");
    this.emit();
  }

  remove(keys: readonly string[]): void {
    const targets = keys.map((k) => this.entries.get(k)).filter((e): e is Entry => Boolean(e));
    if (!targets.length) return;
    this.capture("Sil");
    for (const { el } of targets) el.remove();
    this.selection = this.selection.filter((k) => !keys.includes(k));
    this.emit();
  }

  duplicate(keys: readonly string[]): string[] {
    const targets = keys.map((k) => this.entries.get(k)).filter((e): e is Entry => Boolean(e));
    if (!targets.length) return [];
    this.capture("Çoğalt");
    const created: string[] = [];
    for (const { el } of targets) {
      const clone = el.cloneNode(true) as Element;
      const newKey = `svg_${this.nextId++}`;
      clone.setAttribute(SVG_STUDIO_ID, newKey);
      const tr = parseTranslateAttr(clone.getAttribute("transform"));
      setTranslateAttr(clone, tr.x + 24, tr.y + 24);
      el.after(clone);
      created.push(newKey);
    }
    this.selection = created;
    this.emit();
    return created;
  }

  arrange(keys: readonly string[], to: Arrange): void {
    const targets = keys.map((k) => this.entries.get(k)).filter((e): e is Entry => Boolean(e));
    if (!targets.length) return;
    this.capture("Sırala");
    for (const { el } of targets) {
      const parent = el.parentElement;
      if (!parent) continue;
      if (to === "front") parent.appendChild(el);
      else if (to === "back") parent.insertBefore(el, parent.firstChild);
      else if (to === "forward" && el.nextElementSibling) el.nextElementSibling.after(el);
      else if (to === "backward" && el.previousElementSibling) el.previousElementSibling.before(el);
    }
    this.emit();
  }

  placeImage(key: string, src: string): void {
    const entry = this.entries.get(key);
    if (!entry) return;
    this.capture("Görsel yerleştir");
    entry.el.setAttribute("href", src);
    this.emit();
  }

  clearSlot(key: string): void {
    const entry = this.entries.get(key);
    if (!entry) return;
    this.capture("Yuvayı boşalt");
    entry.el.removeAttribute("href");
    this.emit();
  }

  addLayer(slide: number, kind: NewLayerKind, options?: { src?: string }): string {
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
      el.setAttribute("font-size", "64");
      el.setAttribute("font-weight", "700");
      el.setAttribute("fill", "var(--color-ink, #151515)");
      el.textContent = "Yeni metin";
    } else if (kind === "image" && options?.src) {
      el = doc.createElementNS(SVG_NS, "image");
      el.setAttribute("x", "96");
      el.setAttribute("y", "240");
      el.setAttribute("width", "400");
      el.setAttribute("height", "400");
      el.setAttribute("href", options.src);
    } else {
      el = doc.createElementNS(SVG_NS, "rect");
      el.setAttribute("x", "96");
      el.setAttribute("y", "240");
      el.setAttribute("width", "320");
      el.setAttribute("height", "180");
      el.setAttribute("rx", "16");
      el.setAttribute("fill", "var(--color-accent, #2F5D50)");
    }
    el.setAttribute(SVG_STUDIO_ID, key);
    svg.appendChild(el);
    this.selection = [key];
    this.emit();
    return key;
  }

  undo(): void {
    const prev = this.undoStack.pop();
    if (!prev) return;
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
    this.undoStack.push({
      slides: this.docs.map(serializeDoc),
      selection: [...this.selection],
      label: next.label,
    });
    this.restore(next);
  }

  private restore(snap: Snapshot): void {
    const parser = new DOMParser();
    this.docs = snap.slides.map((html) => parser.parseFromString(html, "text/html"));
    this.selection = [...snap.selection];
    this.emit();
  }
}
