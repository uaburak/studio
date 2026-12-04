// The post's canvas on the iPhone ("Düzenle" in the post detail, WecraEditorViewController.swift):
// the Mac's own post editor stack — Wecra's EditorApp on the canvas (touch: Wecra's
// CanvasController takes taps, drags, handles and a two-finger pinch; its rail and panels are left
// out, embed.ts), Studio's WecraPostSession (session.ts) for everything a save is — and the
// phone's native chrome around it (toolbar, layer list, text sheet) talking to it through
// `editor.*` calls and `editor.state` / `editor.selection` messages.
//
// Same rules as the Mac (session.ts): an edit only marks the canvas unsaved and, a moment later,
// is written to the post's draft on this phone (no API call); "Kaydet" (and leaving the editor with
// changes) makes a `manual_edit` version — renders, pictures as assets, the bundle, checks —
// unless the frames don't fit the post or a font is missing (the draft keeps the edits); a draft
// made on an older version, or one of a locked post, is offered, never applied silently; read only
// (approved / scheduled until "Düzenle" is confirmed, publishing, published, an AI run) is Wecra's
// viewer mode. One difference, the server's rule: the phone sends `expectedCurrentVersion`, so a
// version that landed meanwhile answers 409 and the user picks "Benimkini kaydet" (the canvas on
// top of it) or "Yeni sürümü aç" (the edits stay a draft) — E4's question.
//
// Formatting from the phone's toolbar goes through Wecra's own tool surface, as the Mac's AI and
// panels do (no engine patching): `update_nodes` (a text's size and alignment, a hex fill),
// `apply_style` (a brand colour: the document's "Marka/<token>" style the Mac's brand-styles.ts
// made, so the layer stays linked to the kit), `place_image` (a picture of the brand's media into
// a layer, or as a new layer on a slide). Each call is one undo step. The safe areas are the Mac's
// too (safe-areas.ts: the engine's canvas chrome, never a layer, never saved).
import type { Content, ContentVersion } from "@studio/contract";
import { type Root, createRoot } from "react-dom/client";
import { runTool, type ToolEnv } from "@/editor/agents/mcpTools";
import type { EditorController } from "@/editor/controller";
import { pageFrames } from "@/editor/exporting";
import type { Draft, DraftsBridge } from "../../../desktop/src/shared/drafts.ts";
import type { RenderKit } from "@renderer/features/post-editor/model/brand-kit.ts";
import {
  brandStyles,
  prepareBrandStyles,
} from "@renderer/features/post-editor/wecra/brand-styles.ts";
import { WecraEditor } from "@renderer/features/post-editor/wecra/host.tsx";
import {
  canvasMissingFonts,
  missingFontMessage,
} from "@renderer/features/post-editor/wecra/missing-fonts.ts";
import {
  attachSafeAreas,
  initSafeAreas,
  type Insets,
  postPreset,
  safeAreaBands,
  safeAreasByDefault,
  safeAreasOn,
  toggleSafeAreas,
} from "@renderer/features/post-editor/wecra/safe-areas.ts";
import { WecraPostSession } from "@renderer/features/post-editor/wecra/session.ts";
import { ask, emit, fromBase64, HostError, toBase64 } from "./native.ts";
import { api, fetchAsset, prepareFonts } from "./render.ts";
import "./editor.css";

/** The phone's drafts: kept by the app (CanvasDraftStore.swift), one per post. */
const phoneDrafts: DraftsBridge = {
  async save(draft: Draft) {
    const { bundle, ...meta } = draft;
    await ask("drafts.save", { meta, bundle: toBase64(bundle) });
  },
  async load(contentId: string) {
    const answer = (await ask("drafts.load", { contentId })) as {
      meta: Omit<Draft, "bundle">;
      bundle: string;
    } | null;
    if (!answer) return null;
    return { ...answer.meta, bundle: fromBase64(answer.bundle) };
  },
  async remove(contentId: string) {
    await ask("drafts.remove", { contentId });
  },
};

/** The Mac's words for where a draft is kept, said for this phone. */
const onPhone = (text: string | null) =>
  text === null ? null : text.replaceAll("bu Mac'te", "bu iPhone'da").replaceAll("Bu Mac'te", "Bu iPhone'da");

interface Open {
  session: WecraPostSession;
  content: Content;
  root: Root;
  /** A newer version the user chose to save on top of ("Benimkini kaydet"). */
  allowOver: number | null;
  offs: (() => void)[];
  editor: EditorController | null;
  /** The brand kit the document opened with (its colours: the Biçim menu's picks). */
  kit: RenderKit;
  /** The post's safe-area insets (the checks' preset), once the editor is up. */
  insets: Insets | null;
}

