// An accepted plan in production is one board (2026-12-10, Burak): every post a frame from the
// start, the count only of what is really ready, a failed post red with "Yeniden dene".
import type { Plan } from "@studio/contract";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { boardSummary, PlanBoard } from "../../src/renderer/components/chat/plan-board.tsx";
import { planTiles } from "../../src/renderer/lib/turns.ts";
import { plan } from "./post-fixtures.ts";

function accepted(): Plan {
  const p = plan([
    { contentId: "c1", date: "2026-12-08" },
    { contentId: "c2", date: "2026-12-11" },
    { contentId: "c3", date: "2026-12-14" },
  ]);
  p.items[0] = {
    ...p.items[0],
    generation: { jobId: "g1", status: "succeeded", error: null },
  } as never;
  p.items[1] = {
    ...p.items[1],
    contentType: "story",
    generation: { jobId: "g2", status: "failed", error: "Tasarım ajanı yanıt vermedi" },
  } as never;
  return p;
}

function renderBoard(p: Plan, generatePlan = vi.fn(async () => undefined)) {
  const tiles = planTiles(p, new Map(), new Map());
  render(
    <QueryClientProvider client={new QueryClient()}>
      <PlanBoard product={{ key: "plan-pl1", plan: p, tiles }} controller={{ generatePlan }} />
    </QueryClientProvider>,
  );
  return { tiles, generatePlan };
}

describe("an accepted plan's production board", () => {
  it("shows every post from the start in its own shape: ready, failed, in line", () => {
    const { tiles } = renderBoard(accepted());
    expect(tiles.map((t) => t.state)).toEqual(["done", "failed", "queued"]);
    const board = screen.getByTestId("plan-board");
    const frames = [
      ...board.querySelectorAll<HTMLElement>("li [data-tone], li [style*=aspect-ratio]"),
    ];
    expect(frames.map((f) => f.style.aspectRatio)).toEqual(["4 / 5", "9 / 16", "4 / 5"]);
    expect(frames.map((f) => f.dataset.tone ?? null)).toEqual([null, "stuck", "waiting"]);
    // No stage names over the frames, one count, a grey bar.
    expect(board.textContent).not.toMatch(/Tasarlanıyor|Görsel üretiliyor|Sırada/);
    expect(screen.getByTestId("plan-follow").textContent).toBe("Üretim: 1/3 hazır");
    expect(screen.getByRole("progressbar").getAttribute("aria-valuenow")).toBe("1");
  });

  it("retries a failed post with the plan's own retry", () => {
    const p = accepted();
    const { generatePlan } = renderBoard(p);
    expect(screen.getByText("Tasarım ajanı yanıt vermedi")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Yeniden dene" }));
    expect(generatePlan).toHaveBeenCalledWith(p);
  });

  it("sums up a finished batch", () => {
    expect(boardSummary([{ state: "done" }, { state: "done" }])).toBe("2 post hazır");
    expect(boardSummary([{ state: "done" }, { state: "making" }])).toBe("Üretim: 1/2 hazır");
  });
});
