// The code engine's adapter for PostWorkspaceShell: a Python-drawn post edited through its
// parameter map (CodeDocument + CodePostSession + CodeCanvas) with the shared layers, Design
// panel, toolbar (only what a program's layers can do: undo / redo) and zoom menu.
import type { CheckRef, Content, ContentVersion } from "@studio/contract";
import { useCallback, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { useApi } from "../../../lib/api.ts";
import { bridge } from "../../../lib/bridge.ts";
import { useAppStore } from "../../../state/app-store.ts";
import type { PostEditor } from "../../post-detail/editor.ts";
import { type BrandPicks, DocumentDesignPanel } from "../adapter/design-panel.tsx";
import { DocumentLayers } from "../adapter/layers-panel.tsx";
import { DocumentToolbar, ZoomMenu } from "../adapter/toolbar.tsx";
import { type EngineAdapter, LAYER_KIND_LABEL } from "../adapter/types.ts";
import type { ScopeLayer } from "../chat.ts";
import type { ZoomValue } from "../html/canvas.tsx";
import type { RenderKit } from "../model/brand-kit.ts";
import { ScopedDocumentDock } from "../svg/adapter.tsx";
import { type Insets, postPreset, safeAreasByDefault } from "../wecra/safe-areas.ts";
import { CodeCanvas, type CodeCanvasHandle } from "./canvas.tsx";
import { CodePostSession } from "./session.ts";

export interface UseCodeAdapterOptions {
  content: Content;
  version: ContentVersion | null;
  editor: PostEditor;
  kit: RenderKit;
  draftMs?: number;
  onEditIntent(): void;
}

export function useCodeAdapter(options: UseCodeAdapterOptions): EngineAdapter {
  const { content, version, editor, kit, draftMs, onEditIntent } = options;
  const api = useApi();
  const latest = useRef({ content, editor });
  latest.current = { content, editor };

  const [session] = useState(
    () =>
      new CodePostSession({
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
  const canvasHandle = useRef<CodeCanvasHandle | null>(null);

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
    (ref: CheckRef): boolean => {
      if (!doc || ref.slide === null) return false;
      const slide = doc.getSnapshot().slides[ref.slide];
      if (!slide) return false;
      const match = ref.layer ? slide.layers.find((l) => l.layerId === ref.layer) : null;
      if (match) doc.select([match.key]);
      canvasHandle.current?.reveal(ref.slide);
      return true;
    },
    [doc],
  );

  return {
    engine: "code",
    session,
    state,
    ready: state.phase === "ready" && doc !== null,
    renderCanvas: () =>
      doc ? (
        <CodeCanvas
          doc={doc}
          readOnly={state.readOnly}
          zoom={zoom}
          onZoom={onZoomChange}
          safeArea={safeAreas ? safeArea : null}
          progress={state.saving ? (state.progress ?? "Program yeniden çalışıyor…") : null}
          onEditIntent={onEditIntent}
          onSlide={onSlide}
          handle={canvasHandle}
        />
      ) : null,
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
      doc ? (
        <DocumentDesignPanel
          doc={doc}
          readOnly={state.readOnly}
          brand={brandPicks}
          header={
            <div className="border-b border-hairline px-3.5 py-2 text-footnote text-fg-3">
              Kod motoru · değişiklikler program yeniden çalışınca görünür (⌘S)
            </div>
          }
        />
      ) : null,
    renderTools: () => (doc ? <DocumentToolbar doc={doc} slide={currentSlide} /> : null),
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
    openingText: "Kod tasarımı açılıyor…",
  };
}
