// `schedule_plan`: the agent puts a plan's APPROVED posts on the calendar in one step. The API's
// preview (dry run) goes on the owner's consent card; only "İzin ver" schedules. Unapproved posts
// are never scheduled (the API leaves them out; the card says how many). A customer conversation
// never gets the tool.
import type { PlanScheduleInput, PlanScheduleResult } from "@studio/contract";
import { describe, expect, it } from "vitest";
import { planScheduleDetail, whenText } from "../src/chat/plan-schedule.ts";
import { StudioToolExecutor } from "../src/chat/tools.ts";
import { TurnWriter } from "../src/chat/writer.ts";
import { createFakeApi } from "./fake-api.ts";

const PLAN = "plan_1";

function result(dryRun: boolean, posts = 2): PlanScheduleResult {
  const status = dryRun ? "ready" : "scheduled";
  const going = [
    {
      itemId: "item_1",
      contentId: "cnt_1",
      title: "Hasat başladı",
      date: "2026-12-09",
      scheduledAt: "2026-12-09T15:00:00.000Z",
      targets: [
        {
          socialAccountId: "acc_ig",
          platform: "instagram" as const,
          handle: "@mtmagro",
          status: status as "ready",
          scheduleId: dryRun ? null : "sch_1",
          errors: [],
        },
      ],
      skipped: null,
      note: null,
    },
    {
      itemId: "item_2",
      contentId: "cnt_2",
      title: "Gübre rehberi",
      date: "2026-12-09",
      scheduledAt: "2026-12-09T09:00:00.000Z",
      targets: [
        {
          socialAccountId: "acc_ig",
          platform: "instagram" as const,
          handle: "@mtmagro",
          status: status as "ready",
          scheduleId: dryRun ? null : "sch_2",
          errors: [],
        },
      ],
      skipped: null,
      note: null,
    },
  ].slice(0, posts);
  return {
    planId: PLAN,
    dryRun,
    basis: "general",
    basisNote: "Henüz istatistiği okunmuş post yok; genel olarak iyi giden saatler öneriliyor.",
    entries: [
      ...going,
      {
        itemId: "item_3",
        contentId: "cnt_3",
        title: "Onaysız post",
        date: "2026-12-10",
        scheduledAt: null,
        targets: [],
        skipped: "not_approved",
        note: "Onaylanmamış",
      },
    ],
    counts: { posts, schedules: posts, notApproved: 1, skipped: 0, problems: 0 },
    summary:
      posts === 0
        ? "Zamanlanacak post yok. 1 onaylanmamış post atlandı."
        : dryRun
          ? `${posts} post zamanlanacak. 1 onaylanmamış post atlandı.`
          : `${posts} post zamanlandı. 1 onaylanmamış post atlandı.`,
  };
}

function setup(answers: boolean[], opts: { posts?: number; audience?: "client" } = {}) {
  const { api, state } = createFakeApi();
  const calls: { id: string; input: PlanScheduleInput }[] = [];
  (api.client.plans as unknown as Record<string, unknown>).schedule = async (
    id: string,
    input: PlanScheduleInput,
  ) => {
    calls.push({ id, input });
    return result(input.dryRun === true, opts.posts ?? 2);
  };
  const queue = [...answers];
  const timer = setInterval(() => {
    for (const p of state.parts) {
      if (p.type === "consent" && p.state === "pending" && queue.length) {
        state.decideConsent(p.consentId, queue.shift() as boolean);
      }
    }
  }, 5);
  const signal = new AbortController().signal;
  const writer = new TurnWriter({ api, runId: "run_1", attempt: 1, signal, flushIntervalMs: 5 });
  const ex = new StudioToolExecutor({
    api,
    writer,
    runId: "run_1",
    conversationId: "conv_1",
    initialBrandId: "brand_1",
    initialOpenPlan: null,
    aliases: [],
    signal,
    consentPollIntervalMs: 5,
    consentTimeoutMs: 10_000,
    ...(opts.audience ? { audience: opts.audience } : {}),
  });
  return { ex, state, calls, writer, stop: () => clearInterval(timer) };
}

