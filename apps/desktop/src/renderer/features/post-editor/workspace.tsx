// The open post, inside the app's layout (as an app mode, not a screen):
// the centre column hosts the active engine's canvas (Wecra for Wecra documents and converted
// versions, the live HTML iframe canvas for HTML versions, read-only Wecra for SVG/code until
// Wave B), with one floating dock at its bottom (engine tools or the post's message box, with the
// Sohbet / Düzenle switch). The sidebar keeps its navigation and shows the engine's Katmanlar
// under it. The right panel becomes the post's panel (Düzenle: Tasarım · Açıklama · Kontroller;
// Sohbet: the post's conversation) and the top bar shows the post (title, state, versions, save
// state, Onayla, Zamanla).
//
// Each engine plugs into this shell through `EngineAdapter` (adapter/types.ts): Wecra
// (wecra/adapter.tsx), HTML (html/adapter.tsx), SVG (svg/adapter.tsx) and code (code/adapter.tsx).
// Every version opens in its own engine; "Wecra'da düzenle (dönüştür)" moves an HTML version to
// Wecra on demand (remembered on this Mac). The shell stays mounted across engines (its chat, the
// version list): only the adapter changes, and the edits of the engine left stay as the draft.
// Edit locks (edit-lock.ts), drafts, incoming version notices (E4) and approvals work identically
// across every engine.
import type { Content } from "@studio/contract";
import {
  type ReactNode,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import {
  Button,
  cn,
  IconButton,
  SegmentedControl,
  Spinner,
  type TagTone,
} from "../../components/ui/controls.tsx";
import { ConfirmDialog } from "../../components/ui/dialog.tsx";
import { IconClose, IconWarning } from "../../components/ui/icons.tsx";
import type { MenuEntry } from "../../components/ui/menu.tsx";
import { describeError, useApi } from "../../lib/api.ts";
import { registerAppFlush } from "../../lib/app-flush.ts";
import { chatMentionCandidates } from "../../lib/composer.ts";
import { noteCanvasNavKey } from "../../lib/nav-gestures.ts";
import { useAppStore } from "../../state/app-store.ts";
import { useJobsSnapshot } from "../../state/studio.tsx";
import { useMentionCandidates } from "../mentions/mentions-data.ts";
import type { RevokeControl } from "../post-detail/approval-heart.tsx";
import {
  activeVersion,
  approveBlocker,
  canApprove,
  changesVersion,
  type EditorSnapshot,
  isViewingCurrent,
  type PostEditor,
} from "../post-detail/editor.ts";
import { blankCanvasJob } from "../posts/blank-canvas.ts";
import { failureText } from "../posts/failure.ts";
import { adapterFor, editorEngineOf } from "./adapter/engine.ts";
import type {
  DraftNotice,
  EditorEngine,
  EngineAdapter,
  EngineSessionState,
} from "./adapter/types.ts";
import { usePostChat } from "./chat.ts";
import { useCodeAdapter } from "./code/adapter.tsx";
import { type RenderKitState, useRenderKitState } from "./data.ts";
import {
  activeVersionJob,
  type EditLock,
  editLock,
  latestFailedVersionJob,
  unlockWarning,
} from "./edit-lock.ts";
import { useHtmlAdapter } from "./html/adapter.tsx";
import { markEditorOpen } from "./open-timing.ts";
import { InSlot, registerWorkspaceFlush } from "./slots.tsx";
import { useSvgAdapter } from "./svg/adapter.tsx";
import { CaptionPanel } from "./ui/caption-panel.tsx";
import { ChatHeader, ChatPanel } from "./ui/chat-panel.tsx";
import { CanvasChecks, useCheckFailures } from "./ui/checks-tab.tsx";
import { ChatInput, type ChatInputHandle, ModeDock } from "./ui/mode-dock.tsx";
import { SidebarLayers } from "./ui/sidebar-layers.tsx";
import { type SaveControl, TitleBar } from "./ui/title-bar.tsx";
import { useWecraAdapter } from "./wecra/adapter.tsx";
import { missingFontMessage, versionMissingFonts } from "./wecra/missing-fonts.ts";
import type { ChatLayers } from "./wecra/scope.ts";
import { type EditTab, modeOf, useWorkspaceStore, type WorkspaceMode } from "./workspace-store.ts";

export interface WorkspaceProps {
  editor: PostEditor;
  snapshot: EditorSnapshot;
  brandName: string | null;
  status: { label: string; tone: TagTone };
  schedule: { label: string; disabled: string | null; open(): void };
  approvalFirst: boolean;
  /** The post's "…" menu (quick look, copy caption, open in chat, duplicate, delete). */
  menu?: MenuEntry[];
  /** "Onayı geri al": the heart next to the title bar's "Onaylandı". */
  revoke?: RevokeControl | null;
  /** Back to where the post was opened from (the app's back does it; kept for the shell). */
  onClose(): void;
  onPreview(): void;
  /**
   * Runs the approval through the checks of `version` (they may be waited for, and ask first:
   * `approve(true)` then sends `acknowledgeChecks`); default: approve at once.
   */
  guardApproval?: (
    approve: (acknowledgeChecks: boolean) => void,
    version?: { version: number; id?: string | null } | null,
  ) => void | Promise<void>;
  /** The approve guard waits for the checks ("Kontroller çalışıyor…"). */
  checksWaiting?: boolean;
  /** The approve guard's question and the schedule sheet. */
  dialogs?: ReactNode;
  /** The post's pending schedules ("Instagram @hesap · 18 Kas 10:00"), for Düzenle's warning. */
  scheduledTargets?: readonly string[];
  /** "Kopyasını oluştur" for a published post (null: not offered). */
  onDuplicate?: (() => void) | null;
  /** Pause after an edit before the draft is written (tests; 0: only when asked). */
  draftMs?: number;
}

interface Toast {
  id: number;
  message: string;
  tone: "error" | "notice";
}

const isTyping = (target: EventTarget | null) =>
  target instanceof HTMLInputElement ||
  target instanceof HTMLTextAreaElement ||
  target instanceof HTMLSelectElement ||
  (target instanceof HTMLElement && target.isContentEditable);

/** A key belongs to the workspace when it comes from the canvas, its panels or nowhere. */
const inWorkspace = (target: EventTarget | null) =>
  target === null ||
  target === document.body ||
  (target instanceof Element &&
    !!target.closest(
      "[data-post-workspace],[data-workspace-slot],[data-wecra-region],[data-editor-region]",
    ));

/** The canvas or layers: where ⌘[ / ⌘] are the editor's (send backward / bring forward). */
export const inCanvas = (target: EventTarget | null) =>
  target instanceof Element &&
  !!target.closest(
    '[data-wecra-region="canvas"],[data-wecra-region="layers"],[data-editor-region="canvas"],[data-editor-region="layers"]',
  );

const isNavKey = (e: KeyboardEvent) =>
  e.metaKey &&
  !e.ctrlKey &&
  !e.altKey &&
  (e.code === "BracketLeft" || e.code === "BracketRight" || e.key === "[" || e.key === "]");

/**
 * ⇧⌘K (Wecra's "Place image…") and ⇧⌘P (pixel preview) in the workspace; elsewhere they are the
 * menu's Git → Takvim and Git → Profil.
 */
const isWecraGoKey = (e: KeyboardEvent) =>
  e.metaKey && e.shiftKey && !e.ctrlKey && !e.altKey && (e.code === "KeyK" || e.code === "KeyP");

/**
 * The engine the workspace shows (E13): the shown version's — unless the canvas has unsaved edits
 * in another engine and the version is a newer one (a chat revision made in another engine): then
 * the edits' engine stays and asks first (Benimkini kaydet / Yeni sürümü aç), as within one engine.
 * `released`: the version the user chose to open over the edits.
 */
export function chooseEngine(o: {
  last: EditorEngine;
  target: EditorEngine;
  dirty: boolean;
  sessionVersion: number | null;
  version: { id: string; version: number } | null;
  released: string | null;
}): EditorEngine {
  if (o.last === o.target || !o.dirty || !o.version) return o.target;
  if (o.released === o.version.id) return o.target;
  const newer = o.sessionVersion !== null && o.version.version > o.sessionVersion;
  return newer ? o.last : o.target;
}

/** Wecra's engine compiled ahead of the first open (prefetch.ts; absent from the web build's stub). */
export { warmEngine } from "./wecra/warm.ts";

export function PostWorkspace(props: WorkspaceProps) {
  // A post of its own: its engines' sessions are made fresh for it.
  return <PostWorkspaceBody key={props.snapshot.content.id} {...props} />;
}

/**
 * One post: every engine's adapter is up (its session only opens a version when it is the one
 * shown), so moving between versions of different engines keeps the shell — its chat, the
 * version list, the unlock — and only swaps what the engine puts in its places (E13).
 */
function PostWorkspaceBody(props: WorkspaceProps) {
  const content: Content = props.snapshot.content;
  const kitState = useRenderKitState(content.brandId);
  const version = activeVersion(props.snapshot);
  const converted = useWorkspaceStore((s) => s.converted);
  const target: EditorEngine = version
    ? editorEngineOf(version, { converted: Boolean(converted[version.id]) })
    : "wecra";

  const [toasts, setToasts] = useState<Toast[]>([]);
  const notify = useCallback((message: string, tone: Toast["tone"] = "notice") => {
    const id = Date.now() + Math.random();
    setToasts((t) => [...t.slice(-3), { id, message, tone }]);
    if (tone === "notice") setTimeout(() => setToasts((t) => t.filter((x) => x.id !== id)), 3500);
  }, []);
  const onEditIntent = useCallback(() => {
    const s = useWorkspaceStore.getState();
    if (modeOf(s, content.id) !== "edit") {
      s.setMode(content.id, "edit");
      useAppStore.getState().showPostPanel();
    }
  }, [content.id]);

  const common = {
    content,
    version,
    editor: props.editor,
    kit: kitState.kit,
    onEditIntent,
    ...(props.draftMs !== undefined ? { draftMs: props.draftMs } : {}),
  };
  const adapters: Record<EditorEngine, EngineAdapter> = {
    wecra: useWecraAdapter({
      ...common,
      engine: "wecra",
      snapshot: props.snapshot,
      kitReady: kitState.status === "ready",
      notify,
    }),
    html: useHtmlAdapter({
      ...common,
      onConvertToWecra: (versionId) => useWorkspaceStore.getState().markConverted(versionId),
    }),
    svg: useSvgAdapter(common),
    code: useCodeAdapter(common),
  };

  const last = useRef<EditorEngine>(target);
  const [released, setReleased] = useState<string | null>(null);
  const held = adapters[last.current];
  const engine = chooseEngine({
    last: last.current,
    target,
    dirty: held.state.dirty,
    sessionVersion: held.state.version,
    version: version ? { id: version.id, version: version.version } : null,
    released,
  });
  last.current = engine;
  const adapter = adapters[adapterFor(engine)];

  return (
    <PostWorkspaceShell
      props={props}
      kitState={kitState}
      adapter={adapter}
      toasts={toasts}
      notify={notify}
      onDismissToast={(id) => setToasts((t) => t.filter((x) => x.id !== id))}
      onIncoming={
        engine !== target && version
          ? async (choice) => {
              if (choice === "mine") return void (await adapter.session.resolveIncoming("mine"));
              // The newer version is another engine's: the edits go to the draft, it opens there.
              await (adapter.session.park?.() ?? adapter.session.writeDraft());
              adapter.session.dropIncoming?.();
              setReleased(version.id);
            }
          : null
      }
    />
  );
}

function PostWorkspaceShell({
  props,
  kitState,
  adapter,
  toasts,
  notify,
  onDismissToast,
  onIncoming,
}: {
  props: WorkspaceProps;
  kitState: RenderKitState;
  adapter: EngineAdapter;
  toasts: Toast[];
  notify(message: string, tone?: Toast["tone"]): void;
  onDismissToast(id: number): void;
  /** The incoming notice's answer when the newer version is another engine's (null: the session's). */
  onIncoming: ((choice: "mine" | "theirs") => Promise<void>) | null;
}) {
  const { editor, snapshot } = props;
  const content: Content = snapshot.content;
  const api = useApi();
  const kitReady = kitState.status === "ready";
  const version = activeVersion(snapshot);
  const mode = useWorkspaceStore((s) => modeOf(s, content.id));
  const editTab = useWorkspaceStore((s) => s.editTab);
  const [versionsOpen, setVersionsOpen] = useState(false);
  const root = useRef<HTMLElement | null>(null);
  const chatInput = useRef<ChatInputHandle | null>(null);
  const pendingFocus = useRef<{ prefill?: string } | null>(null);

  const { session, state: ws } = adapter;
  const latest = useRef({ editor, adapter });
  latest.current = { editor, adapter };

  // Leaving the post makes a version of unsaved edits (`close`); moving to another engine's
  // version keeps them as the draft (`park`, E13): the shell stays, its session changes.
  const leaving = useRef(false);
  useLayoutEffect(() => {
    leaving.current = false;
    return () => {
      leaving.current = true;
    };
  }, []);
  useEffect(() => {
    session.activate();
    return () => {
      if (leaving.current || !session.park) void session.close();
      else void session.park();
      session.dispose();
    };
  }, [session]);

  useEffect(
    () =>
      registerAppFlush({
        flush: () => session.writeDraft(),
        flushSync: () => session.saveDraftSync(),
      }),
    [session],
  );

  useEffect(() => {
    const unregister = registerWorkspaceFlush(content.id, () => session.flush());
    const original = editor.decideApproval.bind(editor);
    const wrapped = (async <T,>(
      arg?: { acknowledgeChecks?: boolean } | (() => Promise<T>),
    ): Promise<boolean | T | null> => {
      if (session.getState().dirty && !(await session.flush())) {
        return typeof arg === "function" ? null : false;
      }
      if (typeof arg === "function") return original(arg);
      await editor.whenIdle();
      await editor.verify();
      return original(arg);
    }) as PostEditor["decideApproval"];
    editor.decideApproval = wrapped;
    return () => {
      unregister();
      if (editor.decideApproval === wrapped) {
        editor.decideApproval = original;
      }
    };
  }, [content.id, editor, session]);

  useEffect(() => {
    if (ws.saveError) notify(ws.saveError, "error");
  }, [ws.saveError, notify]);
  useEffect(() => {
    for (const w of ws.warnings) notify(w, "notice");
  }, [ws.warnings, notify]);

  // The shell shows the post: its title in the top bar, its panel on the right.
  useEffect(() => {
    markEditorOpen("workspace");
    useWorkspaceStore.getState().setActive(content.id);
    useAppStore.getState().showPostPanel();
    return () => {
      if (useWorkspaceStore.getState().active === content.id)
        useWorkspaceStore.getState().setActive(null);
      useAppStore.getState().releasePostPanel();
    };
  }, [content.id]);

  const setMode = useCallback(
    (next: WorkspaceMode, focus?: { prefill?: string }) => {
      useWorkspaceStore.getState().setMode(content.id, next);
      useAppStore.getState().showPostPanel();
      if (next === "chat") {
        pendingFocus.current = focus ?? {};
        if (chatInput.current) {
          chatInput.current.focus(focus?.prefill);
          pendingFocus.current = null;
        }
      }
    },
    [content.id],
  );

  useEffect(() => {
    if (mode !== "chat" || !pendingFocus.current) return;
    const f = pendingFocus.current;
    pendingFocus.current = null;
    chatInput.current?.focus(f.prefill);
  }, [mode]);

  const chat = usePostChat({
    content,
    version,
    flush: () => latest.current.adapter.session.flush(),
    describe: (key) => latest.current.adapter.describe(key),
    notify,
    onReplyEnd: () => void editor.refresh(),
  });
  const mentionEntities = useMentionCandidates(content.brandId);
  const chatAliases = chat.snapshot?.state?.aliases;
  const mentions = useMemo(
    () => chatMentionCandidates(chatAliases ?? [], mentionEntities),
    [chatAliases, mentionEntities],
  );

  // Read only (E3): approved / scheduled until Düzenle is confirmed, publishing, published, an
  // older version, an AI run (the Sohbet answering, a revision job) that may make a version.
  const approvalKey = `${content.status}:${content.approval?.approvedAt ?? ""}`;
  const [unlockedFor, setUnlockedFor] = useState<string | null>(null);
  const [unlockAsk, setUnlockAsk] = useState<{ openDraft: boolean } | null>(null);
  const { jobs } = useJobsSnapshot();
  const activeJob = useMemo(() => activeVersionJob(jobs, content.id), [jobs, content.id]);
  const failedJob = useMemo(() => latestFailedVersionJob(jobs, content.id), [jobs, content.id]);
  const jobRunning = activeJob !== null;
  const lock = editLock(snapshot, {
    chatWorking: chat.working,
    jobRunning,
    activeJob,
    unlocked: unlockedFor === approvalKey,
  });
  const readOnly = lock !== null;

  useEffect(() => {
    session.setReadOnly(readOnly);
  }, [session, readOnly]);

  useEffect(() => {
    if (!version || !kitReady) return;
    markEditorOpen("open");
    void session.open(version);
  }, [session, version, kitReady]);

  const unlock = useCallback(
    (openDraft: boolean) => {
      setUnlockedFor(approvalKey);
      setUnlockAsk(null);
      session.setReadOnly(false);
      if (openDraft) void session.openDraft();
    },
    [approvalKey, session],
  );

  const fontBlocker = ws.dirty ? adapter.blockers.dirty : adapter.blockers.version;

  const save: SaveControl = {
    dirty: ws.dirty,
    saving: ws.saving,
    error: ws.saveError,
    lastSavedAt: ws.lastSavedAt,
    draftSavedAt: ws.draftSavedAt,
    ready: adapter.ready && !ws.readOnly,
    blocker: ws.blocker ?? (ws.dirty ? adapter.blockers.dirty : null),
    warning: adapter.warning ?? null,
    save: (note) => session.save(note),
    flush: () => session.flush(),
    notify,
  };

  const approving = useRef(false);
  const approve = useCallback(async () => {
    if (approving.current) return;
    approving.current = true;
    try {
      if (!(await session.flush())) return;
      await editor.whenIdle();
      await editor.verify();
      const s = editor.getSnapshot();
      if (!canApprove(s)) return;
      if (adapter.engine === "wecra") {
        const fonts = missingFontMessage(versionMissingFonts(s.current));
        if (fonts) return notify(fonts, "error");
      }
      const run = (acknowledgeChecks: boolean) => void editor.approve({ acknowledgeChecks });
      if (props.guardApproval) await props.guardApproval(run, s.current);
      else run(false);
    } finally {
      approving.current = false;
    }
  }, [session, editor, adapter.engine, props.guardApproval, notify]);

  const openSchedule = useCallback(async () => {
    if (!(await session.flush())) return;
    if (props.approvalFirst && adapter.engine === "wecra") {
      const fonts = missingFontMessage(versionMissingFonts(editor.getSnapshot().current));
      if (fonts) return notify(fonts, "error");
    }
    props.schedule.open();
  }, [session, editor, adapter.engine, props.schedule, props.approvalFirst, notify]);

  // The workspace's own keys: save, approve, schedule.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.defaultPrevented || useAppStore.getState().lightbox) return;
      if (!inWorkspace(e.target) || !e.metaKey || e.ctrlKey || e.altKey) return;
      const box = e.target instanceof HTMLTextAreaElement;
      if (e.key === "s" || e.key === "S") {
        e.preventDefault();
        e.stopPropagation();
        void (async () => {
          const s = session.getState();
          if (!s.dirty) return notify("Kaydedilecek değişiklik yok.");
          const before = s.lastSavedAt;
          if (await session.save())
            notify(
              session.getState().lastSavedAt !== before
                ? "Sürüm kaydedildi."
                : "Kaydedilecek değişiklik yok.",
            );
        })();
      } else if (e.key === "Enter" && !box && !(isTyping(e.target) && !e.shiftKey)) {
        e.preventDefault();
        e.stopPropagation();
        if (e.shiftKey) void openSchedule();
        else void approve();
      }
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [session, approve, openSchedule, notify]);

  // ⌘[ / ⌘] on the canvas (or layers) are the editor's — send backward / bring forward — never
  // the app's back / forward. So are ⇧⌘K / ⇧⌘P in the workspace.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const navKey = isNavKey(e) && inCanvas(e.target);
      const placeKey = isWecraGoKey(e) && inWorkspace(e.target) && !isTyping(e.target);
      if (!navKey && !placeKey) return;
      const after = (ev: KeyboardEvent) => {
        window.removeEventListener("keydown", after);
        if (ev !== e) return;
        if (!ev.defaultPrevented) ev.preventDefault();
        noteCanvasNavKey(ev);
      };
      window.addEventListener("keydown", after);
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, []);

  const approveDisabled = props.checksWaiting
    ? "Kontroller çalışıyor…"
    : ws.incoming
      ? "Önce yeni gelen sürüm için seç."
      : ws.dirty && !ws.saving && !ws.readOnly
        ? (ws.blocker ?? fontBlocker)
        : (approveBlocker(snapshot) ?? fontBlocker);
  const failures = useCheckFailures(content, version?.version ?? null);
  const chatDisabled =
    changesVersion(snapshot.activity) && snapshot.activity.kind !== "rendering" ? "Bekle…" : null;

  const dock = (layers: ChatLayers) => (
    <div className="pointer-events-none absolute inset-x-3 bottom-3 z-20 flex justify-center">
      <ModeDock
        mode={mode}
        onMode={(m) => setMode(m)}
        edit={
          adapter.ready && !ws.readOnly ? (
            adapter.renderTools()
          ) : (
            <span className="flex h-8 items-center px-3 text-fg-3">
              {adapter.ready ? "Salt okunur" : "…"}
            </span>
          )
        }
        chat={
          <ChatInput
            ref={chatInput}
            layers={layers}
            working={chat.working}
            disabled={chatDisabled}
            mentions={mentions}
            onSend={chat.send}
            onStop={chat.stop}
          />
        }
      />
    </div>
  );

  return (
    <section
      ref={root}
      tabIndex={-1}
      aria-label={`Post: ${content.title}`}
      data-post-workspace=""
      data-engine={adapter.engine}
      data-mode={mode}
      className="absolute inset-0 z-30 flex bg-page outline-none animate-fade-in"
    >
      <div
        className="@container relative min-w-0 flex-1 overflow-hidden"
        data-canvas-column=""
        data-no-swipe=""
        data-read-only={ws.readOnly ? "" : undefined}
        {...adapter.columnProps}
      >
        {adapter.renderCanvas()}
        {ws.fallback && <FallbackView fallback={ws.fallback} />}
        <CanvasNotices
          lock={lock}
          draft={ws.draft}
          incoming={ws.incoming}
          saving={ws.saving}
          canDuplicate={!!props.onDuplicate}
          onUnlock={() => setUnlockAsk({ openDraft: false })}
          onRestoreShown={() => void editor.restoreDisplayed()}
          onShowCurrent={() => void editor.showCurrent()}
          onDuplicate={() => props.onDuplicate?.()}
          onDiscardDraft={() => void session.discardDraft()}
          onDismissDraft={() => session.dismissDraftNotice()}
          onOpenDraft={() =>
            lock?.kind === "approval" ? setUnlockAsk({ openDraft: true }) : void session.openDraft()
          }
          onDeleteDraft={() => void session.deleteDraft()}
          onIncoming={(choice) =>
            void (onIncoming ? onIncoming(choice) : session.resolveIncoming(choice))
          }
        />
        {adapter.renderScoped(dock)}
        <Status
          state={ws}
          ready={adapter.ready}
          openingText={adapter.openingText}
          kit={kitState}
          noVersion={snapshot.content.currentVersion === null && version === null}
          busyMessage={
            snapshot.content.currentVersion === null &&
            (jobRunning || chat.working || changesVersion(snapshot.activity))
              ? (lock?.message ?? "Tasarım hazırlanıyor…")
              : null
          }
          missingError={
            snapshot.content.currentVersion === null &&
            version === null &&
            !jobRunning &&
            !chat.working &&
            !changesVersion(snapshot.activity)
              ? failedJob?.error
                ? failureText(failedJob.error).text
                : "Tasarım oluşturulamadı."
              : null
          }
          onRetry={() => {
            if (version) {
              void session.reopen(version);
              return;
            }
            void (async () => {
              try {
                if (failedJob && api.jobs.retry) {
                  await api.jobs.retry(failedJob.id);
                } else if (failedJob) {
                  await api.jobs.create({
                    type: failedJob.type,
                    brandId: content.brandId,
                    contentId: content.id,
                    payload: failedJob.payload,
                  });
                } else {
                  const kind =
                    content.type === "carousel"
                      ? "carousel"
                      : content.type === "story"
                        ? "story"
                        : "post";
                  await api.jobs.create({
                    type: "canvas.create",
                    brandId: content.brandId,
                    contentId: content.id,
                    payload: blankCanvasJob({
                      title: content.title,
                      kind,
                      size: "portrait",
                      slides: kind === "carousel" ? 3 : 1,
                    }),
                  });
                }
                await editor.refresh();
              } catch (e) {
                notify(describeError(e), "error");
              }
            })();
          }}
        />
        {adapter.renderOverlay?.()}
        <ConfirmDialog
          open={unlockAsk !== null && lock?.kind === "approval"}
          title="Düzenlemeye açılsın mı?"
          message={
            lock?.kind === "approval"
              ? unlockWarning(lock.status, props.scheduledTargets ?? [])
              : ""
          }
          confirmLabel="Düzenle"
          onClose={() => setUnlockAsk(null)}
          onConfirm={() => unlock(unlockAsk?.openDraft === true)}
        />
        <Toasts toasts={toasts} snapshot={snapshot} editor={editor} onDismiss={onDismissToast} />
      </div>

      <InSlot name="sidebar">
        <SidebarLayers>{adapter.renderLayers()}</SidebarLayers>
      </InSlot>
      <InSlot name="title">
        <TitleBar
          save={save}
          editor={editor}
          snapshot={snapshot}
          status={props.status}
          revoke={props.revoke ?? null}
          menu={props.menu ?? []}
          onApprove={() => void approve()}
          onSchedule={() => void openSchedule()}
          approve={{
            visible: props.approvalFirst,
            disabled: approveDisabled,
            busy: snapshot.approving || !!props.checksWaiting,
            ...(props.checksWaiting ? { busyLabel: "Kontroller çalışıyor…" } : {}),
          }}
          schedule={{ label: props.schedule.label, disabled: props.schedule.disabled }}
          versionsOpen={versionsOpen}
          setVersionsOpen={setVersionsOpen}
        />
      </InSlot>
      <InSlot name="panel-header">
        {mode === "edit" ? (
          // A narrow panel has no room for the zoom beside the tabs: it gives way (it would sit
          // over the header's buttons otherwise).
          <div className="@container flex min-w-0 flex-1 items-center gap-1">
            <EditTabs
              tab={editTab}
              failures={failures}
              onTab={(t) => useWorkspaceStore.getState().setEditTab(t)}
            />
            <span className="flex-1" />
            <div className="hidden shrink-0 @[290px]:block">
              {adapter.ready && editTab === "design" && adapter.renderPanelHeader?.()}
            </div>
          </div>
        ) : (
          <ChatHeader chat={chat} title={content.title} />
        )}
      </InSlot>
      <InSlot name="panel">
        <div data-post-panel={mode} className="flex min-h-0 flex-1 flex-col animate-fade-in">
          <div
            hidden={!(mode === "edit" && editTab === "caption")}
            className={cn(
              "scroll-area min-h-0 flex-1",
              !(mode === "edit" && editTab === "caption") && "hidden",
            )}
          >
            <CaptionPanel
              snapshot={snapshot}
              editor={editor}
              onBeforeGenerate={() => session.flush()}
              getVersion={() =>
                latest.current.editor.getSnapshot().content.currentVersion?.version ??
                session.getState().version ??
                null
              }
            />
          </div>
          {mode === "chat" ? (
            <ChatPanel chat={chat} onStarter={(text) => chatInput.current?.focus(text)} />
          ) : editTab === "checks" ? (
            <div className="scroll-area min-h-0 flex-1">
              <CanvasChecks
                content={content}
                version={version}
                isCurrent={isViewingCurrent(snapshot)}
                onShowCheck={adapter.showCheck}
                waiting={!!props.checksWaiting}
                onTab={(t) => useWorkspaceStore.getState().setEditTab(t)}
              />
            </div>
          ) : editTab === "caption" ? null : adapter.ready ? (
            adapter.renderDesign()
          ) : (
            <div className="flex flex-1 items-center justify-center gap-2 text-body text-fg-3">
              <Spinner size={12} /> Tasarım paneli hazırlanıyor…
            </div>
          )}
        </div>
      </InSlot>
      {props.dialogs}
    </section>
  );
}

