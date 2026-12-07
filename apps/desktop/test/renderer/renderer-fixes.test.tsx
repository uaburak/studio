import type {
  AiProviderStatus,
  ApiClient,
  ApprovalRequest,
  Asset,
  CommentSummary,
  CommentThread,
  ContentVersion,
  MentionCandidate as EntityCandidate,
  Job,
  Plan,
  PostComment,
  ToolStatus,
  WorkerPresence,
} from "@studio/contract";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { createRef, type ReactNode, useRef } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PlanProposalCard } from "../../src/renderer/components/chat/blocks.tsx";
import { useMessageFocus } from "../../src/renderer/components/chat/chat-view.tsx";
import { Composer } from "../../src/renderer/components/chat/composer.tsx";
import { RightPanel } from "../../src/renderer/components/panels/right-panel.tsx";
import { HostBanner } from "../../src/renderer/components/shell/overlays.tsx";
import {
  approvalKeys,
  storeApproval,
  useApprovalActions,
  useApprovalStream,
} from "../../src/renderer/features/approvals/approvals-data.ts";
import { BrandMark } from "../../src/renderer/features/brand/brand-views.tsx";
import { productKeys } from "../../src/renderer/features/brand/products-data.ts";
import { actionText, postOptions } from "../../src/renderer/features/comments/comments-model.ts";
import {
  CommentsBody,
  READ_VISIBLE_MS,
} from "../../src/renderer/features/comments/comments-page.tsx";
import MediaPage from "../../src/renderer/features/media/media-page.tsx";
import {
  insightStatusText,
  syncStateText,
} from "../../src/renderer/features/performance/performance-model.ts";
import { type EditorApi, PostEditor } from "../../src/renderer/features/post-detail/editor.ts";
import type { PostChat } from "../../src/renderer/features/post-editor/chat.ts";
import {
  activeVersionJob,
  editLock,
  latestFailedVersionJob,
} from "../../src/renderer/features/post-editor/edit-lock.ts";
import { slideDocument } from "../../src/renderer/features/post-editor/html/slide-document.ts";
import { registerWorkspaceFlush } from "../../src/renderer/features/post-editor/slots.tsx";
import { CaptionPanel } from "../../src/renderer/features/post-editor/ui/caption-panel.tsx";
import { ChatPanel } from "../../src/renderer/features/post-editor/ui/chat-panel.tsx";
import { DetailsGenerator } from "../../src/renderer/features/post-editor/ui/details-generator.tsx";
import {
  ChatInput,
  type ChatInputHandle,
  ModeSwitch,
} from "../../src/renderer/features/post-editor/ui/mode-dock.tsx";
import { TitleBar } from "../../src/renderer/features/post-editor/ui/title-bar.tsx";
import {
  BundleImages,
  encodeBundle,
} from "../../src/renderer/features/post-editor/wecra/bundle.ts";
import { NO_LAYERS } from "../../src/renderer/features/post-editor/wecra/scope.ts";
import {
  slideSourcesForImport,
  WecraPostSession,
} from "../../src/renderer/features/post-editor/wecra/session.ts";
import {
  StartupRows,
  WorkerKeyRows,
} from "../../src/renderer/features/settings/sections/advanced-system.tsx";
import { AiSection } from "../../src/renderer/features/settings/sections/ai.tsx";
import { ToolRequired, ToolsList } from "../../src/renderer/features/tools/tools.tsx";
import { ApiContext } from "../../src/renderer/lib/api.ts";
import {
  createFallbackBridge,
  fallbackSettings,
  memoryDrafts,
  setBridge,
} from "../../src/renderer/lib/bridge.ts";
import { activeMention, insertMention } from "../../src/renderer/lib/composer.ts";
import { useAppStore } from "../../src/renderer/state/app-store.ts";
import { ConversationController } from "../../src/renderer/state/conversation.ts";
import { focusMessage, useFocusRequests } from "../../src/renderer/state/focus-requests.ts";
import { JobsController } from "../../src/renderer/state/jobs.ts";
import type { DesktopSettings, HostSnapshot, StudioBridge } from "../../src/shared/ipc.ts";
import { presence as basePresence, conversation, message, text } from "./fixtures.ts";
import { content, contentFor, FakeContentApi, slide, T, version } from "./post-fixtures.ts";

const studioMock = vi.hoisted(() => ({
  host: {
    status: { kind: "running" as const },
    apiPort: 8790,
    lanPort: 8791,
    instance: "inst",
    lanUrls: ["http://192.168.1.10:8791"],
    tunnelUrl: null,
    tunnelNote: null,
    services: {},
    ownsChildren: true,
  } as HostSnapshot | null,
  settings: null as unknown as DesktopSettings,
  updateSettings: vi.fn(),
  jobsController: null as unknown as JobsController,
  presence: null as WorkerPresence | null,
  jobs: [] as Job[],
}));

vi.mock("../../src/renderer/state/studio.tsx", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../src/renderer/state/studio.tsx")>();
  return {
    ...actual,
    isHostUp: (h?: HostSnapshot | null) => {
      const target = h === undefined ? studioMock.host : h;
      return target?.status.kind === "running" || target?.status.kind === "attached";
    },
    useHost: () => studioMock.host,
    useSettings: () => ({ settings: studioMock.settings, update: studioMock.updateSettings }),
    useJobs: () => ({
      jobs: studioMock.jobs,
      presence: studioMock.presence,
      status: "open" as const,
      controller: studioMock.jobsController,
    }),
    useJobsSnapshot: () => ({
      jobs: studioMock.jobs,
      presence: studioMock.presence,
      status: "open" as const,
    }),
    useJobList: () => studioMock.jobs,
    useBrands: () => ({
      data: [
        {
          id: "b1",
          name: "MTM Agro",
          slug: "mtm-agro",
          defaultLanguage: "tr",
          status: "active",
          createdAt: T,
          updatedAt: T,
        },
      ],
      isSuccess: true,
      isLoading: false,
    }),
    useAccounts: () => ({ data: [], isSuccess: true, isError: false }),
    useConversations: () => ({ data: [], isSuccess: true }),
    useAgentChoice: () => [{ model: "opus" as const, effort: "medium" as const }, vi.fn()],
  };
});

function wrap(ui: ReactNode, api: unknown, queryClient?: QueryClient) {
  const qc =
    queryClient ??
    new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
  return {
    queryClient: qc,
    ...render(
      <QueryClientProvider client={qc}>
        <ApiContext.Provider value={api as ApiClient}>{ui}</ApiContext.Provider>
      </QueryClientProvider>,
    ),
  };
}

