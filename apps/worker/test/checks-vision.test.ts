// "Görselden okuma" (visual.vision): the design engines' judge reads the rendered slides in its
// check mode; its notes become check results under the check they concern, with the slide and the
// layer ("Göster"). One reading per version (cached with the run), paid calls through the budget
// (a full budget: skipped, never blocking). Models are fakes: no paid call.
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  type Content,
  type ContentCheckResult,
  type ContentVersion,
  VISION_CHECK_ID,
  type WorkerAiSettings,
} from "@studio/contract";
import type { LintReport } from "@studio/design-kit/lint";
import sharp from "sharp";
import { describe, expect, it } from "vitest";
import { loadAgentSettings } from "../src/agent.ts";
import { AiPolicy, BudgetExceededError } from "../src/ai/policy.ts";
import { AiUsageRecorder } from "../src/ai/usage-recorder.ts";
import { type ChecksDeps, runContentChecks, slideTexts } from "../src/checks/pipeline.ts";
import {
  checkVisionRoute,
  findingsOf,
  type VisionFinding,
  type VisionRoute,
  type VisionSlide,
  visionEstimateUsd,
  visionResults,
} from "../src/checks/vision.ts";
import { ClaudeGate } from "../src/claude/gate.ts";
import type { ClaudeRunner } from "../src/claude/runner.ts";
import { buildBrandContext } from "../src/generate/brand.ts";
import {
  JUDGE_CHECK_FOCUS,
  JUDGE_CRITERIA,
  judgeSchema,
  judgeSystemPrompt,
  parseJudgement,
} from "../src/generate/craft/judge.ts";
import type { CraftCallRequest } from "../src/generate/craft/types.ts";
import { silentLogger } from "../src/log.ts";
import { createFakeApi, fakeBrand, NOW } from "./fake-api.ts";

const KIT_FIXTURES = fileURLToPath(
  new URL("../../../packages/design-kit/test/fixtures/", import.meta.url),
);
const typographic = readFileSync(path.join(KIT_FIXTURES, "slides/typographic.html"), "utf8");
const texts = slideTexts(typographic);
const headline = texts.find((t) => t.layer === "headline")?.text ?? "";
const headWord = headline.split(/\s+/).find((w) => w.length >= 4) ?? headline;

const criteria = () => Object.fromEntries(JUDGE_CRITERIA.map((c) => [c, { pass: true, note: "" }]));

function judgement(notes: Record<string, unknown>[]) {
  return { criteria: criteria(), notes, bannedSeen: [], keep: "" };
}

function report(): LintReport {
  return {
    schema: "studio.lint/1",
    kit: "0",
    contract: "v1",
    artboard: { width: 1080, height: 1350 },
    ok: true,
    summary: { errors: 0, warnings: 0, info: 0 },
    stages: { static: true, layout: true, pixel: true, render: true },
    issues: [],
    layers: [
      {
        id: "headline",
        type: "text",
        role: "headline",
        parent: null,
        rect: { x: 66, y: 300, w: 600, h: 200 },
        visible: true,
      },
      {
        id: "logo",
        type: "logo",
        role: null,
        parent: null,
        rect: { x: 900, y: 1200, w: 120, h: 60 },
        visible: true,
      },
    ],
  } as unknown as LintReport;
}

async function png(colour = "#f4efe6"): Promise<Uint8Array> {
  return new Uint8Array(
    await sharp({ create: { width: 1080, height: 1350, channels: 3, background: colour } })
      .png()
      .toBuffer(),
  );
}

function fakeRoute(answer: unknown, extra: Partial<VisionRoute> = {}) {
  const seen: CraftCallRequest[] = [];
  const route: VisionRoute = {
    provider: "claude",
    model: "fake-vision",
    caller: async (req) => {
      seen.push(req);
      return { output: answer, model: "fake-vision" };
    },
    ...extra,
  };
  return { route, seen };
}

