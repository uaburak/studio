// The chat's post images in the viewer, its step rows, the active jobs area and the follow-up
// states after approvals; the viewer's side peeks and its paging slide.
import type { ConversationStreamMessage, Job, Message, WorkerPresence } from "@studio/contract";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MotionGlobalConfig } from "motion/react";
import type { ReactNode } from "react";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { ConsentCard, StepLine } from "../../src/renderer/components/chat/blocks.tsx";
import { ChatView } from "../../src/renderer/components/chat/chat-view.tsx";
import { ImageGrid } from "../../src/renderer/components/chat/images.tsx";
import { Lightbox } from "../../src/renderer/components/chat/lightbox.tsx";
import { scopedSource, ZoomableImage } from "../../src/renderer/components/ui/zoomable-image.tsx";
import { chatPostLightbox } from "../../src/renderer/features/posts/chat-post-lightbox.ts";
import {
  activeJobs,
  approvalFollowJob,
  conversationJobs,
  followState,
  jobTimeline,
  STALL_MS,
} from "../../src/renderer/lib/job-follow.ts";
import { PEEK_OPACITY, peekRect } from "../../src/renderer/lib/lightbox.ts";
import { stepRefs } from "../../src/renderer/lib/transcript.ts";
import { useAppStore } from "../../src/renderer/state/app-store.ts";
import { appendJobLog } from "../../src/renderer/state/jobs.ts";
import { conversation, message, presence, state, text } from "./fixtures.ts";
import { FakeSocket, renderLive, resetLive } from "./live-harness.tsx";
import { contentFor, job, slide, T, version } from "./post-fixtures.ts";
import { shownBox, stubAnimate } from "./waapi-stub.ts";

beforeAll(() => {
  MotionGlobalConfig.skipAnimations = true;
});
afterAll(() => {
  MotionGlobalConfig.skipAnimations = false;
});
beforeEach(() => {
  Element.prototype.scrollTo ??= () => undefined;
});
afterEach(() => {
  act(() => useAppStore.setState({ lightbox: null, toasts: [] }));
  resetLive();
});

const NOW = Date.parse(T);

const macPresence = (over: Partial<WorkerPresence> = {}): WorkerPresence => ({
  ...presence,
  workers: [
    {
      workerId: "mac-1",
      capabilities: ["chat.turn", "content.generate", "content.render"],
      concurrency: 2,
      connectedAt: T,
      lastSeenAt: T,
      draining: false,
      features: ["host:mac", "engine:wecra"],
    },
  ],
  ...over,
});

function withQuery(ui: ReactNode) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(<QueryClientProvider client={client}>{ui}</QueryClientProvider>);
}

// --- follow-up states (pure) ----------------------------------------------------------------------

