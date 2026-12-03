// Brief eksikleri: before a post / Reel / plan items are generated, the chat tools read the brief
// with deterministic rules and ask what the design would invent (subject, product, price, date,
// contact) on ONE card — never what the brand profile, the catalogue or the conversation says —
// and write the answers into the brief. One card per turn; plans get one card for all items.
import type { BrandProduct, Message, Plan, QuestionPart } from "@studio/contract";
import { describe, expect, it } from "vitest";
import {
  analyzeBriefs,
  answerLines,
  type BriefContext,
  type BriefItem,
  briefHistory,
  briefQuestionId,
  briefQuestions,
  parseBriefQuestionId,
  priorAnswerFor,
  priorBriefAnswers,
  resolvedKinds,
  subjectWords,
  withLines,
} from "../src/chat/brief-gaps.ts";
import { StudioToolExecutor } from "../src/chat/tools.ts";
import { TurnWriter } from "../src/chat/writer.ts";
import { createFakeApi, type FakeApiState, fakeBrand, NOW } from "./fake-api.ts";

function product(overrides: Partial<BrandProduct> = {}): BrandProduct {
  return {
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
    ...overrides,
  };
}

const CATALOG = [
  product(),
  product({ id: "prod_venta", name: "Venta Zinc", slug: "venta-zinc", tags: ["çinko"] }),
  product({ id: "prod_kalsi", name: "Kalsimax", slug: "kalsimax", tags: ["kalsiyum"] }),
];

const item = (overrides: Partial<BriefItem> = {}): BriefItem => ({
  key: "post",
  title: "Post",
  brief: "",
  productIds: [],
  contentType: "post",
  ...overrides,
});

const ctx = (overrides: Partial<BriefContext> = {}): BriefContext => ({
  catalog: CATALOG,
  brandText: "",
  history: "",
  brandName: "Venta",
  ...overrides,
});

const kinds = (items: BriefItem[], c: BriefContext = ctx()) =>
  analyzeBriefs(items, c).gaps.map((g) => g.kind);

// --- the rules ---------------------------------------------------------------------------------------