/** Tasarım · Açıklama · Kontroller (with the shown version's failures, E6) */
export function EditTabs({
  tab,
  onTab,
  failures = 0,
}: {
  tab: EditTab;
  onTab(tab: EditTab): void;
  /** Failed checks of the version shown (a red count on Kontroller). */
  failures?: number;
}) {
  return (
    <SegmentedControl<EditTab>
      label="Düzenle paneli"
      value={tab}
      onChange={onTab}
      options={[
        { value: "design", label: "Tasarım" },
        { value: "caption", label: "Açıklama" },
        {
          value: "checks",
          label: "Kontroller",
          ...(failures > 0 ? { count: failures, countTone: "danger" as const } : {}),
        },
      ]}
    />
  );
}

/** The brand's kit loading, opening, importing, or why the document could not be opened. */
function Status({
  state,
  ready,
  openingText,
  kit,
  noVersion = false,
  busyMessage = null,
  missingError = null,
  onRetry,
}: {
  state: EngineSessionState;
  ready: boolean;
  openingText: string;
  kit: Pick<RenderKitState, "status" | "error" | "retry">;
  noVersion?: boolean;
  busyMessage?: string | null;
  missingError?: string | null;
  onRetry(): void;
}) {
  if (kit.status === "ready" && !noVersion && (ready || state.phase === "fallback")) return null;
  const error =
    kit.status === "error" ||
    (kit.status === "ready" && (state.phase === "error" || Boolean(missingError)));
  const text =
    kit.status === "error"
      ? `Marka kiti okunamadı; tasarım marka fontları ve renkleri olmadan açılmaz. (${describeError(kit.error)})`
      : kit.status === "loading"
        ? "Marka kiti yükleniyor…"
        : missingError
          ? missingError
          : busyMessage
            ? busyMessage
            : state.phase === "error"
              ? state.error
              : openingText;
  return (
    <div className="pointer-events-none absolute inset-0 z-10 flex items-center justify-center">
      <div
        role={error ? "alert" : "status"}
        className="glass pointer-events-auto flex max-w-[420px] items-center gap-2 rounded-full px-4 py-2 text-body text-fg-2"
      >
        {error ? <IconWarning size={14} className="shrink-0 text-danger" /> : <Spinner size={12} />}
        <span className="min-w-0 [overflow-wrap:anywhere]">{text}</span>
        {error && (
          <button
            type="button"
            className="shrink-0 underline"
            onClick={kit.status === "error" ? kit.retry : onRetry}
          >
            Yeniden dene
          </button>
        )}
      </div>
    </div>
  );
}