describe("job follow-up states", () => {
  it("running, queued (Mac closed / the Hub's reason), stuck (no progress, failed), done", () => {
    const running = job({
      id: "g1",
      type: "content.generate",
      status: "running",
      startedAt: T,
      updatedAt: T,
      progressMessage: "Tasarım yönleri belirleniyor",
    });
    expect(followState(running, macPresence(), NOW + 1_000)).toMatchObject({
      kind: "running",
      label: "Devam ediyor",
      detail: "Tasarım yönleri belirleniyor",
    });
    expect(followState(running, macPresence(), NOW + STALL_MS + 1_000)).toMatchObject({
      kind: "stuck",
      label: "Takıldı",
      cancellable: true,
    });

    const waiting = job({
      id: "g2",
      type: "content.generate",
      status: "queued",
      progressMessage: "Bekliyor: Mac'teki Studio açılınca üretilecek (Wecra motoru)",
    });
    expect(followState(waiting, macPresence(), NOW)).toMatchObject({
      kind: "queued",
      label: "Sırada bekliyor",
      detail: "Mac'teki Studio açılınca üretilecek (Wecra motoru)",
    });
    // No Hub message, but no connected worker runs it (the Mac is closed).
    const canvas = job({ id: "g3", type: "canvas.apply", status: "queued" });
    expect(followState(canvas, { ...presence, online: false, workers: [] }, NOW)).toMatchObject({
      kind: "queued",
      detail: "Mac açılınca başlayacak",
    });

    const failed = job({
      id: "g4",
      type: "content.generate",
      status: "failed",
      error: "Wecra oturumu kapandı",
    });
    expect(followState(failed, macPresence(), NOW)).toMatchObject({
      kind: "stuck",
      detail: "Wecra oturumu kapandı",
      retryable: true,
    });
    const done = job({ id: "g5", status: "succeeded", output: { version: 3 } });
    expect(followState(done, macPresence(), NOW)).toMatchObject({
      kind: "done",
      detail: "v3 hazır",
    });
  });

  it("keeps a job's progress lines and lays out its timeline", () => {
    let log = appendJobLog(undefined, job({ id: "g", status: "queued", updatedAt: T }));
    const step = (message: string, at: string) =>
      job({ id: "g", status: "running", progressMessage: message, updatedAt: at, startedAt: T });
    log = appendJobLog(log, step("Marka profili okunuyor", "2026-11-17T10:00:05.000Z"));
    log = appendJobLog(log, step("Marka profili okunuyor", "2026-11-17T10:00:06.000Z"));
    log = appendJobLog(log, step("Görseller yükleniyor", "2026-11-17T10:01:00.000Z"));
    expect(log).toHaveLength(3);
    const finished = job({
      id: "g",
      type: "content.generate",
      status: "failed",
      startedAt: T,
      finishedAt: "2026-11-17T10:02:00.000Z",
      error: "x",
    });
    expect(jobTimeline(finished, log).map((r) => r.label)).toEqual([
      "Kuyruğa alındı",
      "Başladı",
      "Marka profili okunuyor",
      "Görseller yükleniyor",
      "Başarısız oldu",
    ]);
  });

  it("finds a conversation's jobs, the active ones, and an approval's placing job", () => {
    const jobs = [
      job({
        id: "a",
        type: "content.generate",
        status: "running",
        payload: { conversationId: "c1" },
        contentId: "x",
      }),
      job({ id: "b", type: "content.render", status: "queued", contentId: "p9" }),
      job({ id: "c", type: "chat.turn", status: "running", payload: { conversationId: "c1" } }),
      job({
        id: "d",
        type: "content.generate",
        status: "succeeded",
        payload: { conversationId: "c2" },
      }),
    ];
    const mine = conversationJobs(jobs, "c1", new Set(["p9"]));
    expect(mine.map((j) => j.id).sort()).toEqual(["a", "b"]);
    expect(activeJobs(mine)).toHaveLength(2);
    const placing = approvalFollowJob(
      [
        job({
          id: "r",
          type: "content.render",
          status: "running",
          contentId: "p1",
          createdAt: "2026-11-17T10:05:00.000Z",
        }),
      ],
      { contentId: "p1", decidedAt: "2026-11-17T10:05:00.000Z", status: "approved" },
    );
    expect(placing?.id).toBe("r");
  });

  it("links a step to the posts it queued", () => {
    const parts: Message["parts"] = [
      {
        type: "tool_step",
        id: "s1",
        name: "get_brand_profile",
        label: "Marka profili okundu",
        state: "done",
        summary: "Gituar",
      },
      {
        type: "tool_step",
        id: "s2",
        name: "generate_post",
        label: "Post üretimi kuyruğa alındı",
        state: "done",
        summary: "Kapo · 1 iş",
      },
      { type: "content_ref", contentId: "p1", version: null, note: "Üretiliyor" },
    ];
    const m = message("m", "assistant", parts);
    expect(stepRefs(parts, 0, m, [])).toEqual([]);
    expect(stepRefs(parts, 1, m, [])).toEqual(["p1"]);
  });
});

// --- step rows ------------------------------------------------------------------------------------

