// The chat demo ("/demo"): a local test conversation played step by step through the real chat
// view (turns, frames, the task list, the plan's board), every card answered by the simulated
// user, and nothing written to the API (the brand's pictures and posts are only read).
import { act, fireEvent, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NewChatView } from "../../src/renderer/components/chat/new-chat-view.tsx";
import { fallbackCast, loadCast } from "../../src/renderer/features/chat-demo/cast.ts";
import { DemoChat } from "../../src/renderer/features/chat-demo/demo-chat.tsx";
import { DemoPlayer } from "../../src/renderer/features/chat-demo/player.ts";
import { buildScript } from "../../src/renderer/features/chat-demo/scenario.ts";
import {
  coveredKinds,
  DEMO_SCRIPT,
  type DemoStep,
  isDemoCommand,
  USER_STEPS,
} from "../../src/renderer/features/chat-demo/script.ts";
import { useAppStore } from "../../src/renderer/state/app-store.ts";
import { FakeSocket, renderLive, resetLive } from "./live-harness.tsx";

const STEP = DEMO_SCRIPT.stepMs;

beforeEach(() => {
  // jsdom has no element scrolling (the chat follows the bottom).
  Element.prototype.scrollTo ??= () => undefined;
  vi.useFakeTimers({
    toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"],
  });
});

afterEach(() => {
  vi.useRealTimers();
  resetLive();
  useAppStore.setState({ route: { kind: "new" }, back: [], forward: [], toasts: [] });
});

async function flush(ms = 0) {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });
}

/**
 * Requests the page made after `from` that a real chat would make: anything that writes, and any
 * read of the demo's own conversation (the brand's media may be read for the cast).
 */
function chatRequests(calls: { method: string; path: string }[], from: number) {
  return calls
    .slice(from)
    .filter(
      (c) =>
        c.method !== "GET" ||
        /demo-|\/plans|\/messages|\/agent-runs|\/conversations\/|\/jobs/.test(c.path),
    );
}

const flat = (steps: DemoStep[]): DemoStep[] =>
  steps.flatMap((s) => (s.do === "batch" ? flat(s.steps) : [s]));

