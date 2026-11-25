// The HTML engine's adapter for PostWorkspaceShell: opens an HTML version in its own live iframe
// canvas (html/canvas.tsx) with the shared layers, Design panel, toolbar and zoom menu — never
// converting to Wecra unless the user clicks "Wecra'da düzenle (dönüştür)".
import type { CheckRef, Content, ContentVersion } from "@studio/contract";
import { useCallback, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { Button } from "../../../components/ui/controls.tsx";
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
import type { RenderKit } from "../model/brand-kit.ts";
import { type Insets, postPreset, safeAreasByDefault } from "../wecra/safe-areas.ts";
import { type ChatLayer, type ChatLayers, NO_LAYERS } from "../wecra/scope.ts";
import { type CanvasHandle, HtmlCanvas, type ZoomValue } from "./canvas.tsx";
import { HtmlPostSession } from "./session.ts";

const CANVAS_INSETS = { left: 24, bottom: 68 };

function flattenLayers(nodes: readonly LayerNode[], out: LayerNode[] = []): LayerNode[] {
  for (const n of nodes) {
    out.push(n);
    if (n.children.length) flattenLayers(n.children, out);
  }
  return out;
}

function useDocumentChatLayers(doc: EditableDocument | null): ChatLayers {
  const snap = useSyncExternalStore(
    doc ? doc.subscribe : () => () => {},
    doc ? doc.getSnapshot : () => null,
  );
  return useMemo<ChatLayers>(() => {
    if (!doc || !snap) return NO_LAYERS;
    const all: ChatLayer[] = [];
    for (const s of snap.slides) {
      for (const l of flattenLayers(s.layers)) {
        all.push({
          key: l.key,
          label: l.name,
          detail: s.name,
        });
      }
    }
    return {
      selection: snap.selection,
      label: (key) => doc.layer(key)?.name ?? key,
      search: (query) => {
        const q = query.trim().toLowerCase();
        if (!q) return all.slice(0, 20);
        return all
          .filter(
            (item) =>
              item.label.toLowerCase().includes(q) ||
              item.detail.toLowerCase().includes(q) ||
              item.key.toLowerCase().includes(q),
          )
          .slice(0, 20);
      },
      deselect: (key) => doc.select(snap.selection.filter((k) => k !== key)),
    };
  }, [doc, snap]);
}

function ScopedHtmlDock({
  doc,
  dock,
}: {
  doc: EditableDocument | null;
  dock: (layers: ChatLayers) => React.ReactNode;
}) {
  const layers = useDocumentChatLayers(doc);
  return <>{dock(layers)}</>;
}

export interface UseHtmlAdapterOptions {
  content: Content;
  version: ContentVersion | null;
  editor: PostEditor;
  kit: RenderKit;
  draftMs?: number;
  onEditIntent(): void;
  /** "Wecra'da düzenle (dönüştür)": the version to open on Wecra (the one a save just made). */
  onConvertToWecra(versionId: string): void;
}

export function useHtmlAdapter(options: UseHtmlAdapterOptions): EngineAdapter {
  const { content, version, editor, kit, draftMs, onEditIntent, onConvertToWecra } = options;
  const api = useApi();
  const latest = useRef({ content, editor });
  latest.current = { content, editor };

  const [session] = useState(
    () =>
      new HtmlPostSession({
        api,
        content: () => latest.current.content,
        refresh: () => latest.current.editor.refresh(),
        drafts: bridge().drafts ?? null,
        report: (message) => useAppStore.getState().showToast({ message, tone: "danger" }),
        ...(draftMs !== undefined ? { draftMs } : {}),
      }),
  );
  const state = useSyncExternalStore(session.subscribe, session.getState);
  const doc = state.document;

  const [zoom, setZoom] = useState<ZoomValue>("fit");
  const [effectiveZoom, setEffectiveZoom] = useState(1);
  const [safeAreas, setSafeAreas] = useState(() => safeAreasByDefault(content.type));
  const [currentSlide, setCurrentSlide] = useState(0);
  const canvasHandle = useRef<CanvasHandle | null>(null);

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
    (ref: CheckRef, _slideHtml: string | null): boolean => {
      if (!doc || ref.slide === null) return false;
      const snap = doc.getSnapshot();
      const slide = snap.slides[ref.slide];
      if (!slide) return false;
      const all = flattenLayers(slide.layers);
      const match = ref.layer ? all.find((l) => l.layerId === ref.layer) : null;
      if (match) {
        doc.select([match.key]);
        canvasHandle.current?.reveal({ key: match.key, slide: ref.slide });
        return true;
      }
      canvasHandle.current?.reveal({ slide: ref.slide });
      return true;
    },
    [doc],
  );

  const handleConvert = useCallback(() => {
    void (async () => {
      if (session.getState().dirty && !(await session.flush())) return;
      // The version the canvas shows now: the one the save made, else the one opened (E12).
      const id = session.versionId ?? version?.id;
      if (id) onConvertToWecra(id);
    })();
  }, [session, onConvertToWecra, version?.id]);

  // The post's pictures: slots, Medya drops, the brand's logo, "Görsel ekle" (E14).
  const assets = useMemo<DocumentAssetsContext | null>(
    () =>
      doc
        ? {
            doc,
            brandId: content.brandId,
            kit,
            readOnly: state.readOnly,
            notify: (message, tone) =>
              useAppStore
                .getState()
                .showToast({ message, tone: tone === "error" ? "danger" : "default" }),
          }
        : null,
    [doc, content.brandId, kit, state.readOnly],
  );
  const drop = useDocumentDrop(assets, (x, y) => canvasHandle.current?.hitAt(x, y) ?? null);
  const picker = useImagePicker(assets, currentSlide);

  // Fonts the slides name that the renderer lacks (E14): warned, not blocking.
  const markup = useMemo<MarkupSource | null>(
    () =>
      doc
        ? {
            subscribe: doc.subscribe,
            slides: () => Array.from({ length: doc.slideCount }, (_, i) => doc.html(i)),
          }
        : null,
    [doc],
  );
  const missingFonts = useDocumentMissingFonts(markup, kit.css);
  const fontWarning = documentMissingFontMessage(missingFonts);

  const convertHeader = (
    <div className="flex items-center justify-between gap-2 border-b border-hairline px-3.5 py-2 text-footnote text-fg-3">
      <span>HTML motoru</span>
      <Button size="sm" variant="ghost" disabled={state.saving} onClick={handleConvert}>
        Wecra'da düzenle (dönüştür)
      </Button>
    </div>
  );

  return {
    engine: "html",
    session,
    state,
    ready: state.phase === "ready" && doc !== null,
    columnProps: drop,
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
    renderCanvas: () =>
      doc ? (
        <HtmlCanvas
          doc={doc}
          kit={kit}
          readOnly={state.readOnly}
          zoom={zoom}
          onZoom={onZoomChange}
          insets={CANVAS_INSETS}
          safeArea={safeAreas ? safeArea : null}
          onEditIntent={onEditIntent}
          onSlide={onSlide}
          handle={canvasHandle}
        />
      ) : null,
    renderScoped: (dock) => <ScopedHtmlDock doc={doc} dock={dock} />,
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
            header={convertHeader}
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
    openingText: "HTML tasarım açılıyor…",
  };
}