async function setup(
  options: { type?: Content["type"]; strictness?: "relaxed" | "standard" | "strict" } = {},
) {
  const { api, state } = createFakeApi({ brands: [fakeBrand()] });
  const content: Content = {
    id: "content_1",
    brandId: "brand_1",
    type: options.type ?? "post",
    title: "Venta Borinc",
    brief: "Ürünü tanıt; bor ve çinko vurgusu.",
    status: "draft",
    targetPlatforms: ["instagram"],
    caption: "Venta Borinc ile toprağınız güçlenir.\n\n#venta",
    currentVersion: { id: "ver_1", version: 1, contentHash: "a".repeat(64) },
    approval: null,
    createdAt: NOW,
    updatedAt: NOW,
  };
  state.contents.set(content.id, content);
  const version: ContentVersion = {
    id: "ver_1",
    contentId: content.id,
    version: 1,
    origin: "generated",
    contentHash: "a".repeat(64),
    slideCount: 1,
    note: null,
    jobId: "job_gen",
    createdAt: NOW,
    updatedAt: NOW,
    slides: [
      { html: typographic, width: 1080, height: 1350, renderedAssetId: "asset_r1", layers: null },
    ],
  };
  state.versions.push(version);
  state.assets.set("asset_r1", { bytes: await png(), contentType: "image/png" });
  state.checkSettings.set("brand_1", {
    brandId: "brand_1",
    disabledChecks: [],
    bannedWords: [],
    strictness: options.strictness ?? "standard",
    autoFix: false,
    updatedAt: NOW,
  });
  const runner: ClaudeRunner = async () => {
    throw new Error("Claude is not used here");
  };
  const deps: ChecksDeps = {
    api,
    gate: new ClaudeGate({ runner }),
    settings: loadAgentSettings({}),
    logger: silentLogger,
    health: () => ({ state: "ok", message: "ok", checkedAt: NOW }),
    stateDir: mkdtempSync(path.join(tmpdir(), "worker-vision-")),
    renderer: () => ({
      async renderAndLint() {
        throw new Error("the slide is not rendered here");
      },
    }),
    checkModelCaller: null,
  };
  const brand = buildBrandContext({ brand: fakeBrand(), profile: null, api, cacheDir: tmpdir() });
  const run = (route: VisionRoute | null, extra: { model?: boolean } = {}) =>
    runContentChecks({
      deps: { ...deps, checkVisionRoute: route },
      jobId: "job_chk",
      trigger: "manual",
      contentId: content.id,
      version: 1,
      brand,
      reports: new Map([[0, { report: report() }]]),
      fix: false,
      ...(extra.model !== undefined ? { model: extra.model } : {}),
      signal: new AbortController().signal,
    });
  return { state, deps, brand, run };
}

const visionRows = (rows: readonly ContentCheckResult[]) =>
  rows.filter((r) => r.evidence?.rule === "vision" && r.checkId !== VISION_CHECK_ID);
const visionRow = (rows: readonly ContentCheckResult[]) =>
  rows.find((r) => r.checkId === VISION_CHECK_ID);

// --- the judge's check mode -------------------------------------------------------------------------

describe("the design judge in check mode (one judge, two purposes)", () => {
  it("asks the check mode for the defect's kind and quote; the design mode is unchanged", () => {
    const check = JSON.stringify(judgeSchema("check"));
    const design = JSON.stringify(judgeSchema());
    expect(check).toContain('"issue"');
    expect(check).toContain('"text-cut"');
    expect(check).toContain('"quote"');
    expect(design).not.toContain('"issue"');
    expect(judgeSystemPrompt("strict", "check")).toContain(JUDGE_CHECK_FOCUS);
    expect(judgeSystemPrompt("strict")).not.toContain("PRE-PUBLICATION CHECK");
  });

  it("keeps the kind and the quote of a note; an older answer without them still parses", () => {
    const j = parseJudgement(
      judgement([
        {
          priority: "P0",
          slide: "slide-1",
          where: "başlık",
          problem: "Kelime yanlış yazılmış.",
          change: "Düzelt.",
          issue: "typo",
          quote: "Toprgın",
        },
        { priority: "P1", slide: "slide-1", where: "x", problem: "Zayıf.", change: "" },
      ]),
    );
    expect(j?.notes[0]).toMatchObject({ issue: "typo", quote: "Toprgın" });
    expect(j?.notes[1]?.issue).toBeUndefined();
    const findings = j ? findingsOf(j, 1) : [];
    // A note it could not name is not a check finding.
    expect(findings).toHaveLength(1);
    expect(findings[0]).toMatchObject({ slide: 0, issue: "typo", priority: "P0" });
  });

  it("estimates a paid reading from the price table (Claude: nothing per call)", () => {
    const one = visionEstimateUsd({ provider: "gemini", model: "gemini-2.5-flash" }, 1);
    const six = visionEstimateUsd({ provider: "gemini", model: "gemini-2.5-flash" }, 6);
    expect(one).toBeGreaterThan(0.002);
    expect(one).toBeLessThan(0.02);
    expect(six).toBeGreaterThan(one);
    expect(visionEstimateUsd({ provider: "claude", model: "haiku" }, 6)).toBe(0);
  });
});