function makeAsset(id: string, over: Partial<Asset> = {}): Asset {
  return {
    id,
    brandId: "b1",
    kind: "image",
    source: "upload",
    objectKey: `k/${id}`,
    mimeType: "image/jpeg",
    bytes: 120_000,
    sha256: "a".repeat(64),
    width: 1080,
    height: 1080,
    durationMs: null,
    originalFilename: `${id}.jpg`,
    createdAt: T,
    ...over,
  };
}

beforeEach(() => {
  studioMock.host = {
    status: { kind: "running" },
    apiPort: 8790,
    lanPort: 8791,
    instance: "inst",
    lanUrls: ["http://192.168.1.10:8791"],
    tunnelUrl: null,
    tunnelNote: null,
    services: {},
    ownsChildren: true,
  };
  studioMock.settings = fallbackSettings();
  studioMock.updateSettings = vi.fn((patch: Partial<DesktopSettings>) => {
    studioMock.settings = { ...studioMock.settings, ...patch };
  });
  studioMock.jobs = [];
  studioMock.presence = { ...basePresence, online: true };
  studioMock.jobsController = new JobsController({
    jobs: { watch: () => ({ close: () => {} }), cancel: async () => ({}) },
  } as unknown as ApiClient);
  setBridge(createFallbackBridge());
  useAppStore.setState({
    currentBrandId: "b1",
    panelPane: "details",
    toasts: [],
  });
  useFocusRequests.setState({ message: null, product: null });
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  setBridge(undefined);
});

describe("F1.5 — MediaPage Silinenler tab, Geri yükle & Kalıcı sil", () => {
  it("loads trashed assets and supports Geri yükle and ConfirmDialog-guarded Kalıcı sil", async () => {
    const user = userEvent.setup();
    const activeAsset = makeAsset("aktif-1", { originalFilename: "aktif.jpg" });
    const trashed1 = makeAsset("cop-1", {
      originalFilename: "eski-1.jpg",
      createdAt: "2026-11-20T10:00:00.000Z",
    });
    const trashed2 = makeAsset("cop-2", {
      originalFilename: "eski-2.jpg",
      createdAt: "2026-11-19T10:00:00.000Z",
    });
    let trashedItems = [trashed1, trashed2];
    const list = vi.fn(async (q?: { trashed?: string; deleted?: string }) => ({
      items: q?.trashed === "only" || q?.deleted === "only" ? trashedItems : [activeAsset],
      nextCursor: null,
    }));
    const restore = vi.fn(async (id: string) => {
      trashedItems = trashedItems.filter((a) => a.id !== id);
      return trashed1;
    });
    const del = vi.fn(async (id: string) => {
      trashedItems = trashedItems.filter((a) => a.id !== id);
    });
    wrap(<MediaPage />, {
      assets: { list, restore, delete: del, similar: async () => ({ items: [] }) },
    });

    expect(await screen.findByText("aktif.jpg")).toBeInTheDocument();
    await user.click(screen.getByRole("radio", { name: /^Silinenler/ }));
    await waitFor(() =>
      expect(list).toHaveBeenCalledWith(
        expect.objectContaining({ brandId: "b1", trashed: "only" }),
      ),
    );
    expect(await screen.findByText("eski-1.jpg")).toBeInTheDocument();
    expect(screen.getByText("eski-2.jpg")).toBeInTheDocument();

    const restoreButtons = screen.getAllByRole("button", { name: "Geri yükle" });
    await user.click(restoreButtons[0] as HTMLElement);
    await waitFor(() => expect(restore).toHaveBeenCalledWith("cop-1"));

    const purgeButtons = screen.getAllByRole("button", { name: "Kalıcı sil" });
    await user.click(purgeButtons[0] as HTMLElement);
    expect(del).not.toHaveBeenCalled();
    const dialog = await screen.findByRole("dialog", { name: "Kalıcı olarak silinsin mi?" });
    await user.click(within(dialog).getByRole("button", { name: "Kalıcı sil" }));
    await waitFor(() => expect(del).toHaveBeenCalledWith("cop-2", { permanent: true }));
  });
});

describe("V-08 — MediaPage reads the library page by page, searched on the server", () => {
  it("asks for library=true, loads the next page at the end and sends the search", async () => {
    const user = userEvent.setup();
    const list = vi.fn(async (q?: { cursor?: string; q?: string; library?: boolean }) => {
      if (q?.q)
        return { items: [makeAsset("ara-1", { originalFilename: "çuval.jpg" })], nextCursor: null };
      if (q?.cursor === "yeni-1")
        return { items: [makeAsset("eski-1", { originalFilename: "eski.jpg" })], nextCursor: null };
      return {
        items: [makeAsset("yeni-1", { originalFilename: "yeni.jpg" })],
        nextCursor: "yeni-1",
      };
    });
    wrap(<MediaPage />, { assets: { list, similar: async () => ({ items: [] }) } });

    expect(await screen.findByText("yeni.jpg")).toBeInTheDocument();
    expect(await screen.findByText("eski.jpg")).toBeInTheDocument();
    expect(list).toHaveBeenCalledWith(expect.objectContaining({ brandId: "b1", library: true }));
    expect(list).toHaveBeenCalledWith(expect.objectContaining({ cursor: "yeni-1", library: true }));

    await user.type(screen.getByRole("searchbox", { name: "Medyada ara" }), "çuval");
    expect(await screen.findByText("çuval.jpg")).toBeInTheDocument();
    expect(list).toHaveBeenCalledWith(expect.objectContaining({ q: "çuval", library: true }));
    await waitFor(() => expect(screen.queryByText("yeni.jpg")).toBeNull());
  });
});