describe("chat demo script", () => {
  it("recognises /demo and /test only", () => {
    expect(isDemoCommand("/demo")).toBe(true);
    expect(isDemoCommand("  /TEST ")).toBe(true);
    expect(isDemoCommand("/demo lütfen")).toBe(false);
    expect(isDemoCommand("demo")).toBe(false);
  });

  it("covers every part type, card kind and job stage of the chat", () => {
    const kinds = coveredKinds();
    for (const kind of [
      "text",
      "tool_step",
      "progress:thinking",
      "progress:plan",
      "question:single",
      "question:multiple",
      "question:text",
      "consent:pending:generate_ai_image",
      "consent:pending:generate_post",
      "consent:pending:schedule_content",
      "consent:pending:install_tool",
      "consent:expired:publish_now",
      "plan_proposal",
      "approval_request",
      "content_ref",
      "error",
      "job:content.generate",
      "job:image.generate",
      "job:canvas.apply",
      "job:content.check",
    ]) {
      expect(kinds).toContain(kind);
    }
    // Streamed text parts come from "stream" steps.
    expect(DEMO_SCRIPT.steps.some((s) => s.do === "stream")).toBe(true);
    // Tags in both directions: a picture's, a product's and a post's name.
    const texts = flat(DEMO_SCRIPT.steps).flatMap((s) =>
      s.do === "stream" || s.do === "user" ? [s.text] : [],
    );
    expect(texts.some((t) => t.includes("@gorsel-2"))).toBe(true);
    expect(texts.some((t) => t.includes(`@${DEMO_SCRIPT.products[0]?.slug}`))).toBe(true);
    expect(texts.some((t) => DEMO_SCRIPT.posts.some((p) => t.includes(`@${p.slug}`)))).toBe(true);
  });

  it("plays to the end without the screen (every user step through the engine)", async () => {
    const player = new DemoPlayer({ root: () => null });
    player.play();
    for (let i = 0; i <= DEMO_SCRIPT.steps.length; i++) await vi.advanceTimersByTimeAsync(STEP);
    const s = player.getSnapshot();
    expect(s.finished).toBe(true);
    expect(s.fallbacks).toBe(DEMO_SCRIPT.steps.filter((x) => USER_STEPS.has(x.do)).length);
    const engine = player.engine;
    const state = engine.current;
    const parts = state.messages.flatMap((m) => m.parts);
    expect(parts.filter((p) => p.type === "question").every((p) => p.answer !== null)).toBe(true);
    expect(parts.some((p) => p.type === "question" && p.answer?.skipped)).toBe(true);
    expect(
      parts.filter((p) => p.type === "consent").map((p) => (p.type === "consent" ? p.state : "")),
    ).toEqual(["allowed", "allowed", "allowed", "denied", "expired"]);
    expect(state.plans[0]?.status).toBe("accepted");
    // Every picture card arrived and was decided: kept, deleted, approved, the second variant.
    const cards = engine.approvalList();
    expect(cards).toHaveLength(DEMO_SCRIPT.approvals.length);
    expect(cards.map((a) => a.status).sort()).toEqual([
      "approved",
      "approved",
      "approved",
      "approved",
      "approved",
      "pending",
      "rejected",
    ]);
    const variant = engine.approval("demo-approval-variant");
    expect(variant.approvedAssetId).toBe(variant.assetIds[1]);
    // The pictures asked on their own got their names in the order they arrived.
    expect(state.aliases.map((a) => a.alias)).toEqual(
      expect.arrayContaining(["gorsel-1", "gorsel-2", "gorsel-3"]),
    );
    // Every job ended; the failed design was queued again and made.
    const jobs = engine.jobList();
    expect(jobs.filter((j) => j.status === "queued" || j.status === "running")).toEqual([]);
    expect(jobs.filter((j) => j.status === "failed").map((j) => j.id)).toEqual([
      "demo-story-2-design",
    ]);
    expect(engine.job("demo-story-2-design-retry").status).toBe("succeeded");
    // Every post the demo made has its design.
    for (const post of DEMO_SCRIPT.posts)
      expect(engine.content(post.id).currentVersion).not.toBeNull();
    expect(state.messages.filter((m) => m.status === "cancelled")).toHaveLength(1);
    expect(state.messages.filter((m) => m.status === "failed")).toHaveLength(1);
    expect(state.activeRun).toBeNull();
    expect(state.messages.at(-1)?.role).toBe("system");
    expect(engine.misses).toEqual([]);
    player.dispose();
  });

  it("builds from the brand's own pictures and posts, with tiles for what is missing", async () => {
    vi.useRealTimers();
    const asset = (id: string, width: number, height: number) => ({ id, width, height });
    const api = {
      assets: {
        list: async () => ({ items: [asset("a-1", 900, 1600), asset("a-2", 1080, 1350)] }),
      },
      approvals: {
        list: async () => ({
          items: [
            {
              contentId: "c-1",
              assetIds: ["a-2"],
              status: "approved",
              checkReport: { passed: true, summary: "Temiz", items: [] },
            },
          ],
        }),
      },
      contents: {
        list: async () => ({
          items: [
            {
              id: "c-1",
              type: "post",
              title: "Boro ile güçlü kök",
              currentVersion: { version: 3 },
            },
            { id: "c-2", type: "story", title: "Kandil", currentVersion: { version: 1 } },
            { id: "c-3", type: "post", title: "Tasarımsız", currentVersion: null },
          ],
        }),
        versions: {
          get: async (id: string) => ({
            slides: [{ renderedAssetId: `${id}-slide`, width: 1080, height: 1350 }],
          }),
        },
      },
      brands: {
        mentionCandidates: async () => ({
          items: [
            {
              kind: "product",
              id: "p-9",
              slug: "venta",
              label: "Venta",
              imageAssetId: "x",
              detail: "",
            },
            {
              kind: "product",
              id: "p-1",
              slug: "boro",
              label: "Boro",
              imageAssetId: null,
              detail: "",
            },
          ],
        }),
      },
    };
    const cast = await loadCast(api as never, "brand-1");
    expect(cast.real).toBe(true);
    // The post of a product leads, with that product and its own picture card.
    expect(cast.posts[0]?.title).toBe("Boro ile güçlü kök");
    expect(cast.product.slug).toBe("boro");
    expect(cast.posts[0]?.card?.pictures.map((p) => p.assetId)).toEqual(["a-2"]);
    // The picture made on its own comes first; what is missing is a tile.
    expect(cast.pictures[0]?.assetId).toBe("a-1");
    expect(cast.pictures).toHaveLength(6);
    expect(cast.pictures.at(-1)?.tile).not.toBeNull();
    expect(cast.stories[0]?.slides[0]?.assetId).toBe("c-2-slide");
    expect(cast.posts.some((p) => p.title === "Tasarımsız")).toBe(false);

    const script = buildScript(cast);
    expect(script.real).toBe(true);
    expect(script.conversation.brandId).toBe("brand-1");
    expect(script.posts[0]?.slides).toEqual(["c-1-slide"]);
    expect(script.approvals.find((a) => a.id === "demo-approval-post-1")?.assetIds).toEqual([
      "a-2",
    ]);
    // Real pictures are read from the brand's media: only tiles get a local URL.
    expect(script.images.find((i) => i.id === "a-1")?.real).toBe(true);
    // Nothing of the brand is the demo's own record: its posts and cards have demo ids.
    expect(script.posts.every((p) => p.id.startsWith("demo-"))).toBe(true);
    expect(script.approvals.every((a) => a.id.startsWith("demo-"))).toBe(true);
    // The same steps whatever the cast.
    expect(script.steps.length).toBe(buildScript(fallbackCast()).steps.length);
  });
});