describe("step rows", () => {
  const generate = {
    type: "tool_step" as const,
    id: "s2",
    name: "generate_post",
    label: "Post üretimi kuyruğa alındı",
    state: "done" as const,
    summary: "Kapo Kullanım Rehberi · 1 iş",
  };

  it("a step is one collapsed row that opens into its details", () => {
    const onToggle = vi.fn();
    const group = {
      key: "g",
      steps: [generate],
      isExpanded: false,
      thumbnails: [],
      isLive: false,
      summary: generate.label,
      hasErrors: false,
      refs: { s2: ["p1"] },
    };
    const view = withQuery(<StepLine group={group} onToggle={onToggle} />);
    const row = screen.getByRole("button", { name: /Post üretimi kuyruğa alındı/ });
    expect(row).toHaveAttribute("aria-expanded", "false");
    expect(row.textContent).toContain("Kapo Kullanım Rehberi · 1 iş");
    expect(screen.queryByTestId("step-details")).toBeNull();
    fireEvent.click(row);
    expect(onToggle).toHaveBeenCalledOnce();
    view.rerender(
      <QueryClientProvider client={new QueryClient()}>
        <StepLine group={{ ...group, isExpanded: true }} onToggle={onToggle} />
      </QueryClientProvider>,
    );
    const details = screen.getByTestId("step-details");
    // What the step did, never the tool's code name (2026-12-07).
    expect(details.textContent).not.toContain("generate_post");
    // The post's job is not in the feed (no API here): it still offers the post.
    expect(within(details).getByRole("button", { name: "Postu aç" })).toBeInTheDocument();
  });

  it("groups several steps; a running one spins with its elapsed time, an error is red", () => {
    vi.useFakeTimers({ toFake: ["Date", "setInterval", "clearInterval"] });
    vi.setSystemTime(NOW + 65_000);
    try {
      withQuery(
        <StepLine
          group={{
            key: "g",
            steps: [
              {
                ...generate,
                id: "a",
                name: "view_post",
                label: "Posta bakılıyor…",
                state: "running",
                summary: null,
              },
              {
                ...generate,
                id: "b",
                name: "revise_post",
                label: "Düzeltme başlatılıyor…",
                state: "error",
                summary: "Post bulunamadı",
              },
            ],
            isExpanded: true,
            thumbnails: [],
            isLive: false,
            summary: "1 posta baktı, 1 başarısız",
            hasErrors: true,
            starts: { a: NOW },
          }}
          onToggle={() => undefined}
        />,
      );
      const running = document.querySelector('[data-step="a"]') as HTMLElement;
      expect(running.dataset.state).toBe("running");
      expect(running.querySelector('[aria-label="Yükleniyor"], svg')).not.toBeNull();
      expect(running.textContent).toMatch(/1dk 5sn/);
      expect(running.textContent).toContain("Posta bakılıyor");
      const failed = document.querySelector('[data-step="b"]') as HTMLElement;
      expect(within(failed).getByText("Düzeltme başlatılıyor").className).toContain("text-danger");
      expect(failed.textContent).toContain("Post bulunamadı");
    } finally {
      vi.useRealTimers();
    }
  });
});

// --- consent follow-up ----------------------------------------------------------------------------

describe("consent card follow-up", () => {
  const consent = {
    type: "consent" as const,
    consentId: "k1",
    tool: "generate_post",
    title: "AI görsel üretilsin mi?",
    detail: null,
    state: "allowed" as const,
    decidedAt: T,
  };
  const stub = {
    acceptAndGenerate: vi.fn(),
    acceptPlan: vi.fn(),
    generatePlan: vi.fn(),
    rejectPlan: vi.fn(),
    decideConsent: vi.fn(),
    answerAll: vi.fn(),
  };
  const step = {
    type: "tool_step" as const,
    id: "s",
    name: "generate_post",
    label: "Post üretimi başlatılıyor…",
    state: "running" as const,
    summary: null,
  };

  it("says the work goes on, was cut off, or is stuck", () => {
    const m = message("m", "assistant", [step, consent], { status: "streaming" });
    const view = withQuery(
      <ConsentCard
        message={m}
        consent={consent}
        busy={false}
        controller={stub}
        follow={{ step, refs: [], replyActive: true }}
      />,
    );
    expect(screen.getByTestId("consent-follow")).toHaveAttribute("data-follow", "running");
    expect(screen.getByText(/Devam ediyor · Post üretimi başlatılıyor/)).toBeInTheDocument();
    view.rerender(
      <QueryClientProvider client={new QueryClient()}>
        <ConsentCard
          message={m}
          consent={consent}
          busy={false}
          controller={stub}
          follow={{ step, refs: [], replyActive: false }}
        />
      </QueryClientProvider>,
    );
    expect(screen.getByTestId("consent-follow")).toHaveAttribute("data-follow", "stuck");
    expect(screen.getByText(/Takıldı · yanıt yarıda kaldı/)).toBeInTheDocument();
  });
});

// --- the chat: post images in the viewer, the active jobs area, post follow-ups -------------------

function snapshot(messages: Message[]): ConversationStreamMessage {
  const s = state({ seq: 1, conversation: conversation({ lastSeq: 1 }) });
  return {
    type: "conversation.snapshot",
    seq: 1,
    conversation: s.conversation,
    messages,
    hasMoreMessages: false,
    activeRun: null,
    plans: [],
    aliases: [],
    presence: macPresence(),
  };
}