describe("what the brief gate reads as missing", () => {
  it("asks for a subject only when the brief says nothing but generic words", () => {
    expect(kinds([item({ title: "Yeni post", brief: "Bir post hazırla" })])).toEqual(["topic"]);
    expect(kinds([item({ title: "Bor", brief: "Bor" })])).toEqual([]);
    expect(subjectWords("Venta için yeni bir Instagram postu hazırla", "Venta")).toEqual([]);
    // The owner said it in the chat: written into the brief, not asked.
    const said = analyzeBriefs([item({ title: "Yeni post", brief: "Post hazırla" })], {
      ...ctx(),
      history: "Toprakta bor eksikliğinin belirtilerini anlatan bir post istiyorum",
    });
    expect(said.gaps).toEqual([]);
    expect(said.found[0]?.line).toMatch(/^\[Sohbetten · Konu\] Toprakta bor eksikliğinin/);
  });

  it("asks which product only for a one-product post the catalogue cannot settle", () => {
    expect(kinds([item({ title: "Ürün tanıtımı", brief: "Ürünümüzü tanıt" })])).toEqual([
      "product",
    ]);
    expect(kinds([item({ title: "Tanıtım", brief: "Ürün", pillar: "ürün tanıtımı" })])).toEqual([
      "product",
    ]);
    // Named, attached, the only product, plural, no catalogue: not asked.
    expect(kinds([item({ brief: "Boro ürününü tanıt" })])).toEqual([]);
    expect(kinds([item({ brief: "Ürünümüzü tanıt", productIds: ["prod_boro"] })])).toEqual([]);
    expect(kinds([item({ brief: "Ürünümüzü tanıt" })], ctx({ catalog: [product()] }))).toEqual([]);
    expect(kinds([item({ brief: "Ürünlerimiz doğal" })])).toEqual([]);
    expect(kinds([item({ brief: "Ürünümüzü tanıt" })], ctx({ catalog: null }))).toEqual([]);
  });

  it("asks a price and a campaign date only when no number or date is given anywhere", () => {
    expect(kinds([item({ brief: "Sezon sonu indirimi başladı" })])).toEqual(["price", "date"]);
    expect(kinds([item({ brief: "Kasım indirimi" })])).toEqual(["price"]);
    expect(kinds([item({ brief: "%20 indirim, 15.12 tarihine kadar" })])).toEqual([]);
    expect(kinds([item({ brief: "Ücretsiz kargo kampanyası, bu hafta sonu" })])).toEqual([]);
    // "No campaign language" is not a campaign.
    expect(kinds([item({ brief: "Saygılı ve sade; kampanya dili yok, fiyat yazma" })])).toEqual([]);
    // A number the owner said in the chat goes into the brief.
    const chat = analyzeBriefs([item({ brief: "İndirim postu, son gün yarın" })], {
      ...ctx(),
      history: "Bu ay bütün gübrelerde %15 indirim yapıyoruz",
    });
    expect(chat.gaps).toEqual([]);
    expect(chat.found[0]?.line).toBe(
      "[Sohbetten · Fiyat] Bu ay bütün gübrelerde %15 indirim yapıyoruz",
    );
    // An event needs its date.
    expect(kinds([item({ brief: "Webinar duyurusu" })])).toEqual(["date"]);
    expect(kinds([item({ brief: "12 Aralık'ta webinar" })])).toEqual([]);
  });

  it("asks contact details unless the brand's information has them", () => {
    const gaps = analyzeBriefs(
      [item({ brief: "Telefon numaramızı ve web sitemizi ekle" })],
      ctx(),
    ).gaps;
    expect(gaps).toEqual([
      { kind: "contact", itemKey: "post", details: ["telefon", "web adresi"] },
    ]);
    const known = analyzeBriefs([item({ brief: "Telefon numaramızı ekle" })], {
      ...ctx(),
      brandText: '{"contact":"Telefon: 0212 555 44 33"}',
    });
    expect(known.gaps).toEqual([]);
    expect(known.found[0]?.line).toContain("[Marka bilgisi · İletişim]");
    expect(known.found[0]?.line).toContain("0212 555 44 33");
    // "Link bio'da" is a call to action, not an address to print.
    expect(kinds([item({ brief: "Detaylar için linke tıklayın, link bio'da" })])).toEqual([]);
    expect(kinds([item({ brief: "KASIM20 kupon kodu ile indirim %10" })])).toEqual([]);
    expect(kinds([item({ brief: "Kupon kodunu kullanın, %10 indirim, bu hafta" })])).toEqual([
      "contact",
    ]);
  });

  it("never asks again what the brief already resolved", () => {
    const brief = withLines("İndirim postu", [
      "[Sahibin cevabı · Fiyat] Verilmedi: postta fiyat, indirim oranı ya da başka bir rakam yazma.",
      "[Varsayım · Tarih] Verilmedi: postta tarih, süre ya da kampanya koşulu yazma.",
    ]);
    expect(resolvedKinds(brief)).toEqual(new Set(["price", "date"]));
    expect(kinds([item({ brief })])).toEqual([]);
    // The same line twice is written once.
    expect(
      withLines(brief, [
        "[Varsayım · Tarih] Verilmedi: postta tarih, süre ya da kampanya koşulu yazma.",
      ]),
    ).toBe(brief);
  });
});

// --- questions and answers ---------------------------------------------------------------------------

