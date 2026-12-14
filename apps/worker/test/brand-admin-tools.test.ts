/**
 * Brand administration, plan items and schedules from the chat (brand-admin-tools.ts): every
 * tool against the fake API, the consent cards (allowed / denied), the optional `brandId` of a
 * brandless (Genel) conversation, and owner-only gating (never in a customer conversation).
 */
import type {
  BrandKit,
  BrandProduct,
  BrandProfile,
  Content,
  Plan,
  PlanItem,
  Schedule,
  SocialAccount,
} from "@studio/contract";
import { describe, expect, it } from "vitest";
import { BRAND_ADMIN_TOOLS } from "../src/chat/brand-admin-tools.ts";
import { CHAT_SYSTEM_PROMPT } from "../src/chat/prompt.ts";
import { CLIENT_TOOLS, STUDIO_TOOLS, StudioToolExecutor } from "../src/chat/tools.ts";
import { TurnWriter } from "../src/chat/writer.ts";
import { createFakeApi, type FakeApiState, fakeBrand, NOW } from "./fake-api.ts";

function item(position: number): PlanItem {
  return {
    id: `item_${position}`,
    planId: "plan_1",
    position,
    date: `2026-12-${String(position + 1).padStart(2, "0")}`,
    platforms: ["instagram"],
    contentType: "post",
    title: `Post ${position + 1}`,
    brief: "Ürün tanıtımı.",
    pillar: null,
    hook: null,
    imageSlot: "none",
    imageBrief: null,
    productIds: [],
    imageView: null,
    status: "planned",
    similar: [],
    contentId: null,
    generation: null,
    createdAt: NOW,
    updatedAt: NOW,
  };
}

function plan(): Plan {
  return {
    id: "plan_1",
    brandId: "brand_1",
    conversationId: "conv_1",
    runId: "run_1",
    title: "Aralık",
    periodStart: "2026-12-01",
    periodEnd: "2026-12-31",
    status: "proposed",
    summary: "",
    revision: 1,
    decidedAt: null,
    rejectionReason: null,
    items: [item(0), item(1)],
    createdAt: NOW,
    updatedAt: NOW,
  };
}

const product = (id: string, name: string, brandId = "brand_1") =>
  ({
    id,
    brandId,
    slug: name.toLowerCase(),
    name,
    imageAssetIds: [],
    createdAt: NOW,
    updatedAt: NOW,
  }) as unknown as BrandProduct;

const profile = (
  version: number,
  status: "draft" | "approved",
  isCurrent = false,
): BrandProfile => ({
  id: `prof_${version}`,
  brandId: "brand_1",
  version,
  status,
  isCurrent,
  tokens: { colors: { primary: "#1F6E43" } },
  designRules: `Kurallar v${version}`,
  voice: `Ses v${version}`,
  createdAt: NOW,
  updatedAt: NOW,
  approvedAt: status === "approved" ? NOW : null,
});

const FUTURE = new Date(Date.now() + 3 * 24 * 3600_000).toISOString();

function schedule(id: string, status: Schedule["status"] = "pending"): Schedule {
  return {
    id,
    contentId: "cnt_1",
    brandId: "brand_1",
    platform: "instagram",
    socialAccountId: "sa_1",
    versionId: "ver_1",
    contentHash: "a".repeat(64),
    scheduledAt: FUTURE,
    status,
    cancelledAt: null,
    createdAt: NOW,
    updatedAt: NOW,
  };
}