describe("schedule_plan", () => {
  it("shows the preview on a consent card and schedules only after the owner allows it", async () => {
    const { ex, state, calls, writer, stop } = setup([true]);
    try {
      const out = await ex.execute("schedule_plan", {
        planId: PLAN,
        socialAccountIds: ["acc_ig"],
      });
      expect(out.isError).toBe(false);
      expect(calls).toEqual([
        { id: PLAN, input: { socialAccountIds: ["acc_ig"], dryRun: true } },
        { id: PLAN, input: { socialAccountIds: ["acc_ig"], dryRun: false } },
      ]);
      expect(out.data).toMatchObject({
        allowed: true,
        ok: true,
        summary: "2 post zamanlandı. 1 onaylanmamış post atlandı.",
        counts: { posts: 2, notApproved: 1 },
      });
      await writer.flush();
      const card = state.parts.find((p) => p.type === "consent");
      expect(card).toMatchObject({
        tool: "schedule_plan",
        title: "Planı takvime yerleştir",
        state: "allowed",
      });
      const detail = card?.type === "consent" ? (card.detail ?? "") : "";
      expect(detail).toContain("2 post zamanlanacak");
      expect(detail).toContain("“Hasat başladı” → @mtmagro (Instagram)");
      expect(detail).toContain("Onaylanmadığı için zamanlanmayacak: “Onaysız post”");
      const step = state.parts.find((p) => p.type === "tool_step");
      expect(step).toMatchObject({ name: "schedule_plan", state: "done" });
    } finally {
      stop();
    }
  });

  it("schedules nothing when the owner says no", async () => {
    const { ex, calls, stop } = setup([false]);
    try {
      const out = await ex.execute("schedule_plan", { planId: PLAN });
      expect(out.data).toMatchObject({ allowed: false, reason: "denied_by_owner" });
      expect(calls.map((c) => c.input.dryRun)).toEqual([true]);
    } finally {
      stop();
    }
  });

  it("asks nothing when no approved post can go, and says why", async () => {
    const { ex, state, calls, writer, stop } = setup([true], { posts: 0 });
    try {
      const out = await ex.execute("schedule_plan", { planId: PLAN });
      expect(out.data).toMatchObject({ ok: false, nothingToSchedule: true });
      expect(calls.map((c) => c.input.dryRun)).toEqual([true]);
      await writer.flush();
      expect(state.parts.some((p) => p.type === "consent")).toBe(false);
    } finally {
      stop();
    }
  });

  it("needs a plan", async () => {
    const { ex, calls, stop } = setup([]);
    try {
      const out = await ex.execute("schedule_plan", {});
      expect(out.isError).toBe(true);
      expect(String(out.data.error)).toContain("plan bulunamadı");
      expect(calls).toEqual([]);
    } finally {
      stop();
    }
  });

  it("is not there in a customer conversation", async () => {
    const { ex, calls, stop } = setup([true], { audience: "client" });
    try {
      expect(ex.toolNames()).not.toContain("schedule_plan");
      const out = await ex.execute("schedule_plan", { planId: PLAN });
      expect(out.isError).toBe(true);
      expect(out.data.error).toBe("Müşteri sohbetinde bu araç kullanılamaz.");
      expect(calls).toEqual([]);
    } finally {
      stop();
    }
  });
});

describe("the consent card text", () => {
  it("writes Türkiye times and lists at most a dozen posts", () => {
    expect(whenText("2026-12-09T15:00:00.000Z")).toMatch(/9 Ara.*18:00/);
    const many = result(true);
    const entry = many.entries[0] as PlanScheduleResult["entries"][number];
    many.entries = Array.from({ length: 15 }, (_, i) => ({ ...entry, itemId: `i${i}` }));
    const lines = planScheduleDetail(many).split("\n");
    expect(lines.filter((l) => l.startsWith("• "))).toHaveLength(12);
    expect(lines).toContain("… ve 3 post daha");
    expect(lines.at(-1)).toMatch(/^Saatler: /);
  });
});