// --- findings → results -----------------------------------------------------------------------------

describe("vision findings as check results", () => {
  const slide: VisionSlide = {
    index: 0,
    texts,
    layers: [
      { id: "headline", type: "text", role: "headline" },
      { id: "brand-logo", type: "logo", role: null },
    ],
  };
  const finding = (f: Partial<VisionFinding>): VisionFinding => ({
    slide: 0,
    priority: "P0",
    issue: "text-cut",
    where: "",
    problem: "Metin kesiliyor.",
    change: "",
    quote: "",
    ...f,
  });
  const settings = { disabledChecks: [], strictness: "standard" as const };

  it("fails only certain errors and places them on the layer", () => {
    const rows = visionResults({
      findings: [
        finding({ issue: "text-cut", quote: headWord, where: "başlık, sol üst" }),
        finding({ issue: "typo", quote: headWord, problem: "Yanlış yazılmış." }),
        finding({ issue: "contrast", where: "başlık", problem: "Zor okunuyor." }),
        finding({ issue: "logo", where: "sağ alt", problem: "Logo esnetilmiş." }),
        finding({ issue: "brand-colour", priority: "P1", problem: "Turuncu marka dışı." }),
        finding({ issue: "safe-area", priority: "P2", problem: "Kenara yakın." }),
        finding({ issue: "other", problem: "Zevk notu." }),
      ],
      slides: [slide],
      settings,
      model: "fake-vision",
    });
    expect(rows.map((r) => [r.checkId, r.status, r.refs[0]?.layer ?? null])).toEqual([
      ["layout.overflow", "fail", "headline"],
      ["text.language", "fail", "headline"],
      ["layout.contrast", "warn", "headline"],
      ["brand.logo", "warn", "brand-logo"],
      ["brand.colors", "warn", null],
    ]);
    for (const r of rows) {
      expect(r).toMatchObject({ source: "model", fixable: false, evidence: { rule: "vision" } });
      expect(r.message.startsWith("Görselde ")).toBe(true);
    }
    expect(rows[0]?.evidence).toMatchObject({ issue: "text-cut", where: "başlık, sol üst" });
  });

  it("is careful with misspellings: names, repeats and unsure readings", () => {
    const rows = visionResults({
      findings: [
        // A word the slide's own text does not have: possibly misread, only a warning.
        finding({ issue: "typo", quote: "Kelimeyok", problem: "Yanlış." }),
        // A product name is never a typo.
        finding({ issue: "typo", quote: "Borinc", problem: "Yanlış." }),
        // The text pass already quotes it.
        finding({ issue: "typo", quote: headWord, problem: "Yanlış." }),
        // No quote: nothing to check it against.
        finding({ issue: "typo", quote: "", problem: "Yanlış." }),
      ],
      slides: [slide],
      settings,
      model: null,
      names: ["Venta Borinc"],
      existing: [
        {
          checkId: "text.language",
          category: "text",
          status: "fail",
          message: "x",
          refs: [],
          evidence: { rule: "model", quote: headWord },
          source: "model",
          fixable: false,
        },
      ],
    });
    expect(rows.map((r) => [r.checkId, r.status])).toEqual([["text.language", "warn"]]);
    // A slide without text layers: the word is part of the picture, a sure P0 fails.
    const baked = visionResults({
      findings: [finding({ issue: "typo", quote: "Hasad" })],
      slides: [{ index: 0, texts: [], layers: [] }],
      settings,
      model: null,
    });
    expect(baked[0]).toMatchObject({ status: "fail", refs: [{ slide: 0, layer: null }] });
  });

  it("follows the brand's settings: switched-off checks, the relaxed strictness", () => {
    const findings = [finding({ issue: "text-cut" }), finding({ issue: "contrast" })];
    const off = visionResults({
      findings,
      slides: [slide],
      settings: { disabledChecks: ["layout.contrast"], strictness: "standard" },
      model: null,
    });
    expect(off.map((r) => r.checkId)).toEqual(["layout.overflow"]);
    const relaxed = visionResults({
      findings,
      slides: [slide],
      settings: { disabledChecks: [], strictness: "relaxed" },
      model: null,
    });
    expect(relaxed.map((r) => r.status)).toEqual(["warn", "warn"]);
  });
});