describe("F1.6 — bridge().host.restart() and RightPanel Uzaktan erişim feedback", () => {
  it("calls bridge().host.restart() from HostBanner and RightPanel and gives accurate Uzaktan erişim toasts", async () => {
    const user = userEvent.setup();
    const fb = createFallbackBridge();
    const restart = vi.fn(async () => undefined);
    const customBridge: StudioBridge = {
      ...fb,
      platform: "darwin",
      host: { ...fb.host, restart },
    };
    setBridge(customBridge);
    studioMock.host = studioMock.host
      ? {
          ...studioMock.host,
          status: { kind: "error", message: "Sunucu çöktü", log: "" },
        }
      : null;
    studioMock.settings = {
      ...fallbackSettings(),
      lanEnabled: false,
      remoteControlEnabled: false,
      remoteHostname: "studio.ornek.com",
    };

    wrap(
      <>
        <HostBanner />
        <RightPanel width={360} />
      </>,
      { approvals: { list: async () => ({ items: [] }) } },
    );

    await user.click(screen.getByRole("button", { name: "Yeniden dene" }));
    expect(restart).toHaveBeenCalledTimes(1);
    await user.click(screen.getByRole("button", { name: "Yeniden başlat" }));
    expect(restart).toHaveBeenCalledTimes(2);

    // Two separate switches; turning one on never restarts the server.
    const wifi = screen.getByRole("switch", { name: "Aynı Wi-Fi" });
    const remote = screen.getByRole("switch", { name: "Uzaktan erişim" });
    expect(wifi).not.toBeChecked();
    expect(remote).not.toBeChecked();
    await user.click(remote);
    expect(studioMock.updateSettings).toHaveBeenCalledWith({ remoteControlEnabled: true });
    expect(useAppStore.getState().toasts.at(-1)?.message).toBe("Uzaktan erişim açılıyor…");
    await user.click(wifi);
    expect(studioMock.updateSettings).toHaveBeenCalledWith({ lanEnabled: true });
    expect(useAppStore.getState().toasts.at(-1)?.message).toContain("Aynı Wi-Fi açıldı");
    expect(restart).toHaveBeenCalledTimes(2);
  });

  it("Telefon eşle sits next to the switches and says to turn one on while both are off", async () => {
    const user = userEvent.setup();
    setBridge({ ...createFallbackBridge(), platform: "darwin" });
    studioMock.settings = {
      ...fallbackSettings(),
      lanEnabled: false,
      remoteControlEnabled: false,
    };
    useAppStore.setState({ panelPane: "details" });
    wrap(<RightPanel width={360} />, { approvals: { list: async () => ({ items: [] }) } });
    await user.click(screen.getByRole("button", { name: /Telefon eşle/ }));
    expect(useAppStore.getState().toasts.at(-1)?.message).toContain("en az birini aç");
    expect(useAppStore.getState().panelPane).toBe("phone");
  });
});

describe("F2.1 — SVG read-only slide import and virtual URL rewriting in slideDocument", () => {
  it("wraps rendered SVG slides in <img> and suppresses importReport warnings", () => {
    const svgSlides: ContentVersion["slides"] = [
      slide({
        html: '<!doctype html>\n<html lang="tr" data-studio-engine="svg"><body><svg viewBox="0 0 1080 1350"><rect width="100" height="100"/></svg></body></html>',
        renderedAssetId: "svg-render-1",
      }),
    ];
    const res = slideSourcesForImport(svgSlides);
    expect(res.suppressReport).toBe(true);
    expect(res.sources[0]?.html).toContain('<img src="/media/svg-render-1.png"');
    expect(res.sources[0]?.html).not.toContain("<svg");

    const htmlSlides: ContentVersion["slides"] = [
      slide({ html: "<div>Merhaba</div>", renderedAssetId: "r1" }),
    ];
    const normal = slideSourcesForImport(htmlSlides);
    expect(normal.suppressReport).toBe(false);
    expect(normal.sources[0]?.html).toBe("<div>Merhaba</div>");
  });

  it("rewrites virtual /media/ and /brand/ URLs inside <image>, <style>, and [style]", () => {
    const doc = slideDocument(
      `<html><head><style>.hero { background-image: url("/media/bg-123.jpg"); }</style></head>
       <body>
         <div style="background: url('/brand/pattern.png') no-repeat"></div>
         <svg><image href="/media/pic-1.png" xlink:href="/brand/logo.svg" /></svg>
       </body></html>`,
      {
        css: '.brand-bg { background-image: url("/brand/logo.svg"); }',
        files: {
          "pattern.png": "pat",
          "logo.svg": "logo",
        },
      },
    );
    expect(doc).toContain("/api/assets/bg-123/content");
    expect(doc).toContain("/api/assets/pat/content");
    expect(doc).toContain('href="/api/assets/pic-1/content"');
    expect(doc).toContain('xlink:href="/api/assets/logo/content"');
  });
});

describe("F2.4 — Dirty draft preservation across vN → v(N+1) and approval workspace flush", () => {
  it("offers an older dirty draft from v1 when opening v2 and allows deleting or opening it", async () => {
    const { encodeMessage, newDocumentMessage } = await import("@shared/schema/codec");
    const drafts = memoryDrafts();
    await drafts.save({
      contentId: "p1",
      baseVersion: 1,
      baseVersionId: "p1-v1",
      savedAt: Date.parse(T),
      baseHash: "0".repeat(64),
      docHash: "f".repeat(64),
      bundle: encodeBundle(encodeMessage(newDocumentMessage()), new BundleImages(), []),
    });
    const session = new WecraPostSession({
      api: {
        assets: { contentUrl: (id: string) => `/assets/${id}` } as never,
        jobs: {} as never,
        contents: { versions: { create: vi.fn(), get: vi.fn() } } as never,
      },
      content: () => ({ id: "p1", brandId: "b1", type: "post", title: "Post" }),
      kit: () => ({ css: "", files: {} }),
      refresh: async () => {},
      drafts,
    });

    const v2 = version("p1", 2, [slide()]);
    await session.open(v2);
    const st = session.getState();
    expect(st.version).toBe(2);
    expect(st.readOnly).toBe(true);
    expect(st.draft).toMatchObject({
      kind: "offer",
      baseVersion: 1,
      reason: "older",
    });
    expect(await drafts.load("p1")).not.toBeNull();

    // Deleting the offered draft removes it from disk and unlocks the canvas.
    await session.deleteDraft();
    expect(session.getState().draft).toBeNull();
    expect(session.getState().readOnly).toBe(false);
    expect(await drafts.load("p1")).toBeNull();
    session.dispose();
  });

  it("flushes the open workspace before approving an ApprovalRequest and guards double-submit (F2.4, F5.7)", async () => {
    const order: string[] = [];
    const unregister = registerWorkspaceFlush("p1", async () => {
      order.push("flush");
      return true;
    });
    let resolveApprove: ((v: unknown) => void) | undefined;
    const approveApi = vi.fn(
      () =>
        new Promise((resolve) => {
          order.push("approve");
          resolveApprove = resolve;
        }),
    );
    const approval: ApprovalRequest = {
      id: "ap1",
      brandId: "b1",
      conversationId: "c1",
      messageId: "m1",
      contentId: "p1",
      productId: null,
      kind: "generated_image",
      status: "pending",
      assetIds: ["as1"],
      approvedAssetId: null,
      checkReport: null,
      canRegenerate: false,
      regenerateJobId: null,
      createdAt: T,
      updatedAt: T,
    } as unknown as ApprovalRequest;

    function Probe() {
      const actions = useApprovalActions(approval);
      return (
        <button
          type="button"
          onClick={() => {
            void actions.approve("as1");
            void actions.approve("as1");
          }}
        >
          Onayla
        </button>
      );
    }

    wrap(<Probe />, { approvals: { approve: approveApi } });
    fireEvent.click(screen.getByRole("button", { name: "Onayla" }));
    await waitFor(() => expect(approveApi).toHaveBeenCalledTimes(1));
    expect(order).toEqual(["flush", "approve"]);
    resolveApprove?.({ approval: { ...approval, status: "approved" } });
    unregister();
  });
});

