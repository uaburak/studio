// An accepted plan in production is one board (2026-12-10, Burak): every post a frame from the
// start, the count only of what is really ready, a failed post red with "Yeniden dene".
import type { Job, Plan } from "@studio/contract";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import {
  boardSummary,
  PlanBoard,
  tileNote,
} from "../../src/renderer/components/chat/plan-board.tsx";
import { batchWaitOf, planTiles } from "../../src/renderer/lib/turns.ts";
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

describe("pictures waiting in the Batch API (“Ucuz ama yavaş”, Faz 5)", () => {
  const job = (over: Partial<Job> & Pick<Job, "id" | "type" | "status">): Job => ({
    brandId: "b1",
    contentId: "c1",
    payload: {},
    createdAt: "2026-12-10T10:00:00.000Z",
    updatedAt: "2026-12-10T10:00:00.000Z",
    ...over,
  });
  const submit = job({
    id: "s1",
    type: "image.batch_submit",
    status: "succeeded",
    createdAt: "2026-12-10T10:05:00.000Z",
    payload: { contentId: "c1", items: [{ slotId: "photo", payload: { prompt: "tarla" } }] },
    output: { waiting: true, batchName: "batches/1", slotIds: ["photo"], normal: [] },
  });
  const designed = (): Plan => {
    const p = plan([{ contentId: "c1", date: "2026-12-20" }]);
    p.items[0] = {
      ...p.items[0],
      generation: { jobId: "g1", status: "succeeded", error: null },
    } as never;
    return p;
  };

  it("waits in line with its pictures until a picture job of the post comes after it", () => {
    expect(batchWaitOf([submit])?.items).toEqual([
      { slotId: "photo", payload: { prompt: "tarla" } },
    ]);
    const [tile] = planTiles(designed(), new Map([["c1", [submit]]]), new Map());
    expect(tile).toMatchObject({ state: "queued", job: null, batch: { job: { id: "s1" } } });

    // The poll (or "Şimdi üret") queued the picture: it is being made.
    const picture = job({
      id: "i1",
      type: "image.generate",
      status: "running",
      createdAt: "2026-12-10T18:00:00.000Z",
    });
    expect(batchWaitOf([submit, picture])).toBeNull();
    const [making] = planTiles(designed(), new Map([["c1", [submit, picture]]]), new Map());
    expect(making).toMatchObject({ state: "making", stage: "picture" });
    expect(making?.batch).toBeUndefined();

    // Sent nothing (everything went the fast way): no wait.
    const fast = {
      ...submit,
      output: { waiting: false, batchName: null, slotIds: [], normal: [] },
    };
    expect(batchWaitOf([fast])).toBeNull();
  });

  it("says so on the tile, and why a picture went the fast way after all", () => {
    const base = { ready: false, tone: "waiting", awaitsApproval: false, batchNote: null };
    expect(tileNote({ ...base, batchWaiting: true })).toBe("toplu üretimde bekliyor");
    expect(tileNote({ ...base, batchWaiting: false })).toBe("sırada");
    expect(
      tileNote({ ...base, tone: null, batchWaiting: false, batchNote: "Toplu üretim başarısız" }),
    ).toBe("toplu üretim olmadı, hızlı yoldan üretiliyor");
    const failedBatch = job({
      id: "i2",
      type: "image.generate",
      status: "running",
      createdAt: "2026-12-11T10:00:00.000Z",
      payload: { prompt: "tarla", batchNote: "Toplu üretim başarısız oldu" },
    });
    const [tile] = planTiles(designed(), new Map([["c1", [submit, failedBatch]]]), new Map());
    expect(tile?.batchNote).toBe("Toplu üretim başarısız oldu");
  });

  it("shows “toplu üretimde bekliyor” on the board", () => {
    const tiles = planTiles(designed(), new Map([["c1", [submit]]]), new Map());
    render(
      <QueryClientProvider client={new QueryClient()}>
        <PlanBoard
          product={{ key: "plan-b", plan: designed(), tiles }}
          controller={{ generatePlan: vi.fn(async () => undefined) }}
        />
      </QueryClientProvider>,
    );
    expect(screen.getByTestId("plan-board").textContent).toContain("toplu üretimde bekliyor");
  });
});