// --- the pipeline -----------------------------------------------------------------------------------

describe("Görselden okuma in the check pipeline", () => {
  it("reads the render once per version and reuses the reading", async () => {
    const { state, run } = await setup();
    const { route, seen } = fakeRoute(
      judgement([
        {
          priority: "P0",
          slide: "slide-1",
          where: "başlık",
          problem: "Başlığın son harfleri kesiliyor.",
          change: "Yazıyı küçült.",
          issue: "text-cut",
          quote: headWord,
        },
      ]),
    );
    const first = await run(route);
    expect(seen).toHaveLength(1);
    // The judge in check mode, with the render at full size and at feed size.
    expect(seen[0]?.system).toContain("PRE-PUBLICATION CHECK");
    expect(seen[0]?.content.filter((b) => b.type === "image")).toHaveLength(2);
    const rows = state.checkRuns[0]?.results ?? [];
    expect(visionRows(rows)).toEqual([
      expect.objectContaining({
        checkId: "layout.overflow",
        status: "fail",
        refs: [{ slide: 0, layer: "headline" }],
      }),
    ]);
    const row = visionRow(rows);
    expect(row).toMatchObject({ status: "pass", source: "model" });
    expect(row?.evidence).toMatchObject({ rule: "vision", model: "fake-vision", slides: 1 });
    expect(typeof row?.evidence?.renderHash).toBe("string");
    expect(first.brief.blocking).toBe(1);

    // "Yeniden çalıştır": the same pictures are not read (paid) again.
    await run(route);
    expect(seen).toHaveLength(1);
    const again = state.checkRuns[1]?.results ?? [];
    expect(visionRows(again)).toHaveLength(1);
    expect(visionRow(again)?.evidence).toMatchObject({ cached: true });
    expect(visionRow(again)?.message).toContain("önceki okuma");
    // An edit render (no model calls) keeps the reading of the same pictures.
    await run(route, { model: false });
    expect(seen).toHaveLength(1);
    expect(visionRows(state.checkRuns[2]?.results ?? [])).toHaveLength(1);
  });

  it("reads again when the picture changed", async () => {
    const { state, run } = await setup();
    const { route, seen } = fakeRoute(judgement([]));
    await run(route);
    state.assets.set("asset_r1", { bytes: await png("#102030"), contentType: "image/png" });
    await run(route);
    expect(seen).toHaveLength(2);
    expect(visionRow(state.checkRuns[1]?.results ?? [])?.message).toContain("sorun bulunmadı");
  });

  it("is skipped, never blocking, when the budget is full", async () => {
    const { state, run } = await setup();
    const { route, seen } = fakeRoute(judgement([]), {
      provider: "gemini",
      model: "gemini-2.5-flash",
      reserve: async () => {
        throw new BudgetExceededError(10, 10);
      },
    });
    const res = await run(route);
    expect(seen).toHaveLength(0);
    const row = visionRow(state.checkRuns[0]?.results ?? []);
    expect(row).toMatchObject({
      status: "skipped",
      evidence: { rule: "vision", reason: "budget" },
    });
    expect(row?.message).toContain("bütçesi dolu");
    expect(res.brief.blocking).toBe(0);
  });

  it("is skipped without a model, for a Reel, and on edit renders that did not read", async () => {
    const none = await setup();
    await none.run(null);
    expect(visionRow(none.state.checkRuns[0]?.results ?? [])).toMatchObject({
      status: "skipped",
      evidence: { reason: "no-model" },
    });
    const edit = await setup();
    const { route, seen } = fakeRoute(judgement([]));
    await edit.run(route, { model: false });
    expect(seen).toHaveLength(0);
    expect(visionRow(edit.state.checkRuns[0]?.results ?? [])).toMatchObject({
      status: "skipped",
      evidence: { reason: "not-run" },
    });
    const reel = await setup({ type: "reel" });
    await reel.run(route);
    expect(seen).toHaveLength(0);
    expect(visionRow(reel.state.checkRuns[0]?.results ?? [])).toMatchObject({
      status: "skipped",
      evidence: { reason: "reel" },
    });
  });

  it("a failed reading is skipped, the rest of the checks are stored", async () => {
    const { state, run } = await setup();
    const route: VisionRoute = {
      provider: "claude",
      model: "fake-vision",
      caller: async () => {
        throw new Error("model down");
      },
    };
    await run(route);
    const rows = state.checkRuns[0]?.results ?? [];
    expect(visionRow(rows)).toMatchObject({ status: "skipped", evidence: { reason: "failed" } });
    expect(rows.find((r) => r.checkId === "layout.overflow")).toMatchObject({ status: "pass" });
  });
});