describe("the card's questions and the answers", () => {
  const items = [
    item({ key: "a", position: 1, title: "Ürün haftası", brief: "Ürünümüzü tanıt" }),
    item({ key: "b", position: 2, title: "Sezon indirimi", brief: "Sezon sonu indirimi" }),
    item({ key: "c", position: 3, title: "Bayi günü", brief: "Bayi indirimi, telefonla sipariş" }),
  ];

  it("asks a product per item, one campaign question for all items, at most four", () => {
    const { gaps } = analyzeBriefs(items, ctx());
    const { questions, overflow } = briefQuestions(gaps, items, CATALOG);
    expect(questions.map((q) => [q.header, q.kinds, q.itemKeys])).toEqual([
      ["Ürün", ["product"], ["a"]],
      ["Kampanya", ["price", "date"], ["b", "c"]],
      ["İletişim", ["contact"], ["c"]],
    ]);
    expect(overflow).toEqual([]);
    expect(questions[1]?.prompt).toContain("Şu postlarda “Sezon indirimi”, “Bayi günü”");
    // Product options: the catalogue (best fit first) and "no product".
    expect(questions[0]?.options.map((o) => o.label)).toEqual([
      "Boro",
      "Venta Zinc",
      "Kalsimax",
      "Belirli bir ürün yok",
    ]);
    const many = Array.from({ length: 5 }, (_, i) =>
      item({ key: `p${i}`, position: i + 1, title: `Ürün ${i}`, brief: "Ürünümüzü tanıt" }),
    );
    const capped = briefQuestions(analyzeBriefs(many, ctx()).gaps, many, CATALOG);
    expect(capped.questions).toHaveLength(4);
    expect(capped.overflow.map((g) => g.itemKey)).toEqual(["p4"]);
  });

  it("writes answers, skips and products into the items' briefs", () => {
    const { gaps } = analyzeBriefs(items, ctx());
    const { questions } = briefQuestions(gaps, items, CATALOG);
    const [productQ, campaignQ, contactQ] = questions;
    if (!productQ || !campaignQ || !contactQ) throw new Error("questions");
    const picked = answerLines(
      productQ,
      { optionIds: ["urun-2"], labels: ["Venta Zinc"], text: null },
      CATALOG,
    );
    expect(picked.productIds.get("a")).toBe("prod_venta");
    expect(picked.lines[0]?.line).toBe("[Sahibin cevabı · Ürün] Venta Zinc");
    const typed = answerLines(
      campaignQ,
      { optionIds: [], labels: [], text: "%20, 31 Aralık'a kadar" },
      CATALOG,
    );
    expect(typed.lines.map((l) => [l.itemKey, l.line])).toEqual([
      ["b", "[Sahibin cevabı · Fiyat] %20, 31 Aralık'a kadar"],
      ["c", "[Sahibin cevabı · Fiyat] %20, 31 Aralık'a kadar"],
      ["b", "[Sahibin cevabı · Tarih] %20, 31 Aralık'a kadar"],
      ["c", "[Sahibin cevabı · Tarih] %20, 31 Aralık'a kadar"],
    ]);
    const skipped = answerLines(
      contactQ,
      { optionIds: [], labels: [], text: null, skipped: true },
      CATALOG,
    );
    expect(skipped.lines[0]?.line).toBe("[Sahibin cevabı · İletişim] Verilmedi: telefon yazma.");
  });

  it("finds an answer given later (after the turn ended) by its question id", () => {
    const { gaps } = analyzeBriefs(items, ctx());
    const { questions } = briefQuestions(gaps, items, CATALOG);
    const ids = questions.map((q, i) => briefQuestionId(q, "run12345", i + 1));
    expect(ids[0]).toBe("brief-product-k1-run12345-1");
    expect(parseBriefQuestionId(ids[1] ?? "")).toEqual({
      kinds: ["price", "date"],
      position: null,
    });
    const message: Message = {
      id: "msg_1",
      conversationId: "conv_1",
      role: "assistant",
      parts: questions.map((q, i) => ({
        type: "question",
        questionId: ids[i] ?? "",
        prompt: q.prompt,
        mode: q.options.length ? "single" : "text",
        options: q.options.map((o) => ({ id: o.id, label: o.label, description: null })),
        allowText: q.options.length > 0,
        answer:
          i === 0
            ? { optionIds: ["urun-3"], text: null, answeredAt: NOW }
            : { optionIds: [], text: "%30", answeredAt: NOW },
      })),
      createdAt: NOW,
      updatedAt: NOW,
    } as unknown as Message;
    const prior = priorBriefAnswers([message]);
    const productGap = gaps.find((g) => g.kind === "product");
    const hit = productGap ? priorAnswerFor(productGap, items[0], prior, CATALOG) : null;
    expect(hit && answerLines(hit.question, hit.answer, CATALOG).productIds.get("a")).toBe(
      "prod_kalsi",
    );
    expect(briefHistory([message])).toContain("→ Cevap: %30");
  });
});

// --- the chat tools ---------------------------------------------------------------------------------

type Answer = { optionIds: string[]; text: string | null; skipped?: boolean };

