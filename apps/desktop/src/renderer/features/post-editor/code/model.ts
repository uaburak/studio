// The code engine's EditableDocument: what the version's Python program drew (`studio:code-record`:
// the texts, pictures and image slots, and the layers hidden in the editor) and the parameter map
// it was drawn with (`studio:code-inputs` → `params`). Edits change the map (one undo step each);
// a save re-runs the program with it (params.json, studio_brand applies it: code/session.ts).
//
// - A layer's place is where the program put it (`baseRect`) plus the map's dx / dy, so a moved
//   layer reads and moves right after a re-run too (E2: `rect` already has the move in it).
// - A text is edited whole (line breaks kept, its `source`), case as given.
// - Values are kept inside what the contract takes (contract `CodeParamOverride`): colours become
//   a brand token or "#RRGGBB", sizes and moves are clamped, text is cut at 4000 (E5).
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
import { parseColor, toHex } from "../html/style.ts";

const CODE_INPUTS_META = "studio:code-inputs";

/** The contract's limits (packages/contract job.ts `CodeParamOverride`). */
export const CODE_PARAM_LIMITS = {
  text: 4_000,
  move: 4_000,
  fontSize: { min: 6, max: 600 },
} as const;

export interface CodeSlideSource {
  index: number;
  width: number;
  height: number;
  html: string;
  renderedAssetId: string | null;
}

interface Box {
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface CodeLayerRecord {
  key: string;
  slide: number;
  id: string;
  kind: LayerKind;
  name: string;
  /** A text's words as given (line breaks kept). */
  text?: string;
  /** Where it was drawn in the render. */
  rect: Box;
  /** Where the program put it (before the editor's move). */
  base: Box;
  fontSize?: number;
  color?: string;
  family?: string;
  role?: string | null;
  /** Hidden in the editor when the render was made (not in the picture). */
  hiddenInRender: boolean;
  /** Draw order (higher: on top): texts over pictures over slots. */
  order: number;
}

interface Step {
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

const num = (v: unknown, fallback = 0): number =>
  typeof v === "number" && Number.isFinite(v) ? v : fallback;
const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));

function boxOf(v: unknown): Box | null {
  if (!v || typeof v !== "object") return null;
  const o = v as Record<string, unknown>;
  return { x: num(o.x), y: num(o.y), w: Math.max(0, num(o.w)), h: Math.max(0, num(o.h)) };
}

/** A parameter map with every value inside the contract and no empty entries. */
export function cleanParams(p: Record<string, unknown>): Record<string, CodeParamOverride> {
  const out: Record<string, CodeParamOverride> = {};
  for (const [key, raw] of Object.entries(p)) {
    if (!raw || typeof raw !== "object" || key.length > 200) continue;
    const v = raw as Record<string, unknown>;
    const o: CodeParamOverride = {};
    if (typeof v.text === "string") o.text = v.text.slice(0, CODE_PARAM_LIMITS.text);
    if (typeof v.dx === "number" && Number.isFinite(v.dx))
      o.dx = Math.round(clamp(v.dx, -CODE_PARAM_LIMITS.move, CODE_PARAM_LIMITS.move));
    if (typeof v.dy === "number" && Number.isFinite(v.dy))
      o.dy = Math.round(clamp(v.dy, -CODE_PARAM_LIMITS.move, CODE_PARAM_LIMITS.move));
    if (typeof v.color === "string") {
      const c = normalizeCodeColor(v.color);
      if (c) o.color = c;
    }
    if (typeof v.fontSize === "number" && Number.isFinite(v.fontSize))
      o.fontSize = Math.round(
        clamp(v.fontSize, CODE_PARAM_LIMITS.fontSize.min, CODE_PARAM_LIMITS.fontSize.max),
      );
    if (typeof v.opacity === "number" && Number.isFinite(v.opacity))
      o.opacity = Math.round(clamp(v.opacity, 0, 1) * 1000) / 1000;
    if (typeof v.hidden === "boolean") o.hidden = v.hidden;
    if (!o.dx) delete o.dx;
    if (!o.dy) delete o.dy;
    if (Object.keys(o).length) out[key] = o;
  }
  return out;
}

/**
 * A colour the program can draw: a brand token (`var(--color-x)` → "x", or a bare token name),
 * "#RRGGBB" (from any CSS colour the editor reads: "rgb(…)", "#abc"), or null when it is none.
 */