let open: Open | null = null;

function status(e: unknown): number | undefined {
  return (e as { status?: number } | null)?.status;
}

let mounts = 0;

/** The session's document on Wecra's canvas (a new document is a new editor). */
function render(o: Open): void {
  const source = o.session.source;
  mounts++;
  o.root.render(
    source ? <WecraEditor key={mounts} source={source} onReady={o.session.attach} /> : null,
  );
}

/** The editor's state for the app (strings in Turkish, as shown). */
function stateOf(o: Open): Record<string, unknown> {
  const s = o.session.getState();
  const ed = s.editor;
  let missing: string[] = [];
  try {
    missing = ed && !ed.engine.destroyed ? canvasMissingFonts(ed) : [];
  } catch {
    missing = [];
  }
  return {
    // "ready" once Wecra's editor is up on the document (the session says ready a moment before).
    phase: s.phase === "ready" && (!ed || ed.engine.destroyed) ? "loading" : s.phase,
    error: onPhone(s.error),
    version: s.version,
    dirty: s.dirty,
    saving: s.saving,
    saveError: onPhone(s.saveError),
    lastSavedAt: s.lastSavedAt,
    draftSavedAt: s.draftSavedAt,
    warnings: s.warnings.map((w) => onPhone(w) ?? w),
    readOnly: s.readOnly,
    blocker: onPhone(s.blocker),
    draft: s.draft,
    incoming: s.incoming,
    missingFonts: missing,
    missingFontMessage: missingFontMessage(missing),
    safeAreas: ed && !ed.engine.destroyed ? safeAreasOn(ed) : false,
  };
}

const NODE_FIELDS = ["type", "name", "visible", "locked", "textData", "size"] as const;
/** What the Biçim menu shows for a selected layer (its size, alignment, fill). */
const STYLE_FIELDS = ["fontSize", "textAlignHorizontal", "fillPaints", "parentIndex"] as const;

interface Paint {
  type?: string;
  visible?: boolean;
  opacity?: number;
  color?: { r: number; g: number; b: number; a?: number };
}

interface RawNode {
  guid: string;
  type?: string;
  name?: string;
  visible?: boolean;
  locked?: boolean;
  textData?: { characters?: string };
  size?: { x: number; y: number };
  childIds?: string[];
  fontSize?: number;
  textAlignHorizontal?: string;
  fillPaints?: Paint[];
  parentIndex?: { guid?: string };
}

function readNodes(ed: EditorController, ids: readonly string[], style = false): RawNode[] {
  if (!ids.length) return [];
  const fields = style ? [...NODE_FIELDS, ...STYLE_FIELDS] : [...NODE_FIELDS];
  return (ed.engine.readNodes(ids, { childIds: true, fields }) as unknown as RawNode[]).map(
    (n) => ed.withRealType(n as never) as unknown as RawNode,
  );
}

function describe(n: RawNode) {
  return {
    id: n.guid,
    name: n.name ?? "",
    type: n.type ?? "",
    visible: n.visible !== false,
    locked: n.locked === true,
    ...(n.type === "TEXT" ? { characters: n.textData?.characters ?? "" } : {}),
    ...(n.size ? { width: Math.round(n.size.x), height: Math.round(n.size.y) } : {}),
  };
}

const hex = (c: Paint["color"]): string =>
  c
    ? `#${[c.r, c.g, c.b]
        .map((v) =>
          Math.round(Math.max(0, Math.min(1, v)) * 255)
            .toString(16)
            .padStart(2, "0"),
        )
        .join("")}`.toUpperCase()
    : "";

/** A selected layer with what the Biçim menu needs: its text size and alignment, its fill. */
function describeStyled(ed: EditorController, n: RawNode) {
  const shown = (n.fillPaints ?? []).filter((p) => p.visible !== false);
  const solid = shown.length === 1 && shown[0]?.type === "SOLID" ? hex(shown[0].color) : null;
  return {
    ...describe(n),
    ...(n.type === "TEXT"
      ? { fontSize: n.fontSize ?? null, textAlign: n.textAlignHorizontal ?? "LEFT" }
      : {}),
    fill: solid,
    hasImage: shown.some((p) => p.type === "IMAGE"),
    // A slide itself (a top-level frame of the page).
    top: n.parentIndex?.guid === ed.store.page,
  };
}

