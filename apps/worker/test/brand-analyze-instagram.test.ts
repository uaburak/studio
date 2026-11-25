/**
 * I4 (docs/PLAN-2026-11-25-seri-instagram.md): `brand.analyze` learns from the posts imported
 * from Instagram — their pictures lead the references, the colours measured from them, the
 * families and the caption voice reach the prompt — and without a kit its profile is a draft the
 * owner approves (never auto-approved).
 */
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  BrandAnalyzePayload,
  buildSeriesProfile,
  type Content,
  type Job,
  type SeriesPostFeatures,
  seriesCaptionVoice,
} from "@studio/contract";
import sharp from "sharp";
import { describe, expect, it } from "vitest";
import { loadAgentSettings } from "../src/agent.ts";
import { createBrandAnalyzeHandler } from "../src/brand/handler.ts";
import { evidencePosts, instagramEvidence } from "../src/brand/instagram-evidence.ts";
import { ClaudeGate } from "../src/claude/gate.ts";
import { silentLogger } from "../src/log.ts";
import type { JobContext } from "../src/registry.ts";
import { createFakeApi, fakeBrand, NOW } from "./fake-api.ts";

const CAPTIONS = [
  "Akorları ezberlemeden çalabilirsin 🎸\n\nUygulamayı indir.\n\n#gitar #gituar",
  "Bu hafta hangi şarkıyı çalıyorsun? 🎶\n\nYorumlara yaz.\n\n#gitar #gituar",
  "Ritim tutmakta zorlanıyorsan metronomu dene 🥁\n\nHer gün 10 dakika.\n\n#gitar #gituar",
  "Barre akoru korkutmasın 💪\n\nParmağını kaydır.\n\n#gitar #gituar",
];

function imported(i: number): SeriesPostFeatures {
  return {
    contentId: `ig_${i}`,
    version: 1,
    title: `Instagram ${i}`,
    type: "post",
    status: "published",
    at: new Date(Date.UTC(2026, 9, 1 + i)).toISOString(),
    dated: true,
    source: "image",
    ground: i % 2 ? "dark" : "photo",
    groundColor: i % 2 ? "#101010" : null,
    colors: ["#E8B04B", "#101010"],
    device: { present: false, model: null },
    photo: i % 2 === 0,
    textDensity: "low",
    textChars: null,
    headline: null,
    category: null,
    categorySource: null,
    archetype: null,
    slides: 1,
    thumbnailAssetId: `ig_img_${i}`,
    vision: true,
    family: null,
  };
}

function jobCtx(payload: Record<string, unknown>): JobContext {
  const job: Job = {
    id: "job_brand_ig",
    type: "brand.analyze",
    status: "running",
    brandId: "brand_1",
    payload,
    createdAt: NOW,
    updatedAt: NOW,
  };
  return {
    jobId: job.id,
    job,
    attempt: 1,
    workerId: "mac",
    signal: new AbortController().signal,
    progress: () => {},
    log: () => {},
  };
}

describe("brand.analyze from imported Instagram posts (I4)", () => {
  const base = buildSeriesProfile(
    Array.from({ length: 6 }, (_, i) => imported(i)),
    { now: new Date(NOW) },
  );
  const captions = new Map(base.posts.map((p, i) => [p.contentId, CAPTIONS[i % 4] as string]));
  const profile = { ...base, voice: seriesCaptionVoice(base, captions) };
  const settings = { disabledFamilies: [], rhythm: "auto" as const, customGrounds: [] };

  it("builds the evidence: pictures per family, measured colours, families, the voice", () => {
    const ev = instagramEvidence({ profile, settings }, captions, 4);
    expect(ev?.imported).toBe(6);
    expect(ev?.images.length).toBe(4);
    // Round-robin over the families, newest first in each.
    expect(
      evidencePosts(profile, 2)
        .map((p) => p.contentId)
        .sort(),
    ).toEqual(["ig_4", "ig_5"].sort());
    expect(ev?.images[0]?.label).toContain("Instagram'dan çekilen paylaşım 1/4");
    expect(ev?.block).toContain("#E8B04B (6)");
    expect(ev?.block).toContain("Hitap: “sen”");
    expect(ev?.block).toContain("Tarz aileleri");
    // Too few imported posts: nothing.
    const few = buildSeriesProfile([imported(0), imported(1)], { now: new Date(NOW) });
    expect(instagramEvidence({ profile: few, settings }, captions, 4)).toBeNull();
  });

  it("learns from them and keeps the first profile a draft without a kit", async () => {
    const { api, state } = createFakeApi({ brands: [fakeBrand()] });
    const jpeg = new Uint8Array(
      await sharp({ create: { width: 64, height: 80, channels: 3, background: "#E8B04B" } })
        .jpeg()
        .toBuffer(),
    );
    for (const p of profile.posts) {
      state.assets.set(p.thumbnailAssetId as string, { bytes: jpeg, contentType: "image/jpeg" });
      state.contents.set(p.contentId, {
        id: p.contentId,
        brandId: "brand_1",
        type: "post",
        title: p.title,
        brief: "",
        status: "published",
        targetPlatforms: ["instagram"],
        caption: captions.get(p.contentId) ?? "",
        currentVersion: null,
        approval: null,
        createdAt: NOW,
        updatedAt: NOW,
      } as unknown as Content);
    }
    (api.client as unknown as Record<string, unknown>).brandSeries = {
      get: async () => ({ brandId: "brand_1", profile, settings, next: null, updatedAt: NOW }),
    };
    let body = "";
    const handler = createBrandAnalyzeHandler({
      api,
      gate: new ClaudeGate({ runner: async () => Promise.reject(new Error("no claude")) }),
      settings: loadAgentSettings({ GEMINI_API_KEY: "k" }),
      logger: silentLogger,
      health: () => ({ state: "limited", message: "", checkedAt: NOW }),
      stateDir: mkdtempSync(path.join(tmpdir(), "worker-brand-ig-")),
      geminiFetch: async (_url, init) => {
        body = String(init?.body ?? "");
        return new Response(
          JSON.stringify({
            candidates: [
              {
                content: {
                  parts: [
                    {
                      text: JSON.stringify({
                        colors: { paper: { value: "#101010" }, accent: { value: "#E8B04B" } },
                        displayFontFamily: "Inter",
                        textFontFamily: "Inter",
                        marginPx: 72,
                        designRules: "d",
                        voice: "Sen diliyle, emojiyle yaz.",
                        allowedNumbers: [],
                        statements: [],
                        forbiddenClaims: [],
                        provisional: false,
                      }),
                    },
                  ],
                },
              },
            ],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      },
    });
    // Even when asked to approve, a profile learned from the import alone stays a draft.
    const payload = BrandAnalyzePayload.parse({
      includeApprovedContentFeedback: false,
      autoApprove: true,
    });
    const out = await handler.run(payload, jobCtx(payload));
    expect(out).toMatchObject({
      status: "draft",
      instagramPosts: 6,
      draftFromInstagram: true,
      usedKit: false,
    });
    expect((out as { visualReferencesUsed: number }).visualReferencesUsed).toBe(6);
    expect(state.profileHistory.at(-1)?.status).toBe("draft");
    expect(body).toContain("instagram_paylasimlari");
    expect(body).toContain("Instagram'dan çekilen paylaşım");
    expect(body).toContain("#E8B04B");
    expect(body).toContain("Açıklama sesi");
  });
});