describe("F2.7, F2.8, F2.9, F2.11, F2.13 — TitleBar, DetailsGenerator, CaptionPanel, editLock, slideIndex", () => {
  it("renders PostApprovalTag in TitleBar when approvals are pending (F2.7)", async () => {
    const v1 = version("p1", 1);
    const c = contentFor(v1, { pendingApprovals: 2 });
    const fake = new FakeContentApi();
    fake.add(c, [v1]);
    const editor = new PostEditor(fake.api as unknown as EditorApi, c, v1);
    const listApprovals = vi.fn(async () => ({
      items: [{ id: "ap1", contentId: "p1", conversationId: "c1", messageId: "m1" }],
    }));

    wrap(
      <TitleBar
        save={{
          dirty: false,
          saving: false,
          error: null,
          lastSavedAt: null,
          save: async () => true,
          flush: async () => true,
          notify: () => {},
        }}
        editor={editor}
        snapshot={editor.getSnapshot()}
        status={{ label: "Taslak", tone: "neutral" }}
        menu={[]}
        onApprove={() => {}}
        onSchedule={() => {}}
        approve={{ visible: true, disabled: null, busy: false }}
        schedule={{ label: "Zamanla", disabled: null }}
        versionsOpen={false}
        setVersionsOpen={() => {}}
      />,
      { ...fake.api, approvals: { list: listApprovals } },
    );

    expect(screen.getByText("2 onay bekliyor")).toBeInTheDocument();
    expect(await screen.findByRole("button", { name: /Onaya git/ })).toBeInTheDocument();
    expect(screen.getByTitle("Sürümler")).toBeInTheDocument();
  });

  it("flushes before DetailsGenerator starts content.details and sends the flushed version (F2.8)", async () => {
    const user = userEvent.setup();
    let currentVer = 1;
    const onBeforeGenerate = vi.fn(async () => {
      currentVer = 3;
      return true;
    });
    const createJob = vi.fn(async () => ({ id: "j1", status: "queued" }));
    const v1 = version("p1", 1);
    const c = contentFor(v1);

    wrap(
      <DetailsGenerator
        content={c}
        captionDirty={false}
        onBeforeGenerate={onBeforeGenerate}
        getVersion={() => currentVer}
      />,
      { jobs: { create: createJob } },
    );

    await user.click(screen.getByRole("button", { name: "Bilgileri üret" }));
    expect(onBeforeGenerate).toHaveBeenCalledTimes(1);
    expect(createJob).toHaveBeenCalledWith({
      type: "content.details",
      brandId: "b1",
      contentId: "p1",
      payload: { version: 3 },
    });
  });

  it("counts uncommitted tagInput as dirty, commits on blur, and includes uncommitted tagInput on save (F2.9)", async () => {
    const user = userEvent.setup();
    const v1 = version("p1", 1);
    const c = contentFor(v1, { caption: "Merhaba\n\n#ilk" });
    const fake = new FakeContentApi();
    fake.add(c, [v1]);
    const editor = new PostEditor(fake.api as unknown as EditorApi, c, v1);
    const saveSpy = vi.spyOn(editor, "saveCaption");

    wrap(<CaptionPanel snapshot={editor.getSnapshot()} editor={editor} />, {
      ...fake.api,
      schedules: { list: async () => ({ items: [], nextCursor: null }) },
      contents: {
        ...fake.api.contents,
        performance: async () => ({ items: [] }),
      },
    });

    const tagBox = screen.getByRole("textbox", { name: "Hashtag ekle" });
    await user.type(tagBox, "organik");
    // Uncommitted tagInput already marks CaptionPanel dirty:
    expect(screen.getByRole("button", { name: "Açıklamayı kaydet" })).toBeInTheDocument();

    // Blur commits #organik as a chip:
    fireEvent.blur(tagBox);
    expect(screen.getByText("#organik")).toBeInTheDocument();

    // Type another tag without blurring and click save directly:
    await user.type(tagBox, "tarim");
    await user.click(screen.getByRole("button", { name: "Açıklamayı kaydet" }));
    await waitFor(() => expect(saveSpy).toHaveBeenCalledWith("Merhaba\n\n#ilk #organik #tarim"));
  });

  it("shows Boş tuval hazırlanıyor… on canvas.create and tracks slideIndex via setSlideIndex (F2.11, F2.13)", () => {
    const blank = content({ currentVersion: null });
    const fake = new FakeContentApi();
    fake.add(blank, []);
    const editor = new PostEditor(fake.api as unknown as EditorApi, blank, null);
    const createJob = {
      id: "jc1",
      type: "canvas.create",
      status: "running",
      contentId: "p1",
      brandId: "b1",
      createdAt: T,
      updatedAt: T,
    } as Job;
    expect(activeVersionJob([createJob], "p1")?.id).toBe("jc1");
    expect(editLock(editor.getSnapshot(), { jobRunning: true, activeJob: createJob })).toEqual({
      kind: "busy",
      message: "Boş tuval hazırlanıyor…",
    });

    const failedJob = { ...createJob, status: "failed" as const, error: "render failed" };
    expect(latestFailedVersionJob([failedJob], "p1")?.id).toBe("jc1");

    const vCarousel = version("p1", 1, [slide(), slide(), slide()]);
    const carouselEditor = new PostEditor(
      fake.api as unknown as EditorApi,
      contentFor(vCarousel, { type: "carousel" }),
      vCarousel,
    );
    carouselEditor.setSlideIndex(2);
    expect(carouselEditor.getSnapshot().slideIndex).toBe(2);
    expect(fake.createdJobs).toHaveLength(0);
  });
});