function selectionOf(ed: EditorController): Record<string, unknown>[] {
  return readNodes(ed, ed.engine.getSelection().refs, true).map((n) => describeStyled(ed, n));
}

const MAX_LAYERS = 600;
const MAX_DEPTH = 8;

/** The slides (the page's top-level frames) and their layers, depth first, as Layers shows them. */
function layerTree(ed: EditorController): Record<string, unknown>[] {
  const out: Record<string, unknown>[] = [];
  const walk = (ids: readonly string[], depth: number, slide: number) => {
    for (const n of readNodes(ed, ids)) {
      if (out.length >= MAX_LAYERS) return;
      out.push({ ...describe(n), depth, slide });
      // Layers lists the top of the stack first: children in reverse.
      if (n.childIds?.length && depth < MAX_DEPTH) walk([...n.childIds].reverse(), depth + 1, slide);
    }
  };
  pageFrames(ed).forEach((f, i) => walk([f.ref], 0, i + 1));
  return out;
}

function requireOpen(): Open & { editor: EditorController } {
  const o = open;
  const ed = o?.session.getState().editor;
  if (!o || !ed || ed.engine.destroyed) throw new HostError("Tuval açık değil.");
  return { ...o, editor: ed };
}

function requireEditable(): Open & { editor: EditorController } {
  const o = requireOpen();
  if (o.session.getState().readOnly) throw new HostError("Tuval salt okunur.");
  return o;
}

/** `editor.open {contentId, version?, readOnly}`: the version on the canvas (its draft, if any). */
export async function openEditor(params: Record<string, unknown>): Promise<Record<string, unknown>> {
  await closeEditor({ save: false });
  const contentId = String(params.contentId ?? "");
  if (!contentId) throw new HostError("contentId gerekli.");
  const content = await api.contents.get(contentId);
  const number =
    typeof params.version === "number" ? params.version : (content.currentVersion?.version ?? null);
  if (number === null) throw new HostError(`“${content.title}” postunun henüz tasarımı yok.`);
  const version = await api.contents.versions.get(contentId, number);
  if (version.editorDocument?.kind !== "wecra")
    throw new HostError("Bu sürüm tuvalde kaydedilmemiş (Wecra belgesi yok); Mac'te tuvalde aç.");
  const kit = await prepareFonts(content.brandId, 0);
  const container = document.getElementById("wecra-root");
  if (!container) throw new HostError("Sayfa hazır değil.");
  const o: Open = {
    session: null as unknown as WecraPostSession,
    content,
    root: createRoot(container),
    allowOver: null,
    offs: [],
    editor: null,
    kit,
    insets: null,
  };
  const versions = {
    get: api.contents.versions.get.bind(api.contents.versions),
    create: async (id: string, input: Parameters<typeof api.contents.versions.create>[1]) => {
      const expected = o.allowOver ?? o.session.getState().version ?? undefined;
      try {
        return await api.contents.versions.create(id, {
          ...input,
          ...(expected ? { expectedCurrentVersion: expected } : {}),
        });
      } catch (e) {
        if (status(e) !== 409) throw e;
        // Another version landed meanwhile (the server's rule): the user picks (E4).
        const head = await api.contents.get(id);
        const latest = head.currentVersion
          ? await api.contents.versions.get(id, head.currentVersion.version)
          : null;
        if (latest) setTimeout(() => void o.session.open(latest), 0);
        throw new Error(
          latest
            ? `Bu sırada v${latest.version} kaydedildi; değişikliklerin taslakta. “Benimkini kaydet” ya da “Yeni sürümü aç”.`
            : "Post bu sırada değişti; değişikliklerin taslakta.",
        );
      }
    },
  };
  o.session = new WecraPostSession({
    api: { assets: api.assets, jobs: api.jobs, contents: { versions } },
    content: () => o.content,
    kit: () => kit,
    refresh: async () => {
      o.content = await api.contents.get(contentId).catch(() => o.content);
      emit("editor.saved", { version: o.session.getState().version });
    },
    drafts: phoneDrafts,
    draftMs: 800,
    report: (message) => emit("editor.report", { message: onPhone(message) }),
    prepare: (ed) => prepareBrandStyles(ed, kit),
  });
  open = o;
  let lastSource: unknown = null;
  let lastEditor: EditorController | null = null;
  o.offs.push(
    o.session.subscribe(() => {
      if (open !== o) return;
      if (o.session.source !== lastSource) {
        lastSource = o.session.source;
        render(o);
      }
      const ed = o.session.getState().editor;
      if (ed !== lastEditor) {
        lastEditor = ed;
        o.editor = ed;
        if (ed) watch(o, ed);
      }
      emit("editor.state", stateOf(o));
    }),
  );
  o.session.setReadOnly(params.readOnly === true);
  await o.session.open(version);
  return { contentId, version: version.version, title: content.title, ...stateOf(o) };
}