function chat(
  options: {
    messages?: Message[];
    facts?: unknown;
    plan?: Plan;
    answer?: ((q: QuestionPart) => Answer | null) | null;
    askTimeoutMs?: number;
  } = {},
) {
  const { api, state } = createFakeApi({
    brands: [fakeBrand({ id: "brand_1", name: "Venta" })],
    products: CATALOG,
  });
  if (options.plan) state.storedPlans.set(options.plan.id, options.plan);
  const signal = new AbortController().signal;
  const writer = new TurnWriter({
    api,
    runId: "run_brief1",
    attempt: 1,
    signal,
    flushIntervalMs: 5,
  });
  const ex = new StudioToolExecutor({
    api,
    writer,
    runId: "run_brief1",
    conversationId: "conv_1",
    initialBrandId: "brand_1",
    initialOpenPlan: options.plan ?? null,
    aliases: [],
    signal,
    consentPollIntervalMs: 5,
    askTimeoutMs: options.askTimeoutMs ?? 5_000,
    briefContext: {
      messages: options.messages ?? [],
      facts: options.facts ?? null,
      brandName: "Venta",
    },
  });
  const timer = setInterval(() => {
    for (const p of state.parts) {
      if (p.type === "consent" && p.state === "pending") state.decideConsent(p.consentId, true);
      if (p.type === "question" && !p.answer && options.answer) {
        const a = options.answer(p);
        if (a) p.answer = { ...a, answeredAt: NOW };
      }
    }
  }, 5);
  timer.unref?.();
  return { api, state, ex, writer, stop: () => clearInterval(timer) };
}

const questions = (state: FakeApiState) =>
  state.parts.filter((p): p is QuestionPart => p.type === "question");
const payloads = (state: FakeApiState) =>
  state.jobs.map((j) => j.payload as { brief: string; productIds?: string[]; imageSlot?: string });

describe("generate_post with the brief gate", () => {
  it("asks the product and the campaign on ONE card, then generates with the answers", async () => {
    const c = chat({
      answer: (q) =>
        q.header === "Ürün"
          ? { optionIds: ["urun-1"], text: null }
          : { optionIds: [], text: "%20, 31 Aralık'a kadar" },
    });
    try {
      const res = await c.ex.execute("generate_post", {
        title: "Sezon sonu",
        brief: "Sezon sonu indirimi başladı, ürünümüzü tanıt",
        engine: "html",
      });
      expect(res.isError, JSON.stringify(res.data)).toBe(false);
      const qs = questions(c.state);
      expect(qs.map((q) => q.header)).toEqual(["Ürün", "Kampanya"]);
      expect(qs.every((q) => q.questionId.startsWith("brief-"))).toBe(true);
      const [payload] = payloads(c.state);
      expect(payload?.brief).toContain("[Sahibin cevabı · Fiyat] %20, 31 Aralık'a kadar");
      expect(payload?.brief).toContain("[Sahibin cevabı · Ürün] Boro");
      // The product the owner chose makes it a product post (its paid AI scene, consented).
      expect(payload?.productIds).toEqual(["prod_boro"]);
      expect(payload?.imageSlot).toBe("ai_generate");
      expect(res.data).toMatchObject({ ok: true, brief: { asked: true } });
    } finally {
      c.stop();
    }
  });

  it("asks nothing when the conversation and the brand's facts already say it", async () => {
    const owner = {
      id: "msg_0",
      conversationId: "conv_1",
      role: "user",
      authorKind: "owner",
      parts: [{ type: "text", text: "Bu ay bütün gübrelerde %15 indirim var, 20 Aralık'a kadar." }],
      createdAt: NOW,
      updatedAt: NOW,
    } as unknown as Message;
    const c = chat({ messages: [owner], facts: { contact: "Telefon: 0212 555 44 33" } });
    try {
      const res = await c.ex.execute("generate_post", {
        title: "İndirim",
        brief: "İndirim kampanyası; telefon numaramızı da yaz",
        engine: "html",
      });
      expect(res.isError, JSON.stringify(res.data)).toBe(false);
      expect(questions(c.state)).toEqual([]);
      const [payload] = payloads(c.state);
      expect(payload?.brief).toContain("[Sohbetten · Fiyat]");
      expect(payload?.brief).toContain("%15 indirim");
      expect(payload?.brief).toContain("[Marka bilgisi · İletişim]");
    } finally {
      c.stop();
    }
  });

  it("shows no second card in a turn: assumes a safe price, holds back a missing product", async () => {
    const c = chat({ answer: () => ({ optionIds: ["html"], text: null }) });
    try {
      await c.ex.execute("ask_user", {
        questions: [
          {
            question: "Hangi motor?",
            options: [
              { label: "HTML", id: "html" },
              { label: "Wecra", id: "wecra" },
            ],
          },
        ],
      });
      const priced = await c.ex.execute("generate_post", {
        title: "Kış indirimi",
        brief: "Kış indirimi başladı, son gün yarın",
        engine: "html",
      });
      expect(priced.data).toMatchObject({ ok: true, brief: { asked: false } });
      expect(payloads(c.state)[0]?.brief).toContain(
        "[Varsayım · Fiyat] Verilmedi: postta fiyat, indirim oranı ya da başka bir rakam yazma.",
      );
      const product = await c.ex.execute("generate_post", {
        title: "Ürün haftası",
        brief: "Ürünümüzü tanıt",
        engine: "html",
      });
      expect(product.data).toMatchObject({ ok: false, reason: "brief_incomplete" });
      expect(c.state.jobs).toHaveLength(1);
      // Only the agent's own card: no brief card.
      expect(questions(c.state).map((q) => q.prompt)).toEqual(["Hangi motor?"]);
    } finally {
      c.stop();
    }
  });

  it("makes nothing while the card is unanswered; the next turn uses the late answer", async () => {
    const first = chat({ answer: null, askTimeoutMs: 60 });
    let card: QuestionPart[] = [];
    try {
      const res = await first.ex.execute("generate_post", {
        title: "Webinar",
        brief: "Webinar duyurusu",
        engine: "html",
      });
      expect(res.data).toMatchObject({ ok: false, reason: "brief_waiting", answered: false });
      expect(first.state.jobs).toEqual([]);
      expect(first.state.contents.size).toBe(0);
      card = questions(first.state);
      expect(card.map((q) => q.header)).toEqual(["Tarih"]);
    } finally {
      first.stop();
    }
    // The owner answers after the turn ended; a new turn starts with that message.
    const answered = {
      id: "msg_a",
      conversationId: "conv_1",
      role: "assistant",
      parts: card.map((q) => ({
        ...q,
        answer: { optionIds: [], text: "18 Aralık 14:00", answeredAt: NOW },
      })),
      createdAt: NOW,
      updatedAt: NOW,
    } as unknown as Message;
    const next = chat({ messages: [answered], answer: null });
    try {
      const res = await next.ex.execute("generate_post", {
        title: "Webinar",
        brief: "Webinar duyurusu",
        engine: "html",
      });
      expect(res.isError, JSON.stringify(res.data)).toBe(false);
      expect(questions(next.state)).toEqual([]);
      expect(payloads(next.state)[0]?.brief).toContain("[Sahibin cevabı · Tarih] 18 Aralık 14:00");
    } finally {
      next.stop();
    }
  });

  it("asks a Reel's missing date too", async () => {
    const c = chat({ answer: () => ({ optionIds: [], text: "Cumartesi 10:00" }) });
    try {
      const res = await c.ex.execute("generate_reel", {
        title: "Fuar",
        brief: "Fuar standımıza davet",
        recipe: "motion_graphics",
      });
      expect(res.isError, JSON.stringify(res.data)).toBe(false);
      expect(questions(c.state).map((q) => q.header)).toEqual(["Tarih"]);
      expect(payloads(c.state)[0]?.brief).toContain("[Sahibin cevabı · Tarih] Cumartesi 10:00");
    } finally {
      c.stop();
    }
  });
});