describe("F5.2 — Comments IntersectionObserver batching, unread retention & postOptions", () => {
  it("builds postOptions from summary.contents with fallback for selectedContentId", () => {
    const summary: CommentSummary = {
      unread: 3,
      brands: [],
      contents: [
        { contentId: "p1", unread: 2 },
        { contentId: "p2", unread: 1 },
      ],
      lastSyncAt: T,
      needsReconnect: [],
    };
    const opts = postOptions([], summary, "p-missing", new Map([["p1", "Hasat"]]));
    expect(opts).toEqual([
      { contentId: "p1", title: "Hasat", unread: 2 },
      { contentId: "p2", title: "Post", unread: 1 },
      { contentId: "p-missing", title: "Seçili post", unread: 0 },
    ]);
  });

  it("batches visible cards via IntersectionObserver after 1s and retains unread threads until filter changes", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const observers: {
      cb: IntersectionObserverCallback;
      el: Element | null;
    }[] = [];
    class FakeIO {
      el: Element | null = null;
      constructor(public cb: IntersectionObserverCallback) {
        observers.push(this);
      }
      observe(el: Element) {
        this.el = el;
      }
      unobserve() {}
      disconnect() {}
      takeRecords() {
        return [];
      }
    }
    vi.stubGlobal("IntersectionObserver", FakeIO);

    const makeComment = (id: string, over: Partial<PostComment> = {}): PostComment => ({
      id,
      brandId: "b1",
      socialAccountId: "a1",
      platform: "instagram",
      contentId: "p1",
      scheduleId: "s1",
      externalPostId: "e1",
      externalId: `x-${id}`,
      parentId: null,
      author: `user-${id}`,
      text: `Yorum ${id}`,
      likeCount: 0,
      hidden: false,
      own: false,
      createdAt: T,
      readAt: null,
      deletedAt: null,
      answered: false,
      pendingAction: null,
      suggestion: null,
      suggestionAt: null,
      ...over,
    });

    let serverUnread: CommentThread[] = [
      { ...makeComment("c1"), replies: [], contentTitle: "Hasat", permalink: null },
      { ...makeComment("c2"), replies: [], contentTitle: "Hasat", permalink: null },
    ];
    const read = vi.fn(async ({ ids }: { ids?: string[] }) => {
      if (ids) serverUnread = serverUnread.filter((c) => !ids.includes(c.id));
      return { updated: ids?.length ?? 0 };
    });
    const list = vi.fn(async ({ filter }: { filter?: string }) => ({
      items: filter === "unread" ? serverUnread : [],
      nextCursor: null,
    }));

    wrap(<CommentsBody brandId="b1" brandName="MTM" />, {
      comments: {
        summary: async () => ({
          unread: serverUnread.length,
          brands: [],
          contents: [{ contentId: "p1", unread: 2 }],
          lastSyncAt: T,
          needsReconnect: [],
        }),
        list,
        read,
        sync: async () => ({ id: "j1" }),
      },
      jobs: { get: async () => ({}) },
    });

    fireEvent.click(screen.getByRole("radio", { name: /^Okunmamış/ }));
    expect(await screen.findByText("Yorum c1")).toBeInTheDocument();
    expect(screen.getByText("Yorum c2")).toBeInTheDocument();

    // Not marked read on mount before IntersectionObserver triggers for >= 1s:
    expect(read).not.toHaveBeenCalled();
    for (const io of observers) {
      if (io.el)
        io.cb([{ isIntersecting: true, target: io.el } as IntersectionObserverEntry], io as never);
    }
    act(() => {
      vi.advanceTimersByTime(READ_VISIBLE_MS + 150);
    });
    await waitFor(() => expect(read).toHaveBeenCalledTimes(1));
    expect(read).toHaveBeenCalledWith({ ids: ["c1", "c2"] });

    // Even though `list({ filter: "unread" })` now returns [], threads stay rendered in the view!
    expect(screen.getByText("Yorum c1")).toBeInTheDocument();
    expect(screen.getByText("Yorum c2")).toBeInTheDocument();
  });
});

describe("F5.5 — AI provider override priority, loginUrl openExternal & GeminiRow errors", () => {
  it("prioritizes override over stale presence, opens loginUrl on ProviderRow login, and shows GeminiRow error", async () => {
    const user = userEvent.setup();
    const fb = createFallbackBridge();
    const openExternal = vi.fn(async () => undefined);
    setBridge({ ...fb, openExternal });

    const codexRow: AiProviderStatus = {
      provider: "codex",
      state: "signed_out",
      account: null,
      cliVersion: "1.0.0",
      defaultModel: null,
      models: [],
      loginUrl: null,
      tools: true,
      detail: null,
      checkedAt: T,
    };
    studioMock.presence = {
      ...basePresence,
      online: true,
      claude: {
        status: "signed_out",
        email: null,
        plan: null,
        cliVersion: "2.0.0",
        loginUrl: null,
        detail: null,
        checkedAt: T,
      },
      gemini: {
        status: "not_configured",
        mode: "none",
        apiKeyConfigured: false,
        cliVersion: "1.0.0",
        defaultModel: null,
        detail: null,
        checkedAt: T,
      },
      providers: [codexRow],
    };

    const claudeRefresh = vi.fn(async () => ({
      online: true,
      sent: 1,
      account: {
        status: "signed_in" as const,
        email: "yeni@mtm.com",
        plan: "Max",
        cliVersion: "2.0.0",
        loginUrl: null,
        detail: null,
        checkedAt: T,
      },
    }));
    const geminiRefresh = vi.fn(async () => {
      throw new Error("Gemini CLI yanıt vermedi");
    });
    const codexLogin = vi.fn(async () => ({
      online: true,
      sent: 1,
      providers: [{ ...codexRow, loginUrl: "https://auth.openai.com/device" }],
    }));

    const { rerender } = render(
      <QueryClientProvider
        client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}
      >
        <ApiContext.Provider
          value={
            {
              ai: {
                preferences: async () => ({ claudeLimit: "ask" }),
                keys: async () => ({ vaultReady: true, items: [] }),
              },
              workers: {
                claude: async () => ({ online: true, sent: 0, account: null }),
                claudeRefresh,
                claudeLogin: vi.fn(),
                gemini: async () => ({ online: true, sent: 0, account: null }),
                geminiRefresh,
                providers: async () => ({ online: true, sent: 0, providers: [codexRow] }),
                providersRefresh: vi.fn(),
                codexLogin,
                antigravityLogin: vi.fn(),
              },
              tools: { list: async () => ({ online: true, tools: [] }) },
            } as unknown as ApiClient
          }
        >
          <AiSection />
        </ApiContext.Provider>
      </QueryClientProvider>,
    );

    const claudeRowEl = document.querySelector('[data-settings-row="ai.claude"]') as HTMLElement;
    await user.click(within(claudeRowEl).getByRole("button", { name: "Yenile" }));
    expect(await within(claudeRowEl).findByText(/yeni@mtm\.com/)).toBeInTheDocument();

    const geminiRowEl = document.querySelector('[data-settings-row="ai.gemini"]') as HTMLElement;
    await user.click(within(geminiRowEl).getByRole("button", { name: "Yenile" }));
    expect(await within(geminiRowEl).findByText(/Gemini CLI yanıt vermedi/)).toBeInTheDocument();

    const codexRowEl = document.querySelector('[data-settings-row="ai.codex"]') as HTMLElement;
    await user.click(within(codexRowEl).getByRole("button", { name: "Giriş yap" }));
    await waitFor(() =>
      expect(openExternal).toHaveBeenCalledWith("https://auth.openai.com/device"),
    );

    // Updating presence.claude clears the override:
    studioMock.presence = {
      ...studioMock.presence,
      claude: {
        status: "signed_in",
        email: "canli@mtm.com",
        plan: "Pro",
        cliVersion: "2.0.0",
        loginUrl: null,
        detail: null,
        checkedAt: "2026-11-18T12:00:00.000Z",
      },
    };
    rerender(
      <QueryClientProvider
        client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}
      >
        <ApiContext.Provider value={{ ai: {}, workers: {}, tools: {} } as unknown as ApiClient}>
          <AiSection />
        </ApiContext.Provider>
      </QueryClientProvider>,
    );
    expect(within(claudeRowEl).getByText(/canli@mtm\.com/)).toBeInTheDocument();
  });
});