/** The post's safe areas over its slides, as on the Mac (adapter.tsx): on for stories and Reels. */
function safeAreaInsets(o: Open, ed: EditorController): Insets {
  const first = pageFrames(ed)[0];
  const size = first
    ? (ed.engine.readNode(first.ref, { fields: ["size"] }) as { size?: { x: number; y: number } } | null)
        ?.size
    : undefined;
  const slide = size ? { width: Math.round(size.x), height: Math.round(size.y) } : null;
  return postPreset(o.content.type, o.content.targetPlatforms ?? [], slide).safeArea;
}

/** Selection and document changes of `ed` → the app (the layer list, the text button). */
function watch(o: Open, ed: EditorController): void {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const tell = () => {
    if (open !== o || ed.engine.destroyed) return;
    emit("editor.selection", { nodes: selectionOf(ed) });
  };
  try {
    o.insets = safeAreaInsets(o, ed);
    initSafeAreas(ed, safeAreasByDefault(o.content.type));
    o.offs.push(attachSafeAreas(ed, o.insets));
  } catch (e) {
    // The bands are a view aid: the canvas works without them.
    console.warn("safe areas:", e);
  }
  o.offs.push(ed.engine.onSelectionChanged(tell));
  o.offs.push(
    ed.engine.onDocumentChanged(() => {
      clearTimeout(timer);
      timer = setTimeout(() => {
        if (open !== o || ed.engine.destroyed) return;
        tell();
        emit("editor.changed", { state: stateOf(o) });
      }, 120);
    }),
  );
  tell();
}

/** `editor.close {save}`: leaves the post — as on the Mac, unsaved edits become a version (or stay a draft). */
export async function closeEditor(params: Record<string, unknown>): Promise<Record<string, unknown>> {
  const o = open;
  if (!o) return { closed: false };
  let saved = true;
  if (params.save !== false) {
    await o.session.close();
    saved = !o.session.getState().dirty;
  } else {
    await o.session.park();
  }
  const state = stateOf(o);
  open = null;
  for (const off of o.offs.splice(0)) off();
  o.session.dispose();
  o.root.unmount();
  return { closed: true, saved, ...state };
}

/** A user step around `fn` (one undo step, as an edit in Wecra's panels). */
function userEnv(ed: EditorController): ToolEnv {
  return {
    ed,
    write: (label, fn) => {
      ed.engine.txnBegin(label);
      try {
        fn();
      } finally {
        ed.engine.txnCommit();
      }
    },
  };
}

function toolError(result: { isError?: boolean; content: { type: string; text?: string }[] }) {
  if (!result.isError) return null;
  return result.content
    .filter((c) => c.type === "text")
    .map((c) => c.text ?? "")
    .join(" ")
    .slice(0, 400);
}

/** The first JSON object a tool answered (place_image: the new layer's id first). */
function toolJson(result: { content: { type: string; text?: string }[] }): Record<string, unknown> {
  for (const c of result.content) {
    if (c.type !== "text" || !c.text) continue;
    try {
      const parsed = JSON.parse(c.text) as unknown;
      if (parsed && typeof parsed === "object") return parsed as Record<string, unknown>;
    } catch {
      // the next one
    }
  }
  return {};
}

/** The layers a format call is for: the given ids, else the selection. */
function targets(ed: EditorController, p: Record<string, unknown>): string[] {
  const given = Array.isArray(p.ids) ? p.ids.map(String).filter(Boolean) : [];
  const ids = given.length ? given : [...ed.engine.getSelection().refs];
  if (!ids.length) throw new HostError("Önce bir katman seç.");
  return ids;
}

/** The slide (top-level frame) `id` is on, else null. */
function slideOf(ed: EditorController, id: string): string | null {
  const frames = new Set(pageFrames(ed).map((f) => f.ref));
  let at: string | null = id;
  for (let depth = 0; at && depth < 64; depth++) {
    if (frames.has(at)) return at;
    const node = ed.engine.readNode(at, { fields: ["parentIndex"] }) as {
      parentIndex?: { guid?: string };
    } | null;
    at = node?.parentIndex?.guid ?? null;
  }
  return null;
}

