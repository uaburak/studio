// The Wecra engine's adapter for PostWorkspaceShell: wraps WecraPostSession and Wecra's own
// canvas, layers, Design panel, toolbar, zoom menu, asset drops, safe areas and font blockers.
import type { CheckRef, Content, ContentVersion } from "@studio/contract";
import {
  type ReactNode,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import type { EditorController } from "@/editor/controller";
import { useSelection, useTool } from "@/engine/hooks";
import { useApi } from "../../../lib/api.ts";
import { bridge } from "../../../lib/bridge.ts";
import { useAppStore } from "../../../state/app-store.ts";
import type { EditorSnapshot, PostEditor } from "../../post-detail/editor.ts";
import type { EditorEngine, EngineAdapter } from "../adapter/types.ts";
import type { RenderKit } from "../model/brand-kit.ts";
import { AssetsPanel, type CanvasAssetsContext, useCanvasDrop } from "../ui/canvas-assets.tsx";
import { ImportReport } from "../ui/import-report.tsx";
import { installEditorAiBridge, setEditorAiContext } from "./ai-bridge.ts";
import { rememberAsset } from "./assets.ts";
import { prepareBrandStyles } from "./brand-styles.ts";
import { installStudioFonts } from "./fonts.ts";
import {
  WecraDesignPanel,
  WecraEditor,
  WecraLayers,
  WecraScope,
  WecraToolbar,
  WecraZoomMenu,
} from "./host.tsx";
import { showCheck } from "./locate.ts";
import { missingFontMessage, useCanvasMissingFonts, versionMissingFonts } from "./missing-fonts.ts";
import { attachSafeAreas, initSafeAreas, postPreset, safeAreasByDefault } from "./safe-areas.ts";
import { type ChatLayers, describeNode, NO_LAYERS, useChatLayers } from "./scope.ts";
import { WecraPostSession } from "./session.ts";

const CANVAS_INSETS = { left: 24, bottom: 68 };

function ToolFollower({ ed, onEdit }: { ed: EditorController; onEdit(): void }) {
  const tool = useTool(ed.store);
  const last = useRef(tool);
  useEffect(() => {
    if (last.current !== tool) onEdit();
    last.current = tool;
  }, [tool, onEdit]);
  return null;
}

function SlideFollower({ ed, onSlide }: { ed: EditorController; onSlide(index: number): void }) {
  const selection = useSelection(ed.store).refs;
  useEffect(() => {
    const first = selection[0];
    if (!first || ed.engine.destroyed) return;
    const node = describeNode(ed, first);
    if (node) onSlide(node.slide);
  }, [ed, selection, onSlide]);
  return null;
}

function WithChatLayers({
  ed,
  children,
}: {
  ed: EditorController;
  children: (layers: ChatLayers) => ReactNode;
}) {
  return <>{children(useChatLayers(ed))}</>;
}

export interface UseWecraAdapterOptions {
  engine: EditorEngine;
  content: Content;
  version: ContentVersion | null;
  snapshot: EditorSnapshot;
  editor: PostEditor;
  kit: RenderKit;
  kitReady: boolean;
  draftMs?: number;
  notify: (message: string, tone?: "error" | "notice") => void;
  onEditIntent(): void;
}

export function useWecraAdapter(options: UseWecraAdapterOptions): EngineAdapter {
  const {
    engine,
    content,
    version,
    snapshot,
    editor,
    kit,
    kitReady,
    draftMs,
    notify,
    onEditIntent,
  } = options;
  const api = useApi();
  const latest = useRef({ content, kit, editor });
  latest.current = { content, kit, editor };

  // Wecra's AI image tools (Alanı düzelt, Katmanlara ayır) as Studio jobs for this post's brand
  // (ai-bridge.ts): the bridge before Wecra's editor mounts, the post while it is open.
  installEditorAiBridge();
  useEffect(
    () => setEditorAiContext({ api, brandId: content.brandId, contentId: content.id }),
    [api, content.brandId, content.id],
  );

  const [session] = useState(
    () =>
      new WecraPostSession({
        api,
        content: () => latest.current.content,
        kit: () => latest.current.kit,
        refresh: () => latest.current.editor.refresh(),
        drafts: bridge().drafts ?? null,
        report: (message) => useAppStore.getState().showToast({ message, tone: "danger" }),
        prepare: (ed) => prepareBrandStyles(ed, latest.current.kit),
        ...(draftMs !== undefined ? { draftMs } : {}),
      }),
  );
  const ws = useSyncExternalStore(session.subscribe, session.getState);
  const ed = ws.editor;

  // The brand's fonts for Wecra's text engine, before a document opens.
  const fontsFor = useRef<object | null>(null);
  if (kitReady && fontsFor.current !== kit) {
    fontsFor.current = kit;
    installStudioFonts(kit);
  }

  // Safe areas over the slides (the checks' insets): on by default for stories and Reels.
  const firstSlide = version?.slides[0];
  const safeArea = postPreset(
    content.type,
    content.targetPlatforms,
    firstSlide ? { width: firstSlide.width, height: firstSlide.height } : null,
  ).safeArea;
  const safeKey = JSON.stringify(safeArea);
  useEffect(() => {
    if (!ed) return;
    initSafeAreas(ed, safeAreasByDefault(content.type));
    return attachSafeAreas(ed, JSON.parse(safeKey));
  }, [ed, content.type, safeKey]);

  // Image slots, Medya drops and the brand's logo (ui/canvas-assets.tsx).
  const assets: CanvasAssetsContext | null = useMemo(
    () =>
      ed
        ? {
            ed,
            brandId: content.brandId,
            kit,
            readOnly: ws.readOnly,
            notify,
            rememberAsset: (assetId, bytes) =>
              void rememberAsset(session.images, assetId, bytes).catch(() => {}),
          }
        : null,
    [ed, content.brandId, kit, ws.readOnly, notify, session],
  );
  const drop = useCanvasDrop(assets);

  // The import report belongs to the version imported (not to the versions saved from it).
  const [reportOf, setReportOf] = useState<number | null>(null);
  useEffect(() => {
    if (ws.importReport.length) setReportOf(ws.version);
  }, [ws.importReport]);

  const canvasMissing = useCanvasMissingFonts(ed);
  const versionMissing = useMemo(() => versionMissingFonts(snapshot.current), [snapshot.current]);
  const dirtyBlocker = missingFontMessage(canvasMissing);
  const versionBlocker = missingFontMessage(versionMissing);

  const describe = useCallback((key: string) => (ed ? describeNode(ed, key) : null), [ed]);

  const onShowCheck = useCallback(
    (ref: CheckRef, slideHtml: string | null) =>
      ed !== null && ref.slide !== null && showCheck(ed, ref, slideHtml),
    [ed],
  );

  return {
    engine,
    session,
    state: ws,
    ready: ws.phase === "ready" && ed !== null,
    columnProps: drop,
    renderCanvas: () =>
      session.source ? (
        <WecraEditor source={session.source} onReady={session.attach} insets={CANVAS_INSETS} />
      ) : null,
    renderOverlay: () =>
      ws.phase === "ready" && reportOf !== null && ws.version === reportOf && version ? (
        <ImportReport report={ws.importReport} versionKey={version.id} />
      ) : null,
    renderScoped: (dock) =>
      ed ? (
        <WecraScope ed={ed}>
          <ToolFollower ed={ed} onEdit={onEditIntent} />
          <SlideFollower ed={ed} onSlide={(index) => editor.setSlideIndex(index)} />
          <WithChatLayers ed={ed}>{dock}</WithChatLayers>
        </WecraScope>
      ) : (
        dock(NO_LAYERS)
      ),
    renderLayers: () =>
      ed ? (
        <WecraScope ed={ed}>
          <WecraLayers sidebar className="min-h-0 flex-1" />
        </WecraScope>
      ) : (
        <p className="px-5 pt-1 text-footnote text-fg-3">Katmanlar hazırlanıyor…</p>
      ),
    renderDesign: () =>
      ed ? (
        <WecraScope ed={ed}>
          {assets && <AssetsPanel {...assets} />}
          <WecraDesignPanel className="min-h-0 flex-1" />
        </WecraScope>
      ) : null,
    renderTools: () => (ed ? <WecraToolbar /> : null),
    renderPanelHeader: () =>
      ed ? (
        <WecraScope ed={ed}>
          <WecraZoomMenu />
        </WecraScope>
      ) : null,
    describe,
    showCheck: onShowCheck,
    blockers: { dirty: dirtyBlocker, version: versionBlocker },
    openingText:
      ws.phase === "importing" ? "Kareler Wecra katmanlarına aktarılıyor…" : "Tasarım açılıyor…",
  };
}
