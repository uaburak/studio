import { parseBrandTokens } from "@studio/design-kit/brand";
import { afterEach, describe, expect, it } from "vitest";
import { loadAgentSettings } from "../src/agent.ts";
import { buildValidatedBrandTokens } from "../src/brand/handler.ts";
import { ClaudeGate } from "../src/claude/gate.ts";
import { DESIGN_GEMINI_ALIAS } from "../src/gemini/json-call.ts";
import { registerWecraCraft } from "../src/generate/craft/wecra.ts";
import { setWecraCraft, wecraCraft } from "../src/generate/wecra/craft-seam.ts";
import { createLogger } from "../src/log.ts";

describe("A2 design intelligence: Wecra craft seam, relaxed brand system, Pro fallback", () => {
  afterEach(() => {
    setWecraCraft(null);
  });

  it("registerWecraCraft installs canvas guidance and respects STUDIO_DESIGN_JUDGE=0", async () => {
    const settings = loadAgentSettings({ STUDIO_DESIGN_JUDGE: "0" });
    const logger = createLogger("error");
    const gate = new ClaudeGate({
      runner: async () => {
        throw new Error("should not call runner");
      },
      concurrency: 1,
      logger,
    });
    registerWecraCraft({
      gate,
      settings,
      health: () => ({ state: "ok", message: "ok", checkedAt: new Date().toISOString() }),
      logger,
    });

    const seam = wecraCraft();
    expect(typeof seam.guidance).toBe("function");
    expect(typeof seam.judge).toBe("function");

    const guide = await seam.guidance?.({
      brief: {} as never,
      brand: {} as never,
    });
    expect(guide).toContain("<craft_guide>");
    expect(guide).toContain("Engine notes: canvas");

    const verdict = await seam.judge?.(
      {
        brief: {} as never,
        brand: {} as never,
        renders: [{ slide: 1, bytes: new Uint8Array([1, 2, 3]), mimeType: "image/png" }],
        review: { layers: [], problems: [] } as never,
      },
      new AbortController().signal,
    );
    expect(verdict).toBeNull();
  });

  it("buildValidatedBrandTokens supports dark ground + second accent without forcing 7 roles", () => {
    const tokens = buildValidatedBrandTokens({
      brand: {
        id: "b1",
        slug: "gece",
        name: "Gece Kahve",
        defaultLanguage: "tr-TR",
        createdAt: "2026-11-24T00:00:00Z",
        updatedAt: "2026-11-24T00:00:00Z",
      } as never,
      analyzed: {
        colors: {
          "ground-dark": { value: "#121316", use: "koyu ana zemin" },
          ink: { value: "#F5F2EB", use: "açık metin" },
          accent: { value: "#E07A3F", use: "ana vurgu" },
          "accent-2": { value: "#4F8A7C", use: "ikincil vurgu" },
        },
        displayFontFamily: "Helvetica Neue",
        textFontFamily: "Helvetica Neue",
        marginPx: 72,
        gutterPx: 24,
        cornerRadiusPx: 12,
        designRules: "Koyu zemin üstüne sıcak vurgular.",
        voice: "Kısa ve net.",
        allowedNumbers: [],
        statements: [],
        forbiddenClaims: [],
        provisional: false,
      },
      uploadedAssets: [],
      existingProfile: null,
    });

    const parsed = parseBrandTokens(tokens);
    expect(parsed.color["ground-dark"]).toBeDefined();
    expect(parsed.color.paper).toBeUndefined();
    expect(parsed.color.mist).toBeUndefined();
    expect(parsed.color.stone).toBeUndefined();
    expect(parsed.usage?.background).toBe("ground-dark");
    expect(parsed.usage?.text).toBe("ink");
    expect(parsed.usage?.accent).toBe("accent");
    expect(parsed.usage?.accentSecondary).toBe("accent-2");
  });

  it("DESIGN_GEMINI_ALIAS is gemini-pro", () => {
    expect(DESIGN_GEMINI_ALIAS).toBe("gemini-pro");
  });
});