const v1 = version("p1", 1, [slide({ renderedAssetId: "p1a" }), slide({ renderedAssetId: "p1b" })]);
const v2 = version("p2", 1, [slide({ renderedAssetId: "p2a" })]);
const p1 = contentFor(v1, { title: "Birinci post" });
const p2 = contentFor(v2, { id: "p2", title: "İkinci post" });

function chatApi(method: string, path: string) {
  if (method === "GET" && path.startsWith("/api/contents/p1/versions/1")) return v1;
  if (method === "GET" && path.startsWith("/api/contents/p2/versions/1")) return v2;
  if (method === "GET" && path.startsWith("/api/contents/p1")) return p1;
  if (method === "GET" && path.startsWith("/api/contents/p2")) return p2;
  if (method === "POST" && path === "/api/jobs/g2/retry")
    return job({ id: "g3", type: "content.generate", status: "queued", contentId: "p2" });
  return undefined;
}

async function openChat(jobs: Job[]) {
  const live = renderLive(
    <>
      <ChatView id="c1" />
      <Lightbox />
    </>,
    chatApi,
  );
  const jobsSocket = await waitFor(() => {
    const s = FakeSocket.find("/jobs/stream");
    if (!s) throw new Error("no job stream yet");
    return s;
  });
  act(() => {
    jobsSocket.open();
    jobsSocket.push({ type: "jobs.snapshot", jobs, presence: macPresence() });
  });
  const chat = await waitFor(() => {
    const s = FakeSocket.find("/conversations/c1");
    if (!s) throw new Error("no conversation stream yet");
    return s;
  });
  act(() => {
    chat.open();
    chat.push(
      snapshot([
        message("u1", "user", [text("İki post üret")]),
        message("m1", "assistant", [
          text("İlki hazır:"),
          { type: "content_ref", contentId: "p1", version: null, note: "Üretiliyor" },
          text("İkincisi:"),
          { type: "content_ref", contentId: "p2", version: null, note: "Üretiliyor" },
        ]),
      ]),
    );
  });
  await waitFor(() => expect(screen.getAllByRole("button", { name: /^Slayt/ })).toHaveLength(3));
  return { live, jobsSocket };
}