type Box = { ref: string; x: number; y: number; w: number; h: number };

function frameBoxes(ed: EditorController): Box[] {
  return pageFrames(ed).map((f) => {
    const n = ed.engine.readNode(f.ref, { fields: ["transform", "size"] }) as {
      transform?: { m02: number; m12: number };
      size?: { x: number; y: number };
    } | null;
    return {
      ref: f.ref,
      x: n?.transform?.m02 ?? 0,
      y: n?.transform?.m12 ?? 0,
      w: n?.size?.x ?? 0,
      h: n?.size?.y ?? 0,
    };
  });
}

/** The slide in the middle of the view (the one the user looks at), else the first. */
function slideInView(ed: EditorController): Box | null {
  const boxes = frameBoxes(ed);
  if (!boxes.length) return null;
  const canvas = (ed as unknown as { canvas?: HTMLCanvasElement }).canvas;
  const rect = canvas?.getBoundingClientRect();
  if (!rect || !rect.width || !rect.height) return boxes[0] ?? null;
  const c = ed.engine.screenToWorld(rect.width / 2, rect.height / 2);
  const distance = (b: Box) =>
    Math.hypot(Math.max(b.x - c.x, 0, c.x - (b.x + b.w)), Math.max(b.y - c.y, 0, c.y - (b.y + b.h)));
  return [...boxes].sort((a, b) => distance(a) - distance(b))[0] ?? null;
}

/** Layers a picture fills (Wecra's place_image on a layer): shapes and frames, not texts or slides. */
const IMAGE_FILLABLE = new Set([
  "RECTANGLE",
  "ROUNDED_RECTANGLE",
  "ELLIPSE",
  "FRAME",
  "REGULAR_POLYGON",
  "STAR",
  "VECTOR",
  "BOOLEAN_OPERATION",
]);

/** A picture's pixel size (its bytes decoded once, off the layout). */
async function pictureSize(bytes: Uint8Array): Promise<{ width: number; height: number }> {
  const bitmap = await createImageBitmap(new Blob([bytes as BlobPart]));
  const size = { width: bitmap.width, height: bitmap.height };
  bitmap.close();
  return size;
}

/**
 * `editor.style {ids?, fontSize?, textAlign?, fill?: {hex, token?}}`: one change of the Biçim
 * menu, one undo step. A brand colour links the layer to the kit's style ("Marka/<token>",
 * `apply_style`) when the document has it, else it is set as a solid (`update_nodes`).
 */