// --- plans: one card for all items ----------------------------------------------------------------

function plan(status: "proposed" | "accepted" = "proposed"): Plan {
  const planItem = (n: number, extra: Partial<Plan["items"][number]>): Plan["items"][number] => ({
    id: `item_${n}`,
    planId: "plan_b",
    position: n - 1,
    date: null,
    platforms: ["instagram"],
    contentType: "post",
    title: `Post ${n}`,
    brief: "Toprak sağlığı ipuçları",
    pillar: null,
    hook: null,
    imageSlot: "none",
    imageBrief: null,
    templateId: null,
    productIds: [],
    imageView: null,
    status: status === "accepted" ? "accepted" : "planned",
    similar: [],
    contentId: status === "accepted" ? `content_plan_${n}` : null,
    generation: null,
    createdAt: NOW,
    updatedAt: NOW,
    ...extra,
  });
  return {
    id: "plan_b",
    brandId: "brand_1",
    conversationId: "conv_1",
    runId: "run_0",
    title: "Aralık",
    periodStart: "2026-12-01",
    periodEnd: "2026-12-31",
    status,
    summary: "",
    revision: 1,
    decidedAt: null,
    rejectionReason: null,
    items: [
      planItem(1, { title: "Sezon indirimi", brief: "Sezon sonu indirimi" }),
      planItem(2, { title: "Bayi indirimi", brief: "Bayilere özel indirim" }),
      planItem(3, { title: "Ürün haftası", brief: "Tanıtım", pillar: "ürün tanıtımı" }),
      planItem(4, {}),
    ],
    createdAt: NOW,
    updatedAt: NOW,
  };
}

