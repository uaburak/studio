// The SVG engine's adapter for PostWorkspaceShell: SvgPostSession and SvgCanvas with the shared
// layers, Design panel, toolbar and zoom menu, and the post's pictures (slots, Medya drops, the
// brand's logo: adapter/document-assets.tsx).
import type { CheckRef, Content, ContentVersion } from "@studio/contract";
import { resolveUsage } from "@studio/design-kit/brand";
import { useCallback, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { useApi } from "../../../lib/api.ts";
import { bridge } from "../../../lib/bridge.ts";
import { useAppStore } from "../../../state/app-store.ts";
import type { PostEditor } from "../../post-detail/editor.ts";
import { type BrandPicks, DocumentDesignPanel } from "../adapter/design-panel.tsx";
import {
  type DocumentAssetsContext,
  DocumentAssetsPanel,
  useDocumentDrop,
  useImagePicker,
} from "../adapter/document-assets.tsx";
import { DocumentLayers } from "../adapter/layers-panel.tsx";
import { documentMissingFontMessage } from "../adapter/missing-fonts.ts";
import {
  type MarkupSource,
  MissingFontsNotice,
  useDocumentMissingFonts,
} from "../adapter/missing-fonts-notice.tsx";
import { DocumentToolbar, ZoomMenu } from "../adapter/toolbar.tsx";
import {
  type EditableDocument,
  type EngineAdapter,
  LAYER_KIND_LABEL,
  type LayerNode,
} from "../adapter/types.ts";
import type { ScopeLayer } from "../chat.ts";
import type { ZoomValue } from "../html/canvas.tsx";
import type { RenderKit } from "../model/brand-kit.ts";
import { type Insets, postPreset, safeAreasByDefault } from "../wecra/safe-areas.ts";
import { type ChatLayer, type ChatLayers, NO_LAYERS } from "../wecra/scope.ts";
import { SvgCanvas, type SvgCanvasHandle } from "./canvas.tsx";
import { SvgPostSession } from "./session.ts";

function flattenLayers(nodes: readonly LayerNode[], out: LayerNode[] = []): LayerNode[] {
  for (const n of nodes) {
    out.push(n);
    if (n.children.length) flattenLayers(n.children, out);
  }
  return out;
}

export function ScopedDocumentDock({
  doc,
  dock,
}: {
  doc: EditableDocument | null;
  dock: (layers: ChatLayers) => React.ReactNode;
}) {
  const snap = useSyncExternalStore(
    doc ? doc.subscribe : () => () => {},
    doc ? doc.getSnapshot : () => null,
  );
  const layers = useMemo<ChatLayers>(() => {
    if (!doc || !snap) return NO_LAYERS;
    const all: ChatLayer[] = [];
    for (const s of snap.slides)
      for (const l of flattenLayers(s.layers))
        all.push({ key: l.key, label: l.name, detail: s.name });
    return {
      selection: snap.selection,
      label: (key) => doc.layer(key)?.name ?? key,
      search: (query) => {
        const q = query.trim().toLowerCase();
        if (!q) return all.slice(0, 20);
        return all
          .filter(
            (i) =>
              i.label.toLowerCase().includes(q) ||
              i.detail.toLowerCase().includes(q) ||
              i.key.toLowerCase().includes(q),
          )
          .slice(0, 20);
      },
      deselect: (key) => doc.select(snap.selection.filter((k) => k !== key)),
    };
  }, [doc, snap]);
  return <>{dock(layers)}</>;
}

/** The brand's slot colour (an emptied slot's fill). */
function slotColor(kit: Pick<RenderKit, "tokens">): string | undefined {
  try {
    const token = kit.tokens.color[resolveUsage(kit.tokens).slotFill];
    const value = typeof token === "string" ? token : token?.value;
    return value ?? undefined;
  } catch {
    return undefined;
  }
}

export interface UseSvgAdapterOptions {
  content: Content;
  version: ContentVersion | null;
  editor: PostEditor;
  kit: RenderKit;
  draftMs?: number;
  onEditIntent(): void;
}

const toast = (message: string, tone?: "error" | "notice") =>
  useAppStore.getState().showToast({ message, tone: tone === "error" ? "danger" : "default" });

export function useSvgAdapter(options: UseSvgAdapterOptions): EngineAdapter {
  const { content, version, editor, kit, draftMs, onEditIntent } = options;
  const api = useApi();
  const latest = useRef({ content, editor, kit });
  latest.current = { content, editor, kit };

  const [session] = useState(
    () =>
      new SvgPostSession({
        api,
        content: () => latest.current.content,
        refresh: () => latest.current.editor.refresh(),
        drafts: bridge().drafts ?? null,
        report: (message) => toast(message, "error"),
        documentOptions: () => {
          const slotFill = slotColor(latest.current.kit);
          return slotFill ? { slotFill } : {};
        },
        ...(draftMs !== undefined ? { draftMs } : {}),
      }),
  );
  const state = useSyncExternalStore(session.subscribe, session.getState);
  const doc = state.document;

  const [zoom, setZoom] = useState<ZoomValue>("fit");
  const [effectiveZoom, setEffectiveZoom] = useState(1);
  const [safeAreas, setSafeAreas] = useState(() => safeAreasByDefault(content.type));
  const [currentSlide, setCurrentSlide] = useState(0);
  const canvasHandle = useRef<SvgCanvasHandle | null>(null);

  const firstSlide = version?.slides[0];
  const safeArea: Insets | null = postPreset(
    content.type,
    content.targetPlatforms,
    firstSlide ? { width: firstSlide.width, height: firstSlide.height } : null,
  ).safeArea;

  const brandPicks = useMemo<BrandPicks>(
    () => ({
      colors: kit.swatches.map((s) => ({ token: s.token, value: s.value })),
      fonts: kit.fonts.map((f) => ({ role: f.role, family: f.family })),
    }),
    [kit.swatches, kit.fonts],
  );

  const assets = useMemo<DocumentAssetsContext | null>(
    () =>
      doc ? { doc, brandId: content.brandId, kit, readOnly: state.readOnly, notify: toast } : null,
    [doc, content.brandId, kit, state.readOnly],
  );
  const drop = useDocumentDrop(assets, (x, y) => canvasHandle.current?.hitAt(x, y) ?? null);
  const picker = useImagePicker(assets, currentSlide);

  // Fonts the slides name that the renderer lacks (E14): warned, not blocking.
  const markup = useMemo<MarkupSource | null>(
    () => (doc ? { subscribe: doc.subscribe, slides: () => doc.currentSlides() } : null),
    [doc],
  );
  const missingFonts = useDocumentMissingFonts(markup, kit.css);
  const fontWarning = documentMissingFontMessage(missingFonts);

  const onZoomChange = useCallback((value: ZoomValue, effective: number) => {
    setZoom(value);
    setEffectiveZoom(effective);
  }, []);

  const onSlide = useCallback(
    (index: number) => {
      setCurrentSlide(index);
      editor.setSlideIndex(index);
    },
    [editor],
  );

  const describe = useCallback(
    (key: string): ScopeLayer | null => {
      const layer = doc?.layer(key);
      if (!layer) return null;
      return {
        slide: layer.slide,
        id: layer.layerId ?? layer.key,
        label: layer.name,
        kind: LAYER_KIND_LABEL[layer.kind],
      };
    },
    [doc],
  );

  const showCheck = useCallback(
    (ref: CheckRef): boolean => {
      if (!doc || ref.slide === null) return false;
      const slide = doc.getSnapshot().slides[ref.slide];
      if (!slide) return false;
      const match = ref.layer
        ? flattenLayers(slide.layers).find((l) => l.layerId === ref.layer)
        : null;
      if (match) doc.select([match.key]);
      canvasHandle.current?.reveal(ref.slide);
      return true;
    },
    [doc],
  );

  return {
    engine: "svg",
    session,
    state,
    ready: state.phase === "ready" && doc !== null,
    columnProps: drop,
    renderCanvas: () =>
      doc ? (
        <SvgCanvas
          doc={doc}
          kit={kit}
          readOnly={state.readOnly}
          zoom={zoom}
          onZoom={onZoomChange}
          safeArea={safeAreas ? safeArea : null}
          onEditIntent={onEditIntent}
          onSlide={onSlide}
          handle={canvasHandle}
        />
      ) : null,
    renderOverlay: () => (
      <>
        {state.phase === "ready" && (
          <MissingFontsNotice
            message={fontWarning}
            closeKey={`${content.id}\u0000${missingFonts.join("\u0000")}`}
          />
        )}
        {picker.dialog}
      </>
    ),
    renderScoped: (dock) => <ScopedDocumentDock doc={doc} dock={dock} />,
    renderLayers: () =>
      doc ? (
        <DocumentLayers
          doc={doc}
          readOnly={state.readOnly}
          onStartEdit={(key) => canvasHandle.current?.startEdit(key)}
        />
      ) : (
        <p className="px-5 pt-1 text-footnote text-fg-3">Katmanlar hazırlanıyor…</p>
      ),
    renderDesign: () =>
      doc && assets ? (
        <>
          <DocumentAssetsPanel {...assets} slide={currentSlide} />
          <DocumentDesignPanel
            doc={doc}
            readOnly={state.readOnly}
            brand={brandPicks}
            header={
              <div className="border-b border-hairline px-3.5 py-2 text-footnote text-fg-3">
                SVG motoru
              </div>
            }
          />
        </>
      ) : null,
    renderTools: () =>
      doc ? <DocumentToolbar doc={doc} slide={currentSlide} onAddImage={picker.open} /> : null,
    renderPanelHeader: () =>
      doc ? (
        <ZoomMenu
          zoom={effectiveZoom}
          onZoom={(next) => setZoom(next)}
          safeAreas={safeAreas}
          onSafeAreas={setSafeAreas}
        />
      ) : null,
    describe,
    showCheck,
    blockers: { dirty: null, version: null },
    warning: fontWarning,
    openingText: "SVG tasarım açılıyor…",
  };
}