const formatTime = (ms: number) =>
  new Date(ms).toLocaleString("tr-TR", {
    day: "numeric",
    month: "short",
    hour: "2-digit",
    minute: "2-digit",
  });

/** One line over the canvas: what it says, and its buttons. */
function Notice({
  children,
  actions,
  tone = "notice",
  label,
}: {
  children: ReactNode;
  actions?: ReactNode;
  tone?: "notice" | "warning";
  label: string;
}) {
  return (
    <div
      role="status"
      aria-label={label}
      className="glass pointer-events-auto flex max-w-[560px] items-center gap-2 rounded-full py-1.5 pr-1.5 pl-4 text-body text-fg-2"
    >
      {tone === "warning" && <IconWarning size={14} className="shrink-0 text-warning" />}
      <span className="min-w-0 flex-1 [overflow-wrap:anywhere]">{children}</span>
      {actions && <span className="flex shrink-0 items-center gap-1">{actions}</span>}
    </div>
  );
}

/**
 * Over the canvas: why it is read only (and what unlocks it), the post's draft (restored, or
 * offered), a new version that arrived while the canvas had unsaved edits.
 */
function CanvasNotices({
  lock,
  draft,
  incoming,
  saving,
  canDuplicate,
  onUnlock,
  onRestoreShown,
  onShowCurrent,
  onDuplicate,
  onDiscardDraft,
  onDismissDraft,
  onOpenDraft,
  onDeleteDraft,
  onIncoming,
}: {
  lock: EditLock | null;
  draft: DraftNotice | null;
  incoming: EngineSessionState["incoming"];
  saving: boolean;
  canDuplicate: boolean;
  onUnlock(): void;
  onRestoreShown(): void;
  onShowCurrent(): void;
  onDuplicate(): void;
  onDiscardDraft(): void;
  onDismissDraft(): void;
  onOpenDraft(): void;
  onDeleteDraft(): void;
  onIncoming(choice: "mine" | "theirs"): void;
}) {
  const dismiss = useRef(onDismissDraft);
  dismiss.current = onDismissDraft;
  useEffect(() => {
    if (draft?.kind !== "restored") return;
    const t = setTimeout(() => dismiss.current(), 12_000);
    return () => clearTimeout(t);
  }, [draft]);
  const lockActions =
    lock?.kind === "approval" ? (
      <Button size="sm" variant="secondary" onClick={onUnlock}>
        Düzenle
      </Button>
    ) : lock?.kind === "old-version" ? (
      <>
        <Button size="sm" variant="secondary" onClick={onRestoreShown}>
          Bu sürüme dön
        </Button>
        {lock.current !== null && (
          <Button size="sm" variant="ghost" onClick={onShowCurrent}>
            Güncel sürüm
          </Button>
        )}
      </>
    ) : lock?.kind === "published" && canDuplicate ? (
      <Button size="sm" variant="secondary" onClick={onDuplicate}>
        Kopyasını oluştur
      </Button>
    ) : null;
  const draftOpenable = !lock || lock.kind === "approval";
  if (!lock && !draft && !incoming) return null;
  return (
    <div
      data-canvas-notices=""
      className="pointer-events-none absolute inset-x-3 top-3 z-20 flex flex-col items-center gap-2"
    >
      {incoming && (
        <Notice
          label="Yeni sürüm geldi"
          tone="warning"
          actions={
            <>
              <Button
                size="sm"
                variant="secondary"
                disabled={saving}
                onClick={() => onIncoming("mine")}
              >
                Benimkini kaydet
              </Button>
              <Button size="sm" variant="ghost" onClick={() => onIncoming("theirs")}>
                Yeni sürümü aç
              </Button>
            </>
          }
        >
          Yeni sürüm geldi (v{incoming.version}); tuvaldeki değişikliklerin henüz sürüm değil.
        </Notice>
      )}
      {lock && (
        <Notice label="Salt okunur" actions={lockActions}>
          {lock.message}
        </Notice>
      )}
      {draft?.kind === "restored" && (
        <Notice
          label="Taslak"
          actions={
            <Button size="sm" variant="ghost" onClick={onDiscardDraft}>
              Vazgeç
            </Button>
          }
        >
          Kaydedilmemiş değişiklikler geri yüklendi.
        </Notice>
      )}
      {draft?.kind === "offer" && (
        <Notice
          label="Taslak"
          tone="warning"
          actions={
            <>
              {lock?.kind !== "published" && draft.reason !== "engine" && (
                <span title={draftOpenable ? undefined : (lock?.message ?? undefined)}>
                  <Button
                    size="sm"
                    variant="secondary"
                    disabled={!draftOpenable}
                    onClick={onOpenDraft}
                  >
                    Taslağı aç
                  </Button>
                </span>
              )}
              <Button size="sm" variant="ghost" onClick={onDeleteDraft}>
                Sil
              </Button>
            </>
          }
        >
          {draft.reason === "older"
            ? `v${draft.baseVersion} üzerinde kaydedilmemiş değişikliklerin var (${formatTime(draft.savedAt)}).`
            : draft.reason === "engine"
              ? `Başka bir motorda kaydedilmemiş değişikliklerin var (${formatTime(draft.savedAt)}).`
              : `Bu postta kaydedilmemiş değişikliklerin var (${formatTime(draft.savedAt)}).`}
        </Notice>
      )}
    </div>
  );
}

