/**
 * Üretim denetimi (U-01 … U-11, V-13): her maddenin hedefli birim testi.
 */
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { type CaptionVoiceTarget, captionVoiceStats } from "@studio/contract";
import sharp from "sharp";
import { describe, expect, it, vi } from "vitest";
import { loadAgentSettings } from "../src/agent.ts";
import { seriesVisionReader } from "../src/brand/series-profile.ts";
import { type DirectionSet, sharedDirections } from "../src/generate/craft/directions.ts";
import { needsPass } from "../src/generate/craft/loop.ts";
import { seriesCategoryModel } from "../src/generate/craft/series-category.ts";
import { addProductFacts, ownInstruction } from "../src/generate/instructions.ts";
import { designPasses, fixableErrors } from "../src/generate/pipeline.ts";
import { captionVoiceFeedback } from "../src/generate/wecra/agent.ts";
import { readCritique } from "../src/generate/wecra/plan.ts";
import { wecraCritiquePrompt } from "../src/generate/wecra/prompt.ts";
import { productVisionCaller } from "../src/image/vision-model.ts";
import { silentLogger } from "../src/log.ts";

/** A "siz" voice without emoji or hashtags (six captions). */
function sizVoice(): { captionVoice: CaptionVoiceTarget } {
  const captions = [
    "Yeni ürünlerimizi keşfedin.\n\nDetaylar için profilimize bakın.",
    "Siparişleriniz aynı gün kargoda.\n\nSorularınız için bize yazın.",
    "Hafta sonu indirimini kaçırmayın.\n\nMağazamıza bekliyoruz.",
    "Yeni sezonu keşfedin.\n\nBizi takip edin.",
    "Ürünlerimizi inceleyin.\n\nSorularınızı bekliyoruz.",
    "Kampanyamızı kaçırmayın.\n\nMağazamıza bekleriz.",
  ];
  const voice = captionVoiceStats(
    captions.map((caption, i) => ({
      contentId: `c${i}`,
      title: `Post ${i}`,
      caption,
      at: `2026-11-0${i + 1}T10:00:00.000Z`,
      familyId: null,
      category: null,
    })),
  );
  if (!voice) throw new Error("no voice");
  return {
    captionVoice: {
      scope: "overall",
      familyId: null,
      familyName: null,
      category: null,
      voice,
      exemplars: [],
      guidance: [],
    },
  };
}

const SET: DirectionSet = {
  directions: [
    {
      id: "d1",
      name: "Tek",
      archetype: "type-poster",
      idea: "",
      palette: "",
      typography: "",
      keyMove: "",
      imageRole: "",
      wireframe: "",
      avoids: [],
    },
  ],
  createdAt: "2026-11-26T00:00:00.000Z",
} as unknown as DirectionSet;

describe("U-01 paylaşılan tasarım yönleri", () => {
  it("ilk varyant iptal edilince bekleyen kardeş yönü kendisi hesaplar", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "dirs-"));
    const first = new AbortController();
    const second = new AbortController();
    let calls = 0;
    const a = sharedDirections(
      dir,
      "group-x",
      () =>
        new Promise<DirectionSet | null>((_resolve, reject) => {
          calls++;
          first.signal.addEventListener("abort", () => reject(first.signal.reason));
        }),
      first.signal,
    );
    // Let the first call start and register itself (it reads the stored set first, which can
    // take longer than a fixed sleep when the whole suite runs in parallel).
    await vi.waitFor(() => expect(calls).toBe(1));
    const b = sharedDirections(
      dir,
      "group-x",
      async () => {
        calls++;
        return SET;
      },
      second.signal,
    );
    // The waiter joins after one file read and exposes no signal; give it a wide margin.
    await new Promise((r) => setTimeout(r, 100));
    first.abort(new Error("cancel"));
    await expect(a).rejects.toThrow("cancel");
    const got = await b;
    expect(got.set?.directions[0]?.id).toBe("d1");
    expect(calls).toBe(2);
  });

  it("bekleyenin kendi sinyali iptalse hata ona da geçer", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "dirs-"));
    const both = new AbortController();
    let started = false;
    const a = sharedDirections(
      dir,
      "group-y",
      () =>
        new Promise<DirectionSet | null>((_r, reject) => {
          started = true;
          both.signal.addEventListener("abort", () => reject(both.signal.reason));
        }),
      both.signal,
    );
    // Wait until the first call is really in flight (a fixed sleep loses the race under load).
    await vi.waitFor(() => expect(started).toBe(true));
    const b = sharedDirections(dir, "group-y", async () => SET, both.signal);
    // The waiter joins after one file read and exposes no signal; give it a wide margin.
    await new Promise((r) => setTimeout(r, 100));
    both.abort(new Error("shutdown"));
    await expect(a).rejects.toThrow("shutdown");
    await expect(b).rejects.toThrow("shutdown");
  });

  it("iptal dışı hata (bütçe) paylaşılır", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "dirs-"));
    let release: ((e: Error) => void) | null = null;
    const a = sharedDirections(
      dir,
      "group-z",
      () =>
        new Promise<DirectionSet | null>((_r, reject) => {
          release = reject;
        }),
      new AbortController().signal,
    );
    // Wait until the first call is really in flight (a fixed sleep loses the race under load).
    await vi.waitFor(() => expect(release).not.toBeNull());
    const b = sharedDirections(dir, "group-z", async () => SET, new AbortController().signal);
    // The waiter joins after one file read and exposes no signal; give it a wide margin.
    await new Promise((r) => setTimeout(r, 100));
    (release as unknown as (e: Error) => void)(new Error("budget"));
    await expect(a).rejects.toThrow("budget");
    await expect(b).rejects.toThrow("budget");
  });
});