describe("accept_and_generate_plan with the brief gate", () => {
  it("asks every item's gaps on ONE card and writes the answers into the items", async () => {
    const c = chat({
      plan: plan(),
      answer: (q) =>
        q.header === "Ürün"
          ? { optionIds: ["urun-3"], text: null }
          : { optionIds: [], text: null, skipped: true },
    });
    try {
      const res = await c.ex.execute("accept_and_generate_plan", {});
      expect(res.isError, JSON.stringify(res.data)).toBe(false);
      const qs = questions(c.state);
      expect(qs.map((q) => q.header)).toEqual(["Ürün", "Kampanya"]);
      expect(qs[1]?.prompt).toContain("“Sezon indirimi”, “Bayi indirimi”");
      const patched = new Map(c.state.planItemPatches.map((p) => [p.itemId, p.input]));
      expect(patched.get("item_1")?.brief).toContain(
        "[Sahibin cevabı · Fiyat] Verilmedi: postta fiyat, indirim oranı ya da başka bir rakam yazma.",
      );
      expect(patched.get("item_3")).toMatchObject({
        productIds: ["prod_kalsi"],
        imageSlot: "ai_generate",
      });
      expect(patched.has("item_4")).toBe(false);
      expect(c.state.planAccepts).toHaveLength(1);
      expect(c.state.planGenerates).toHaveLength(1);
      expect(res.data).toMatchObject({ ok: true, brief: { asked: true } });
    } finally {
      c.stop();
    }
  });

  it("with a card already shown, an item missing its product waits; the rest is made", async () => {
    const c = chat({
      plan: plan("accepted"),
      answer: (q) =>
        q.questionId.startsWith("brief-") ? null : { optionIds: ["evet"], text: null },
    });
    try {
      await c.ex.execute("ask_user", {
        questions: [
          {
            question: "Başlayayım mı?",
            options: [
              { label: "Evet", id: "evet" },
              { label: "Hayır", id: "hayir" },
            ],
          },
        ],
      });
      const res = await c.ex.execute("accept_and_generate_plan", {});
      expect(res.isError, JSON.stringify(res.data)).toBe(false);
      expect(questions(c.state)).toHaveLength(1);
      expect(res.data).toMatchObject({
        ok: true,
        waiting: [{ key: "item_3", title: "Ürün haftası", missing: ["Ürün"] }],
      });
      expect(c.state.planGenerates[0]?.input.itemIds).toEqual(["item_1", "item_2", "item_4"]);
      const patched = new Map(c.state.planItemPatches.map((p) => [p.itemId, p.input]));
      expect(patched.get("item_2")?.brief).toContain("[Varsayım · Fiyat]");
    } finally {
      c.stop();
    }
  });
});

// --- templates: the same gate when the AI writes the fields ----------------------------------------

/** `generate_from_template` against a template with nothing left empty (no picture card). */
function withTemplates(c: ReturnType<typeof chat>) {
  const uses: { id: string; input: Record<string, unknown> }[] = [];
  const client = c.api.client as unknown as Record<string, unknown>;
  client.templates = {
    get: async (id: string) => ({
      id,
      brandId: "brand_1",
      contentType: "post",
      kind: "html",
      fields: [],
      slides: [],
    }),
    use: async (id: string, input: Record<string, unknown>) => {
      uses.push({ id, input });
      const contentId = `cnt_tpl_${uses.length}`;
      return {
        content: { id: contentId, title: String(input.title ?? "Şablondan post") },
        job: { id: `job_${contentId}` },
      };
    },
  };
  return uses;
}

