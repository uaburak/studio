import { env } from "cloudflare:workers";
import { AiPreferences, type AiSpendSummary, Plan } from "@studio/contract";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createDb } from "../src/db/client.ts";
import { assertAiBudget } from "../src/lib/brand-budget.ts";
import { ApiProblem } from "../src/lib/errors.ts";
import { api, BASE, createBrand, createContent, expectError, localFetch } from "./helpers.ts";
import { seedPlan } from "./lifecycle-helpers.ts";

/*
 * U8: the owner's overall monthly AI budget is enforced by the API too. With "Bütçe dolunca dur"
 * on and this month's spend at the budget, new paid jobs and plan generation are refused with
 * 409 `ai_budget_exhausted` (instead of queuing and stopping midway in the worker); the first
 * budget ever set turns the switch on unless the owner chose it before.
 */

async function reset() {
  await env.DB.prepare("delete from ai_usage").run();
  await env.DB.prepare("delete from ai_settings").run();
}
beforeEach(reset);
afterEach(reset);

/** Record spend the way the worker reports it (`occurredAt` defaults to now). */
async function spend(costUsd: number, occurredAt = new Date().toISOString()) {
  const res = await localFetch(`${BASE}/api/worker/ai/usage`, {
    method: "POST",
    headers: { Authorization: `Bearer ${env.WORKER_TOKEN}`, "content-type": "application/json" },
    body: JSON.stringify({
      records: [
        {
          provider: "gemini",
          model: "gemini-2.5-flash",
          kind: "other",
          inputTokens: 10,
          outputTokens: 10,
          costUsd,
          pricingVersion: "2026-11-18",
          occurredAt,
        },
      ],
    }),
  });
  expect(res.status).toBe(200);
}

async function prefs(): Promise<AiPreferences> {
  return AiPreferences.parse((await api("GET", "/api/ai/preferences")).body);
}

const paidJob = (contentId: string) =>
  api("POST", "/api/jobs", { type: "content.generate", contentId, payload: {} });

describe("overall AI budget: the first budget stops by default (U8)", () => {
  it("turns 'Bütçe dolunca dur' on with the first budget (PUT /api/ai/budget) and records it", async () => {
    expect((await prefs()).stopAtBudget).toBe(false);
    const res = await api<AiSpendSummary>("PUT", "/api/ai/budget", { geminiMonthlyUsd: 10 });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.budget).toMatchObject({ monthlyUsd: 10, stopAtBudget: true });
    expect(await prefs()).toMatchObject({ monthlyBudgetUsd: 10, stopAtBudget: true });
    // Not the owner's own choice: nothing recorded as explicit.
    const row = await env.DB.prepare(
      "select stop_at_budget_set_at as setAt from ai_settings where id = 'main'",
    ).first<{ setAt: number | null }>();
    expect(row?.setAt).toBeNull();
    const audit = await env.DB.prepare(
      "select detail from audit_log where action = 'ai.budget' order by at desc limit 1",
    ).first<{ detail: string }>();
    expect(JSON.parse(audit?.detail ?? "{}")).toMatchObject({
      monthlyUsd: { from: null, to: 10 },
      stopAtBudget: { from: false, to: true, byDefault: true },
    });
  });

  it("turns it on through the preferences too, unless it is sent in the same request", async () => {
    const first = await api<AiPreferences>("PUT", "/api/ai/preferences", { monthlyBudgetUsd: 7 });
    expect(first.body).toMatchObject({ monthlyBudgetUsd: 7, stopAtBudget: true });
    await reset();
    const off = await api<AiPreferences>("PUT", "/api/ai/preferences", {
      monthlyBudgetUsd: 7,
      stopAtBudget: false,
    });
    expect(off.body).toMatchObject({ monthlyBudgetUsd: 7, stopAtBudget: false });
  });

  it("keeps an explicit 'off' and never changes a budget that was already set", async () => {
    // The owner turned it off before any budget: the first budget leaves it off.
    expect((await api("PUT", "/api/ai/preferences", { stopAtBudget: false })).status).toBe(200);
    const set = await api<AiSpendSummary>("PUT", "/api/ai/budget", { geminiMonthlyUsd: 10 });
    expect(set.body.budget.stopAtBudget).toBe(false);
    await reset();
    // A budget that exists already (the switch off, as stored by an older version) is not touched
    // when it changes; removing and setting it again is not a first budget either once chosen.
    await env.DB.prepare(
      "insert into ai_settings (id, gemini_monthly_budget_usd, stop_at_budget, media_captions, updated_at) values ('main', 5, 0, 0, ?)",
    )
      .bind(Date.now())
      .run();
    const raised = await api<AiSpendSummary>("PUT", "/api/ai/budget", { geminiMonthlyUsd: 8 });
    expect(raised.body.budget).toMatchObject({ monthlyUsd: 8, stopAtBudget: false });
    expect((await api("PUT", "/api/ai/preferences", { stopAtBudget: false })).status).toBe(200);
    await api("PUT", "/api/ai/budget", { geminiMonthlyUsd: null });
    const again = await api<AiSpendSummary>("PUT", "/api/ai/budget", { geminiMonthlyUsd: 3 });
    expect(again.body.budget).toMatchObject({ monthlyUsd: 3, stopAtBudget: false });
  });
});

