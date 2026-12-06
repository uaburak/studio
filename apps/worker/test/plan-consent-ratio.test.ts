// The paid picture's consent card names the ratio of the line the post really goes to: a Wecra
// product post is built from the post template (3:4), every other post keeps the card's default.
// The chat (`generate_post`), a plan item (`generate_post` with `planItemId`) and an accepted
// plan (`accept_and_generate_plan`) decide it with the same helper (`goesToPostTemplate`).
import type { BrandProduct, ConsentPart, GenerationEngine, Plan } from "@studio/contract";
import { describe, expect, it } from "vitest";
import {
  DEFAULT_SLOT_IMAGE_ASPECT_RATIO,
  StudioToolExecutor,
  slotAspectLabel,
  slotImageConsentDetail,
} from "../src/chat/tools.ts";
import { TurnWriter } from "../src/chat/writer.ts";
import {
  goesToPostTemplate,
  POST_TEMPLATE_ASPECT_RATIO,
  slotImageAspectRatio,
  usesPostTemplate,
} from "../src/generate/wecra/post-template.ts";
import { createFakeApi, type FakeApiState, fakeBrand, NOW } from "./fake-api.ts";

const BORO: BrandProduct = {
  id: "prod_boro",
  brandId: "brand_1",
  name: "Boro",
  slug: "boro",
  description: "Sıvı bor gübresi",
  category: "Gübre",
  tags: ["bor"],
  notes: "",
  imageAssetIds: ["asset_front"],
  createdAt: NOW,
  updatedAt: NOW,
};

type Item = Plan["items"][number];

function planItem(n: number, extra: Partial<Item> = {}): Item {
  return {
    id: `item_${n}`,
    planId: "plan_r",
    position: n - 1,
    date: "2026-12-10",
    platforms: ["instagram"],
    contentType: "post",
    title: `Boro ile kışa hazırlık ${n}`,
    brief: "Boro sıvı bor gübresiyle kış öncesi toprak bakımı; fiyat yazma.",
    pillar: null,
    hook: null,
    imageSlot: "ai_generate",
    imageBrief: "Tarlada Boro şişesi",
    templateId: null,
    productIds: ["prod_boro"],
    imageView: null,
    status: "accepted",
    similar: [],
    contentId: `content_plan_${n}`,
    generation: null,
    createdAt: NOW,
    updatedAt: NOW,
    ...extra,
  };
}

function plan(items: Item[]): Plan {
  return {
    id: "plan_r",
    brandId: "brand_1",
    conversationId: "conv_1",
    runId: "run_0",
    title: "Aralık",
    periodStart: "2026-12-01",
    periodEnd: "2026-12-31",
    status: "accepted",
    summary: "",
    revision: 1,
    decidedAt: NOW,
    rejectionReason: null,
    items,
    createdAt: NOW,
    updatedAt: NOW,
  };
}

function chat(p: Plan, defaultEngine: GenerationEngine | null = null) {
  const { api, state } = createFakeApi({
    brands: [fakeBrand({ id: "brand_1", name: "Venta", defaultEngine })],
    products: [BORO],
  });
  state.storedPlans.set(p.id, p);
  const signal = new AbortController().signal;
  const writer = new TurnWriter({ api, runId: "run_r1", attempt: 1, signal, flushIntervalMs: 5 });
  const ex = new StudioToolExecutor({
    api,
    writer,
    runId: "run_r1",
    conversationId: "conv_1",
    initialBrandId: "brand_1",
    initialOpenPlan: p,
    aliases: [],
    signal,
    consentPollIntervalMs: 5,
    askTimeoutMs: 5_000,
  });
  const timer = setInterval(() => {
    for (const part of state.parts) {
      if (part.type === "consent" && part.state === "pending")
        state.decideConsent(part.consentId, true);
    }
  }, 5);
  timer.unref?.();
  return { state, ex, stop: () => clearInterval(timer) };
}

const consents = (state: FakeApiState) =>
  state.parts.filter((p): p is ConsentPart => p.type === "consent");

/** "Model: … · 2K · 3:4 · …": the ratio the card names. */
const ratioOf = (detail: string | null) => /· 2K · ([^·\n]+?) ·/.exec(detail ?? "")?.[1];

