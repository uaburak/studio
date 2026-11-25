// The canvas's keys for an EditableDocument (the HTML engine now; SVG / code next), as Wecra's
// canvas has them: ← → ↑ ↓ nudge (⇧ ×10), ⌫ / Delete removes, ⌘D duplicates, ⌘Z / ⇧⌘Z undo and
// redo, ⌘] / ⌘[ bring forward / send backward (⌥ to the front / back), ⌘A selects the slide's
// layers, ↩ types into a text, Esc goes up to the group (then nothing).
import type { EditableDocument } from "./types.ts";

export interface KeyOptions {
  readOnly: boolean;
  /** ↩ on a text layer: type into it on the canvas. */
  startEdit?: (key: string) => void;
  /** The parent group of a layer (Esc goes there). */
  parentOf?: (key: string) => string | null;
}

/** Handles `e` when it is one of the canvas's keys (true: handled, default prevented). */
export function handleDocumentKey(
  doc: EditableDocument,
  e: Pick<
    KeyboardEvent,
    "key" | "code" | "metaKey" | "ctrlKey" | "altKey" | "shiftKey" | "preventDefault"
  >,
  options: KeyOptions,
): boolean {
  const snap = doc.getSnapshot();
  const sel = snap.selection;
  const mod = e.metaKey && !e.ctrlKey;
  const done = () => {
    e.preventDefault();
    return true;
  };
  if (mod && !e.altKey && (e.key === "z" || e.key === "Z")) {
    if (options.readOnly) return done();
    if (e.shiftKey) doc.redo();
    else doc.undo();
    return done();
  }
  if (mod && !e.altKey && !e.shiftKey && (e.key === "a" || e.key === "A")) {
    const first = sel[0] ? doc.layer(sel[0]) : null;
    const slide = snap.slides[first?.slide ?? 0];
    if (slide) doc.select(slide.layers.map((l) => l.key));
    return done();
  }
  if (e.key === "Escape") {
    const first = sel[0];
    const parent = first ? (options.parentOf?.(first) ?? null) : null;
    if (!sel.length) return false;
    doc.select(parent ? [parent] : []);
    return done();
  }
  if (!sel.length) return false;
  if (
    mod &&
    (e.code === "BracketRight" || e.code === "BracketLeft" || e.key === "]" || e.key === "[")
  ) {
    if (options.readOnly || doc.can?.arrange === false) return done();
    const forward = e.code === "BracketRight" || e.key === "]";
    doc.arrange(sel, e.altKey ? (forward ? "front" : "back") : forward ? "forward" : "backward");
    return done();
  }
  if (options.readOnly) return false;
  if (!e.metaKey && !e.ctrlKey && !e.altKey) {
    const step = e.shiftKey ? 10 : 1;
    const arrows: Record<string, [number, number]> = {
      ArrowLeft: [-step, 0],
      ArrowRight: [step, 0],
      ArrowUp: [0, -step],
      ArrowDown: [0, step],
    };
    const d = arrows[e.key];
    if (d) {
      doc.moveBy(sel, d[0], d[1], { coalesce: true });
      return done();
    }
    if ((e.key === "Backspace" || e.key === "Delete") && doc.can?.remove !== false) {
      doc.remove(sel);
      return done();
    }
    if (e.key === "Enter" && sel.length === 1 && options.startEdit) {
      const layer = doc.layer(sel[0] as string);
      if (layer?.kind === "text") {
        options.startEdit(layer.key);
        return done();
      }
    }
  }
  if (mod && !e.shiftKey && !e.altKey && (e.key === "d" || e.key === "D")) {
    if (doc.can?.duplicate !== false) doc.duplicate(sel);
    return done();
  }
  return false;
}