// --- the paid route: budget reservation and spend ---------------------------------------------------

describe("the paid vision route (Gemini) goes through the budget", () => {
  function policyWith(budget: WorkerAiSettings["budget"]) {
    const policy = new AiPolicy();
    policy.apply({ claudeLimit: "ask", limitDecision: null, budget, brandBudgets: [] });
    return policy;
  }

  it("refuses before the call when the month's budget is used up", async () => {
    const { state, deps, brand } = await setup();
    const monthStart = new Date();
    const policy = policyWith({
      monthlyUsd: 1,
      stopAtBudget: true,
      spentUsd: 1,
      monthStart: new Date(monthStart.getFullYear(), monthStart.getMonth(), 1).toISOString(),
    });
    const recorder = new AiUsageRecorder({
      api: deps.api,
      logger: silentLogger,
      policy,
      flushDelayMs: 60_000,
    });
    let fetched = 0;
    const route = checkVisionRoute(
      {
        ...deps,
        settings: loadAgentSettings({ GEMINI_API_KEY: "test-key" }),
        aiUsage: recorder,
        aiPolicy: policy,
        geminiFetch: async () => {
          fetched++;
          throw new Error("no call expected");
        },
      },
      "job_chk",
      new AbortController().signal,
    );
    expect(route?.provider).toBe("gemini");
    const res = await runContentChecks({
      deps: { ...deps, checkVisionRoute: route },
      jobId: "job_chk",
      trigger: "manual",
      contentId: "content_1",
      version: 1,
      brand,
      reports: new Map([[0, { report: report() }]]),
      fix: false,
      signal: new AbortController().signal,
    });
    expect(fetched).toBe(0);
    expect(visionRow(state.checkRuns[0]?.results ?? [])).toMatchObject({
      status: "skipped",
      evidence: { reason: "budget" },
    });
    expect(res.brief.blocking).toBe(0);
    await recorder.stop().catch(() => undefined);
  });

  it("records the spend of a reading (kind check) within the budget", async () => {
    const { state, deps, brand } = await setup();
    const now = new Date();
    const policy = policyWith({
      monthlyUsd: 50,
      stopAtBudget: true,
      spentUsd: 0,
      monthStart: new Date(now.getFullYear(), now.getMonth(), 1).toISOString(),
    });
    const recorder = new AiUsageRecorder({
      api: deps.api,
      logger: silentLogger,
      policy,
      flushDelayMs: 60_000,
    });
    const bodies: string[] = [];
    const route = checkVisionRoute(
      {
        ...deps,
        settings: loadAgentSettings({ GEMINI_API_KEY: "test-key" }),
        aiUsage: recorder,
        aiPolicy: policy,
        geminiFetch: async (_url, init) => {
          bodies.push(String(init?.body ?? ""));
          return new Response(
            JSON.stringify({
              candidates: [{ content: { parts: [{ text: JSON.stringify(judgement([])) }] } }],
              usageMetadata: { promptTokenCount: 4_000, candidatesTokenCount: 300 },
              modelVersion: "gemini-2.5-flash",
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        },
      },
      "job_chk",
      new AbortController().signal,
    );
    await runContentChecks({
      deps: { ...deps, checkVisionRoute: route },
      jobId: "job_chk",
      trigger: "manual",
      contentId: "content_1",
      version: 1,
      brand,
      reports: new Map([[0, { report: report() }]]),
      fix: false,
      signal: new AbortController().signal,
    });
    expect(bodies).toHaveLength(1);
    // The judge's images went to Gemini inline.
    expect(bodies[0]).toContain("inlineData");
    expect(visionRow(state.checkRuns[0]?.results ?? [])).toMatchObject({ status: "pass" });
    expect(recorder.pendingCostUsd()).toBeGreaterThan(0);
    expect(policy.spentUsd()).toBeGreaterThan(0);
    await recorder.stop().catch(() => undefined);
  });
});
