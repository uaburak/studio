// The opened post. Posts with slides open straight into the canvas workspace (the centre column
// becomes the canvas, the right panel the post's Düzenle / Sohbet panel, the top bar its title:
// post-editor/workspace.tsx). Reels keep the detail over the centre (Wecra "Post detayı"): the
// slide stage on the left, on the right the breadcrumb, title, status, Post / Düzenle / Sürümler,
// "Neyi değiştireyim?" and the actions (Onayla, Zamanla, Sohbette aç).
//
// Detail keys: Esc deselects the layer or closes, ←/→ change slides (nudge the selected layer on
// Düzenle, ⇧ for 10 px), ⌘Z / ⇧⌘Z undo and redo, ⌘↩ approves, Space quick look,
// ⌫ hides the selected layer or asks to delete the post.
import type { Content, ContentVersion, Schedule } from "@studio/contract";
import { useQueryClient } from "@tanstack/react-query";
import {
  lazy,
  Suspense,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import {
  Button,
  cn,
  IconButton,
  SegmentedControl,
  Spinner,
  TagPill,
  TextField,
} from "../../components/ui/controls.tsx";
import { ConfirmDialog } from "../../components/ui/dialog.tsx";
import {
  IconChevronRight,
  IconClose,
  IconEllipsis,
  IconSend,
  IconWarning,
} from "../../components/ui/icons.tsx";
import { MenuButton } from "../../components/ui/menu.tsx";
import { describeError, useApi } from "../../lib/api.ts";
import { MAC_ONLY, platform } from "../../lib/platform.ts";
import { useAppStore } from "../../state/app-store.ts";
import { startChat } from "../../state/chat-draft.ts";
import { usePostOpener } from "../../state/post-opener.ts";
import { useJobsSnapshot } from "../../state/studio.tsx";
import { PostApprovalTag } from "../approvals/approvals-section.tsx";
import { ChecksPanel, useApproveGuard } from "../checks/checks-panel.tsx";
import { ClientShareDialogs } from "../client-share/dialogs.tsx";
import { clientShareMenuEntries } from "../client-share/model.ts";
import { clientShareHandlers } from "../client-share/store.ts";
import { ClientShareChip, useContentGenerating } from "../client-share/tag.tsx";
import { markEditorOpen } from "../post-editor/open-timing.ts";
import { prefetchBrandKit, prefetchPostMedia } from "../post-editor/prefetch.ts";
import { flushWorkspace } from "../post-editor/slots.tsx";
import { WECRA_MISSING, wecraVendored } from "../post-editor/wecra/vendored.ts";
import { usePostActions } from "../posts/actions.ts";
import { revokeState } from "../posts/board.ts";
import {
  invalidatePosts,
  storeContent,
  storeVersion,
  useContent,
  useFinishedContentJobs,
  usePublishingStatus,
  useVersion,
} from "../posts/data.ts";
import { localDate } from "../posts/dates.ts";
import {
  downloadMenuEntry,
  exportMenuEntries,
  type PostExport,
  usePostExport,
} from "../posts/export.ts";
import { PostLinks, usePostConversions } from "../posts/post-links.tsx";
import { type DetailTab, usePostsStore } from "../posts/store.ts";
import { ApprovalHeart, type RevokeControl } from "./approval-heart.tsx";
import { useCancelSchedule } from "./cancel-schedule.tsx";
import {
  CaptionCard,
  LayerEditor,
  MetaRows,
  PublishHistory,
  VersionsList,
} from "./detail-panels.tsx";
import {
  activeVersion,
  approveBlocker,
  canApprove,
  changesVersion,
  type EditorSnapshot,
  editBlocker,
  isViewingCurrent,
  PostEditor,
} from "./editor.ts";
import { postMenu, usePostFacts } from "./post-facts.ts";
import { PostPerformancePanel } from "./post-performance.tsx";
import { PublishDetailsSection } from "./publish-details.tsx";
import { ReelEditor } from "./reel-editor.tsx";
import { defaultScheduleDate } from "./schedule.ts";
import { ScheduleSheet } from "./schedule-sheet.tsx";
import { SlideStage } from "./slide-stage.tsx";

const NO_SCHEDULES: readonly Schedule[] = [];

/**
 * Mounted once in the centre column: registers the app's post opener, follows finished jobs
 * and shows the opened post and the delete confirmation.
 */
export function PostDetailLayer() {
  const opened = usePostsStore((s) => s.opened);
  const opener = useCallback(
    (request: { contentId: string; origin?: OpenedOrigin }) =>
      usePostsStore.getState().open(request.contentId, { origin: request.origin ?? null }),
    [],
  );
  usePostOpener(opener);
  // Finished generation / render / publish jobs refresh the posts they touched.
  useFinishedContentJobs();
  // Going somewhere else (sidebar, ⌘N) closes the opened post and back / forward reopen it:
  // the post is part of the window's history (posts/store.ts follows `useAppStore.post`).
  return (
    <>
      {opened && <PostDetail key={opened.contentId} contentId={opened.contentId} />}
      <DeletePostDialog />
      <RevokeApprovalDialog />
      <ClientShareDialogs />
    </>
  );
}

type OpenedOrigin = { x: number; y: number; width: number; height: number } | null;

function revokeControl(
  content: Content,
  actions: ReturnType<typeof usePostActions>,
  editor: PostEditor,
): RevokeControl {
  const state = revokeState(content);
  return {
    state,
    onRevoke:
      state === null
        ? null
        : () => actions.askRevoke(content, (fresh) => editor.replaceContent(fresh)),
  };
}

/** "Onayı geri al" (board tiles, the post's "…" menu, the title bar's heart): ask first. */
function RevokeApprovalDialog() {
  const revoking = usePostsStore((s) => s.revoking);
  const actions = usePostActions();
  const [busy, setBusy] = useState(false);
  return (
    <ConfirmDialog
      open={!!revoking}
      title={revoking ? `“${revoking.content.title}” onayı geri alınsın mı?` : ""}
      message="Post taslağa döner; zamanlamak için yeniden onaylaman gerekir."
      confirmLabel="Onayı geri al"
      busy={busy}
      onClose={() => usePostsStore.getState().askRevoke(null)}
      onConfirm={async () => {
        if (!revoking) return;
        setBusy(true);
        const fresh = await actions.revokeApproval(revoking.content);
        setBusy(false);
        if (fresh) revoking.onDone?.(fresh);
        usePostsStore.getState().askRevoke(null);
      }}
    />
  );
}

/**
 * "Kalıcı olarak sil" of a post in the trash (Silinenler). Deleting from the board or the detail
 * moves a post to the trash at once, with "Geri al"; only this removes it for good.
 */
function DeletePostDialog() {
  const deleting = usePostsStore((s) => s.deleting);
  const actions = usePostActions();
  const [busy, setBusy] = useState(false);
  return (
    <ConfirmDialog
      open={!!deleting}
      title={deleting ? `“${deleting.title}” kalıcı olarak silinsin mi?` : ""}
      message="Post, tüm sürümleri ve render edilmiş görselleriyle birlikte silinir. Bu işlem geri alınamaz."
      confirmLabel="Kalıcı olarak sil"
      destructive
      busy={busy}
      onClose={() => usePostsStore.getState().askDelete(null)}
      onConfirm={async () => {
        if (!deleting) return;
        setBusy(true);
        await actions.purge(deleting);
        setBusy(false);
        usePostsStore.getState().askDelete(null);
      }}
    />
  );
}

/** The cached copy from the board, while the post itself loads. */
function cachedContent(
  queryClient: ReturnType<typeof useQueryClient>,
  id: string,
): Content | undefined {
  for (const [, list] of queryClient.getQueriesData<Content[]>({
    queryKey: ["posts", "contents"],
  })) {
    const found = list?.find((c) => c.id === id);
    if (found) return found;
  }
  return undefined;
}

function PostDetail({ contentId }: { contentId: string }) {
  const queryClient = useQueryClient();
  const content = useContent(contentId);
  const seed = content.data ?? cachedContent(queryClient, contentId);
  const version = useVersion(contentId, seed?.currentVersion?.version);
  if (!seed) {
    return (
      <Shell title="Post">
        <div className="flex flex-1 items-center justify-center gap-2 text-body text-fg-2">
          {content.error ? (
            <>
              <IconWarning size={15} className="text-danger" />
              {describeError(content.error)}
            </>
          ) : (
            <>
              <Spinner /> Post yükleniyor…
            </>
          )}
        </div>
      </Shell>
    );
  }
  if (seed.currentVersion && version.isLoading) {
    return (
      <Shell title={seed.title}>
        <div className="flex flex-1 items-center justify-center gap-2 text-body text-fg-2">
          <Spinner /> Sürüm yükleniyor…
        </div>
      </Shell>
    );
  }
  return <Editor content={seed} version={version.data ?? null} />;
}

/** The opened post while it loads (back is the app's: the top bar's ‹, ⌘[, Esc). */
function Shell({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <div
      role="dialog"
      aria-label={`Açık post: ${title}`}
      className="absolute inset-0 z-30 flex flex-col bg-page animate-fade-in"
    >
      {children}
    </div>
  );
}

/**
 * Wecra's editor (vendored, gitignored: scripts/vendor-wecra.mjs) is loaded with the canvas, so
 * the app runs — and says what to do — on a checkout without it.
 */
const PostWorkspace = lazy(() =>
  import("../post-editor/workspace.tsx").then((m) => ({ default: m.PostWorkspace })),
);

function Editor({ content, version }: { content: Content; version: ContentVersion | null }) {
  const api = useApi();
  const queryClient = useQueryClient();
  const { presence } = useJobsSnapshot();
  const presenceRef = useRef(presence);
  presenceRef.current = presence;
  // The editor lives as long as the opened post (the component's key).
  const [editor] = useState(
    () =>
      new PostEditor(api, content, version, {
        workerOnline: () => presenceRef.current?.online ?? false,
        onChange: (c, v) => {
          storeContent(queryClient, c);
          if (v) storeVersion(queryClient, v);
        },
        // The board's and the calendar's lists follow the new status.
        onApproved: (c) => void invalidatePosts(queryClient, c.id),
      }),
  );
  const snapshot = useSyncExternalStore(editor.subscribe, editor.getSnapshot);
  useEffect(() => {
    markEditorOpen("detail");
    editor.activate();
    void editor.load();
    return () => editor.dispose();
  }, [editor]);
  // The canvas needs the brand's kit and the version's document: asked for now, while the
  // editor's code loads (the editor's own requests then find them, or wait for them).
  const canvasPost = content.type !== "reel" && platform().canvasEditor;
  useEffect(() => {
    if (!canvasPost) return;
    prefetchBrandKit(queryClient, api, content.brandId);
    prefetchPostMedia(version);
  }, [canvasPost, queryClient, api, content.brandId, version]);
  // Sync external React Query cache updates (e.g. synchronous approvals.approve or external status change).
  const versionId = content.currentVersion?.id ?? null;
  useEffect(() => {
    const cur = editor.getSnapshot().content;
    const curVersionId = cur.currentVersion?.id ?? null;
    if (
      content.updatedAt === cur.updatedAt &&
      versionId === curVersionId &&
      content.status === cur.status &&
      content.pendingApprovals === cur.pendingApprovals
    ) {
      return;
    }
    if (versionId !== curVersionId) {
      void editor.refresh(content);
    } else {
      editor.replaceContent(content);
    }
  }, [editor, content, versionId]);
  // A job for this post finished elsewhere (chat, AI image, the Mac): follow it.
  useFinishedContentJobs((id) => {
    if (id === content.id) void editor.refresh();
  });
  // The web app has no canvas editor (lib/platform.ts): its posts open in the detail view (the
  // rendered slides, caption, approve, schedule, AI changes), canvas editing stays in the Mac app.
  return snapshot.content.type === "reel" || !platform().canvasEditor ? (
    <EditorView editor={editor} snapshot={snapshot} />
  ) : (
    <PostCanvas editor={editor} snapshot={snapshot} />
  );
}

/** A post with slides: the canvas workspace with the post's approve guard and schedule sheet. */
function PostCanvas({ editor, snapshot }: { editor: PostEditor; snapshot: EditorSnapshot }) {
  const actions = usePostActions();
  const rawExporter = usePostExport();
  const facts = usePostFacts(snapshot);
  const approveGuard = useApproveGuard(snapshot);
  const [scheduleOpen, setScheduleOpen] = useState(false);
  // The approve guard's answer when the sheet approves first (E7: "Yine de onayla").
  const [scheduleAck, setScheduleAck] = useState(false);
  const { content } = snapshot;
  const version = activeVersion(snapshot);
  const exporter: PostExport = useMemo(
    () => ({
      ...rawExporter,
      exportSlides: async (_c, _v, choice) => {
        if (!(await flushWorkspace(content.id))) return null;
        const fresh = editor.getSnapshot();
        const freshVersion = activeVersion(fresh);
        if (!freshVersion) return null;
        const nextChoice =
          choice.slides && choice.slides.length === 1
            ? { ...choice, slides: [fresh.slideIndex] }
            : choice;
        return rawExporter.exportSlides(fresh.content, freshVersion, nextChoice);
      },
      download: async () => {
        if (!(await flushWorkspace(content.id))) return null;
        const fresh = editor.getSnapshot();
        const freshVersion = activeVersion(fresh);
        return freshVersion ? rawExporter.download(fresh.content, freshVersion) : null;
      },
      exportReel: async (_c, _v, cover) => {
        if (!(await flushWorkspace(content.id))) return null;
        const fresh = editor.getSnapshot();
        const freshVersion = activeVersion(fresh);
        return freshVersion ? rawExporter.exportReel(fresh.content, freshVersion, cover) : null;
      },
      share: async () => {
        if (!(await flushWorkspace(content.id))) return null;
        const fresh = editor.getSnapshot();
        const freshVersion = activeVersion(fresh);
        return freshVersion ? rawExporter.share(fresh.content, freshVersion) : null;
      },
    }),
    [rawExporter, content.id, editor],
  );
  const close = useCallback(() => usePostsStore.getState().close(), []);
  const openSchedule = (acknowledgeChecks: boolean) => {
    setScheduleAck(acknowledgeChecks);
    setScheduleOpen(true);
  };
  const postSchedules = facts.schedules.data ?? NO_SCHEDULES;
  const conversions = usePostConversions(content);
  const cancelFlow = useCancelSchedule({
    content,
    schedules: postSchedules,
    accounts: facts.allAccounts,
    onDone: (fresh) => {
      if (fresh) editor.replaceContent(fresh);
      void facts.schedules.refetch();
    },
  });
  const scheduleDate = useMemo(
    () => defaultScheduleDate({ schedule: facts.schedule, planItem: facts.planItem }),
    // Recomputed when the sheet opens.
    [scheduleOpen],
  );
  const quickLook = () => {
    void (async () => {
      if (!(await flushWorkspace(content.id))) return;
      const fresh = editor.getSnapshot();
      actions.quickLook(fresh.content, activeVersion(fresh), {
        source: null,
        slideIndex: fresh.slideIndex,
      });
    })();
  };
  const openInChat = () => {
    close();
    startChat(
      `“${content.title}” postu (id: ${content.id}${version ? `, v${version.version}` : ""}) için: `,
      content.brandId,
    );
  };
  const revoke = revokeControl(content, actions, editor);
  const generating = useContentGenerating(content.id);
  if (!wecraVendored)
    return (
      <Shell title={content.title}>
        <div className="flex flex-1 items-center justify-center p-8">
          <p role="alert" className="max-w-[520px] text-body text-fg-2">
            <IconWarning size={15} className="mr-1.5 inline text-danger" />
            {WECRA_MISSING}
          </p>
        </div>
      </Shell>
    );
  return (
    <Suspense
      fallback={
        <Shell title={content.title}>
          <div className="flex flex-1 items-center justify-center gap-2 text-body text-fg-2">
            <Spinner /> Düzenleyici yükleniyor…
          </div>
        </Shell>
      }
    >
      <PostWorkspace
        editor={editor}
        snapshot={snapshot}
        brandName={facts.brand?.name ?? null}
        status={{ label: facts.statusText, tone: facts.tone }}
        approvalFirst={facts.approvalFirst}
        schedule={{
          label: facts.scheduleLabel,
          disabled: facts.scheduleDisabled,
          open: () =>
            facts.approvalFirst
              ? void approveGuard.guard(openSchedule, editor.getSnapshot().current)
              : openSchedule(false),
        }}
        guardApproval={approveGuard.guard}
        checksWaiting={approveGuard.waiting}
        scheduledTargets={cancelFlow.targets.map((t) => t.label)}
        onDuplicate={async () => {
          const copy = await actions.duplicate(content);
          if (copy) usePostsStore.getState().open(copy.id);
        }}
        revoke={revoke}
        menu={postMenu({
          content,
          version,
          actions,
          quickLook,
          openInChat,
          cancelSchedule: cancelFlow.targets.length > 0 ? () => cancelFlow.open() : null,
          exportEntries: exportMenuEntries(exporter, content, version, snapshot.slideIndex),
          conversionEntries: conversions.entries,
          download: downloadMenuEntry(exporter, content, version),
          onRevoke: revoke.onRevoke,
          clientEntries: clientShareMenuEntries(content, clientShareHandlers(content), generating),
        })}
        onClose={close}
        onPreview={quickLook}
        dialogs={
          <>
            {approveGuard.dialog}
            {cancelFlow.dialog}
            {conversions.dialog}
            <ScheduleSheet
              open={scheduleOpen}
              content={content}
              slideHtml={snapshot.current?.slides[0]?.html ?? null}
              hash={snapshot.approvableHash}
              accounts={facts.allAccounts}
              schedules={postSchedules}
              initialDate={scheduleDate}
              acknowledgeChecks={scheduleAck}
              onClose={() => setScheduleOpen(false)}
              onDone={(fresh) => {
                editor.replaceContent(fresh);
                void facts.schedules.refetch();
              }}
            />
          </>
        }
      />
    </Suspense>
  );
}

const TABS: { value: DetailTab; label: string }[] = [
  { value: "post", label: "Post" },
  { value: "edit", label: "Düzenle" },
  { value: "versions", label: "Sürümler" },
];

export function EditorView({ editor, snapshot }: { editor: PostEditor; snapshot: EditorSnapshot }) {
  const tab = usePostsStore((s) => s.opened?.tab ?? "post");
  const setTab = usePostsStore((s) => s.setTab);
  const close = () => usePostsStore.getState().close();
  const actions = usePostActions();
  const exporter = usePostExport();
  const publishing = usePublishingStatus();
  const facts = usePostFacts(snapshot);
  const [instruction, setInstruction] = useState("");
  const [scheduleOpen, setScheduleOpen] = useState(false);
  const root = useRef<HTMLDivElement | null>(null);
  const { content } = snapshot;
  const { brand, planItem, schedule, schedules, allAccounts, approved, locked } = facts;
  const version = activeVersion(snapshot);
  const viewingCurrent = isViewingCurrent(snapshot);
  const busy = changesVersion(snapshot.activity);
  const blocker = approveBlocker(snapshot);
  const approveGuard = useApproveGuard(snapshot);
  // Slides are edited on the canvas, which the web app leaves to the Mac app (lib/platform.ts).
  const slidesEditable = content.type === "reel" || platform().canvasEditor;
  const [scheduleAck, setScheduleAck] = useState(false);
  const openSchedule = (acknowledgeChecks: boolean) => {
    setScheduleAck(acknowledgeChecks);
    setScheduleOpen(true);
  };
  // Through the checks of the version being approved (E7).
  const approve = () =>
    void approveGuard.guard(
      (acknowledgeChecks) => void editor.approve({ acknowledgeChecks }),
      editor.getSnapshot().current,
    );
  const postSchedules = schedules.data ?? NO_SCHEDULES;
  const conversions = usePostConversions(content);
  const cancelFlow = useCancelSchedule({
    content,
    schedules: postSchedules,
    accounts: allAccounts,
    onDone: (fresh) => {
      if (fresh) editor.replaceContent(fresh);
      void schedules.refetch();
    },
  });
  const scheduleDate = useMemo(
    () => defaultScheduleDate({ schedule, planItem }),
    // Recomputed when the sheet opens.
    [scheduleOpen],
  );

  useEffect(() => {
    root.current?.focus({ preventScroll: true });
  }, []);

  // Notices fade after a while.
  useEffect(() => {
    if (!snapshot.notice) return;
    const t = setTimeout(() => editor.clearNotice(), 5_000);
    return () => clearTimeout(t);
  }, [snapshot.notice, editor]);

  const quickLook = () =>
    actions.quickLook(content, version, {
      source: root.current?.querySelector('[data-testid="slide-stage"] img') ?? null,
      slideIndex: snapshot.slideIndex,
    });
  const openInChat = () => {
    close();
    startChat(
      `“${content.title}” postu (id: ${content.id}${version ? `, v${version.version}` : ""}) için: `,
      content.brandId,
    );
  };
  const askInChat = () => {
    const text = instruction.trim();
    if (!text) return openInChat();
    close();
    startChat(
      `“${content.title}” postunu düzenle (id: ${content.id}${version ? `, v${version.version}` : ""}): ${text}`,
      content.brandId,
    );
  };
  const sendInstruction = async () => {
    const text = instruction.trim();
    if (!text) return;
    setInstruction("");
    const ok = await editor.sendInstruction(text);
    if (!ok) setInstruction((current) => current || text);
  };

  const onKeyDown = (event: React.KeyboardEvent) => {
    if (event.defaultPrevented) return;
    const target = event.target as HTMLElement;
    const typing =
      target instanceof HTMLInputElement ||
      target instanceof HTMLTextAreaElement ||
      target.isContentEditable;
    if (useAppStore.getState().lightbox || scheduleOpen || cancelFlow.isOpen) return;
    const s = editor.getSnapshot();
    const selected = s.selectedLayerId;
    if (event.key === "Escape") {
      if (typing) {
        (target as HTMLInputElement).blur();
        return;
      }
      event.preventDefault();
      // On Düzenle Esc first lets go of the selected layer.
      if (selected && tab === "edit") editor.selectLayer(null);
      else close();
      return;
    }
    if (typing) return;
    const meta = event.metaKey && !event.ctrlKey;
    if (meta && event.key.toLowerCase() === "z") {
      event.preventDefault();
      void (event.shiftKey ? editor.redo() : editor.undo());
      return;
    }
    if (meta && event.key === "Enter") {
      event.preventDefault();
      // Blocked: the approve call says why (no checks to wait for).
      if (canApprove(s)) approve();
      else void editor.approve();
      return;
    }
    if (event.metaKey || event.ctrlKey || event.altKey) return;
    const step = event.shiftKey ? 10 : 1;
    if (tab === "edit" && selected && !editBlocker(s)) {
      const nudges: Record<string, [number, number]> = {
        ArrowLeft: [-step, 0],
        ArrowRight: [step, 0],
        ArrowUp: [0, -step],
        ArrowDown: [0, step],
      };
      const delta = nudges[event.key];
      if (delta) {
        event.preventDefault();
        editor.nudge(selected, delta[0], delta[1]);
        return;
      }
      if (event.key === "Backspace" || event.key === "Delete") {
        event.preventDefault();
        editor.setHidden(selected, true);
        return;
      }
    }
    switch (event.key) {
      case "ArrowLeft":
        event.preventDefault();
        editor.selectSlide(s.slideIndex - 1);
        return;
      case "ArrowRight":
        event.preventDefault();
        editor.selectSlide(s.slideIndex + 1);
        return;
      case " ":
        event.preventDefault();
        quickLook();
        return;
      case "Backspace":
      case "Delete":
        event.preventDefault();
        actions.askDelete(content);
        return;
    }
  };

  const generating = useContentGenerating(content.id);
  const more = postMenu({
    content,
    version,
    actions,
    quickLook,
    openInChat,
    cancelSchedule: cancelFlow.targets.length > 0 ? () => cancelFlow.open() : null,
    exportEntries: exportMenuEntries(exporter, content, version, snapshot.slideIndex),
    conversionEntries: conversions.entries,
    download: downloadMenuEntry(exporter, content, version),
    onRevoke: revokeControl(content, actions, editor).onRevoke,
    clientEntries: clientShareMenuEntries(content, clientShareHandlers(content), generating),
  });

  const statusText = facts.statusText;
  const { approvalFirst, scheduleLabel } = facts;
  const scheduleDisabledReason = facts.scheduleDisabled;

  return (
    <div
      ref={root}
      role="dialog"
      aria-label={`Açık post: ${content.title}`}
      tabIndex={-1}
      onKeyDown={onKeyDown}
      className="absolute inset-0 z-30 flex bg-page outline-none animate-fade-in"
    >
      <div className="flex min-h-0 min-w-0 flex-1 gap-10 px-10 py-7">
        <SlideStage
          snapshot={snapshot}
          editor={editor}
          editing={tab === "edit" && slidesEditable}
          brandName={brand?.name}
          onQuickLook={quickLook}
        />
        <div className="flex min-h-0 max-w-[560px] min-w-[320px] flex-1 flex-col">
          <div className="flex shrink-0 items-start gap-2">
            <nav
              aria-label="Konum"
              className="flex min-w-0 flex-1 items-center gap-1 pt-1.5 text-footnote text-fg-3"
            >
              <span>Profil</span>
              <IconChevronRight size={11} className="shrink-0" />
              <span className="truncate">{brand?.name ?? "Marka"}</span>
              {planItem?.pillar && (
                <>
                  <IconChevronRight size={11} className="shrink-0" />
                  <span className="truncate">{planItem.pillar}</span>
                </>
              )}
            </nav>
            <MenuButton entries={more} placement="bottom-end" label="Post işlemleri" width={220}>
              {({ ref, onClick, onKeyDown: key, open, ...aria }) => (
                <IconButton
                  ref={ref}
                  icon={<IconEllipsis size={16} strokeWidth={1.5} />}
                  label="Diğer işlemler"
                  selected={open}
                  onClick={onClick}
                  onKeyDown={key}
                  {...aria}
                />
              )}
            </MenuButton>
          </div>
          <h1 className="selectable mt-2 text-title font-semibold text-fg [overflow-wrap:anywhere]">
            {content.title}
          </h1>
          <div className="mt-3 flex flex-wrap items-center gap-1.5">
            <TagPill tone={facts.tone}>{statusText}</TagPill>
            <ApprovalHeart {...revokeControl(content, actions, editor)} className="-my-1" />
            <PostApprovalTag contentId={content.id} count={content.pendingApprovals ?? 0} />
            <ClientShareChip content={content} />
            {version && (
              <TagPill tone={viewingCurrent ? "neutral" : "warning"}>
                v{version.version}
                {!viewingCurrent && " · eski sürüm"}
              </TagPill>
            )}
            {snapshot.hashState === "mismatch" && !approved && (
              <TagPill tone="danger">Sürüm doğrulanamadı</TagPill>
            )}
          </div>
          <SegmentedControl<DetailTab>
            className="mt-4 self-start"
            label="Post bölümleri"
            value={tab}
            onChange={setTab}
            options={TABS.map((t) =>
              t.value === "versions" && snapshot.summaries.length > 0
                ? { ...t, count: snapshot.summaries.length }
                : t,
            )}
          />
          <div className="scroll-area -mr-3 mt-4 min-h-0 flex-1 pr-3">
            {tab === "post" && (
              <div className="flex flex-col gap-4 pb-2">
                <CaptionCard snapshot={snapshot} editor={editor} />
                <PublishDetailsSection
                  content={content}
                  slides={snapshot.current?.slides ?? []}
                  onSaved={(fresh) => editor.replaceContent(fresh)}
                />
                <ChecksPanel snapshot={snapshot} editor={editor} />
                <MetaRows
                  snapshot={snapshot}
                  accounts={allAccounts}
                  brand={brand}
                  schedule={schedule}
                  planDate={planItem?.date ? localDate(planItem.date) : null}
                />
                <PostLinks content={content} />
                <PublishHistory
                  schedules={postSchedules}
                  accounts={allAccounts}
                  mode={publishing.data?.mode ?? "local"}
                  onCancel={(s) => cancelFlow.open([s.id])}
                />
                <PostPerformancePanel contentId={content.id} schedules={postSchedules} />
              </div>
            )}
            {tab === "edit" &&
              (content.type === "reel" ? (
                <ReelEditor snapshot={snapshot} editor={editor} />
              ) : slidesEditable ? (
                <LayerEditor snapshot={snapshot} editor={editor} />
              ) : (
                <p role="note" data-mac-only="" className="text-body text-fg-2">
                  {`${MAC_ONLY} Tuvaldeki görseli Mac uygulamasında düzenleyebilirsin; burada açıklamayı düzenleyebilir, onaylayabilir ya da “Neyi değiştireyim?” ile AI'dan yeni sürüm isteyebilirsin.`}
                </p>
              ))}
            {tab === "versions" && <VersionsList snapshot={snapshot} editor={editor} />}
          </div>

          {(snapshot.error || snapshot.notice) && (
            <div
              role={snapshot.error ? "alert" : "status"}
              className={cn(
                "mt-3 flex shrink-0 items-start gap-2 rounded-[10px] px-3 py-2 text-body",
                snapshot.error ? "bg-danger/10 text-fg" : "bg-control text-fg-2",
              )}
            >
              {snapshot.error && <IconWarning size={14} className="mt-0.5 shrink-0 text-danger" />}
              <span className="selectable min-w-0 flex-1">{snapshot.error ?? snapshot.notice}</span>
              <IconButton
                icon={<IconClose size={12} />}
                label="Kapat"
                size={24}
                tooltip={false}
                onClick={() => (snapshot.error ? editor.clearError() : editor.clearNotice())}
              />
            </div>
          )}

          <div className="mt-3 flex shrink-0 items-center gap-2">
            <TextField
              aria-label="AI'dan değişiklik iste"
              className="min-w-0 flex-1"
              placeholder={
                snapshot.activity.kind === "revising"
                  ? "AI düzenliyor…"
                  : viewingCurrent
                    ? "Neyi değiştireyim?"
                    : "Eski sürüm: önce geri yükle"
              }
              disabled={snapshot.activity.kind === "revising" || locked}
              value={instruction}
              onChange={(e) => setInstruction(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter" && !e.shiftKey) {
                  e.preventDefault();
                  if (e.metaKey) askInChat();
                  else void sendInstruction();
                }
              }}
            />
            <IconButton
              icon={<IconSend size={14} strokeWidth={1.75} />}
              label="AI ile düzenle (yeni sürüm)"
              shortcut="↩"
              disabled={!instruction.trim() || busy || !viewingCurrent || locked}
              onClick={() => void sendInstruction()}
            />
            <Button variant="ghost" onClick={askInChat}>
              Sohbette sor
            </Button>
          </div>

          <div className="mt-3 flex shrink-0 flex-wrap items-center gap-2 pb-1">
            <span title={scheduleDisabledReason ?? undefined}>
              <Button
                variant="primary"
                disabled={!!scheduleDisabledReason}
                onClick={() =>
                  approvalFirst
                    ? void approveGuard.guard(openSchedule, editor.getSnapshot().current)
                    : openSchedule(false)
                }
              >
                {scheduleLabel}
              </Button>
            </span>
            {approvalFirst && (
              <span title={blocker ?? "Bu sürümü onayla (⌘↩)"}>
                <Button
                  variant="secondary"
                  disabled={!canApprove(snapshot) || approveGuard.waiting}
                  onClick={approve}
                >
                  {approveGuard.waiting
                    ? "Kontroller çalışıyor…"
                    : snapshot.approving
                      ? "Onaylanıyor…"
                      : "Onayla"}
                </Button>
              </span>
            )}
            {tab !== "edit" && !locked && slidesEditable && (
              <Button variant="secondary" onClick={() => setTab("edit")}>
                Düzenle
              </Button>
            )}
            <Button variant="ghost" onClick={openInChat}>
              Sohbette aç
            </Button>
          </div>
        </div>
      </div>
      {approveGuard.dialog}
      {cancelFlow.dialog}
      {conversions.dialog}
      <ScheduleSheet
        open={scheduleOpen}
        content={content}
        slideHtml={snapshot.current?.slides[0]?.html ?? null}
        hash={snapshot.approvableHash}
        accounts={allAccounts}
        schedules={postSchedules}
        initialDate={scheduleDate}
        acknowledgeChecks={scheduleAck}
        onClose={() => {
          setScheduleOpen(false);
          root.current?.focus({ preventScroll: true });
        }}
        onDone={(fresh) => {
          editor.replaceContent(fresh);
          void schedules.refetch();
        }}
      />
    </div>
  );
}
