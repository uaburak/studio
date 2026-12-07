// The chat demo ("/demo"): a local test conversation played step by step through the real chat
// view, every card answered by the simulated user, and nothing sent to the API.
import { act, fireEvent, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NewChatView } from "../../src/renderer/components/chat/new-chat-view.tsx";
import { DemoChat } from "../../src/renderer/features/chat-demo/demo-chat.tsx";
import { DemoPlayer } from "../../src/renderer/features/chat-demo/player.ts";
import {
  coveredKinds,
  DEMO_SCRIPT,
  isDemoCommand,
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

/** Requests the page made after `from` that a real chat would make (anything but list reads). */
function chatRequests(calls: { method: string; path: string }[], from: number) {
  return calls
    .slice(from)
    .filter(
      (c) =>
        c.method !== "GET" ||
        /demo-|\/approvals|\/plans|\/messages|\/contents\/|\/agent-runs|\/mention-candidates/.test(
          c.path,
        ),
    );
}

describe("chat demo script", () => {
  it("recognises /demo and /test only", () => {
    expect(isDemoCommand("/demo")).toBe(true);
    expect(isDemoCommand("  /TEST ")).toBe(true);
    expect(isDemoCommand("/demo lütfen")).toBe(false);
    expect(isDemoCommand("demo")).toBe(false);
  });

  it("covers every part type and card kind of the chat", () => {
    const kinds = coveredKinds();
    for (const kind of [
      "text",
      "attachment",
      "tool_step",
      "progress:thinking",
      "progress:plan",
      "question:single",
      "question:multiple",
      "question:text",
      "consent:pending:schedule_content",
      "consent:pending:install_tool",
      "consent:expired:schedule_content",
      "plan_proposal",
      "approval_request",
      "content_ref",
      "error",
    ]) {
      expect(kinds).toContain(kind);
    }
    // Streamed text parts come from "stream" steps.
    expect(DEMO_SCRIPT.steps.some((s) => s.do === "stream")).toBe(true);
  });

  it("plays to the end without the screen (every user step through the engine)", async () => {
    const player = new DemoPlayer({ root: () => null });
    player.play();
    for (let i = 0; i <= DEMO_SCRIPT.steps.length; i++) await vi.advanceTimersByTimeAsync(STEP);
    const s = player.getSnapshot();
    expect(s.finished).toBe(true);
    expect(s.fallbacks).toBe(DEMO_SCRIPT.steps.filter((x) => USER(x.do)).length);
    const state = player.engine.current;
    const parts = state.messages.flatMap((m) => m.parts);
    expect(parts.filter((p) => p.type === "question").every((p) => p.answer !== null)).toBe(true);
    expect(parts.some((p) => p.type === "question" && p.answer?.skipped)).toBe(true);
    expect(
      parts.filter((p) => p.type === "consent").map((p) => (p.type === "consent" ? p.state : "")),
    ).toEqual(["allowed", "allowed", "denied", "expired"]);
    expect(state.plans[0]?.status).toBe("accepted");
    expect(player.engine.approvalList().every((a) => a.status === "approved")).toBe(true);
    expect(player.engine.approval("demo-approval-2").approvedAssetId).toBe("demo-gen-4");
    expect(state.messages.filter((m) => m.status === "cancelled")).toHaveLength(1);
    expect(state.messages.filter((m) => m.status === "failed")).toHaveLength(1);
    expect(state.activeRun).toBeNull();
    expect(state.messages.at(-1)?.role).toBe("system");
    player.dispose();
  });
});

const USER = (kind: string) =>
  [
    "user",
    "pick",
    "other",
    "type",
    "next",
    "send",
    "skip",
    "consent",
    "acceptPlan",
    "approve",
    "retry",
    "stop",
  ].includes(kind);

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
    await flush(10);
    expect(screen.getByText("Test senaryosu · gerçek veri yok")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Baştan oynat" })).toBeInTheDocument();
    expect(chatRequests(live.calls, before)).toEqual([]);
    // The first steps arrive two seconds apart; still nothing goes out.
    await flush(STEP * 4);
    expect(screen.getByText(/Merhaba! Aralık planını/)).toBeInTheDocument();
    expect(chatRequests(live.calls, before)).toEqual([]);
    fireEvent.click(screen.getByRole("button", { name: "Kapat" }));
    expect(screen.queryByText("Test senaryosu · gerçek veri yok")).not.toBeInTheDocument();
  });

  // The whole script (every card answered on screen) renders the real chat view hundreds of
  // times in jsdom: several seconds alone, longer while the other packages' tests run.
  it("plays every step through the real chat view and answers the cards on screen", {
    timeout: 90_000,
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
      ["Mac offline", "Mac sırada bekliyor: Mac çevrimdışı."],
      ["step group", /Marka profilini okudu/],
      ["open question card", "Cevabın bekleniyor"],
      ["recommended", "(Önerilen)"],
      ["option preview", /Pazar sabahı sofrada ne eksik\?/],
      ["multi-question pager", "1 / 4"],
      ["answered Diğer text", /Haftada 4, cuma günleri Reels/],
      ["answered text question", /Kampanya kodu: ZEYTIN10/],
      ["progress card", "Özel günleri kontrol et"],
      ["plan proposal", "Aralık içerik planı"],
      ["plan accepted", /Postlar üretime alındı|Üretime gönderiliyor|Onaylandı/],
      ["approval asks", /onay bekliyor/],
      ["approval variant", /2\. seçeneği onayla|Seçenek 2/],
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
    let sawPostCard = false;
    let sawImages = false;
    let sawQueued = false;
    let sawRetry = false;
    const look = () => {
      const text = document.body.textContent ?? "";
      for (const [name, match] of markers) {
        if (typeof match === "string" ? text.includes(match) : match.test(text)) seen.add(name);
      }
      if (screen.queryByLabelText(/Postu aç: Altın Sızma/)) sawPostCard = true;
      if (document.querySelector('img[src^="data:image/svg+xml"]')) sawImages = true;
      if (screen.queryByRole("button", { name: "Şimdi gönder" })) sawQueued = true;
      if (screen.queryByRole("button", { name: "Yeniden dene" })) sawRetry = true;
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
    // Every user step was played on screen (typing, option rows, buttons): no engine fallback.
    expect(snapshot.fallbacks).toBe(0);
    expect([...markers.map(([name]) => name)].filter((name) => !seen.has(name))).toEqual([]);
    expect(sawPostCard).toBe(true);
    expect(sawImages).toBe(true);
    expect(sawQueued).toBe(true);
    expect(sawRetry).toBe(true);
    // The user's message: the attached picture and both mentions.
    expect(screen.getAllByRole("button", { name: /@image/ }).length).toBeGreaterThan(0);
    expect(screen.getByRole("button", { name: "Ürün @altin-sizma" })).toBeInTheDocument();
    // The cards went through the chat's own handlers to the local engine...
    expect(new Set(player.engine.calls)).toEqual(
      new Set([
        "send",
        "answers",
        "plan.accept",
        "plan.generate",
        "approval.approve",
        "consent",
        "cancel",
      ]),
    );
    // ...and never to the API or a conversation stream.
    expect(chatRequests(live.calls, before)).toEqual([]);
    expect(FakeSocket.all.filter((s) => s.url.includes("/conversations/")).length).toBe(
      socketsBefore,
    );
    player.dispose();
  });
});