describe("chat post images and jobs", () => {
  it("a slide opens the viewer across every post image; paging scrolls the chat", async () => {
    const scrolled: Element[] = [];
    const original = Element.prototype.scrollIntoView;
    Element.prototype.scrollIntoView = function (this: Element) {
      scrolled.push(this);
    };
    try {
      await openChat([]);
      const slides = screen.getAllByRole("button", { name: /^Slayt/ });
      fireEvent.click(slides[1] as HTMLElement); // the first post's second slide
      expect(await screen.findByText("2 / 3")).toBeInTheDocument();
      expect(screen.getByText("Birinci post · 2 / 2")).toBeInTheDocument();
      // Its own thumbnail is the source (hidden while the viewer shows it).
      const img = (i: number) => (slides[i] as HTMLElement).querySelector("img") as HTMLElement;
      expect(img(1).style.visibility).toBe("hidden");
      const dialog = screen.getByRole("dialog", { name: "Görsel" });
      expect(within(dialog).getByRole("button", { name: "Postu aç" })).toBeInTheDocument();

      fireEvent.keyDown(window, { key: "ArrowRight" });
      expect(screen.getByText("3 / 3")).toBeInTheDocument();
      expect(within(dialog).getByText("İkinci post")).toBeInTheDocument();
      await waitFor(() => expect(scrolled.at(-1)).toBe(slides[2]));
      expect(img(2).style.visibility).toBe("hidden");
      expect(img(1).style.visibility).toBe("");
    } finally {
      Element.prototype.scrollIntoView = original;
    }
  });

  it("a turn's jobs sit in the chat under its reply and stay once done", async () => {
    const running = job({
      id: "g1",
      type: "content.generate",
      status: "running",
      contentId: "p2",
      startedAt: T,
      updatedAt: new Date().toISOString(),
      progress: 0.4,
      progressMessage: "Görseller hazırlanıyor",
      payload: { conversationId: "c1", title: "İkinci post", engine: "wecra" },
      workerId: "mac-1",
    });
    const { jobsSocket } = await openChat([running]);
    // Not above the composer any more: in the transcript, a framed task list always on show.
    expect(screen.queryByTestId("active-jobs")).toBeNull();
    const fold = await screen.findByTestId("turn-jobs");
    expect(within(fold).getByRole("list", { name: "İşler" })).toBeInTheDocument();
    const row = fold.querySelector('[data-job="g1"]') as HTMLElement;
    expect(row.dataset.follow).toBe("running");
    // A row opens into what the job did, step by step.
    fireEvent.click(within(row).getByRole("button", { expanded: false }));
    expect(within(row).getByRole("list", { name: "İşin adımları" })).toBeInTheDocument();
    act(() =>
      jobsSocket.push({
        type: "job.updated",
        job: {
          ...running,
          status: "succeeded",
          finishedAt: new Date().toISOString(),
          output: { version: 1 },
        },
      }),
    );
    // Done: it stays, with a check.
    await waitFor(() =>
      expect(
        (screen.getByTestId("turn-jobs").querySelector('[data-job="g1"]') as HTMLElement).dataset
          .follow,
      ).toBe("done"),
    );
    // The row opens from anywhere on it, its step list still there.
    const doneRow = screen.getByTestId("turn-jobs").querySelector('[data-job="g1"]') as HTMLElement;
    expect(within(doneRow).getByRole("list", { name: "İşin adımları" })).toBeInTheDocument();
  });

  it("a failed generation shows Takıldı with the reason and retries", async () => {
    const failed = job({
      id: "g2",
      type: "content.generate",
      status: "failed",
      contentId: "p2",
      error: "Tasarım ajanı yanıt vermedi",
      payload: { conversationId: "c1", title: "İkinci post" },
    });
    const { live } = await openChat([failed]);
    const card = document.querySelector('[data-post-content="p2"]') as HTMLElement;
    const line = await waitFor(() => {
      const el = card.querySelector('[data-follow="stuck"]');
      if (!el) throw new Error("no follow line");
      return el as HTMLElement;
    });
    expect(line.textContent).toContain("Takıldı");
    expect(line.textContent).toContain("Tasarım ajanı yanıt vermedi");
    // The stale "Üretiliyor" note is gone.
    expect(card.textContent).not.toContain("Üretiliyor");
    fireEvent.click(within(line).getByRole("button", { name: /Yeniden dene/ }));
    await waitFor(() =>
      expect(live.calls.some((c) => c.method === "POST" && c.path === "/api/jobs/g2/retry")).toBe(
        true,
      ),
    );
  });
});

describe("chat post lightbox order", () => {
  it("shows each post once, at the clicked card, in transcript order", () => {
    const posts = { p1: { content: p1, version: v1 }, p2: { content: p2, version: v2 } };
    const box = chatPostLightbox(
      [
        { key: "m1:a", contentId: "p1" },
        { key: "m1:b", contentId: "p2" },
        { key: "m2:a", contentId: "p1" },
      ],
      { key: "m1:a", slide: 1 },
      (id) => posts[id as "p1" | "p2"] ?? null,
    );
    expect(box?.images.map((i) => i.assetId)).toEqual(["p1a", "p1b", "p2a"]);
    expect(box?.index).toBe(1);
    expect(box?.owners[0]?.key).toBe("m1:a");
  });
});

// --- the viewer: side peeks, paging to a picture never loaded, the clicked source ---------------

const IMAGES = [
  { assetId: "a", url: "data:,a", caption: "@bir", width: 800, height: 1000 },
  { assetId: "b", url: "data:,b", caption: "@iki", width: 1200, height: 800 },
  { assetId: "c", url: "data:,c", caption: "@üç", width: 1000, height: 1000 },
];

describe("viewer side peeks", () => {
  it("places a peek beside the picture, never over it; none when it would not show", () => {
    const current = { x: 260, y: 64, width: 505, height: 632 };
    const next = peekRect(current, { width: 800, height: 1000 }, { width: 1024, height: 768 }, 1);
    expect(next?.x).toBeGreaterThanOrEqual(current.x + current.width);
    const wide = { x: 64, y: 64, width: 896, height: 500 };
    expect(
      peekRect(wide, { width: 1200, height: 800 }, { width: 1024, height: 768 }, 1),
    ).toBeNull();
  });

  it("shows the neighbours faded; clicking one slides to it; none past the ends", async () => {
    // Portrait, square, wide: a wide picture leaves no room for a peek beside it.
    const images = [IMAGES[0], IMAGES[2], IMAGES[1]] as typeof IMAGES;
    render(
      <>
        <ImageGrid images={images} />
        <Lightbox />
      </>,
    );
    fireEvent.click(screen.getByRole("button", { name: "Görseli aç: @bir" }));
    expect(screen.queryByTestId("lightbox-peek-prev")).toBeNull();
    const next = await screen.findByTestId("lightbox-peek-next");
    await waitFor(() => expect(Number(next.style.opacity)).toBeCloseTo(PEEK_OPACITY));
    fireEvent.click(next);
    expect(screen.getByText("2 / 3")).toBeInTheDocument();
    expect(screen.getByTestId("lightbox-frame")).toHaveAttribute("data-motion", "slide");
    const prev = await screen.findByTestId("lightbox-peek-prev");
    await waitFor(() => expect(Number(prev.style.opacity)).toBeCloseTo(PEEK_OPACITY));
    fireEvent.click(await screen.findByTestId("lightbox-peek-next"));
    expect(screen.getByText("3 / 3")).toBeInTheDocument();
    await waitFor(() => expect(screen.queryByTestId("lightbox-peek-next")).toBeNull());
  });
});