describe("F5.6, F5.8, F5.9 — Plans/approvals invalidations, mentions & conversation self-heal", () => {
  it("notifies onPlansChange, invalidates approvals on jobs.snapshot and products on storeApproval (F5.6)", async () => {
    const onPlansChange = vi.fn();
    const accept = vi.fn(async () => ({}));
    const controller = new ConversationController(
      "c1",
      {
        conversations: { watch: () => ({ close: () => {} }) },
        plans: { accept, reject: vi.fn(async () => ({})) },
      } as unknown as ApiClient,
      {
        choice: () => ({ model: "opus", effort: "medium" }),
        saveChoice: () => {},
        onPlansChange,
      },
    );
    const plan = {
      id: "pl1",
      brandId: "b1",
      status: "proposed",
      revision: 1,
      items: [],
    } as unknown as Plan;
    controller.apply({
      type: "conversation.snapshot",
      seq: 1,
      conversation: conversation(),
      messages: [],
      hasMoreMessages: false,
      activeRun: null,
      plans: [plan],
      aliases: [],
      presence: basePresence,
    });
    await controller.acceptPlan(plan);
    expect(onPlansChange).toHaveBeenCalledWith(expect.any(Array), "b1");

    controller.apply({
      type: "plan.updated",
      seq: 2,
      plan: { ...plan, status: "accepted" },
    });
    expect(onPlansChange).toHaveBeenCalledTimes(2);

    const qc = new QueryClient();
    const invSpy = vi.spyOn(qc, "invalidateQueries");
    function StreamProbe() {
      useApprovalStream();
      return null;
    }
    wrap(<StreamProbe />, {}, qc);
    act(() => {
      studioMock.jobsController.apply({
        type: "jobs.snapshot",
        jobs: [],
        presence: basePresence,
      });
    });
    expect(invSpy).toHaveBeenCalledWith({ queryKey: approvalKeys.all });

    storeApproval(qc, {
      id: "ap-prod",
      brandId: "b1",
      conversationId: null,
      messageId: null,
      contentId: null,
      productId: "prod-1",
      kind: "product_photo_upgrade",
      status: "approved",
      assetIds: ["a1"],
      approvedAssetId: "a1",
      checkReport: null,
      canRegenerate: false,
      regenerateJobId: null,
      createdAt: T,
      updatedAt: T,
    } as unknown as ApprovalRequest);
    expect(invSpy).toHaveBeenCalledWith({ queryKey: productKeys.list("b1") });
  });

  it("handles mid-mention replacement, code-point boundaries, ChatInput @ button/focus, and Composer brand race (F5.8)", async () => {
    // Surrogate pair (emoji) before @ and mid-mention suffix replacement:
    expect(activeMention("🌾 @böro", "🌾 @böro".length)).toEqual({ start: 3, query: "böro" });
    expect(insertMention("bak @eski-isim şuna", 4, 9, "yeni")).toEqual({
      text: "bak @yeni şuna",
      caret: 10,
    });

    const ref = createRef<ChatInputHandle>();
    const ent: EntityCandidate = {
      kind: "product",
      id: "pr1",
      slug: "boro",
      label: "Boro",
      imageAssetId: null,
      detail: "Gübre",
      pendingApprovals: 0,
    };
    const chatInputView = render(
      <ChatInput
        ref={ref}
        layers={NO_LAYERS}
        working={false}
        disabled={null}
        mentions={[
          {
            alias: "boro",
            assetId: null,
            previewUrl: null,
            isDraft: false,
            kind: "product",
            label: "Boro",
          },
        ]}
        onSend={async () => true}
        onStop={() => {}}
      />,
    );
    const box = screen.getByRole("textbox", { name: "Post hakkında yaz" }) as HTMLTextAreaElement;
    fireEvent.change(box, { target: { value: "merhaba", selectionStart: 7 } });
    fireEvent.click(screen.getByRole("button", { name: /Katman, ürün ya da post seç/ }));
    expect(box.value).toBe("merhaba @");
    expect(await screen.findByRole("option", { name: /Boro/ })).toBeInTheDocument();

    // focus(prefill) clears the open mention popover:
    act(() => {
      ref.current?.focus("yeni metin");
    });
    expect(box.value).toBe("yeni metin");
    expect(screen.queryByRole("option", { name: /Boro/ })).toBeNull();
    chatInputView.unmount();

    // Composer: A -> B -> A brand switch upload race + @slug warning from previous brand:
    const resolvers: ((asset: { id: string }) => void)[] = [];
    const uploadApi = vi.fn(
      () =>
        new Promise<{ id: string }>((resolve) => {
          resolvers.push(resolve);
        }),
    );
    const qc = new QueryClient();
    const { rerender } = render(
      <QueryClientProvider client={qc}>
        <ApiContext.Provider value={{ assets: { upload: uploadApi } } as unknown as ApiClient}>
          <Composer
            placeholder="Yaz"
            working={false}
            brandId="bA"
            entities={[ent]}
            initialText="@boro için görsel"
            onSend={async () => true}
          />
        </ApiContext.Provider>
      </QueryClientProvider>,
    );

    const fileInput = document.querySelector('input[type="file"]') as HTMLInputElement;
    const file = new File([new Uint8Array([1, 2, 3])], "test.png", { type: "image/png" });
    await act(async () => {
      fireEvent.change(fileInput, { target: { files: [file] } });
    });
    expect(uploadApi).toHaveBeenCalledTimes(1);

    // Switch A -> B -> A while upload #1 is still in flight:
    rerender(
      <QueryClientProvider client={qc}>
        <ApiContext.Provider value={{ assets: { upload: uploadApi } } as unknown as ApiClient}>
          <Composer
            placeholder="Yaz"
            working={false}
            brandId="bB"
            entities={[]}
            initialText="@boro için görsel"
            onSend={async () => true}
          />
        </ApiContext.Provider>
      </QueryClientProvider>,
    );
    expect(await screen.findByText(/@boro mesajda kaldı/)).toBeInTheDocument();

    rerender(
      <QueryClientProvider client={qc}>
        <ApiContext.Provider value={{ assets: { upload: uploadApi } } as unknown as ApiClient}>
          <Composer
            placeholder="Yaz"
            working={false}
            brandId="bA"
            entities={[ent]}
            initialText="@boro için görsel"
            onSend={async () => true}
          />
        </ApiContext.Provider>
      </QueryClientProvider>,
    );
    await waitFor(() => expect(uploadApi).toHaveBeenCalledTimes(3));

    // Stale upload #1 finishes first — must NOT mark draft ready with stale-1!
    await act(async () => {
      resolvers[0]?.({ id: "stale-1" });
    });
    const sendCalls: unknown[] = [];
    // Upload #3 finishes with fresh-3:
    await act(async () => {
      resolvers[2]?.({ id: "fresh-3" });
    });
    void sendCalls;
    // Verify send button is now enabled (upload #3 succeeded):
    await waitFor(() => expect(screen.getByRole("button", { name: "Gönder" })).not.toBeDisabled());
  });

  it("waits for initial snapshot in ensureMessage, self-heals repeated stale seq, and scopes useMessageFocus (F5.9)", async () => {
    const watchCalls: (number | undefined)[] = [];
    const watch = vi.fn((_id: string, _h: unknown, opts?: { after?: number }) => {
      watchCalls.push(opts?.after);
      return { close: vi.fn() };
    });
    const controller = new ConversationController(
      "c1",
      {
        conversations: {
          watch,
          messages: {
            list: vi.fn(async () => ({
              items: [message("m1", "user", [text("eski")])],
              nextCursor: null,
            })),
          },
        },
      } as unknown as ApiClient,
      { choice: () => ({ model: "opus", effort: "medium" }), saveChoice: () => {} },
    );

    // ensureMessage called BEFORE initial conversation.snapshot arrives:
    const pending = controller.ensureMessage("m1");
    controller.apply({
      type: "conversation.snapshot",
      seq: 5,
      conversation: conversation(),
      messages: [message("m2", "assistant", [text("yeni")])],
      hasMoreMessages: true,
      activeRun: null,
      plans: [],
      aliases: [],
      presence: basePresence,
    });
    expect(await pending).toBe(true);

    // First stale gap at seq 5 reconnects with after=5; repeated stale at seq 5 self-heals with after=undefined!
    controller.apply({ type: "run.updated", seq: 9, run: { id: "r9" } as never });
    expect(watchCalls.at(-1)).toBe(5);
    controller.apply({ type: "run.updated", seq: 9, run: { id: "r9" } as never });
    expect(watchCalls.at(-1)).toBeUndefined();

    // Scoped useMessageFocus pauses BEFORE ensureMessage and scrolls only inside `scroller`:
    const events: string[] = [];
    const otherScroll = vi.fn();
    const scopedScroll = vi.fn();

    function ScopeProbe() {
      const scroller = useRef<HTMLDivElement | null>(null);
      useMessageFocus(
        "c1",
        [
          {
            kind: "user",
            key: "m1",
            at: "2026-12-07T10:00:00.000Z",
            id: "m1",
            text: "hi",
            mentions: [],
            entityMentions: [],
            images: [],
          },
        ],
        () => events.push("pause"),
        async () => {
          events.push("ensure");
          return true;
        },
        scroller,
      );
      return (
        <div>
          <div
            data-message-id="m-target"
            ref={(el) => {
              if (el) el.scrollIntoView = otherScroll;
            }}
          />
          <div ref={scroller}>
            <div
              data-message-id="m-target"
              ref={(el) => {
                if (el) el.scrollIntoView = scopedScroll;
              }}
            />
          </div>
        </div>
      );
    }

    const { rerender } = render(<ScopeProbe />);
    act(() => focusMessage("c1", "m-missing"));
    await waitFor(() => expect(events).toEqual(["pause", "ensure"]));

    function FoundProbe() {
      const scroller = useRef<HTMLDivElement | null>(null);
      useMessageFocus(
        "c1",
        [
          {
            kind: "user",
            key: "m-target",
            at: "2026-12-07T10:00:00.000Z",
            id: "m-target",
            text: "hi",
            mentions: [],
            entityMentions: [],
            images: [],
          },
        ],
        undefined,
        undefined,
        scroller,
      );
      return (
        <div>
          <div
            data-message-id="m-target"
            ref={(el) => {
              if (el) el.scrollIntoView = otherScroll;
            }}
          />
          <div ref={scroller}>
            <div
              data-message-id="m-target"
              ref={(el) => {
                if (el) el.scrollIntoView = scopedScroll;
              }}
            />
          </div>
        </div>
      );
    }
    rerender(<FoundProbe />);
    act(() => focusMessage("c1", "m-target"));
    await waitFor(() => expect(scopedScroll).toHaveBeenCalledTimes(1));
    expect(otherScroll).not.toHaveBeenCalled();
  });
});