function setup(
  options: {
    brandId?: string | null;
    allow?: boolean;
    init?: Partial<FakeApiState>;
    audience?: "owner" | "client";
  } = {},
) {
  const { api, state } = createFakeApi({
    brands: [
      fakeBrand({ id: "brand_1" }),
      fakeBrand({ id: "brand_2", name: "Gituar", slug: "gituar" }),
    ],
    storedPlans: new Map([["plan_1", plan()]]),
    products: [product("product_1", "Nitro"), product("product_2", "Boro")],
    contents: new Map([
      [
        "cnt_1",
        {
          id: "cnt_1",
          brandId: "brand_1",
          title: "Nitro postu",
          status: "approved",
        } as unknown as Content,
      ],
    ]),
    socialAccounts: [
      {
        id: "sa_1",
        brandId: "brand_1",
        platform: "instagram",
        handle: "@mtm",
        status: "connected",
      } as unknown as SocialAccount,
    ],
    schedules: [schedule("sched_1"), schedule("sched_2", "published")],
    ...options.init,
  });
  const allow = options.allow ?? true;
  const timer = setInterval(() => {
    for (const p of state.parts) {
      if (p.type === "consent" && p.state === "pending") state.decideConsent(p.consentId, allow);
    }
  }, 5);
  const signal = new AbortController().signal;
  const writer = new TurnWriter({ api, runId: "run_1", attempt: 1, signal, flushIntervalMs: 5 });
  const ex = new StudioToolExecutor({
    api,
    writer,
    runId: "run_1",
    conversationId: "conv_1",
    initialBrandId: options.brandId === undefined ? "brand_1" : options.brandId,
    initialOpenPlan: plan(),
    aliases: [],
    signal,
    consentPollIntervalMs: 5,
    consentTimeoutMs: 10_000,
    ...(options.audience ? { audience: options.audience } : {}),
  });
  const run = async (name: string, args: Record<string, unknown> = {}) => {
    try {
      return await ex.execute(name, args);
    } finally {
      await writer.flush().catch(() => undefined);
    }
  };
  return { ex, state, run, stop: () => clearInterval(timer) };
}

const consents = (state: FakeApiState) => state.parts.filter((p) => p.type === "consent");