async function styleLayers(p: Record<string, unknown>): Promise<unknown> {
  const { editor: ed } = requireEditable();
  const ids = targets(ed, p);
  const env = userEnv(ed);
  const nodes = readNodes(ed, ids);
  const texts = nodes.filter((n) => n.type === "TEXT").map((n) => n.guid);
  const text: Record<string, unknown> = {};
  if (typeof p.fontSize === "number" && Number.isFinite(p.fontSize)) {
    text.fontSize = Math.max(1, Math.min(2000, Math.round(p.fontSize * 10) / 10));
  }
  if (typeof p.textAlign === "string") {
    const align = p.textAlign.toUpperCase();
    if (!["LEFT", "CENTER", "RIGHT", "JUSTIFIED"].includes(align))
      throw new HostError(`Hizalama yok: ${p.textAlign}`);
    text.textAlignHorizontal = align;
  }
  if (Object.keys(text).length) {
    if (!texts.length) throw new HostError("Yazı boyutu ve hizalama yalnızca metin katmanında.");
    const result = await runTool(env, "update_nodes", {
      updates: texts.map((nodeId) => ({ nodeId, ...text })),
    });
    const error = toolError(result);
    if (error) throw new HostError(`Biçim uygulanmadı: ${error}`);
  }
  const fill = p.fill as { hex?: unknown; token?: unknown } | undefined;
  if (fill && typeof fill.hex === "string") {
    const color = fill.hex.trim().toUpperCase();
    if (!/^#[0-9A-F]{6}$/.test(color)) throw new HostError(`Renk değil: ${fill.hex}`);
    const styleId =
      typeof fill.token === "string" ? brandStyles(ed).get(`color:${fill.token}`) : undefined;
    const result = styleId
      ? await runTool(env, "apply_style", { nodeIds: ids, slot: "fill", styleId })
      : await runTool(env, "update_nodes", {
          updates: ids.map((nodeId) => ({ nodeId, fills: color })),
        });
    const error = toolError(result);
    if (error) throw new HostError(`Renk uygulanmadı: ${error}`);
  }
  // The layers as they are now (the native menu's next values).
  return readNodes(ed, ids, true).map((n) => describeStyled(ed, n));
}

/**
 * `editor.placeImage {assetId, name?, mode: "replace" | "add", id?}`: a picture of the brand's
 * media on the canvas (Wecra's `place_image`): `replace` fills the layer `id` with it (a shape,
 * a frame, a picture's layer: its fill becomes the picture); `add` puts it as a new layer on the
 * slide of `id` (else the slide in view), centred, at most 60 % of the slide. Selected after.
 */
async function placeImage(p: Record<string, unknown>): Promise<unknown> {
  const { editor: ed } = requireEditable();
  const assetId = String(p.assetId ?? "");
  if (!assetId) throw new HostError("Görsel seçilmedi.");
  const mode = p.mode === "replace" ? "replace" : "add";
  const id = typeof p.id === "string" && p.id ? p.id : null;
  const bytes = await fetchAsset(assetId);
  if (bytes.length > 25 * 1024 * 1024)
    throw new HostError("Görsel 25 MB'tan büyük; daha küçük bir görsel seç.");
  const name = (typeof p.name === "string" && p.name.trim() ? p.name.trim() : "Görsel").slice(0, 120);
  const image = { data: toBase64(bytes), name, scaleMode: "FILL" };
  const env = userEnv(ed);
  if (mode === "replace") {
    const node = id ? readNodes(ed, [id])[0] : undefined;
    const frames = new Set(pageFrames(ed).map((f) => f.ref));
    if (!node || !IMAGE_FILLABLE.has(node.type ?? "") || frames.has(node.guid))
      throw new HostError("Görsel yalnızca bir şekil ya da görsel katmanına yerleşir; yeni katman olarak ekle.");
    const result = await runTool(env, "place_image", { ...image, nodeId: node.guid });
    const error = toolError(result);
    if (error) throw new HostError(`Görsel yerleşmedi: ${error}`);
    ed.engine.setSelection([node.guid]);
    return { mode, id: node.guid, selection: selectionOf(ed) };
  }
  const boxes = frameBoxes(ed);
  const on = id ? slideOf(ed, id) : null;
  const slide = (on ? boxes.find((b) => b.ref === on) : null) ?? slideInView(ed);
  if (!slide) throw new HostError("Görselin konacağı kare yok.");
  const size = await pictureSize(bytes);
  let width = slide.w * 0.6;
  let height = (width * size.height) / Math.max(1, size.width);
  if (height > slide.h * 0.6) {
    height = slide.h * 0.6;
    width = (height * size.width) / Math.max(1, size.height);
  }
  const result = await runTool(env, "place_image", {
    ...image,
    parentId: slide.ref,
    x: Math.round((slide.w - width) / 2),
    y: Math.round((slide.h - height) / 2),
    width: Math.round(width),
    height: Math.round(height),
  });
  const error = toolError(result);
  if (error) throw new HostError(`Görsel eklenmedi: ${error}`);
  const made = toolJson(result).nodeId;
  const created = typeof made === "string" ? made : null;
  if (created) ed.engine.setSelection([created]);
  return { mode, id: created, selection: selectionOf(ed) };
}

const handlers: Record<string, (p: Record<string, unknown>) => unknown> = {
  "editor.open": openEditor,
  "editor.close": closeEditor,
  "editor.state": () => (open ? stateOf(open) : null),
  "editor.undo": () => requireEditable().editor.engine.undo(),
  "editor.redo": () => requireEditable().editor.engine.redo(),
  "editor.layers": () => layerTree(requireOpen().editor),
  "editor.selection": () => selectionOf(requireOpen().editor),
  "editor.select": (p) => {
    const { editor: ed } = requireOpen();
    const ids = Array.isArray(p.ids) ? p.ids.map(String) : [];
    ed.engine.setSelection(ids);
    if (ids.length && p.zoom !== false) ed.engine.command("ZOOM_TO_SELECTION");
    return selectionOf(ed);
  },
  "editor.command": (p) => {
    const name = String(p.name ?? "");
    const allowed = new Set([
      "DELETE",
      "DUPLICATE",
      "ZOOM_TO_FIT",
      "ZOOM_TO_SELECTION",
      "BRING_FORWARD",
      "SEND_BACKWARD",
      "TOGGLE_VISIBLE",
      "SELECT_NONE",
    ]);
    if (!allowed.has(name)) throw new HostError(`Komut yok: ${name}`);
    const viewing = name.startsWith("ZOOM") || name === "SELECT_NONE";
    const { editor: ed } = viewing ? requireOpen() : requireEditable();
    return ed.engine.command(name as never) === 0;
  },
  "editor.setText": async (p) => {
    const { editor: ed } = requireEditable();
    const id = String(p.id ?? "");
    const characters = String(p.characters ?? "");
    const result = await runTool(userEnv(ed), "update_nodes", {
      updates: [{ nodeId: id, characters }],
    });
    const error = toolError(result);
    if (error) throw new HostError(`Metin değişmedi: ${error}`);
    return selectionOf(ed);
  },
  "editor.style": styleLayers,
  "editor.placeImage": placeImage,
  /** The brand kit's colours the document has as styles (Biçim → renk); none for the neutral kit. */
  "editor.kit": () => {
    // The post's kit (known once it opens; Wecra's editor may still be coming up).
    const o = open;
    if (!o || o.kit.mode !== "approved") return { colors: [] };
    const ed = o.session.getState().editor;
    const styles = ed && !ed.engine.destroyed ? brandStyles(ed) : new Map<string, string>();
    return {
      colors: o.kit.swatches.map((s) => ({
        token: s.token,
        hex: s.value.slice(0, 7).toUpperCase(),
        use: s.use,
        styleId: styles.get(`color:${s.token}`) ?? null,
      })),
    };
  },
  /** `editor.safeAreas {on?}`: the safe-area bands on or off (toggled without `on`); a view aid. */
  "editor.safeAreas": (p) => {
    const o = requireOpen();
    const ed = o.editor;
    const want = typeof p.on === "boolean" ? p.on : !safeAreasOn(ed);
    if (want !== safeAreasOn(ed)) toggleSafeAreas(ed);
    const bands = o.insets ? safeAreaBands(ed, o.insets).length : 0;
    return { on: safeAreasOn(ed), bands, insets: o.insets };
  },
  /** Tests: a layer as the Biçim menu reads it (its size, alignment, fill, picture). */
  "editor.inspect": (p) => {
    const { editor: ed } = requireOpen();
    const node = readNodes(ed, [String(p.id ?? "")], true)[0];
    return node ? describeStyled(ed, node) : null;
  },
  "editor.save": async (p) => {
    const o = requireOpen();
    const ok = await o.session.save(typeof p.note === "string" ? p.note : undefined);
    return { ok, ...stateOf(o) };
  },
  "editor.flushDraft": async () => {
    const o = open;
    if (!o) return null;
    await o.session.writeDraft(true);
    return stateOf(o);
  },
  "editor.setReadOnly": (p) => {
    const o = open;
    if (!o) return null;
    o.session.setReadOnly(p.readOnly === true);
    return stateOf(o);
  },
  "editor.resolveIncoming": async (p) => {
    requireOpen();
    // The open editor itself (requireOpen answers a copy): the version wrapper reads allowOver.
    const o = open as Open;
    const choice = p.choice === "mine" ? "mine" : "theirs";
    o.allowOver = choice === "mine" ? (o.session.getState().incoming?.version ?? null) : null;
    try {
      const ok = await o.session.resolveIncoming(choice);
      return { ok, ...stateOf(o) };
    } finally {
      o.allowOver = null;
    }
  },
  "editor.openDraft": async () => {
    const o = requireOpen();
    await o.session.openDraft();
    return stateOf(o);
  },
  "editor.deleteDraft": async () => {
    const o = requireOpen();
    await o.session.deleteDraft();
    return stateOf(o);
  },
  "editor.discardDraft": async () => {
    const o = requireOpen();
    await o.session.discardDraft();
    return stateOf(o);
  },
  "editor.dismissDraftNotice": () => {
    const o = requireOpen();
    o.session.dismissDraftNotice();
    return stateOf(o);
  },
  /**
   * Frame times while the camera pans and zooms for `ms` (what a pinch does): the page's
   * requestAnimationFrame intervals and the engine's own draw times (its frame telemetry).
   */
  "editor.measureFrames": async (p) => {
    const { editor: ed } = requireOpen();
    const ms = Math.min(10_000, Math.max(200, Number(p.ms ?? 1500)));
    const start = performance.now();
    const c0 = ed.engine.getCamera();
    ed.engine.frameTelemetry.reset();
    const deltas: number[] = [];
    let last = start;
    await new Promise<void>((resolve) => {
      const step = (t: number) => {
        deltas.push(t - last);
        last = t;
        const k = (t - start) / ms;
        ed.engine.setCamera({
          x: c0.x + Math.sin(k * Math.PI * 2) * 180,
          y: c0.y + Math.cos(k * Math.PI * 2) * 120,
          zoom: c0.zoom * (1 + 0.35 * Math.sin(k * Math.PI)),
        });
        if (t - start < ms) requestAnimationFrame(step);
        else resolve();
      };
      requestAnimationFrame(step);
    });
    ed.engine.setCamera(c0);
    const sorted = deltas.slice(1).sort((a, b) => a - b);
    const at = (q: number) => sorted[Math.min(sorted.length - 1, Math.floor(q * sorted.length))] ?? 0;
    const draw = ed.engine.frameTelemetry.report();
    return {
      frames: sorted.length,
      meanMs: Math.round((sorted.reduce((a, b) => a + b, 0) / Math.max(1, sorted.length)) * 10) / 10,
      p95Ms: Math.round(at(0.95) * 10) / 10,
      maxMs: Math.round((sorted[sorted.length - 1] ?? 0) * 10) / 10,
      over20ms: sorted.filter((d) => d > 20).length,
      engineFrames: draw.frame_count,
      engineMeanMs: Math.round(draw.mean_frame_ms * 100) / 100,
      engineMaxMs: Math.round(draw.max_frame_ms * 100) / 100,
    };
  },
  /**
   * Tests: a finger on the canvas (touch pointer events on Wecra's canvas element, as WebKit
   * sends them): a tap at a page point, or a drag from it by `dx`, `dy` CSS pixels.
   */
  "editor.simulateTouch": async (p) => {
    const { editor: ed } = requireOpen();
    const canvas = (ed as unknown as { canvas?: HTMLCanvasElement }).canvas;
    if (!canvas) throw new HostError("Tuval öğesi yok.");
    const world = p.world as { x: number; y: number };
    // Screen ↔ page under the camera now (screenToWorld is linear: two points give it).
    const a = ed.engine.screenToWorld(0, 0);
    const b = ed.engine.screenToWorld(100, 100);
    const scale = 100 / (b.x - a.x);
    const rect = canvas.getBoundingClientRect();
    const sx = rect.left + (world.x - a.x) * scale;
    const sy = rect.top + (world.y - a.y) * scale;
    const dx = Number(p.dx ?? 0);
    const dy = Number(p.dy ?? 0);
    const fire = (type: string, x: number, y: number, buttons: number) => {
      const event = new PointerEvent(type, {
        pointerId: 7,
        pointerType: "touch",
        isPrimary: true,
        clientX: x,
        clientY: y,
        button: 0,
        buttons,
        pressure: buttons ? 0.5 : 0,
        bubbles: true,
        cancelable: true,
      });
      try {
        canvas.dispatchEvent(event);
      } catch {
        // pointer capture of a synthetic pointer: the engine got the event
      }
    };
    const frame = () => new Promise((r) => requestAnimationFrame(() => r(null)));
    fire("pointerdown", sx, sy, 1);
    await frame();
    const steps = dx || dy ? 8 : 0;
    for (let i = 1; i <= steps; i++) {
      fire("pointermove", sx + (dx * i) / steps, sy + (dy * i) / steps, 1);
      await frame();
    }
    fire("pointerup", sx + dx, sy + dy, 0);
    await frame();
    return { scale, selection: selectionOf(ed) };
  },
  /** Tests: a layer's position on its parent (`transform` m02 / m12). */
  "editor.position": (p) => {
    const { editor: ed } = requireOpen();
    const node = ed.engine.readNode(String(p.id ?? ""), { fields: ["transform"] }) as {
      transform?: { m02: number; m12: number };
    } | null;
    return node?.transform ? { x: node.transform.m02, y: node.transform.m12 } : null;
  },
  /** The canvas's slides as the version would get them (PNG 2x), to share. */
  "editor.exportSlides": async () => {
    const o = requireOpen();
    const slides = await o.session.exportSlides();
    return slides.map((s) => ({ name: s.name, width: s.pixelWidth, height: s.pixelHeight, png: toBase64(s.png) }));
  },
};

export const editorHandlers = handlers;

/** Used by tests: is a canvas open, and how many frames does it have. */
export function editorInfo(): Record<string, unknown> {
  const ed = open?.session.getState().editor;
  return { open: !!open, frames: ed && !ed.engine.destroyed ? pageFrames(ed).length : 0 };
}

export type { ContentVersion };
