import type { ApiClient } from "@studio/contract";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, within } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { boardTiles } from "../../src/renderer/components/chat/plan-board.tsx";
import {
  PlanProgress,
  planProgressWords,
} from "../../src/renderer/components/chat/plan-progress.tsx";
import { ApiContext } from "../../src/renderer/lib/api.ts";
import { buildTranscript } from "../../src/renderer/lib/transcript.ts";
import { message, text } from "./fixtures.ts";
import { plan } from "./post-fixtures.ts";

const accepted = plan([
  { contentId: "c1", date: "2026-12-08" },
  { contentId: "c2", date: "2026-12-11" },
  { contentId: "c3", date: "2026-12-14" },
]);

describe("an accepted plan's list under its turn", () => {
  it("takes the turn's picture messages into one list after the turn's last reply", () => {
    const items = buildTranscript({
      hasState: true,
      plans: [accepted],
      messages: [
        message("u1", "user", [text("aralık planı")]),
        message("m1", "assistant", [text("Plan hazır."), { type: "plan_proposal", planId: "pl1" }]),
        message("m2", "assistant", [
          text("Görsel geldi"),
          { type: "approval_request", approvalId: "a1" },
        ]),
        message("m3", "assistant", [{ type: "approval_request", approvalId: "a2" }]),
      ],
    });
    const replies = items.filter((i) => i.kind === "assistant");
    expect(replies).toHaveLength(1);
    const blocks = replies[0]?.kind === "assistant" ? replies[0].blocks : [];
    const list = blocks.find((b) => b.kind === "plan_progress");
    expect(list?.kind === "plan_progress" && list.approvalIds).toEqual(["a1", "a2"]);
    expect(blocks.some((b) => b.kind === "approvals")).toBe(false);
  });

  it("leaves a turn without an accepted plan as it was", () => {
    const items = buildTranscript({
      hasState: true,
      plans: [{ ...accepted, status: "proposed" }],
      messages: [
        message("u1", "user", [text("aralık planı")]),
        message("m1", "assistant", [{ type: "plan_proposal", planId: "pl1" }]),
        message("m2", "assistant", [{ type: "approval_request", approvalId: "a1" }]),
      ],
    });
    const blocks = items.flatMap((i) => (i.kind === "assistant" ? i.blocks : []));
    expect(blocks.some((b) => b.kind === "plan_progress")).toBe(false);
    expect(blocks.some((b) => b.kind === "approvals")).toBe(true);
  });

  it("counts the posts: in line, being made, ready", () => {
    const tiles = boardTiles(accepted, [], null, Date.now());
    expect(planProgressWords(tiles)).toEqual({ title: "3 post", meta: "3 sırada" });
    const done = tiles.map((t) => ({ ...t, phase: "ready" as const }));
    expect(planProgressWords(done)).toEqual({ title: "3 post hazır", meta: "" });
  });

  it("shows every post of the plan from the start, waiting in line", () => {
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <ApiContext.Provider value={{} as ApiClient}>
        <QueryClientProvider client={queryClient}>
          <PlanProgress plan={accepted} approvalIds={[]} />
        </QueryClientProvider>
      </ApiContext.Provider>,
    );
    const list = screen.getByRole("list", { name: "Planın postları" });
    const rows = within(list).getAllByTestId("plan-item-row");
    expect(rows).toHaveLength(3);
    expect(rows.every((r) => r.dataset.phase === "waiting")).toBe(true);
    expect(screen.getByTestId("plan-progress").textContent).toContain("3 sırada");
  });
});
