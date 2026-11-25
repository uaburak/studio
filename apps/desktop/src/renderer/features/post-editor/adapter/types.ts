// The post editor's engine seam: every generation engine's version opens for editing in its own
// engine, inside the same shell (the title bar, the sidebar's Katmanlar, the right panel's
// Tasarım · Açıklama · Kontroller, the mode dock, the version history, the edit locks).
//
// An engine is two things the shell (workspace.tsx) drives:
//
//   EngineSession   the open version's document over time: opening, the draft on this Mac,
//                   unsaved state, saving a new version, a version arriving meanwhile (E4), read
//                   only (E3). WecraPostSession (wecra/session.ts) and HtmlPostSession
//                   (html/session.ts) are two of them.
//   EngineAdapter   what the shell puts in its places for that engine: the canvas, the layers,
//                   the Design panel, the dock's tools, the panel header's view menu, the chat's
//                   scope, the Kontroller tab's "Göster". Made by a hook per engine
//                   (wecra/adapter.tsx, html/adapter.tsx) and given to the shell.
//
// Wecra draws its own layers, Design panel and tools (Wecra's components, unchanged). Every
// other engine describes its document as an `EditableDocument` (below) and the shell's shared
// views draw it (adapter/layers-panel.tsx, design-panel.tsx, toolbar.tsx): the same rows, the
// same Design panel sections and fields, brand colours and fonts as quick picks; a property an
// engine doesn't support (`supports`) isn't shown. The SVG and the code engine plug in here.
import type { CheckRef, ContentVersion } from "@studio/contract";
import type { HTMLAttributes, ReactNode } from "react";
import type { ScopeLayer } from "../chat.ts";
import type { ChatLayers } from "../wecra/scope.ts";

/** The engine a version opens in (its maker, unless it was converted). */
export type EditorEngine = "wecra" | "html" | "svg" | "code";

export const ENGINE_LABEL: Record<EditorEngine, string> = {
  wecra: "Wecra",
  html: "HTML",
  svg: "SVG",
  code: "Kod",
};

// --- the session ----------------------------------------------------------------------------------

export type EnginePhase = "loading" | "importing" | "ready" | "error" | "fallback";

/** The post's draft on this Mac, as the canvas tells about it. */
export type DraftNotice =
  /** Put back on the canvas when the post opened ("Vazgeç" drops it). */
  | { kind: "restored"; savedAt: number; baseVersion: number }
  /**
   * Kept but not applied: made on an older version, the post is locked, or the draft is another
   * engine's (`engine`: opened there) — Taslağı aç / Sil.
   */
  | {
      kind: "offer";
      savedAt: number;
      baseVersion: number;
      reason: "older" | "locked" | "engine";
      engine?: EditorEngine;
    };

export interface EngineSessionState {
  phase: EnginePhase;
  error: string | null;
  /** The version the open document is of. */
  version: number | null;
  /** The canvas differs from its version. */
  dirty: boolean;
  /** A version is being created. */
  saving: boolean;
  saveError: string | null;
  /** When this session last created a version. */
  lastSavedAt: number | null;
  /** When the draft was last written on this Mac. */
  draftSavedAt: number | null;
  /** Things to tell once (pictures that did not load, fallbacks). */
  warnings: string[];
  /** The canvas refuses edits (the workspace's lock, a draft waiting for an answer). */
  readOnly: boolean;
  /** Why the canvas can't become a version as it is, or null. */
  blocker: string | null;
  draft: DraftNotice | null;
  /** A newer version arrived while the canvas had unsaved edits (E4). */
  incoming: { version: number } | null;
  /** The document could not be opened: the version's renders, read only. */
  fallback: { message: string; images: { src: string; width: number; height: number }[] } | null;
}

