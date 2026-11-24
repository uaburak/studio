// The Code engine's EditableDocument (Dalga B): reads `studio:code-record` (texts, images, slots
// drawn by Python) and `studio:code-inputs` (`params`) from the slide HTML meta tags, and records
// edits as `Record<string, CodeParamOverride>` (written to `params.json` when the worker re-runs
// the Python program).
import { CODE_RECORD_META, type CodeParamOverride, slideMetaContent } from "@studio/contract";
import type {
  Arrange,
  DocumentSnapshot,
  EditableDocument,
  LayerKind,
  LayerNode,
  NewLayerKind,
  PropertyKey,
  PropertyRead,
  PropertyValues,
  SlideNode,
} from "../adapter/types.ts";

const CODE_INPUTS_META = "studio:code-inputs";

export interface CodeSlideSource {
  index: number;
  width: number;
  height: number;
  html: string;
  renderedAssetId: string | null;
}

export interface CodeLayerRecord {
  key: string;
  slide: number;
  id: string;
  kind: LayerKind;
  name: string;
  text?: string;
  rect: { x: number; y: number; w: number; h: number };
  fontSize?: number;
  color?: string;
  family?: string;
  role?: string | null;
}

interface Snapshot {
  params: Record<string, CodeParamOverride>;
  selection: string[];
  label: string;
}