export function normalizeCodeColor(value: string): string | null {
  const v = value.trim();
  if (!v) return null;
  const token = /^var\(\s*--color-([a-z0-9-]+)\s*(?:,[^)]*)?\)$/i.exec(v);
  if (token) return (token[1] as string).toLowerCase();
  if (/^[a-z][a-z0-9-]{0,62}$/i.test(v) && !/^(rgb|rgba|hsl|hsla)$/i.test(v)) {
    // A token name (an unknown one is reported by the program and left as it was).
    if (!parseColor(v)) return v.toLowerCase();
  }
  const c = parseColor(v);
  if (!c) return null;
  if (c.a >= 0.999) return toHex(c);
  const ch = (n: number) => Math.max(0, Math.min(255, Math.round(n)));
  return `rgba(${ch(c.r)}, ${ch(c.g)}, ${ch(c.b)}, ${Math.round(Math.max(0, c.a) * 1000) / 1000})`;
}

/** A stored colour as the Design panel shows it ("#RRGGBB", or the token's `var()`). */
function displayColor(value: string | undefined): { fill: string | null; token?: string } {
  if (!value) return { fill: null };
  const n = normalizeCodeColor(value);
  if (!n) return { fill: null };
  if (n.startsWith("#") || n.startsWith("rgba")) {
    const c = parseColor(n);
    return { fill: c ? toHex(c).slice(0, 7).toUpperCase() : n };
  }
  return { fill: `var(--color-${n})`, token: n };
}

const stable = (p: Record<string, CodeParamOverride>) =>
  JSON.stringify(
    Object.keys(p)
      .sort()
      .map((k) => [k, Object.entries(p[k] as object).sort(([a], [b]) => a.localeCompare(b))]),
  );

const cloneParams = (p: Record<string, CodeParamOverride>) =>
  Object.fromEntries(Object.entries(p).map(([k, v]) => [k, { ...v }])) as Record<
    string,
    CodeParamOverride
  >;

export class CodeDocument implements EditableDocument {
  readonly sources: readonly CodeSlideSource[];
  private records = new Map<string, CodeLayerRecord>();
  private slideKeys: string[][] = [];
  /** The map the renders were made with. */
  private rendered: Record<string, CodeParamOverride> = {};
  /** The map a save would send unchanged (the version's; moves after a successful save). */
  private baseline: Record<string, CodeParamOverride> = {};
  private current: Record<string, CodeParamOverride> = {};
  private selection: string[] = [];
  private editingKey: string | null = null;
  private revision = 0;
  private undoStack: Step[] = [];
  private redoStack: Step[] = [];
  private listeners = new Set<() => void>();
  private snap: DocumentSnapshot | null = null;
  private coalescing: { label: string; at: number } | null = null;

  /** What the shared toolbar and keys offer (the program owns its layers). */
  readonly can = { add: false, duplicate: false, arrange: false, remove: false, images: false };

  constructor(slides: readonly CodeSlideSource[]) {
    this.sources = slides;
    const inputs = slides
      .map((s) => parseJsonMeta(s.html, CODE_INPUTS_META))
      .find((m) => m !== null);
    if (inputs?.params && typeof inputs.params === "object")
      this.rendered = cleanParams(inputs.params as Record<string, unknown>);
    this.baseline = cloneParams(this.rendered);
    this.current = cloneParams(this.rendered);
    this.slideKeys = slides.map((s) => this.parseSlide(s));
    this.rebuild();
  }