/** The open version's document over time (WecraPostSession, HtmlPostSession, …). */
export interface EngineSession {
  subscribe(listener: () => void): () => void;
  getState(): EngineSessionState;
  /** The view is (back) on screen / gone (React strict mode mounts twice). */
  activate(): void;
  dispose(): void;
  /** The post is being left: unsaved edits become a version (else they stay the draft). */
  close(): Promise<void>;
  /**
   * The shell moves to another engine's version (E13): unsaved edits go to the draft, no version
   * is made (absent: `close`).
   */
  park?(): Promise<void>;
  /** Forgets the newer version waiting for the user (it opens in another engine instead). */
  dropIncoming?(): unknown;
  /** Shows `version` (a newer one waits while the canvas has unsaved edits: E4). */
  open(version: ContentVersion): Promise<void>;
  /** Opens `version` again (after an error). */
  reopen(version: ContentVersion): Promise<void>;
  /** The workspace's lock (E3). */
  setReadOnly(locked: boolean): void;
  /** Creates a version now (false: not saved, the reason is in `saveError`). */
  save(note?: string): Promise<boolean>;
  /** Unsaved edits made a version (true also when there were none). */
  flush(): Promise<boolean>;
  /** The draft, now / without waiting (the page unloads). */
  writeDraft(): Promise<void>;
  saveDraftSync(): void;
  discardDraft(): Promise<void>;
  openDraft(): Promise<void>;
  deleteDraft(): Promise<void>;
  dismissDraftNotice(): void;
  resolveIncoming(choice: "mine" | "theirs"): Promise<boolean>;
}

// --- what the shell puts in its places -----------------------------------------------------------------

export interface EngineAdapter {
  engine: EditorEngine;
  session: EngineSession;
  state: EngineSessionState;
  /** The editable document is up (Wecra's editor, the HTML document). */
  ready: boolean;
  /** The centre column's canvas (fills it). */
  renderCanvas(): ReactNode;
  /** Handlers on the centre column (drops of Medya pictures and files). */
  columnProps?: HTMLAttributes<HTMLDivElement>;
  /** Over the canvas, after the shell's notices (Wecra's import report). */
  renderOverlay?(): ReactNode;
  /**
   * The dock (`dock(layers)` draws it with the chat's scope) and whatever must live in the
   * engine's scope next to it (Wecra's tool follower).
   */
  renderScoped(dock: (layers: ChatLayers) => ReactNode): ReactNode;
  /** The sidebar's Katmanlar body. */
  renderLayers(): ReactNode;
  /** The Tasarım tab. */
  renderDesign(): ReactNode;
  /** The dock's tools on Düzenle (shown when the canvas is editable). */
  renderTools(): ReactNode;
  /** The panel header's view menu (zoom …) on Tasarım. */
  renderPanelHeader?(): ReactNode;
  /** A layer the chat may be pointed at (`@`, the selection). */
  describe(key: string): ScopeLayer | null;
  /** Kontroller's "Göster": selects the layer (else the slide) and shows it. */
  showCheck(ref: CheckRef, slideHtml: string | null): boolean;
  /** Why unsaved edits / the shown version can't be saved / approved, that the engine knows. */
  blockers: { dirty: string | null; version: string | null };
  /**
   * What the engine warns about without blocking anything (the HTML / SVG canvases' missing
   * fonts): the title bar's warning, as a blocker shows.
   */
  warning?: string | null;
  /** What the status pill says while the document opens. */
  openingText: string;
}

// --- the shared document model (HTML now; SVG and code next) ---------------------------------------

export type LayerKind = "text" | "image" | "slot" | "logo" | "shape" | "group";

export const LAYER_KIND_LABEL: Record<LayerKind, string> = {
  text: "metin",
  image: "görsel",
  slot: "görsel yuvası",
  logo: "logo",
  shape: "şekil",
  group: "grup",
};

export interface LayerNode {
  /** Unique in the document (all slides): what selection, the chat and edits name. */
  key: string;
  slide: number;
  /** The row's name (a text's words, else its layer id or kind). */
  name: string;
  kind: LayerKind;
  /** The design contract's `data-layer` id (what the checks and the AI name), if any. */
  layerId: string | null;
  role: string | null;
  hidden: boolean;
  /** An image slot that holds a picture. */
  filled?: boolean;
  children: LayerNode[];
}

export interface SlideNode {
  index: number;
  /** "Kare 1" */
  name: string;
  width: number;
  height: number;
  layers: LayerNode[];
}