function parseJsonMeta(html: string, name: string): Record<string, unknown> | null {
  const raw = slideMetaContent(html, name);
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as unknown;
    return parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

function num(v: unknown, fallback = 0): number {
  return typeof v === "number" && Number.isFinite(v) ? v : fallback;
}

function boxOf(v: unknown): { x: number; y: number; w: number; h: number } {
  const o = (v && typeof v === "object" ? v : {}) as Record<string, unknown>;
  return { x: num(o.x), y: num(o.y), w: Math.max(0, num(o.w)), h: Math.max(0, num(o.h)) };
}

function cloneParams(p: Record<string, CodeParamOverride>): Record<string, CodeParamOverride> {
  const out: Record<string, CodeParamOverride> = {};
  for (const [k, v] of Object.entries(p)) out[k] = { ...v };
  return out;
}

export class CodeDocument implements EditableDocument {
  readonly sources: readonly CodeSlideSource[];
  private records = new Map<string, CodeLayerRecord>();
  private slideKeys: string[][] = [];
  private initialParams: Record<string, CodeParamOverride> = {};
  private currentParams: Record<string, CodeParamOverride> = {};
  private selection: string[] = [];
  private editingKey: string | null = null;
  private revision = 0;
  private undoStack: Snapshot[] = [];
  private redoStack: Snapshot[] = [];
  private listeners = new Set<() => void>();
  private snap: DocumentSnapshot | null = null;

  constructor(slides: readonly CodeSlideSource[]) {
    this.sources = slides;
    const inputsMeta = slides[0] ? parseJsonMeta(slides[0].html, CODE_INPUTS_META) : null;
    if (inputsMeta && inputsMeta.params && typeof inputsMeta.params === "object") {
      this.initialParams = cloneParams(inputsMeta.params as Record<string, CodeParamOverride>);
      this.currentParams = cloneParams(this.initialParams);
    }
    this.slideKeys = slides.map((s) => this.parseSlide(s));
    this.rebuild();
  }

  private parseSlide(slide: CodeSlideSource): string[] {
    const rec = parseJsonMeta(slide.html, CODE_RECORD_META);
    const keys: string[] = [];
    if (!rec) return keys;
    const texts = Array.isArray(rec.texts) ? (rec.texts as Record<string, unknown>[]) : [];
    for (const [i, t] of texts.entries()) {
      const id = typeof t.id === "string" && t.id ? t.id : `text-${i + 1}`;
      const key = `${slide.index}:${id}`;
      const text = typeof t.text === "string" ? t.text : "";
      this.records.set(key, {
        key,
        slide: slide.index,
        id,
        kind: "text",
        name: text.slice(0, 48) || id,
        text,
        rect: boxOf(t.rect),
        fontSize: num(t.fontSize, 40),
        color: typeof t.color === "string" ? t.color : "#151515",
        family: typeof t.family === "string" ? t.family : undefined,
        role: typeof t.role === "string" ? t.role : null,
      });
      keys.push(key);
    }
    const images = Array.isArray(rec.images) ? (rec.images as Record<string, unknown>[]) : [];
    for (const [i, img] of images.entries()) {
      const id = typeof img.id === "string" && img.id ? img.id : `image-${i + 1}`;
      const key = `${slide.index}:${id}`;
      const kind: LayerKind = img.kind === "logo" ? "logo" : "image";
      this.records.set(key, {
        key,
        slide: slide.index,
        id,
        kind,
        name: typeof img.name === "string" && img.name ? img.name : id,
        rect: boxOf(img.rect),
      });
      keys.push(key);
    }
    const slots = Array.isArray(rec.slots) ? (rec.slots as Record<string, unknown>[]) : [];
    for (const [i, slot] of slots.entries()) {
      const id = typeof slot.id === "string" && slot.id ? slot.id : `slot-${i + 1}`;
      const key = `${slide.index}:${id}`;
      this.records.set(key, {
        key,
        slide: slide.index,
        id,
        kind: "slot",
        name: typeof slot.label === "string" && slot.label ? slot.label : id,
        rect: boxOf(slot.rect),
      });
      keys.push(key);
    }
    return keys;
  }

  private rebuild(): void {
    const slides: SlideNode[] = this.sources.map((s, idx) => ({
      index: idx,
      name: `Kare ${idx + 1}`,
      width: s.width,
      height: s.height,
      layers: (this.slideKeys[idx] ?? [])
        .map((k) => this.records.get(k))
        .filter((r): r is CodeLayerRecord => Boolean(r))
        .map((r) => {
          const ov = this.currentParams[r.key];
          return {
            key: r.key,
            slide: r.slide,
            name:
              r.kind === "text" && typeof ov?.text === "string"
                ? ov.text.slice(0, 48) || r.id
                : r.name,
            kind: r.kind,
            layerId: r.id,
            role: r.role ?? null,
            hidden: ov?.hidden === true,
            children: [],
          };
        }),
    }));
    this.selection = this.selection.filter((k) => this.records.has(k));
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

  private emit(): void {
    this.rebuild();
    for (const l of this.listeners) l();
  }

  private capture(label: string): void {
    this.undoStack.push({
      params: cloneParams(this.currentParams),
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

  record(key: string): CodeLayerRecord | null {
    return this.records.get(key) ?? null;
  }

  override(key: string): CodeParamOverride | undefined {
    return this.currentParams[key];
  }

  params(): Record<string, CodeParamOverride> {
    return cloneParams(this.currentParams);
  }

  dirty(): boolean {
    return JSON.stringify(this.currentParams) !== JSON.stringify(this.initialParams);
  }

  setBaseline(): void {
    this.initialParams = cloneParams(this.currentParams);
    this.emit();
  }

  layer(key: string): LayerNode | null {
    for (const s of this.getSnapshot().slides) {
      const found = s.layers.find((l) => l.key === key);
      if (found) return found;
    }
    return null;
  }

  supports(property: PropertyKey, layer: LayerNode): boolean {
    if (property === "x" || property === "y" || property === "opacity") return true;
    if (layer.kind === "text") return property === "fill" || property === "fontSize";
    return false;
  }

  read(key: string): PropertyRead {
    const rec = this.records.get(key);
    if (!rec) return { values: {}, tokens: {} };
    const ov = this.currentParams[key];
    const x = Math.round(rec.rect.x + (ov?.dx ?? 0));
    const y = Math.round(rec.rect.y + (ov?.dy ?? 0));
    const values: PropertyValues = {
      x,
      y,
      width: Math.round(rec.rect.w),
      height: Math.round(rec.rect.h),
      opacity: ov?.opacity !== undefined ? Math.round(ov.opacity * 100) : 100,
      ...(rec.kind === "text"
        ? {
            fill: ov?.color ?? rec.color ?? "#151515",
            fontSize: ov?.fontSize ?? rec.fontSize ?? 40,
          }
        : {}),
    };
    return { values, tokens: {} };
  }

  select(keys: readonly string[]): void {
    this.selection = keys.filter((k) => this.records.has(k));
    this.emit();
  }

  setEditing(key: string | null): void {
    this.editingKey = key && this.records.has(key) ? key : null;
    this.emit();
  }

  setText(key: string, text: string): void {
    const rec = this.records.get(key);
    if (!rec || rec.kind !== "text") return;
    this.capture("Metni düzenle");
    this.currentParams[key] = { ...(this.currentParams[key] ?? {}), text };
    this.emit();
  }

  set(keys: readonly string[], values: PropertyValues, label = "Parametre düzenle"): void {
    const targets = keys
      .map((k) => this.records.get(k))
      .filter((r): r is CodeLayerRecord => Boolean(r));
    if (!targets.length) return;
    this.capture(label);
    for (const rec of targets) {
      const next: CodeParamOverride = { ...(this.currentParams[rec.key] ?? {}) };
      if (values.x !== undefined) next.dx = Math.round(values.x - rec.rect.x);
      if (values.y !== undefined) next.dy = Math.round(values.y - rec.rect.y);
      if (values.opacity !== undefined)
        next.opacity = Math.max(0, Math.min(1, values.opacity / 100));
      if (values.fill !== undefined && values.fill !== null) {
        const m = /var\(--color-([a-z0-9-]+)\)/i.exec(values.fill);
        next.color = m?.[1] ?? values.fill;
      }
      if (values.fontSize !== undefined) next.fontSize = Math.round(values.fontSize);
      this.currentParams[rec.key] = next;
    }
    this.emit();
  }

  moveBy(keys: readonly string[], dx: number, dy: number): void {
    if (!dx && !dy) return;
    const targets = keys
      .map((k) => this.records.get(k))
      .filter((r): r is CodeLayerRecord => Boolean(r));
    if (!targets.length) return;
    this.capture("Taşı");
    for (const rec of targets) {
      const cur = this.currentParams[rec.key] ?? {};
      this.currentParams[rec.key] = {
        ...cur,
        dx: Math.round((cur.dx ?? 0) + dx),
        dy: Math.round((cur.dy ?? 0) + dy),
      };
    }
    this.emit();
  }

  setHidden(key: string, hidden: boolean): void {
    if (!this.records.has(key)) return;
    this.capture(hidden ? "Gizle" : "Göster");
    this.currentParams[key] = { ...(this.currentParams[key] ?? {}), hidden };
    this.emit();
  }

  remove(keys: readonly string[]): void {
    // Code layers belong to the Python program: removing hides them via params.json.
    for (const k of keys) this.setHidden(k, true);
  }

  duplicate(): string[] {
    return [];
  }

  arrange(_keys: readonly string[], _to: Arrange): void {}
  placeImage(): void {}
  clearSlot(): void {}
  addLayer(_slide: number, _kind: NewLayerKind): string {
    return "";
  }

  undo(): void {
    const prev = this.undoStack.pop();
    if (!prev) return;
    this.redoStack.push({
      params: cloneParams(this.currentParams),
      selection: [...this.selection],
      label: prev.label,
    });
    this.currentParams = cloneParams(prev.params);
    this.selection = [...prev.selection];
    this.emit();
  }

  redo(): void {
    const next = this.redoStack.pop();
    if (!next) return;
    this.undoStack.push({
      params: cloneParams(this.currentParams),
      selection: [...this.selection],
      label: next.label,
    });
    this.currentParams = cloneParams(next.params);
    this.selection = [...next.selection];
    this.emit();
  }
}
