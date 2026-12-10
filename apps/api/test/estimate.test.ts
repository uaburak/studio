import { env } from "cloudflare:workers";
import { GenerationEstimate } from "@studio/contract";
import { describe, expect, it } from "vitest";
import { DEFAULT_SECONDS_PER_REEL, defaultReelGeminiUsd, perPostMs } from "../src/routes/bulk.ts";
import { api, createBrand, createContent, expectError } from "./helpers.ts";

async function estimate(query: string) {
  const res = await api("GET", `/api/estimates/generation?${query}`);
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  return GenerationEstimate.parse(res.body);
}

describe("generation estimate (N4)", () => {
  it("uses the dated defaults before any generation finished", async () => {
    const result = await estimate("count=10&imageSlots=2");
    expect(result).toMatchObject({
      count: 10,
      basis: "default",
      sampleSize: 0,
      perItemSeconds: 180,
      totalSeconds: 1800,
      defaultsAsOf: "2026-11-25",
      perItemUsd: 0,
      textUsd: 0,
      imageSlots: 2,
      reels: 0,
      perReelSeconds: 600,
      perReelUsd: 0,
      imagesIncluded: false,
      totalUsd: 0,
      budgetRemainingUsd: null,
    });
    // What a Reel's calls cost on Gemini Pro (the engine's fallback), from the price table.
    expect(result.reelGeminiUsd).toBeCloseTo(defaultReelGeminiUsd(new Date()), 6);
    expect(result.reelGeminiUsd).toBeGreaterThan(0.2);
    // A priced picture model from the shared pricing table.
    expect(result.perImageUsd).toBeGreaterThan(0);
    expect(result.imageUsd).toBeCloseTo(result.perImageUsd * 2, 6);
    expectError(await api("GET", "/api/estimates/generation?count=0"), 400, "validation_error");
  });

  it("measures time and spend from finished generations", async () => {
    const brand = await createBrand();
    const now = Date.now();
    const ids: string[] = [];
    // Four posts made back to back: each took 100 s, one finished every 60 s.
    for (let i = 0; i < 4; i++) {
      const id = crypto.randomUUID();
      ids.push(id);
      const finished = now - (4 - i) * 60_000;
      await env.DB.prepare(
        "insert into jobs (id, type, status, brand_id, payload, created_at, updated_at, started_at, finished_at) values (?, 'content.generate', 'succeeded', ?, '{}', ?, ?, ?, ?)",
      )
        .bind(id, brand.id, finished - 100_000, finished, finished - 100_000, finished)
        .run();
    }
    const usage = (jobId: string | null, kind: string, cost: number) =>
      env.DB.prepare(
        "insert into ai_usage (id, provider, model, kind, job_id, cost_usd, occurred_at, created_at) values (?, 'gemini', 'gemini-3.1-flash-image', ?, ?, ?, ?, ?)",
      )
        .bind(crypto.randomUUID(), kind, jobId, cost, now, now)
        .run();
    await usage(ids[0] ?? null, "generate", 0.02);
    await usage(ids[1] ?? null, "generate", 0.02);
    await usage(null, "image", 0.05);
    await env.DB.prepare(
      "insert into ai_settings (id, gemini_monthly_budget_usd, updated_at) values ('main', 10, ?) on conflict(id) do update set gemini_monthly_budget_usd = 10",
    )
      .bind(now)
      .run();

    const result = await estimate(`count=10&imageSlots=2&brandId=${brand.id}`);
    expect(result).toMatchObject({
      basis: "history",
      sampleSize: 4,
      perItemSeconds: 60,
      totalSeconds: 600,
      perItemUsd: 0.01,
      textUsd: 0.1,
      perImageUsd: 0.05,
      imageUsd: 0.1,
      totalUsd: 0.1,
      budgetRemainingUsd: 9.91,
    });
  });

  it("times and prices Reels on their own", async () => {
    // Defaults first: 3 Reels of 10 take 7 × 3 min + 3 × 10 min.
    const fresh = await estimate("count=10&reels=3");
    expect(fresh.reels).toBe(3);
    expect(fresh.perReelSeconds).toBe(DEFAULT_SECONDS_PER_REEL);
    expect(fresh.totalSeconds).toBe(fresh.perItemSeconds * 7 + DEFAULT_SECONDS_PER_REEL * 3);
    // More Reels than items: capped.
    expect((await estimate("count=2&reels=9")).reels).toBe(2);

    const brand = await createBrand();
    const now = Date.now();
    // Two Reels, 400 s each, hours apart (median duration), each with $0.30 of Gemini Pro.
    for (let i = 0; i < 2; i++) {
      const reel = await createContent(brand.id, { type: "reel", title: `Reel ${i}` });
      const id = crypto.randomUUID();
      const finished = now - (i + 1) * 3_600_000;
      await env.DB.prepare(
        "insert into jobs (id, type, status, brand_id, content_id, payload, created_at, updated_at, started_at, finished_at) values (?, 'content.generate', 'succeeded', ?, ?, '{}', ?, ?, ?, ?)",
      )
        .bind(id, brand.id, reel.id, finished - 400_000, finished, finished - 400_000, finished)
        .run();
      await env.DB.prepare(
        "insert into ai_usage (id, provider, model, kind, job_id, cost_usd, occurred_at, created_at) values (?, 'gemini', 'gemini-2.5-pro', 'reel', ?, 0.3, ?, ?)",
      )
        .bind(crypto.randomUUID(), id, now, now)
        .run();
    }
    const result = await estimate("count=4&reels=2");
    expect(result).toMatchObject({ reels: 2, perReelSeconds: 400, perReelUsd: 0.3 });
    // The Reels' runs do not count as posts (0 here, or the earlier test's 4 posts).
    expect([0, 4]).toContain(result.sampleSize);
    expect(result.totalSeconds).toBe(result.perItemSeconds * 2 + 800);
    expect(result.textUsd).toBeCloseTo(result.perItemUsd * 2 + 0.6, 6);
  });

  it("prices the pictures at half with “Ucuz ama yavaş” (Batch API), and reads batch records at the usual price", async () => {
    const plain = await estimate("count=10&imageSlots=2");
    const cheap = await estimate("count=10&imageSlots=2&imageBatch=true");
    expect(cheap.imageBatch).toBe(true);
    expect(plain.imageBatch).toBeUndefined();
    expect(cheap.perImageUsd).toBeCloseTo(plain.perImageUsd / 2, 3);
    expect(cheap.imageUsd).toBeCloseTo(cheap.perImageUsd * 2, 6);
    expect((await estimate("count=10&imageSlots=2&imageBatch=false")).imageBatch).toBeUndefined();

    // A picture made in a batch was recorded at half price (0.025 for a 0.05 picture): the
    // measured usual price stays 0.05.
    const now = Date.now();
    await env.DB.prepare(
      "insert into ai_usage (id, provider, model, kind, job_id, cost_usd, pricing_version, occurred_at, created_at) values (?, 'gemini', 'gemini-nano-banana-3', 'image', null, 0.025, '2026-11-18+batch', ?, ?)",
    )
      .bind(crypto.randomUUID(), now + 1, now + 1)
      .run();
    await env.DB.prepare(
      "insert into ai_usage (id, provider, model, kind, job_id, cost_usd, pricing_version, occurred_at, created_at) values (?, 'gemini', 'gemini-nano-banana-3', 'image', null, 0.05, '2026-11-18', ?, ?)",
    )
      .bind(crypto.randomUUID(), now, now)
      .run();
    const measured = await estimate("count=1&imageSlots=1");
    expect(measured.perImageUsd).toBeCloseTo(0.05, 6);
    expect((await estimate("count=1&imageSlots=1&imageBatch=true")).perImageUsd).toBeCloseTo(
      0.025,
      6,
    );
  });

  it("falls back to the median duration without back-to-back runs", () => {
    const hour = 3_600_000;
    expect(
      perPostMs([
        { startedAt: 0, finishedAt: 50_000 },
        { startedAt: hour, finishedAt: hour + 70_000 },
        { startedAt: 3 * hour, finishedAt: 3 * hour + 90_000 },
      ]),
    ).toBe(70_000);
    expect(perPostMs([])).toBe(0);
  });
});