describe("brand admin tools: registration", () => {
  it("are owner tools only, never in a customer conversation", () => {
    const owner = new Set(STUDIO_TOOLS.map((t) => t.name));
    const client = new Set(CLIENT_TOOLS.map((t) => t.name));
    for (const t of BRAND_ADMIN_TOOLS) {
      expect(owner.has(t.name)).toBe(true);
      expect(client.has(t.name)).toBe(false);
    }
    // Unique names across every owner tool.
    expect(owner.size).toBe(STUDIO_TOOLS.length);
  });

  it("are refused in a customer conversation", async () => {
    const { run, state, stop } = setup({ audience: "client" });
    try {
      const out = await run("delete_product", { product: "Nitro" });
      expect(out.isError).toBe(true);
      expect(state.products).toHaveLength(2);
    } finally {
      stop();
    }
  });

  it("are in the prompt, and brand setup writes rules as a brand skill", () => {
    for (const name of [
      "create_brand_skill",
      "cancel_schedule",
      "add_plan_item",
      "add_brand_user",
    ]) {
      expect(CHAT_SYSTEM_PROMPT).toContain(name);
    }
    expect(CHAT_SYSTEM_PROMPT).toMatch(/notlara değil `create_brand_skill/);
  });
});

describe("brand skills", () => {
  it("creates, reads, edits, switches off, lists versions and restores", async () => {
    const { run, state, stop } = setup();
    try {
      const created = await run("create_brand_skill", {
        name: "carousel-formati",
        description: "Carousel postlar",
        body: "# Carousel\n- 6 slayt",
      });
      expect(created.isError).toBe(false);
      expect(state.skills[0]).toMatchObject({
        name: "carousel-formati",
        enabled: true,
        version: 1,
      });

      const list = await run("list_brand_skills");
      expect((list.data.skills as unknown[]).length).toBe(1);
      expect(list.data.skills).toEqual([expect.not.objectContaining({ body: expect.anything() })]);

      const got = await run("get_brand_skill", { skill: "carousel-formati" });
      expect(got.data.body).toContain("6 slayt");

      const edited = await run("update_brand_skill", {
        skill: "carousel-formati",
        body: "# Carousel\n- 5 slayt",
        note: "slayt sayısı",
      });
      expect(edited.data.version).toBe(2);

      const off = await run("update_brand_skill", { skill: "skill_1", enabled: false });
      expect(off.data).toMatchObject({ enabled: false, version: 2 });

      const versions = await run("list_brand_skill_versions", { skill: "carousel-formati" });
      expect((versions.data.versions as { version: number }[]).map((v) => v.version)).toEqual([
        2, 1,
      ]);

      const old = await run("get_brand_skill", { skill: "carousel-formati", version: 1 });
      expect(old.data.body).toContain("6 slayt");

      const restored = await run("restore_brand_skill_version", {
        skill: "carousel-formati",
        version: 1,
      });
      expect(restored.data).toMatchObject({ version: 3, origin: "restore", restoredFrom: 1 });
      expect(state.skills[0]?.body).toContain("6 slayt");
      // None of these asks for consent.
      expect(consents(state)).toHaveLength(0);
    } finally {
      stop();
    }
  });

  it("works from the general conversation with brandId and names an unknown skill", async () => {
    const { run, state, stop } = setup({ brandId: null });
    try {
      const noBrand = await run("list_brand_skills");
      expect(noBrand.isError).toBe(true);
      const ok = await run("create_brand_skill", {
        brandId: "gituar",
        name: "ton",
        body: "Samimi.",
      });
      expect(ok.isError).toBe(false);
      expect(state.skills[0]?.brandId).toBe("brand_2");
      const missing = await run("get_brand_skill", { brandId: "gituar", skill: "yok" });
      expect(missing.isError).toBe(true);
      expect(String(missing.data.error)).toContain("ton");
    } finally {
      stop();
    }
  });

  it("drafts with AI only after the owner allows it", async () => {
    const denied = setup({ allow: false });
    try {
      const out = await denied.run("draft_brand_skill", { focus: "ürün postları" });
      expect(out.data).toMatchObject({ allowed: false, reason: "denied_by_owner" });
      expect(denied.state.jobs).toHaveLength(0);
    } finally {
      denied.stop();
    }
    const allowed = setup();
    try {
      const out = await allowed.run("draft_brand_skill", { focus: "ürün postları", name: "urun" });
      expect(out.isError).toBe(false);
      expect(consents(allowed.state)[0]).toMatchObject({ tool: "draft_brand_skill" });
      expect(allowed.state.jobs[0]).toMatchObject({
        type: "brand.skill_draft",
        brandId: "brand_1",
        payload: { focus: "ürün postları", name: "urun" },
      });
    } finally {
      allowed.stop();
    }
  });
});

describe("brand profile versions", () => {
  it("lists, reads, corrects a draft in place and an approved version as a new draft, approves", async () => {
    const { run, state, stop } = setup({
      init: { profileHistory: [profile(1, "approved", true), profile(2, "draft")] },
    });
    try {
      const list = await run("list_brand_profiles");
      expect((list.data.profiles as { version: number }[]).map((p) => p.version)).toEqual([2, 1]);

      const v1 = await run("get_brand_profile_version", { version: 1 });
      expect(v1.data).toMatchObject({ designRules: "Kurallar v1", status: "approved" });

      const draft = await run("update_brand_profile", { voice: "Samimi, kısa." });
      expect(draft.data).toMatchObject({ newDraft: false, version: 2 });
      expect(state.brandAdmin.profileUpdates).toEqual([
        { brandId: "brand_1", version: 2, input: { voice: "Samimi, kısa." } },
      ]);

      const fromApproved = await run("update_brand_profile", { version: 1, designRules: "Yeni" });
      expect(fromApproved.data).toMatchObject({ newDraft: true, basedOn: 1, version: 3 });
      const v3 = state.profileHistory.find((p) => p.version === 3);
      expect(v3).toMatchObject({ designRules: "Yeni", voice: "Ses v1", status: "draft" });

      const approved = await run("approve_brand_profile", { version: 3 });
      expect(approved.data).toMatchObject({ version: 3, status: "approved", isCurrent: true });
    } finally {
      stop();
    }
  });
});

describe("the brand", () => {
  it("renames, changes the language, archives with consent and brings back without", async () => {
    const { run, state, stop } = setup();
    try {
      await run("update_brand", { name: "MTM Tarım", defaultLanguage: "en" });
      expect(state.brands[0]).toMatchObject({ name: "MTM Tarım", defaultLanguage: "en" });

      const archived = await run("archive_brand", { archived: true });
      expect(archived.data).toMatchObject({ allowed: true, status: "archived" });
      expect(consents(state)).toHaveLength(1);

      const back = await run("archive_brand", { archived: false });
      expect(back.data.status).toBe("active");
      expect(consents(state)).toHaveLength(1);
    } finally {
      stop();
    }
  });

  it("does not archive when the owner says no", async () => {
    const { run, state, stop } = setup({ allow: false });
    try {
      const out = await run("archive_brand", { archived: true });
      expect(out.data.allowed).toBe(false);
      expect(state.brands[0]?.status).toBe("active");
      expect(state.brandAdmin.brandUpdates).toHaveLength(0);
    } finally {
      stop();
    }
  });
});

describe("brand settings", () => {
  it("reads every setting at once", async () => {
    const { run, stop } = setup();
    try {
      const out = await run("get_brand_admin_settings");
      expect(out.data).toMatchObject({
        ok: true,
        planning: { sectorTags: [] },
        checks: { strictness: "standard" },
        aiSpend: { monthlyCapUsd: null },
        series: { settings: { rhythm: "auto" } },
        locations: { items: [] },
      });
    } finally {
      stop();
    }
  });

  it("merges planning, check and series settings", async () => {
    const { run, state, stop } = setup();
    try {
      await run("update_planning_settings", { sectorTags: ["tarim", "gida"] });
      await run("update_planning_settings", { disabledCategories: ["ticari"] });
      expect(state.brandAdmin.planningSettings.get("brand_1")).toEqual({
        sectorTags: ["tarim", "gida"],
        disabledCategories: ["ticari"],
      });

      await run("update_check_settings", {
        addBannedWords: ["ucuz", "bedava"],
        strictness: "strict",
      });
      const checks = await run("update_check_settings", {
        removeBannedWords: ["UCUZ"],
        disabledChecks: ["text.hashtags"],
      });
      expect(checks.data).toMatchObject({
        bannedWords: ["bedava"],
        strictness: "strict",
        disabledChecks: ["text.hashtags"],
        autoFix: true,
      });

      await run("update_series_settings", { rhythm: "custom", customGrounds: ["dark", "light"] });
      expect(state.brandAdmin.seriesSettings.get("brand_1")).toEqual({
        disabledFamilies: [],
        rhythm: "custom",
        customGrounds: ["dark", "light"],
      });
      const bad = await run("update_series_settings", { rhythm: "custom", customGrounds: [] });
      expect(bad.isError).toBe(true);

      const refresh = await run("refresh_series_profile");
      expect(refresh.data.jobId).toBeTruthy();
      expect(state.jobs.at(-1)?.type).toBe("brand.series_profile");
    } finally {
      stop();
    }
  });

  it("sets and removes the AI cap, and says where to go when the API refuses", async () => {
    const { run, state, stop } = setup();
    try {
      const set = await run("set_brand_ai_cap", { monthlyUsd: 25 });
      expect(set.data.monthlyCapUsd).toBe(25);
      const removed = await run("set_brand_ai_cap", { remove: true });
      expect(removed.data.monthlyCapUsd).toBeNull();
      state.brandAdmin.usersForbidden = true;
      const refused = await run("set_brand_ai_cap", { monthlyUsd: 10 });
      expect(refused.isError).toBe(true);
      expect(String(refused.data.error)).toContain("sohbet ajanına kapalı");
    } finally {
      stop();
    }
  });

  it("adds and removes publish locations", async () => {
    const { run, state, stop } = setup();
    try {
      await run("add_publish_location", { id: "123456", name: "Konya" });
      expect(state.brandAdmin.locations.get("brand_1")).toEqual([{ id: "123456", name: "Konya" }]);
      const bad = await run("add_publish_location", { id: "konya", name: "Konya" });
      expect(bad.isError).toBe(true);
      await run("remove_publish_location", { locationId: "123456" });
      expect(state.brandAdmin.locations.get("brand_1")).toEqual([]);
    } finally {
      stop();
    }
  });
});

describe("products and users", () => {
  it("deletes a product only after consent", async () => {
    const denied = setup({ allow: false });
    try {
      await denied.run("delete_product", { product: "@nitro" });
      expect(denied.state.products).toHaveLength(2);
    } finally {
      denied.stop();
    }
    const { run, state, stop } = setup();
    try {
      const out = await run("delete_product", { product: "Nitro" });
      expect(out.data).toMatchObject({ allowed: true, deletedProductId: "product_1" });
      expect(state.brandAdmin.productDeletes).toEqual(["product_1"]);
      expect(consents(state)[0]).toMatchObject({ tool: "delete_product" });
    } finally {
      stop();
    }
  });

  it("adds a customer with an invite (never a password) and re-invites, each with consent", async () => {
    const { run, state, stop } = setup();
    try {
      const added = await run("add_brand_user", {
        name: "Ayşe",
        email: "ayse@example.com",
        role: "client",
        password: "ignored-123",
      });
      expect(added.isError).toBe(false);
      expect(state.brandAdmin.userCreates[0]?.input).toEqual({
        name: "Ayşe",
        email: "ayse@example.com",
        role: "client",
      });
      const invite = added.data.invite as { link: string };
      expect(invite.link).toMatch(/^studio:\/\/invite\?token=sui_/);

      const list = await run("list_brand_users");
      expect(list.data.users).toEqual([expect.objectContaining({ name: "Ayşe", role: "client" })]);

      const again = await run("invite_brand_user", { userId: "user_1" });
      expect(again.data.allowed).toBe(true);
      expect(state.brandAdmin.invites).toEqual([{ brandId: "brand_1", userId: "user_1" }]);
      expect(consents(state).map((c) => (c.type === "consent" ? c.tool : ""))).toEqual([
        "add_brand_user",
        "invite_brand_user",
      ]);
    } finally {
      stop();
    }
  });

  it("does not add a user when the owner says no", async () => {
    const { run, state, stop } = setup({ allow: false });
    try {
      await run("add_brand_user", { name: "Ali", email: "ali@example.com", role: "member" });
      expect(state.brandAdmin.userCreates).toHaveLength(0);
    } finally {
      stop();
    }
  });
});

describe("plans", () => {
  it("adds, edits and removes items of the open plan", async () => {
    const { run, state, stop } = setup();
    try {
      const added = await run("add_plan_item", {
        platforms: ["instagram"],
        contentType: "carousel",
        title: "Boro rehberi",
        date: "2026-12-10",
        products: ["@boro"],
      });
      expect(added.isError).toBe(false);
      expect(state.brandAdmin.planItemAdds[0]?.input).toMatchObject({
        title: "Boro rehberi",
        productIds: ["product_2"],
        date: "2026-12-10",
      });

      const edited = await run("update_plan_item", {
        itemId: "item_0",
        title: "Nitro rehberi",
        date: "",
        pillar: "ürün",
      });
      expect(edited.isError).toBe(false);
      expect(state.planItemPatches.at(-1)?.input).toEqual({
        title: "Nitro rehberi",
        date: null,
        pillar: "ürün",
      });

      const unknown = await run("update_plan_item", { itemId: "item_9", title: "x" });
      expect(unknown.isError).toBe(true);

      const removed = await run("remove_plan_item", { itemId: "item_1" });
      expect(removed.data.allowed).toBe(true);
      expect(state.brandAdmin.planItemRemoves).toEqual([{ id: "plan_1", itemId: "item_1" }]);
    } finally {
      stop();
    }
  });

  it("rejects a plan only after consent", async () => {
    const denied = setup({ allow: false });
    try {
      await denied.run("reject_plan", { reason: "Çok yoğun" });
      expect(denied.state.brandAdmin.planRejects).toHaveLength(0);
      await denied.run("remove_plan_item", { itemId: "item_1" });
      expect(denied.state.brandAdmin.planItemRemoves).toHaveLength(0);
    } finally {
      denied.stop();
    }
    const { run, state, stop } = setup();
    try {
      const out = await run("reject_plan", { reason: "Çok yoğun" });
      expect(out.data).toMatchObject({ allowed: true, status: "rejected" });
      expect(state.brandAdmin.planRejects).toEqual([{ id: "plan_1", reason: "Çok yoğun" }]);
      // A rejected plan cannot be rejected again.
      const again = await run("reject_plan", {});
      expect(again.isError).toBe(true);
    } finally {
      stop();
    }
  });
});

describe("schedules", () => {
  it("lists pending schedules of the brand, all brands from the general conversation", async () => {
    const brand = setup();
    try {
      const out = await brand.run("list_schedules");
      expect((out.data.schedules as { id: string }[]).map((s) => s.id)).toEqual(["sched_1"]);
      const all = await brand.run("list_schedules", { status: "any" });
      expect((all.data.schedules as unknown[]).length).toBe(2);
    } finally {
      brand.stop();
    }
  });

  it("cancels with consent, moves and refuses a finished one", async () => {
    const { run, state, stop } = setup();
    try {
      const moved = await run("reschedule", {
        scheduleId: "sched_1",
        scheduledAt: "2099-01-05T18:30:00+03:00",
      });
      expect(moved.data.scheduledAt).toBe("2099-01-05T15:30:00.000Z");
      expect(consents(state)).toHaveLength(0);

      const past = await run("reschedule", {
        scheduleId: "sched_1",
        scheduledAt: "2020-01-01T00:00:00Z",
      });
      expect(past.isError).toBe(true);

      const cancelled = await run("cancel_schedule", { scheduleId: "sched_1" });
      expect(cancelled.data).toMatchObject({ allowed: true, status: "cancelled" });
      expect(consents(state)[0]).toMatchObject({ tool: "cancel_schedule" });

      const done = await run("cancel_schedule", { scheduleId: "sched_2" });
      expect(done.isError).toBe(true);
    } finally {
      stop();
    }
  });

  it("does not cancel when the owner says no", async () => {
    const { run, state, stop } = setup({ allow: false });
    try {
      await run("cancel_schedule", { scheduleId: "sched_1" });
      expect(state.brandAdmin.scheduleCancels).toHaveLength(0);
      expect(state.schedules[0]?.status).toBe("pending");
    } finally {
      stop();
    }
  });

  it("runs the preflight", async () => {
    const { run, state, stop } = setup();
    try {
      const out = await run("preflight_schedule", { contentId: "cnt_1" });
      expect(out.data).toMatchObject({
        publishable: true,
        targets: [expect.objectContaining({ handle: "@mtm", ok: true })],
      });
      expect(state.brandAdmin.preflights).toEqual([{ contentId: "cnt_1" }]);
    } finally {
      stop();
    }
  });
});

describe("special-day overrides", () => {
  it("sets, merges and removes a year's bayram dates", async () => {
    const { run, state, stop } = setup({ brandId: null });
    try {
      await run("set_special_day_override", { year: 2027, ramazanBayrami: "2027-03-10" });
      await run("set_special_day_override", { year: 2027, kurbanBayrami: "2027-05-17" });
      expect(state.brandAdmin.overrides).toEqual([
        { year: 2027, ramazanBayrami: "2027-03-10", kurbanBayrami: "2027-05-17" },
      ]);
      const wrongYear = await run("set_special_day_override", {
        year: 2027,
        ramazanBayrami: "2028-03-10",
      });
      expect(wrongYear.isError).toBe(true);
      const list = await run("list_special_day_overrides");
      expect((list.data.overrides as unknown[]).length).toBe(1);
      await run("set_special_day_override", { year: 2027, remove: true });
      expect(state.brandAdmin.overrides).toEqual([]);
    } finally {
      stop();
    }
  });
});

describe("brand kit (read)", () => {
  it("reads the kit's notes and palette, also for another brand from a general chat", async () => {
    const { run, stop } = setup({
      brandId: null,
      init: {
        kits: new Map([
          [
            "brand_2",
            {
              brandId: "brand_2",
              logos: [],
              fonts: [],
              palette: [{ hex: "#0A84FF", name: "Mavi" }],
              samples: [],
              notes: "- Her postta akor diyagramı olur.",
              updatedAt: NOW,
            } as unknown as BrandKit,
          ],
        ]),
      },
    });
    try {
      const out = await run("get_brand_kit", { brandId: "gituar" });
      expect(out.isError).toBe(false);
      expect(out.data).toMatchObject({ ok: true, brandId: "brand_2" });
      expect(out.data.notes).toContain("akor diyagramı");
      expect(out.data.palette).toEqual([expect.objectContaining({ hex: "#0A84FF" })]);
    } finally {
      stop();
    }
  });
});

describe("profile grid order", () => {
  const post = (id: string, title: string, type: Content["type"] = "post") =>
    [
      id,
      {
        id,
        brandId: "brand_1",
        type,
        title,
        status: "draft",
        caption: "",
        targetPlatforms: ["instagram"],
        currentVersion: null,
        approval: null,
        createdAt: NOW,
        updatedAt: NOW,
      } as unknown as Content,
    ] as const;
  const contents = () =>
    new Map([
      post("cnt_a", "Venta Boro"),
      post("cnt_b", "Venta Hierro"),
      post("cnt_c", "Venta Zenfer"),
      post("cnt_r", "Reels", "reel"),
    ]);

  it("list_contents shows each post's place in its tab, in grid order", async () => {
    const { run, stop } = setup({ init: { contents: contents() } });
    try {
      const out = await run("list_contents", {});
      expect(out.isError).toBe(false);
      const rows = out.data.contents as { id: string; gridTab: string; gridIndex: number }[];
      expect(rows.map((r) => [r.id, r.gridTab, r.gridIndex])).toEqual([
        ["cnt_a", "gonderiler", 1],
        ["cnt_b", "gonderiler", 2],
        ["cnt_c", "gonderiler", 3],
        ["cnt_r", "reels", 1],
      ]);
    } finally {
      stop();
    }
  });

  it("reorder_posts swaps Hierro in front of Boro and list_contents follows", async () => {
    const { run, state, stop } = setup({ init: { contents: contents() } });
    try {
      const out = await run("reorder_posts", { contentIds: ["cnt_b", "cnt_a"] });
      expect(out.isError).toBe(false);
      expect(consents(state)).toHaveLength(0);
      expect(state.gridWrites).toEqual([
        { brandId: "brand_1", order: ["cnt_b", "cnt_a", "cnt_c", "cnt_r"] },
      ]);
      const grid = (out.data.grid as { gonderiler: { id: string }[] }).gonderiler;
      expect(grid.map((g) => g.id)).toEqual(["cnt_b", "cnt_a", "cnt_c"]);
      const list = await run("list_contents", {});
      expect((list.data.contents as { id: string }[]).map((c) => c.id)).toEqual([
        "cnt_b",
        "cnt_a",
        "cnt_c",
        "cnt_r",
      ]);
    } finally {
      stop();
    }
  });

  it("move_post puts one post before another, for another brand too; one target only", async () => {
    const { run, state, stop } = setup({ brandId: null, init: { contents: contents() } });
    try {
      const out = await run("move_post", {
        brandId: "brand_1",
        contentId: "cnt_c",
        beforeId: "cnt_a",
      });
      expect(out.isError).toBe(false);
      expect(state.gridWrites.at(-1)?.order).toEqual(["cnt_c", "cnt_a", "cnt_b", "cnt_r"]);
      const bad = await run("move_post", {
        brandId: "brand_1",
        contentId: "cnt_c",
        beforeId: "cnt_a",
        afterId: "cnt_b",
      });
      expect(bad.isError).toBe(true);
      expect(state.gridWrites).toHaveLength(1);
    } finally {
      stop();
    }
  });
});