describe("kısa çağrılar kapıda hafif sınıfta", () => {
  it("seri kategorisi, ürün görme çağrısı ve seri görme okuyucusu priority: light verir", async () => {
    const seen: (string | undefined)[] = [];
    const deps = {
      settings: loadAgentSettings({}),
      health: () => ({ state: "ok", message: "ok", checkedAt: "2026-11-26T00:00:00.000Z" }),
      logger: silentLogger,
      gate: {
        call: async (_o: unknown, hooks?: { priority?: string }) => {
          seen.push(hooks?.priority);
          return { output: {}, model: "haiku" };
        },
      },
    } as never;
    const signal = new AbortController().signal;
    const category = seriesCategoryModel(deps, "job_1");
    await category?.({ label: "c", system: "s", content: [], schema: {}, signal } as never);
    const vision = productVisionCaller(deps, "job_1", "describe");
    await vision?.({ label: "v", system: "s", content: [], schema: {}, signal } as never);
    const png = new Uint8Array(
      await sharp({ create: { width: 64, height: 80, channels: 3, background: "#ffffff" } })
        .png()
        .toBuffer(),
    );
    await seriesVisionReader(deps, "job_1", signal)?.(png);
    expect(seen).toEqual(["light", "light", "light"]);
  });
});

describe("U-08 / U-09 / U-11", () => {
  it("U-08: HTML tur sayısı da en çok 3", () => {
    expect(designPasses(0)).toBe(1);
    expect(designPasses(1)).toBe(2);
    expect(designPasses(2)).toBe(3);
    expect(designPasses(3)).toBe(3);
  });

  it("U-09: ürün gerçekleri sahibin talimatından ayrı tutulur", () => {
    const bare: { instructions?: string } = {};
    addProductFacts(bare, "Ürün: Boro");
    expect(bare.instructions).toBe("Ürün: Boro");
    expect(ownInstruction(bare)).toBe("");
    const asked = { instructions: " Başlığı küçült " };
    addProductFacts(asked, "Ürün: Boro");
    expect(asked.instructions).toContain("Ürün: Boro");
    expect(ownInstruction(asked)).toBe("Başlığı küçült");
    expect(ownInstruction({ instructions: " x " })).toBe("x");
  });

  it("U-11: yalnızca font-load hatası yeni düzeltme turu açmaz", () => {
    const report = (rules: string[]) =>
      ({
        issues: rules.map((rule) => ({ rule, severity: "error", layer: null, message: "" })),
        summary: { errors: rules.length, warnings: 0, info: 0 },
      }) as never;
    const onlyFont = {
      errors: 2,
      slides: [
        { report: report(["font-load"]), failure: null },
        { report: report(["font-load"]), failure: null },
      ],
    };
    expect(fixableErrors(onlyFont)).toBe(0);
    expect(
      needsPass(
        2,
        { stats: { hardFailures: 0, errors: fixableErrors(onlyFont) }, judgement: null },
        false,
      ).run,
    ).toBe(false);
    const mixed = {
      errors: 2,
      slides: [{ report: report(["font-load", "text-overlap"]), failure: null }],
    };
    expect(fixableErrors(mixed)).toBe(1);
    expect(fixableErrors({ errors: 1, slides: [{ report: null, failure: "render" }] })).toBe(1);
  });
});

describe("U-05 Wecra'da açıklama tonu", () => {
  const bad = {
    caption: "Yeni akor kitaplığını dene 🎸🎶 Hemen indir!",
    hashtags: ["#a", "#b", "#c"],
  };

  it("finish_design: ton sapması bir kez geri çevirir, sonra engellemez", () => {
    const brand = sizVoice();
    const first = captionVoiceFeedback(brand, bad, false);
    expect(first.sendsBack).toBe(true);
    expect(first.lines.join("\n")).toMatch(/caption: caption tone/);
    const again = captionVoiceFeedback(brand, bad, true);
    expect(again.sendsBack).toBe(false);
    expect(again.lines.length).toBeGreaterThan(0);
    expect(captionVoiceFeedback({ captionVoice: undefined }, bad, false)).toEqual({
      lines: [],
      sendsBack: false,
    });
  });

  it("tek atış: eleştiri istemi açıklamayı ve sapmaları taşır, yeni açıklama okunur", () => {
    const base = {
      brief: { title: "t", brief: "b" } as never,
      outline: [],
      pass: 1,
      passes: 2,
      problems: [],
    };
    const prompt = wecraCritiquePrompt({
      ...base,
      caption: { text: bad.caption, issues: ["caption tone: use siz"] },
    });
    expect(prompt).toContain("breaks the brand's caption voice");
    expect(prompt).toContain("caption tone: use siz");
    expect(wecraCritiquePrompt(base)).not.toContain("caption voice");
    const read = readCritique({
      verdict: "ok",
      issues: [],
      operations: [],
      caption: "Yeni akor kitaplığını keşfedin.",
      hashtags: [],
    });
    expect(read.caption).toEqual({ caption: "Yeni akor kitaplığını keşfedin.", hashtags: [] });
    expect(readCritique({ verdict: "ok", issues: [], operations: [] }).caption).toBeUndefined();
  });
});