  private parseSlide(slide: CodeSlideSource): string[] {
    const rec = parseJsonMeta(slide.html, CODE_RECORD_META);
    const keys: string[] = [];
    if (!rec) return keys;
    const arr = (v: unknown) =>
      (Array.isArray(v) ? v : []).filter((x) => x && typeof x === "object") as Record<
        string,
        unknown
      >[];
    const add = (
      raw: Record<string, unknown>,
      kind: LayerKind,
      id: string,
      hiddenInRender: boolean,
      order: number,
    ) => {
      const key = `${slide.index}:${id}`;
      if (this.records.has(key)) return;
      const rect = boxOf(raw.rect) ?? { x: 0, y: 0, w: 0, h: 0 };
      // Records written before `baseRect`: the move the render was made with, taken back out.
      const moved = this.rendered[key];
      const base = boxOf(raw.baseRect) ?? {
        ...rect,
        x: rect.x - (moved?.dx ?? 0),
        y: rect.y - (moved?.dy ?? 0),
      };
      const text =
        typeof raw.source === "string"
          ? raw.source
          : typeof raw.text === "string"
            ? raw.text
            : undefined;
      const label =
        kind === "text"
          ? (text ?? "").replace(/\s+/g, " ").trim().slice(0, 48)
          : kind === "slot"
            ? typeof raw.label === "string"
              ? raw.label
              : ""
            : typeof raw.name === "string"
              ? raw.name
              : "";
      this.records.set(key, {
        key,
        slide: slide.index,
        id,
        kind,
        name: label || id,
        ...(text !== undefined ? { text } : {}),
        rect,
        base,
        ...(kind === "text"
          ? {
              fontSize: num(raw.fontSize, 40),
              color: typeof raw.color === "string" ? raw.color : "#151515",
              ...(typeof raw.family === "string" ? { family: raw.family } : {}),
              role: typeof raw.role === "string" ? raw.role : null,
            }
          : {}),
        hiddenInRender,
        order,
      });
      keys.push(key);
    };
    const idOf = (o: Record<string, unknown>, fallback: string) =>
      typeof o.id === "string" && o.id ? o.id : fallback;
    for (const [i, s] of arr(rec.slots).entries())
      add(s, "slot", idOf(s, `slot-${i + 1}`), false, 1);
    for (const [i, m] of arr(rec.images).entries())
      add(m, m.kind === "logo" ? "logo" : "image", idOf(m, `image-${i + 1}`), false, 2);
    for (const [i, t] of arr(rec.texts).entries())
      add(t, "text", idOf(t, `text-${i + 1}`), false, 3);
    for (const h of arr(rec.hidden)) {
      if (typeof h.id !== "string" || !h.id) continue;
      const kind: LayerKind =
        h.kind === "text"
          ? "text"
          : h.kind === "slot"
            ? "slot"
            : h.kind === "logo"
              ? "logo"
              : "image";
      add(h, kind, h.id, true, kind === "text" ? 3 : kind === "slot" ? 1 : 2);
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
        .map((r): LayerNode => {
          const ov = this.current[r.key];
          const text = r.kind === "text" ? this.textOf(r.key) : "";
          return {
            key: r.key,
            slide: r.slide,
            name: (r.kind === "text" && text.replace(/\s+/g, " ").trim().slice(0, 48)) || r.name,
            kind: r.kind,
            layerId: r.id,
            role: r.role ?? null,
            hidden: ov?.hidden ?? r.hiddenInRender,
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
      params: cloneParams(this.current),
      selection: [...this.selection],
      label,
    });
    if (this.undoStack.length > 100) this.undoStack.shift();
    this.redoStack = [];
  }

  private commit(key: string, next: CodeParamOverride): void {
    const cleaned = cleanParams({ [key]: next })[key];
    if (cleaned) this.current[key] = cleaned;
    else delete this.current[key];
  }

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  getSnapshot = (): DocumentSnapshot => {
    if (!this.snap) this.rebuild();
    return this.snap as DocumentSnapshot;
  };

  // --- reading ----------------------------------------------------------------------------------

  record(key: string): CodeLayerRecord | null {
    return this.records.get(key) ?? null;
  }

  /** The keys of a slide's layers, top first (hit testing). */
  layersAt(slide: number, p: { x: number; y: number }): string[] {
    return (
      (this.slideKeys[slide] ?? [])
        .map((k) => this.records.get(k) as CodeLayerRecord)
        .filter((r) => {
          if (this.layer(r.key)?.hidden) return false;
          const b = this.boxOf(r.key);
          return !!b && p.x >= b.x && p.x <= b.x + b.w && p.y >= b.y && p.y <= b.y + b.h;
        })
        // Texts over pictures over slots; among the same kind the smaller box is the one meant.
        .sort((a, b) => b.order - a.order || a.rect.w * a.rect.h - b.rect.w * b.rect.h)
        .map((r) => r.key)
    );
  }

  /** Where the layer is now (the program's place + the editor's move). */
  boxOf(key: string): Box | null {
    const r = this.records.get(key);
    if (!r) return null;
    const ov = this.current[key];
    return { x: r.base.x + (ov?.dx ?? 0), y: r.base.y + (ov?.dy ?? 0), w: r.rect.w, h: r.rect.h };
  }

  /**
   * A layer the render doesn't show where it is now (moved or shown again since): where its pixels
   * are in the render (null: hidden in it) and where it is now — the canvas previews it there.
   */
  pending(key: string): { from: Box | null; to: Box } | null {
    const r = this.records.get(key);
    const to = this.boxOf(key);
    if (!r || !to) return null;
    const ov = this.current[key];
    if (ov?.hidden ?? r.hiddenInRender) return null;
    const from = r.hiddenInRender ? null : r.rect;
    if (from && Math.abs(from.x - to.x) < 0.5 && Math.abs(from.y - to.y) < 0.5) return null;
    return { from, to };
  }

  override(key: string): CodeParamOverride | undefined {
    return this.current[key];
  }

  /** A text layer's words as they will be drawn ("\n" between lines). */
  textOf(key: string): string {
    const r = this.records.get(key);
    if (r?.kind !== "text") return "";
    const ov = this.current[key];
    return typeof ov?.text === "string" ? ov.text : (r.text ?? "");
  }

  /** The map to send (the whole map; a reset layer is not in it). */
  params(): Record<string, CodeParamOverride> {
    return cloneParams(this.current);
  }

  dirty(): boolean {
    return stable(this.current) !== stable(this.baseline);
  }

  /** The map was saved: it is the version's now. */
  setBaseline(): void {
    this.baseline = cloneParams(this.current);
    this.emit();
  }

  /** A draft's map (one undo step back to the version). */
  applyParams(params: Record<string, unknown>, label = "Taslak"): void {
    this.capture(label);
    this.current = cleanParams(params);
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
    const box = this.boxOf(key);
    if (!rec || !box) return { values: {}, tokens: {} };
    const ov = this.current[key];
    const color = displayColor(ov?.color ?? rec.color);
    const values: PropertyValues = {
      x: Math.round(box.x),
      y: Math.round(box.y),
      width: Math.round(box.w),
      height: Math.round(box.h),
      opacity: ov?.opacity !== undefined ? Math.round(ov.opacity * 100) : 100,
      ...(rec.kind === "text"
        ? { fill: color.fill ?? "#151515", fontSize: ov?.fontSize ?? rec.fontSize ?? 40 }
        : {}),
    };
    return { values, tokens: color.token ? { fill: color.token } : {} };
  }

  // --- editing ----------------------------------------------------------------------------------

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
    if (rec?.kind !== "text") return;
    const next = text.replace(/\r\n?/g, "\n").slice(0, CODE_PARAM_LIMITS.text);
    if (next === this.textOf(key)) return;
    this.capture("Metni düzenle");
    const { text: _old, ...rest } = this.current[key] ?? {};
    this.commit(key, next === (rec.text ?? "") ? rest : { ...rest, text: next });
    this.emit();
  }

  set(keys: readonly string[], values: PropertyValues, label = "Parametre düzenle"): void {
    const targets = keys
      .map((k) => this.records.get(k))
      .filter((r): r is CodeLayerRecord => Boolean(r));
    if (!targets.length) return;
    const color =
      values.fill !== undefined && values.fill !== null ? normalizeCodeColor(values.fill) : null;
    this.capture(label);
    for (const rec of targets) {
      const next: CodeParamOverride = { ...(this.current[rec.key] ?? {}) };
      if (values.x !== undefined) next.dx = values.x - rec.base.x;
      if (values.y !== undefined) next.dy = values.y - rec.base.y;
      if (values.opacity !== undefined) next.opacity = values.opacity / 100;
      if (rec.kind === "text" && color) next.color = color;
      if (rec.kind === "text" && values.fontSize !== undefined) next.fontSize = values.fontSize;
      this.commit(rec.key, next);
    }
    this.emit();
  }

  moveBy(keys: readonly string[], dx: number, dy: number, options?: { coalesce?: boolean }): void {
    if (!dx && !dy) return;
    const targets = keys
      .map((k) => this.records.get(k))
      .filter((r): r is CodeLayerRecord => Boolean(r));
    if (!targets.length) return;
    this.capture("Taşı", options?.coalesce === true);
    for (const rec of targets) {
      const cur = this.current[rec.key] ?? {};
      this.commit(rec.key, { ...cur, dx: (cur.dx ?? 0) + dx, dy: (cur.dy ?? 0) + dy });
    }
    this.emit();
  }

  setHidden(key: string, hidden: boolean): void {
    const rec = this.records.get(key);
    if (!rec) return;
    this.capture(hidden ? "Gizle" : "Göster");
    const { hidden: _old, ...rest } = this.current[key] ?? {};
    // Shown again: the key goes unless the render had it hidden (then `false` shows it).
    this.commit(
      key,
      hidden ? { ...rest, hidden: true } : rec.hiddenInRender ? { ...rest, hidden: false } : rest,
    );
    this.emit();
  }

  /** The program's layers are hidden, not removed (shown again from Katmanlar). */
  remove(keys: readonly string[]): void {
    const targets = keys.filter((k) => this.records.has(k));
    if (!targets.length) return;
    this.capture("Gizle");
    for (const k of targets) this.commit(k, { ...(this.current[k] ?? {}), hidden: true });
    this.emit();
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
    this.coalescing = null;
    this.redoStack.push({
      params: cloneParams(this.current),
      selection: [...this.selection],
      label: prev.label,
    });
    this.current = cloneParams(prev.params);
    this.selection = [...prev.selection];
    this.emit();
  }

  redo(): void {
    const next = this.redoStack.pop();
    if (!next) return;
    this.coalescing = null;
    this.undoStack.push({
      params: cloneParams(this.current),
      selection: [...this.selection],
      label: next.label,
    });
    this.current = cloneParams(next.params);
    this.selection = [...next.selection];
    this.emit();
  }
}