describe("overall AI budget: new paid work is refused once used up (U8)", () => {
  it("refuses new paid jobs with 409 ai_budget_exhausted, lets free work through", async () => {
    const brand = await createBrand();
    const content = await createContent(brand.id);
    await api("PUT", "/api/ai/preferences", { monthlyBudgetUsd: 5, stopAtBudget: true });
    await spend(3);
    const before = await paidJob(content.id);
    expect(before.status, JSON.stringify(before.body)).toBe(201);
    await spend(2.5);

    const refused = expectError(await paidJob(content.id), 409, "ai_budget_exhausted");
    expect(refused.message).toContain("bütçesi doldu");
    expect(refused.message).toContain("5,50 $ / 5,00 $");
    expectError(
      await api("POST", "/api/jobs", { type: "brand.analyze", brandId: brand.id, payload: {} }),
      409,
      "ai_budget_exhausted",
    );
    // Not paid: still queued.
    const render = await api("POST", "/api/jobs", {
      type: "content.render",
      contentId: content.id,
      payload: {},
    });
    expect(render.status, JSON.stringify(render.body)).not.toBe(409);
    // Raising the budget opens it again.
    await api("PUT", "/api/ai/budget", { geminiMonthlyUsd: 20 });
    expect((await paidJob(content.id)).status).toBe(201);
  });

  it("refuses plan generation with the same code", async () => {
    const brand = await createBrand();
    const planId = await seedPlan(brand.id, [{}, {}]);
    const accepted = await api("POST", `/api/plans/${planId}/accept`, { revision: 1 });
    expect(accepted.status, JSON.stringify(accepted.body)).toBe(200);
    Plan.parse(accepted.body);
    await api("PUT", "/api/ai/preferences", { monthlyBudgetUsd: 1, stopAtBudget: true });
    await spend(1);
    const refused = expectError(
      await api("POST", `/api/plans/${planId}/generate`, {}),
      409,
      "ai_budget_exhausted",
    );
    expect(refused.message).toContain("Bütçe dolunca dur");
    // Nothing was queued.
    const jobs = await api<{ items: unknown[] }>("GET", `/api/jobs?brandId=${brand.id}`);
    expect(jobs.body.items).toEqual([]);
  });

  it("does not refuse while 'Bütçe dolunca dur' is off, even past the budget", async () => {
    const brand = await createBrand();
    const content = await createContent(brand.id);
    await api("PUT", "/api/ai/preferences", { monthlyBudgetUsd: 1, stopAtBudget: false });
    await spend(50);
    expect((await paidJob(content.id)).status).toBe(201);
    // Nor without a budget at all.
    await api("PUT", "/api/ai/preferences", { monthlyBudgetUsd: null, stopAtBudget: true });
    expect((await paidJob(content.id)).status).toBe(201);
  });

  it("counts only this month: last month's spend does not refuse anything", async () => {
    const brand = await createBrand();
    const content = await createContent(brand.id);
    await api("PUT", "/api/ai/preferences", { monthlyBudgetUsd: 5, stopAtBudget: true });
    await spend(40, new Date(Date.now() - 40 * 86_400_000).toISOString());
    expect((await paidJob(content.id)).status).toBe(201);
  });

  it("starts the month at Istanbul midnight (month rollover)", async () => {
    const db = createDb(env.DB);
    await api("PUT", "/api/ai/preferences", { monthlyBudgetUsd: 5, stopAtBudget: true });
    // 30 Nov 23:30 Istanbul (November) and 1 Dec 00:30 Istanbul (December).
    await spend(9, "2026-11-30T20:30:00.000Z");
    const december = Date.parse("2026-12-01T09:00:00.000Z");
    await expect(assertAiBudget(db, "content.generate", december)).resolves.toBeUndefined();
    await spend(5, "2026-11-30T21:30:00.000Z");
    const refusal = await assertAiBudget(db, "content.generate", december).catch((e) => e);
    expect(refusal).toBeInstanceOf(ApiProblem);
    expect((refusal as ApiProblem).code).toBe("ai_budget_exhausted");
    // Still in November (23:45 Istanbul): November's spend alone is over the budget.
    const november = Date.parse("2026-11-30T20:45:00.000Z");
    await expect(assertAiBudget(db, "content.generate", november)).rejects.toBeInstanceOf(
      ApiProblem,
    );
    // Free job types are never refused.
    await expect(assertAiBudget(db, "content.render", december)).resolves.toBeUndefined();
  });
});