describe("/demo in a new chat", () => {
  it("opens the demo instead of sending: no conversation is created", {
    timeout: 30_000,
  }, async () => {
    const live = renderLive(<NewChatView />);
    await flush(10);
    const box = screen.getByLabelText("Mesaj");
    fireEvent.change(box, { target: { value: "/demo" } });
    const before = live.calls.length;
    fireEvent.click(screen.getByLabelText("Gönder"));
    await flush(50);
    expect(screen.getByText(/^Test senaryosu · /)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Baştan" })).toBeInTheDocument();
    expect(chatRequests(live.calls, before)).toEqual([]);
    // The first steps arrive two seconds apart; still nothing goes out.
    await flush(STEP * 5);
    expect(screen.getByText(/Merhaba! Yeni dönem için 3 görsel/)).toBeInTheDocument();
    expect(chatRequests(live.calls, before)).toEqual([]);
    fireEvent.click(screen.getByRole("button", { name: "Kapat" }));
    expect(screen.queryByText(/^Test senaryosu · /)).not.toBeInTheDocument();
  });

  // The whole script (every card answered on screen) renders the real chat view hundreds of
  // times in jsdom: several seconds alone, longer while the other packages' tests run.
  it("plays every step through the real chat view and answers the cards on screen", {
    timeout: 120_000,
  }, async () => {
    const player = new DemoPlayer({
      root: () => document.querySelector<HTMLElement>("[data-chat-demo]"),
    });
    const live = renderLive(<DemoChat player={player} onExit={() => undefined} />);
    await flush(10);
    const before = live.calls.length;
    const socketsBefore = FakeSocket.all.filter((s) => s.url.includes("/conversations/")).length;

    const markers: [string, RegExp | string][] = [
      ["working: thinking", "Düşünüyor…"],
      ["run queued", "Sırada"],
      ["step group", /Özel günler ve geçmiş okundu/],
      ["open question card", "Cevabın bekleniyor"],
      ["recommended", "(Önerilen)"],
      ["multi-question pager", "1 / 4"],
      ["answered Diğer text", /Dikey, üstte başlık için boşluk kalsın/],
      ["answered text question", /Ürün olmasın, yalnızca sahne/],
      ["task list: pictures at work", /3 görsel üretiliyor/],
      ["task list: pictures done", "3 görsel üretildi"],
      ["task list: a post's stages", /Tasarım[\s\S]*Görsel[\s\S]*Yerleştirme[\s\S]*Kontroller/],
      ["task list: post done", /(Post|Carousel) hazırlandı/],
      ["task list: variants", "3 story hazırlanıyor"],
      ["task list: a failure", "Tasarım motoru yanıt vermedi."],
      ["task list: variants done", "3 story hazırlandı"],
      ["progress card", "Özel günleri kontrol et"],
      ["plan proposal", "Aralık içerik planı"],
      ["plan board", "3 post hazır"],
      ["approval asks", /Onay bekliyor/],
      ["approval photo upgrade", "Ürün fotoğrafı iyileştirme"],
      ["approval check report", /1\. seçenekte yazı okunmuyor/],
      ["approval decided", "Onaylandı; ürünün fotoğrafı değişti."],
      ["consent", "ffmpeg kurulsun mu?"],
      ["consent allowed", "İzin verildi"],
      ["consent denied", "Reddedildi"],
      ["consent expired", "Süresi doldu"],
      ["error", /Reels oluşturulamadı: video kaynağı okunamadı/],
      ["failed reply", "Yanıt yarıda kaldı."],
      ["cancelled reply", "Yanıt durduruldu."],
      ["Claude limit notice", /Claude kullanım limiti doldu/],
      ["connection waiting", "Bağlantı koptu · yeniden deneniyor"],
      ["finished", /Test senaryosu bitti/],
    ];
    const seen = new Set<string>();
    const states = { picture: new Set<string>(), post: new Set<string>(), tile: new Set<string>() };
    let sawImages = false;
    let sawQueued = false;
    let sawReplyTime = false;
    let sawVariant = false;
    const look = () => {
      const text = document.body.textContent ?? "";
      for (const [name, match] of markers) {
        if (typeof match === "string" ? text.includes(match) : match.test(text)) seen.add(name);
      }
      const note = (set: Set<string>, selector: string) => {
        for (const el of document.querySelectorAll<HTMLElement>(selector))
          if (el.dataset.state) set.add(el.dataset.state);
      };
      note(states.picture, "[data-picture]");
      note(states.post, "[data-post-content]");
      note(states.tile, '[data-testid="plan-board"] li[data-state]');
      if (document.querySelector('img[src^="data:image/svg+xml"]')) sawImages = true;
      if (screen.queryByRole("button", { name: "Şimdi gönder" })) sawQueued = true;
      if (screen.queryByRole("radio", { name: "Seçenek 2 seç" })) sawVariant = true;
      if (document.querySelector('[data-testid="reply-actions"] time')) sawReplyTime = true;
    };

    for (let i = 0; i <= DEMO_SCRIPT.steps.length + 1; i++) {
      // Look several times inside a step (cards are answered within it).
      for (let k = 0; k < 4; k++) {
        await flush(STEP / 4);
        look();
      }
    }

    const snapshot = player.getSnapshot();
    expect(snapshot.finished).toBe(true);
    // Every user step was played on screen (typing, option rows, menus, buttons): no fallback.
    expect(snapshot.fallbacks).toBe(0);
    expect([...markers.map(([name]) => name)].filter((name) => !seen.has(name))).toEqual([]);
    // A frame goes from in line to being made to its picture; a post's can fail on the way.
    expect([...states.picture].sort()).toEqual(["done", "making", "queued"]);
    expect([...states.post].sort()).toEqual(["done", "failed", "making", "queued"]);
    expect([...states.tile].sort()).toEqual(["done", "making", "queued"]);
    expect(sawImages).toBe(true);
    expect(sawQueued).toBe(true);
    expect(sawReplyTime).toBe(true);
    expect(sawVariant).toBe(true);
    // Names are tags in the owner's message and in the agent's reply.
    const tags = [...document.querySelectorAll("[data-mention]")].map((el) => el.textContent);
    expect(tags).toEqual(expect.arrayContaining(["gorsel-1", "gorsel-2", "altin-sizma"]));
    expect(tags).toContain(DEMO_SCRIPT.posts[0]?.slug);
    // The cards went through the chat's own handlers to the local engine...
    expect(new Set(player.engine.calls)).toEqual(
      new Set([
        "send",
        "answers",
        "plan.accept",
        "plan.generate",
        "approval.approve",
        "approval.reject",
        "job.retry",
        "consent",
        "cancel",
      ]),
    );
    expect(player.engine.misses).toEqual([]);
    // ...and never to the API or a conversation stream.
    expect(chatRequests(live.calls, before)).toEqual([]);
    expect(FakeSocket.all.filter((s) => s.url.includes("/conversations/")).length).toBe(
      socketsBefore,
    );
    player.dispose();
  });
});