describe("F5.10, F5.11, F5.13, F5.14 — Tools, packaging, PlanProposalCard, BrandMark & failureText", () => {
  it("hides ToolRequired when outdated and confirms before uninstalling in ToolsList (F5.10)", async () => {
    const user = userEvent.setup();
    const uninstall = vi.fn(async () => undefined);
    const outdatedTool: ToolStatus = {
      id: "ffmpeg",
      label: "FFmpeg",
      purpose: "Video",
      source: "studio",
      sourceUrl: "https://ffmpeg.org",
      state: "outdated",
      installable: true,
      removable: true,
      optional: false,
      location: "studio",
      version: "6.0",
      targetVersion: "7.0",
      sizeBytes: 50_000_000,
      progress: null,
      note: null,
      path: "/opt/ffmpeg",
      error: null,
      jobId: null,
    };
    studioMock.presence = { ...basePresence, online: true, tools: [outdatedTool] };

    const { container } = wrap(<ToolRequired id="ffmpeg" />, {
      tools: { list: async () => ({ online: true, tools: [outdatedTool] }), uninstall },
    });
    expect(container).toBeEmptyDOMElement();

    wrap(<ToolsList />, {
      tools: { list: async () => ({ online: true, tools: [outdatedTool] }), uninstall },
    });
    await user.click(screen.getByRole("button", { name: "Kaldır" }));
    expect(uninstall).not.toHaveBeenCalled();
    const dialog = await screen.findByRole("dialog", { name: "FFmpeg kaldırılsın mı?" });
    await user.click(within(dialog).getByRole("button", { name: "Kaldır" }));
    await waitFor(() => expect(uninstall).toHaveBeenCalledWith("ffmpeg"));
  });

  it("subscribes to packaging.onChange and shows danger toasts when loginItem.set / workerEnv.set throws (F5.11)", async () => {
    const user = userEvent.setup();
    let packagingListener: (() => void) | undefined;
    const fb = createFallbackBridge();
    const loginSet = vi.fn(async () => {
      throw new Error("Giriş öğesi değiştirilemedi");
    });
    const envSet = vi.fn(async () => {
      throw new Error("Anahtar Zinciri hatası");
    });
    setBridge({
      ...fb,
      packaging: {
        health: async () => null,
        runtime: async () => null,
        onChange: (cb: () => void) => {
          packagingListener = cb;
          return () => {};
        },
        loginItem: {
          get: async () => ({ supported: true, enabled: false, note: "" }),
          set: loginSet,
        },
        workerEnv: {
          get: async () => ({
            sealed: true,
            entries: [],
            imported: null,
            editable: [{ name: "ELEVENLABS_API_KEY", label: "ElevenLabs", secret: true }],
          }),
          set: envSet,
          remove: vi.fn(),
        },
      } as never,
    });

    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const invSpy = vi.spyOn(qc, "invalidateQueries");
    wrap(
      <>
        <StartupRows />
        <WorkerKeyRows />
      </>,
      {},
      qc,
    );

    const loginSwitch = await screen.findByRole("switch", { name: /Mac açılınca.*başlat/i });
    await user.click(loginSwitch);
    await waitFor(() =>
      expect(useAppStore.getState().toasts.at(-1)?.message).toContain(
        "Giriş öğesi değiştirilemedi",
      ),
    );

    await user.type(screen.getByLabelText("Değer"), "sk-123");
    await user.click(screen.getByRole("button", { name: "Kaydet" }));
    await waitFor(() =>
      expect(useAppStore.getState().toasts.at(-1)?.message).toContain("Anahtar Zinciri hatası"),
    );

    act(() => packagingListener?.());
    expect(invSpy).toHaveBeenCalledWith({ queryKey: ["login-item"] });
    expect(invSpy).toHaveBeenCalledWith({ queryKey: ["worker-env"] });
  });

  it("renders planErrors & ErrorDetail in ChatPanel and excludes succeeded items from PlanProposalCard estimate (F5.13)", async () => {
    const user = userEvent.setup();
    const items = Array.from({ length: 6 }, (_, i) => ({
      id: `it-${i}`,
      title: `Post ${i}`,
      date: "2026-11-20",
      platforms: ["instagram" as const],
      contentType: "post" as const,
      status: "accepted" as const,
      source: "ai" as const,
      contentId: null,
      pillar: null,
      hook: null,
      brief: "",
      generation: i < 4 ? { jobId: `j-${i}`, status: "succeeded" as const } : undefined,
    }));
    const plan = {
      id: "pl-est",
      brandId: "b1",
      title: "Kasım Planı",
      periodStart: "2026-11-01",
      periodEnd: "2026-11-30",
      status: "proposed",
      revision: 1,
      items,
      createdAt: T,
      updatedAt: T,
    } as unknown as Plan;

    const acceptAndGenerate = vi.fn(async () => undefined);
    wrap(
      <PlanProposalCard
        plan={plan}
        busy={false}
        controller={{
          acceptAndGenerate,
          acceptPlan: vi.fn(),
          generatePlan: vi.fn(),
          rejectPlan: vi.fn(),
          decideConsent: vi.fn(),
          answerAll: vi.fn(),
        }}
        onEdit={() => {}}
      />,
      {},
    );
    // 6 items total, 4 already succeeded -> only 2 remaining (< needsEstimate threshold), so no EstimateDialog!
    await user.click(screen.getByRole("button", { name: "Onayla ve üret" }));
    expect(acceptAndGenerate).toHaveBeenCalledWith(plan);

    // ChatPanel shows planErrors and ErrorDetail:
    const controller = new ConversationController(
      "c-post",
      { conversations: { watch: () => ({ close: () => {} }) } } as unknown as ApiClient,
      { choice: () => ({ model: "opus", effort: "medium" }), saveChoice: () => {} },
    );
    controller.apply({
      type: "conversation.snapshot",
      seq: 1,
      conversation: conversation({ id: "c-post" }),
      messages: [
        message("m-plan", "assistant", [{ type: "plan_proposal", planId: "pl-err" } as never]),
      ],
      hasMoreMessages: false,
      activeRun: null,
      plans: [{ ...plan, id: "pl-err", status: "accepted" }],
      aliases: [],
      presence: basePresence,
    });
    const baseSnap = controller.getSnapshot();
    const chat: PostChat = {
      conversationId: "c-post",
      controller,
      snapshot: {
        ...baseSnap,
        planErrors: { "pl-err": "Üretim kuyruğu dolu" },
        error: "İstek başarısız oldu.",
        errorDetail: "HTTP 502 Bad Gateway",
      },
      working: false,
      choice: { model: "opus", effort: "medium" },
      setChoice: null,
      send: async () => true,
      stop: () => {},
      restart: () => {},
    };
    wrap(<ChatPanel chat={chat} onStarter={() => {}} />, {});
    expect(screen.getByText(/Üretim kuyruğu dolu/)).toBeInTheDocument();
    expect(screen.getByText("Ayrıntı")).toBeInTheDocument();
    expect(screen.getByText("HTTP 502 Bad Gateway")).toBeInTheDocument();
  });

  it("resets BrandMark broken state on logoAssetId change, fixes ModeSwitch tooltip, and formats failureText (F5.14)", () => {
    const { rerender } = render(<BrandMark name="MTM" initials="MA" logoAssetId="broken-logo" />);
    const img = screen.getByRole("img", { name: "MTM logosu" });
    fireEvent.error(img);
    expect(screen.queryByRole("img", { name: "MTM logosu" })).toBeNull();
    expect(screen.getByText("MA")).toBeInTheDocument();

    rerender(<BrandMark name="MTM" initials="MA" logoAssetId="working-logo" />);
    expect(screen.getByRole("img", { name: "MTM logosu" })).toHaveAttribute(
      "src",
      expect.stringContaining("working-logo"),
    );

    render(<ModeSwitch mode="edit" onMode={() => {}} />);
    expect(screen.getByRole("radio", { name: "Sohbet" })).toHaveAttribute("title", "Sohbet");
    expect(screen.getByRole("radio", { name: "Düzenle" })).toHaveAttribute("title", "Düzenle (V)");

    expect(
      syncStateText({
        socialAccountId: "a1",
        platform: "instagram",
        handle: "@mtm",
        insightsSyncedAt: null,
        commentsSyncedAt: null,
        error: "fetch failed: ECONNRESET",
        needsReconnect: false,
        retryAt: null,
      }),
    ).toBe("Bağlantı kurulamadı.");
    expect(insightStatusText({ status: "error", note: "rate limit exceeded" })).toBe(
      "Yapay zekâ kullanım sınırına takıldı.",
    );
    expect(
      actionText({
        id: "a1",
        kind: "reply",
        status: "failed",
        text: "x",
        error: "timeout waiting for worker",
        createdAt: T,
        updatedAt: T,
      }).text,
    ).toBe("Yanıt gönderilemedi: İş zamanında bitmedi.");
  });
});