describe("the post template decision the consent card uses", () => {
  const base = {
    engine: "wecra" as const,
    imageSlot: "ai_generate",
    contentType: "post",
    productIds: ["prod_boro"],
  };

  it("is the worker's own decision (usesPostTemplate) for a new post", () => {
    for (const engine of ["wecra", "html", "svg", "code"] as const)
      for (const imageSlot of ["ai_generate", "none", "user_upload"] as const)
        for (const contentType of ["post", "carousel", "story", "reel"])
          for (const productIds of [[], ["prod_boro"]]) {
            expect(goesToPostTemplate({ engine, imageSlot, contentType, productIds })).toBe(
              usesPostTemplate(
                { engine, imageSlot, baseVersion: undefined, template: undefined },
                contentType,
                productIds,
              ),
            );
          }
  });

  it("says no for a brand template, a revision, an owner's device frame or no known engine", () => {
    expect(goesToPostTemplate(base)).toBe(true);
    expect(goesToPostTemplate({ ...base, templateId: "tpl_1" })).toBe(false);
    expect(goesToPostTemplate({ ...base, revision: true })).toBe(false);
    expect(goesToPostTemplate({ ...base, deviceFrame: { required: true } })).toBe(false);
    expect(goesToPostTemplate({ ...base, deviceFrame: { required: true, source: "owner" } })).toBe(
      false,
    );
    // The series' frame never keeps a post from the template (wecra/engine.ts).
    expect(goesToPostTemplate({ ...base, deviceFrame: { required: true, source: "series" } })).toBe(
      true,
    );
    expect(goesToPostTemplate({ ...base, deviceFrame: { required: false } })).toBe(true);
    expect(goesToPostTemplate({ ...base, engine: null })).toBe(false);
  });

  it("gives the card's ratio and its label for several posts", () => {
    expect(slotImageAspectRatio(true)).toBe("3:4");
    expect(POST_TEMPLATE_ASPECT_RATIO).toBe("3:4");
    expect(slotImageAspectRatio(false)).toBeUndefined();
    expect(slotAspectLabel(["3:4", "3:4"])).toBe("3:4");
    expect(slotAspectLabel(["4:5", "3:4", "3:4"])).toBe("3:4 ×2, 4:5 ×1");
    expect(slotAspectLabel([])).toBe(DEFAULT_SLOT_IMAGE_ASPECT_RATIO);
    const detail = slotImageConsentDetail({
      model: "gemini-nano-banana-2.1",
      posts: 3,
      products: ["Boro"],
      prompt: "Aralık",
      references: 1,
      aspectRatio: "3:4 ×2, 4:5 ×1",
    });
    expect(ratioOf(detail)).toBe("3:4 ×2, 4:5 ×1");
    // The cost line is still there (the price does not depend on the ratio).
    expect(detail).toMatch(/3 görsel · tahmini ≈ [\d,]+ \$/);
  });
});

describe("the plan paths' consent card names the ratio the picture gets", () => {
  it("an accepted plan's product post on Wecra (the default engine): 3:4", async () => {
    const c = chat(plan([planItem(1)]));
    try {
      const res = await c.ex.execute("accept_and_generate_plan", {});
      expect(res.isError, JSON.stringify(res.data)).toBe(false);
      const [card] = consents(c.state);
      expect(ratioOf(card?.detail ?? null)).toBe("3:4");
      expect(card?.detail).not.toContain("4:5");
      expect(card?.detail).toMatch(/Model: gemini-nano-banana-2\.1 · 2K · 3:4 · tahmini ≈/);
      expect(c.state.planGenerates[0]?.input.slotImage).toMatchObject({ consented: true });
    } finally {
      c.stop();
    }
  });

  it("a mixed plan names each ratio with its count; HTML keeps the default", async () => {
    const mixed = chat(
      plan([
        planItem(1),
        planItem(2),
        // No product: designed by the loop, the card's default ratio.
        planItem(3, { productIds: [], title: "Kışa hazırlık", brief: "Toprak bakımı ipuçları" }),
      ]),
    );
    try {
      const res = await mixed.ex.execute("accept_and_generate_plan", {});
      expect(res.isError, JSON.stringify(res.data)).toBe(false);
      expect(ratioOf(consents(mixed.state)[0]?.detail ?? null)).toBe("3:4 ×2, 4:5 ×1");
    } finally {
      mixed.stop();
    }
    const html = chat(plan([planItem(1)]), "html");
    try {
      const res = await html.ex.execute("accept_and_generate_plan", {});
      expect(res.isError, JSON.stringify(res.data)).toBe(false);
      expect(ratioOf(consents(html.state)[0]?.detail ?? null)).toBe("4:5");
    } finally {
      html.stop();
    }
  });

  it("a plan item made by name: 3:4 on Wecra, the default on HTML or with a brand template", async () => {
    const wecra = chat(plan([planItem(1)]));
    try {
      const res = await wecra.ex.execute("generate_post", {
        planItemId: "item_1",
        title: "Boro ile kışa hazırlık 1",
      });
      expect(res.isError, JSON.stringify(res.data)).toBe(false);
      const [card] = consents(wecra.state);
      expect(card?.title).toBe("Ürün görseli de üreteyim mi? (ücretli)");
      expect(ratioOf(card?.detail ?? null)).toBe("3:4");
    } finally {
      wecra.stop();
    }
    const asked = chat(plan([planItem(1)]));
    try {
      const res = await asked.ex.execute("generate_post", {
        planItemId: "item_1",
        title: "Boro ile kışa hazırlık 1",
        engine: "html",
      });
      expect(res.isError, JSON.stringify(res.data)).toBe(false);
      expect(ratioOf(consents(asked.state)[0]?.detail ?? null)).toBe("4:5");
    } finally {
      asked.stop();
    }
    const templated = chat(plan([planItem(1, { templateId: "tpl_1" })]));
    try {
      const res = await templated.ex.execute("generate_post", {
        planItemId: "item_1",
        title: "Boro ile kışa hazırlık 1",
      });
      expect(res.isError, JSON.stringify(res.data)).toBe(false);
      expect(ratioOf(consents(templated.state)[0]?.detail ?? null)).toBe("4:5");
    } finally {
      templated.stop();
    }
  });
});