describe("generate_from_template with the brief gate", () => {
  it("asks the product and the campaign on ONE card for an AI fill, then fills with the answers", async () => {
    const c = chat({
      answer: (q) =>
        q.header === "Ürün"
          ? { optionIds: ["urun-1"], text: null }
          : { optionIds: [], text: "%20, 31 Aralık'a kadar" },
    });
    const uses = withTemplates(c);
    try {
      const res = await c.ex.execute("generate_from_template", {
        templateId: "tpl_1",
        title: "Sezon sonu",
        brief: "Sezon sonu indirimi başladı, ürünümüzü tanıt",
      });
      expect(res.isError, JSON.stringify(res.data)).toBe(false);
      expect(questions(c.state).map((q) => q.header)).toEqual(["Ürün", "Kampanya"]);
      expect(uses).toHaveLength(1);
      const brief = String(uses[0]?.input.brief);
      expect(brief).toContain("Sezon sonu indirimi başladı");
      expect(brief).toContain("[Sahibin cevabı · Fiyat] %20, 31 Aralık'a kadar");
      expect(brief).toContain("[Sahibin cevabı · Ürün] Boro");
      expect(res.data).toMatchObject({ ok: true, contentId: "cnt_tpl_1", brief: { asked: true } });
    } finally {
      c.stop();
    }
  });

  it("asks nothing for given texts (manual fill) nor what the conversation already says", async () => {
    const owner = {
      id: "msg_0",
      conversationId: "conv_1",
      role: "user",
      authorKind: "owner",
      parts: [{ type: "text", text: "Bu ay bütün gübrelerde %15 indirim var, 20 Aralık'a kadar." }],
      createdAt: NOW,
      updatedAt: NOW,
    } as unknown as Message;
    const c = chat({ messages: [owner] });
    const uses = withTemplates(c);
    try {
      const manual = await c.ex.execute("generate_from_template", {
        templateId: "tpl_1",
        title: "Kampanya",
        values: [{ key: "headline", text: "Kampanya başladı, son gün yarın" }],
      });
      expect(manual.isError, JSON.stringify(manual.data)).toBe(false);
      expect(uses[0]?.input).not.toHaveProperty("brief");
      const ai = await c.ex.execute("generate_from_template", {
        templateId: "tpl_1",
        title: "İndirim",
        brief: "İndirim kampanyası",
      });
      expect(ai.isError, JSON.stringify(ai.data)).toBe(false);
      expect(questions(c.state)).toEqual([]);
      expect(String(uses[1]?.input.brief)).toContain("[Sohbetten · Fiyat]");
    } finally {
      c.stop();
    }
  });

  it("shows no second card in a turn: assumes a safe price, holds back a missing product", async () => {
    const c = chat({ answer: () => ({ optionIds: ["kis"], text: null }) });
    const uses = withTemplates(c);
    try {
      await c.ex.execute("ask_user", {
        questions: [
          {
            question: "Hangi şablon?",
            options: [
              { label: "Kış", id: "kis" },
              { label: "Yaz", id: "yaz" },
            ],
          },
        ],
      });
      const priced = await c.ex.execute("generate_from_template", {
        templateId: "tpl_1",
        title: "Kış indirimi",
        brief: "Kış indirimi başladı, son gün yarın",
      });
      expect(priced.data).toMatchObject({ ok: true, brief: { asked: false } });
      expect(String(uses[0]?.input.brief)).toContain("[Varsayım · Fiyat]");
      const product = await c.ex.execute("generate_from_template", {
        templateId: "tpl_1",
        title: "Ürün haftası",
        brief: "Ürünümüzü tanıt",
      });
      expect(product.data).toMatchObject({ ok: false, reason: "brief_incomplete" });
      expect(uses).toHaveLength(1);
      expect(questions(c.state).map((q) => q.prompt)).toEqual(["Hangi şablon?"]);
    } finally {
      c.stop();
    }
  });

  it("makes nothing while the card is unanswered and does not count the call as made", async () => {
    const c = chat({ answer: null, askTimeoutMs: 60 });
    const uses = withTemplates(c);
    try {
      const args = { templateId: "tpl_1", title: "Webinar", brief: "Webinar duyurusu" };
      const res = await c.ex.execute("generate_from_template", args);
      expect(res.data).toMatchObject({ ok: false, reason: "brief_waiting", answered: false });
      expect(uses).toEqual([]);
      expect(questions(c.state).map((q) => q.header)).toEqual(["Tarih"]);
      // The same call again (no second card this turn): made with a safe assumption, not a duplicate.
      const again = await c.ex.execute("generate_from_template", args);
      expect(again.data).toMatchObject({ ok: true });
      expect(again.data.duplicate).toBeUndefined();
      expect(String(uses[0]?.input.brief)).toContain("[Varsayım · Tarih]");
      expect(questions(c.state)).toHaveLength(1);
    } finally {
      c.stop();
    }
  });
});
