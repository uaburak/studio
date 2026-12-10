// The task card on screen: a framed list while the turn works (one spinner, ✓ done, a dashed
// circle next), one quiet line once it was finished at first sight, a failed step's reason and
// "Yeniden dene", and in the chat above the turn's products instead of the production rows.
import type { ApiClient, Job, MessagePart, ToolStepPart } from "@studio/contract";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, within } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { TranscriptItems } from "../../src/renderer/components/chat/chat-view.tsx";
import { TaskCardView } from "../../src/renderer/components/chat/task-card.tsx";
import { ApiContext } from "../../src/renderer/lib/api.ts";
import type { TaskCard } from "../../src/renderer/lib/turn-tasks.ts";
import { buildTurns } from "../../src/renderer/lib/turns.ts";
import { useAppStore } from "../../src/renderer/state/app-store.ts";
import type { ConversationController } from "../../src/renderer/state/conversation.ts";
import { alias, message, text } from "./fixtures.ts";

afterEach(() => useAppStore.setState({ toasts: [] }));

function wrap(ui: ReactNode, api: unknown = null) {
  return (
    <QueryClientProvider client={new QueryClient()}>
      <ApiContext.Provider value={api as ApiClient | null}>{ui}</ApiContext.Provider>
    </QueryClientProvider>
  );
}

const job = (over: Partial<Job>): Job =>
  ({
    id: "j",
    type: "image.generate",
    status: "running",
    payload: {},
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    ...over,
  }) as Job;

function card(over: Partial<TaskCard> = {}): TaskCard {
  return {
    key: "tasks-t-u1",
    subject: { posts: [], pictures: 2, picturesFailed: 0, revision: false },
    title: "2 görsel üretiliyor",
    steps: [
      { key: "consent", label: "İzin verildi", state: "done", job: null, waiting: false },
      {
        key: "pictures",
        label: "Görseller üretiliyor · 1/2",
        state: "running",
        job: job({ id: "p2" }),
        waiting: false,
      },
    ],
    finished: false,
    failed: false,
    ...over,
  };
}

const marks = () =>
  [...document.querySelectorAll<HTMLElement>("[data-task-step]")].map(
    (li) => `${li.dataset.state} ${li.textContent}`,
  );

describe("task card", () => {
  it("is a framed list while the turn works, and stays open when it finishes", () => {
    const view = render(wrap(<TaskCardView card={card()} />));
    const box = screen.getByTestId("task-card");
    expect(within(box).getByText("2 görsel üretiliyor")).toBeTruthy();
    expect(marks()).toEqual(["done İzin verildi", "running Görseller üretiliyor · 1/2"]);
    expect(box.querySelectorAll('[data-state="running"]')).toHaveLength(1);
    const finished = card({
      title: "2 görsel üretildi",
      finished: true,
      steps: [
        { key: "consent", label: "İzin verildi", state: "done", job: null, waiting: false },
        { key: "pictures", label: "2 görsel üretildi", state: "done", job: null, waiting: false },
      ],
    });
    view.rerender(wrap(<TaskCardView card={finished} />));
    // Watched while it worked: still the list, with a button to close it.
    expect(marks()).toEqual(["done İzin verildi", "done 2 görsel üretildi"]);
    fireEvent.click(screen.getByRole("button", { name: "Adımları gizle" }));
    expect(screen.queryByRole("list", { name: "Adımlar" })).toBeNull();
    expect(screen.getByRole("button", { name: /2 görsel üretildi/ })).toHaveAttribute(
      "aria-expanded",
      "false",
    );
  });

  it("finished at first sight (the chat opened again), it is one line that opens", () => {
    render(
      wrap(
        <TaskCardView
          card={card({
            title: "2 görsel üretildi",
            finished: true,
            steps: [
              {
                key: "pictures",
                label: "2 görsel üretildi",
                state: "done",
                job: null,
                waiting: false,
              },
            ],
          })}
        />,
      ),
    );
    expect(screen.queryByRole("list", { name: "Adımlar" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: /2 görsel üretildi/ }));
    expect(marks()).toEqual(["done 2 görsel üretildi"]);
  });

  it("says why a step waits and what failed, with 'Yeniden dene'", async () => {
    const retry = vi.fn(async () => job({ id: "p3", status: "queued" }));
    render(
      wrap(
        <TaskCardView
          card={card({
            steps: [
              {
                key: "design",
                label: "Tasarım",
                state: "running",
                job: job({
                  id: "d",
                  type: "content.generate",
                  status: "queued",
                  progressMessage: "Bekliyor: Mac'teki Studio açılınca üretilecek",
                }),
                waiting: true,
              },
              {
                key: "pictures",
                label: "Görsel üretilemedi",
                state: "failed",
                job: job({ id: "p2", status: "failed", error: "Gemini yanıt vermedi" }),
                waiting: false,
              },
            ],
          })}
        />,
        { jobs: { retry } },
      ),
    );
    expect(marks()[0]).toBe("running Tasarım · Mac'teki Studio açılınca üretilecek");
    const failed = document.querySelector('[data-task-step="pictures"]') as HTMLElement;
    expect(failed.dataset.state).toBe("failed");
    expect(within(failed).getByText("Gemini yanıt vermedi")).toBeTruthy();
    fireEvent.click(within(failed).getByRole("button", { name: "Yeniden dene" }));
    expect(retry).toHaveBeenCalledWith("p2");
  });

  it("stands under the turn's pictures, last in the reply, instead of the production rows", () => {
    const step = (id: string, name: string, label: string): ToolStepPart =>
      ({ type: "tool_step", id, name, label, state: "done", summary: null }) as ToolStepPart;
    const parts: MessagePart[] = [
      text("İki görsel üretiyorum."),
      step("s1", "generate_ai_image", "AI görsel üretimi kuyruğa alındı"),
      {
        type: "consent",
        consentId: "k1",
        tool: "generate_ai_image",
        title: "AI görsel üret (ücretli)",
        detail: null,
        state: "allowed",
        decidedAt: "2026-12-10T10:00:20.000Z",
      },
    ];
    const pictureMessages = ["pm1", "pm2"].map((id, i) =>
      message(id, "assistant", [{ type: "approval_request", approvalId: `ap${i}` }], {
        runId: null,
      }),
    );
    const items = buildTurns({
      hasState: true,
      conversationId: "c1",
      messages: [
        message("u1", "user", [text("2 görsel")]),
        message("a1", "assistant", parts),
        ...pictureMessages,
      ],
      aliases: ["pm1", "pm2"].map((id, i) => alias(`gorsel-${i + 1}`, { messageId: id })),
    });
    render(
      wrap(
        <TranscriptItems
          items={items}
          aliases={[]}
          controller={{ toggleSteps: vi.fn() } as unknown as ConversationController}
          onMention={() => {}}
          onEditPlan={() => {}}
          onEditQueued={() => {}}
        />,
        // The pictures' "⋯" menu reads their approvals.
        { approvals: { get: () => new Promise(() => {}) } },
      ),
    );
    const row = screen.getByRole("button", { name: /2 görsel üretildi/ });
    const grid = screen.getByTestId("product-grid");
    // Under the reply's words and under the pictures: the last thing of the reply.
    expect(
      screen.getByText("İki görsel üretiyorum.").compareDocumentPosition(row) &
        Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
    expect(grid.compareDocumentPosition(row) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(screen.queryByText(/kuyruğa alındı/)).toBeNull();
    expect(document.querySelector("[data-consent]")).toBeNull();
  });
});