/** A shadow as the Design panel edits it (box or text). */
export interface ShadowValue {
  x: number;
  y: number;
  blur: number;
  spread: number;
  color: string;
}

/**
 * What the Design panel shows and sets. Lengths are artboard px, angles degrees, opacity 0–100,
 * line height and letter spacing in % of the font size, filter amounts in %.
 */
export interface PropertyValues {
  x?: number;
  y?: number;
  width?: number;
  height?: number;
  rotation?: number;
  opacity?: number;
  radius?: number;
  blendMode?: string;
  /** Solid fill (a text's colour; a box's background): "#RRGGBB" or a brand token's `var()`. */
  fill?: string | null;
  /** The background as CSS when it isn't one colour (gradients). */
  fillCss?: string | null;
  strokeColor?: string | null;
  strokeWidth?: number;
  strokeStyle?: string;
  shadow?: ShadowValue | null;
  blur?: number;
  backdropBlur?: number;
  brightness?: number;
  contrast?: number;
  saturate?: number;
  grayscale?: number;
  fontFamily?: string;
  fontWeight?: number;
  fontSize?: number;
  /** null: the font's own ("normal"). */
  lineHeight?: number | null;
  letterSpacing?: number;
  textAlign?: string;
  textTransform?: string;
  italic?: boolean;
  objectFit?: string;
}

export type PropertyKey = keyof PropertyValues;

/** The brand token a value comes from (`var(--color-x)` → "x"), for the quick picks. */
export type PropertyTokens = Partial<Record<"fill" | "strokeColor" | "fontFamily", string>>;

export interface PropertyRead {
  values: PropertyValues;
  tokens: PropertyTokens;
}

export interface DocumentSnapshot {
  /** Bumped by every change (edits, undo, a reload). */
  revision: number;
  slides: SlideNode[];
  selection: readonly string[];
  canUndo: boolean;
  canRedo: boolean;
  /** The label of the step undo / redo would take. */
  undoLabel: string | null;
  redoLabel: string | null;
  /** The text layer being typed into on the canvas. */
  editing: string | null;
}

export type Arrange = "forward" | "backward" | "front" | "back";
export type NewLayerKind = "text" | "shape" | "image";

/** What an engine's document can do besides editing its layers (absent: everything). */
export interface DocumentAbilities {
  /** New text / shape / picture layers. */
  add?: boolean;
  duplicate?: boolean;
  /** Bring forward / send backward. */
  arrange?: boolean;
  remove?: boolean;
  /** Pictures into slots and picture layers. */
  images?: boolean;
}

/** An engine's document as the shared panels edit it. */
export interface EditableDocument {
  /** The toolbar and the keys leave out what the document can't do. */
  readonly can?: DocumentAbilities;
  subscribe(listener: () => void): () => void;
  getSnapshot(): DocumentSnapshot;
  layer(key: string): LayerNode | null;
  /** Whether the Design panel shows `property` for `layer`. */
  supports(property: PropertyKey, layer: LayerNode): boolean;
  /** The layer's current values (as drawn, when the canvas can measure). */
  read(key: string): PropertyRead;
  select(keys: readonly string[]): void;
  /** Sets properties on layers: one undo step. */
  set(keys: readonly string[], values: PropertyValues, label?: string): void;
  /** Moves layers by artboard px (`coalesce`: nudges merge into one step). */
  moveBy(keys: readonly string[], dx: number, dy: number, options?: { coalesce?: boolean }): void;
  setHidden(key: string, hidden: boolean): void;
  remove(keys: readonly string[]): void;
  /** The copies' keys (selected). */
  duplicate(keys: readonly string[]): string[];
  arrange(keys: readonly string[], to: Arrange): void;
  /** A picture for an image (replaced) or a slot (filled): its `/media/…` source. */
  placeImage(key: string, src: string, alt?: string): void;
  clearSlot(key: string): void;
  /** A new layer on `slide` (its key, selected). */
  addLayer(slide: number, kind: NewLayerKind, options?: { src?: string; alt?: string }): string;
  undo(): void;
  redo(): void;
}