/** The version's renders, read only, when its document can't be opened (E19). */
function FallbackView({ fallback }: { fallback: NonNullable<EngineSessionState["fallback"]> }) {
  return (
    <div className="absolute inset-0 flex flex-col items-center gap-4 overflow-auto px-6 pt-16 pb-24">
      <p role="alert" className="max-w-[560px] text-center text-body text-fg-2">
        <IconWarning size={14} className="mr-1.5 inline text-warning" />
        {fallback.message}
      </p>
      <div className="flex flex-wrap justify-center gap-4">
        {fallback.images.map((img, i) => (
          <img
            key={img.src}
            src={img.src}
            alt={`Kare ${i + 1}`}
            width={img.width}
            height={img.height}
            className="h-auto max-h-[70vh] w-auto max-w-[min(420px,80vw)] rounded-[10px] shadow-sm"
          />
        ))}
      </div>
    </div>
  );
}

function Toasts({
  toasts,
  snapshot,
  editor,
  onDismiss,
}: {
  toasts: Toast[];
  snapshot: EditorSnapshot;
  editor: PostEditor;
  onDismiss(id: number): void;
}) {
  const items = [
    ...toasts,
    ...(snapshot.error ? [{ id: -1, message: snapshot.error, tone: "error" as const }] : []),
    ...(snapshot.notice ? [{ id: -2, message: snapshot.notice, tone: "notice" as const }] : []),
  ];
  useEffect(() => {
    if (!snapshot.notice) return;
    const t = setTimeout(() => editor.clearNotice(), 4000);
    return () => clearTimeout(t);
  }, [snapshot.notice, editor]);
  if (items.length === 0) return null;
  return (
    <div className="pointer-events-none absolute top-3 right-3 z-30 flex w-[320px] max-w-[calc(100%-24px)] flex-col gap-2">
      {items.map((t) => (
        <div
          key={t.id}
          role={t.tone === "error" ? "alert" : "status"}
          className={cn(
            "glass pointer-events-auto flex items-start gap-2 rounded-[16px] py-2 pr-1.5 pl-3 text-body",
            t.tone === "error" ? "text-fg" : "text-fg-2",
          )}
        >
          {t.tone === "error" && <IconWarning size={14} className="mt-0.5 shrink-0 text-danger" />}
          <span className="min-w-0 flex-1 [overflow-wrap:anywhere]">{t.message}</span>
          <IconButton
            size={24}
            icon={<IconClose size={12} />}
            label="Kapat"
            tooltip={false}
            onClick={() => {
              if (t.id === -1) editor.clearError();
              else if (t.id === -2) editor.clearNotice();
              else onDismiss(t.id);
            }}
          />
        </div>
      ))}
    </div>
  );
}