describe("viewer paging regression", () => {
  it("paging to a picture never loaded slides and is not re-opened when it loads", async () => {
    // No known sizes: the frame learns the size from the picture itself.
    const unknown = IMAGES.map(({ width: _w, height: _h, ...rest }) => rest);
    render(<Lightbox />);
    act(() => useAppStore.getState().openLightbox({ images: unknown, index: 0 }));
    const frame = screen.getByTestId("lightbox-frame");
    expect(frame).toHaveAttribute("data-motion", "open");
    fireEvent.keyDown(window, { key: "ArrowRight" });
    expect(screen.getByText("2 / 3")).toBeInTheDocument();
    expect(frame).toHaveAttribute("data-motion", "slide");
    // The full picture arrives later, with its own size.
    const img = frame.querySelector('img[src="data:,b"]') as HTMLImageElement;
    Object.defineProperty(img, "naturalWidth", { value: 1600, configurable: true });
    Object.defineProperty(img, "naturalHeight", { value: 900, configurable: true });
    fireEvent.load(img);
    await waitFor(() => expect(frame).toHaveAttribute("data-motion", "refit"));
    expect(frame).not.toHaveAttribute("data-motion", "open");
  });
});

describe("viewer source is the clicked element", () => {
  it("never another container's copy of the same picture", () => {
    const sources = new Map<number, Element>();
    const panelCopy = document.createElement("img");
    document.body.append(panelCopy);
    const clicked = document.createElement("button");
    document.body.append(clicked);
    sources.set(0, panelCopy);
    expect(scopedSource(sources, { index: 0, el: clicked }, 0)).toBe(clicked);
    clicked.remove();
    // Gone: the group's own thumbnail (or null: a fade), never a global lookup.
    expect(scopedSource(new Map(), { index: 0, el: clicked }, 0)).toBeNull();
    panelCopy.remove();
  });

  it("zooms out of the tile that was clicked, not an identical one elsewhere", () => {
    const rect = (x: number) =>
      ({
        x,
        y: 40,
        left: x,
        top: 40,
        width: 100,
        height: 100,
        right: x + 100,
        bottom: 140,
        toJSON: () => ({}),
      }) as DOMRect;
    render(
      <>
        <div data-testid="panel">
          <ZoomableImage image={IMAGES[0] as (typeof IMAGES)[number]} />
        </div>
        <div data-testid="page">
          <ZoomableImage image={IMAGES[0] as (typeof IMAGES)[number]} />
        </div>
        <Lightbox />
      </>,
    );
    const buttons = screen.getAllByRole("button", { name: "Görseli aç: @bir" });
    const panel = buttons[0] as HTMLElement;
    const page = buttons[1] as HTMLElement;
    const place = (el: HTMLElement, x: number) => {
      el.getBoundingClientRect = () => rect(x);
      (el.querySelector("img") as HTMLElement).getBoundingClientRect = () => rect(x);
    };
    place(panel, 700);
    place(page, 40);
    // The flight's first frame is the thumbnail's: kept there (jsdom would land it at once).
    const waapi = stubAnimate();
    try {
      fireEvent.click(page);
      const frame = screen.getByTestId("lightbox-frame");
      expect(shownBox(frame).x).toBeCloseTo(40, 1);
      expect((page.querySelector("img") as HTMLElement).style.visibility).toBe("hidden");
      expect((panel.querySelector("img") as HTMLElement).style.visibility).toBe("");
    } finally {
      waapi.restore();
    }
  });
});
