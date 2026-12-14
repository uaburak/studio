/**
 * In-memory stand-in for the parts of the API the handlers use. It applies turn ops
 * with the server's rules (seq per part from 1, no index gaps, no type change) so
 * `TurnWriter`, `StudioToolExecutor`, and consent polling are exercised for real.
 */
import {
  type AgentRun,
  type ApiClient,
  ApiError,
  type ApprovalCreate,
  type ApprovalRequest,
  type Asset,
  type AssetAnalysisPut,
  allocateMentionSlugs,
  assetMatchesQuery,
  type BestTimes,
  type Brand,
  type BrandCheckSettings,
  BrandCheckSettingsPut,
  type BrandCreate,
  type BrandKit,
  BrandKitPut,
  type BrandPerformance,
  type BrandProduct,
  BrandProductCreate,
  type BrandProfile,
  type BrandProfileCreate,
  type BrandSkill,
  BrandSkillCreate,
  type BrandSkillVersion,
  type BrandUser,
  type CommentListQuery,
  type CommentThread,
  type Content,
  type ContentCheckRun,
  ContentCheckRunCreate,
  type ContentPerformance,
  type ContentStatus,
  type ContentVersion,
  type ContentVersionCreate,
  type ContentVersionUpdate,
  type Conversation,
  type ConversationAlias,
  compareGridOrder,
  decodeFeaturePrint,
  defaultCheckSettings,
  type ErrorIssue,
  emptyBrandKit,
  featureDistance,
  featureSimilarity,
  type GridOrder,
  type Job,
  type JobCreate,
  type Message,
  type MessagePart,
  moveInOrder,
  type PerformanceSummary,
  type Plan,
  type PlanAccept,
  type PlanGenerate,
  type PlanItemPatch,
  type PlanningContext,
  type PlanningHistoryEntry,
  type PlanProposalPut,
  reorderInSlots,
  type Schedule,
  type ScheduleCreate,
  type SocialAccount,
  SocialAccountCreate,
  type SpecialDay,
  slugify,
  sortCheckResults,
  summarizeCheckResults,
  type TurnContext,
  type TurnOp,
  type WorkerScheduleOutcome,
} from "@studio/contract";
import type { StudioApi } from "../src/api.ts";

export const NOW = "2026-11-16T10:00:00.000Z";

export interface FakeApiState {
  context?: TurnContext;
  parts: MessagePart[];
  seqs: Map<number, number>;
  opsCalls: TurnOp[][];
  plans: PlanProposalPut[];
  storedPlans: Map<string, Plan>;
  planAccepts: { id: string; input: PlanAccept }[];
  planGenerates: { id: string; input: PlanGenerate }[];
  /** `plans.updateItem` calls (the brief gate writes answers into items). */
  planItemPatches: { id: string; itemId: string; input: PlanItemPatch }[];
  completed: unknown[];
  failed: unknown[];
  brands: Brand[];
  /** Brand kits by brand id (P2); a brand without one reads as an empty kit. */
  kits: Map<string, BrandKit>;
  /** Brand skills (every brand, oldest first). */
  skills: BrandSkill[];
  profiles: Map<string, BrandProfile>;
  profileHistory: BrandProfile[];
  contents: Map<string, Content>;
  /** Grid orders written (`reorderGrid` / `moveInGrid`), the brand's whole order each. */
  gridWrites: { brandId: string; order: string[] }[];
  contentApprovals: { id: string; hash: string; acknowledgeChecks?: true }[];
  /** The API's approval gate (E7): set, an approval without `acknowledgeChecks` gets this 409. */
  approvalGate: { message: string; issues: ErrorIssue[] } | null;
  contentTransitions: { id: string; to: ContentStatus }[];
  versions: ContentVersion[];
  versionCreates: ContentVersionCreate[];
  versionUpdates: { contentId: string; version: number; input: ContentVersionUpdate }[];
  socialAccounts: SocialAccount[];
  accountTokens: Map<string, string | null>;
  schedules: Schedule[];
  scheduleOutcomes: { id: string; outcome: WorkerScheduleOutcome }[];
  /** Local publishing (claims, saved publisher states, stale-claim sweeps); see `workerSchedules`. */
  publishing?: FakePublishingState;
  /** Comments and performance (engagement-tools.ts); see `engagementState`. */
  engagement?: FakeEngagementState;
  jobs: Job[];
  assetRecords: Asset[];
  /** `assets.delete` calls (asset ids, in order); the record and its bytes go. */
  assetDeletes: string[];
  /** N12: analyses the worker stored (`workerAssets.putAnalysis`), by asset id. */
  analyses: Map<string, AssetAnalysisPut>;
  /** N12: `assets.backfillAnalysis` calls. */
  backfills: unknown[];
  uploads: {
    brandId: string;
    kind?: string;
    source?: string;
    width?: number;
    height?: number;
    bytes: number;
  }[];
  contentUpdates: unknown[];
  conversationUpdates: { id: string; input: Partial<Conversation> }[];
  aliases: Map<string, ConversationAlias[]>;
  assets: Map<string, { bytes: Uint8Array; contentType: string }>;
  /** Generation checks (roadmap 13): stored runs (oldest first) and brand settings. */
  checkRuns: ContentCheckRun[];
  checkSettings: Map<string, BrandCheckSettings>;
  /** Brand products (every brand). */
  products: BrandProduct[];
  /** `brandKits.put` bodies, in order (parsed as the server does). */
  kitPuts: { brandId: string; input: BrandKitPut }[];
  /** `brandProducts.update` calls (product id + patch), in order. */
  productUpdates: { productId: string; patch: Record<string, unknown> }[];
  /** Approval requests the worker created (`workerApprovals.create`), in order. */
  approvalCreates: ApprovalCreate[];
  /** `approvals.approve` calls the worker made (approval id, chosen asset). */
  approvalApproves: { id: string; assetId: string | undefined }[];
  /** Approval requests `approvals.get` answers (the "Alanı düzelt" originals). */
  approvalRecords: ApprovalRequest[];
  /** What `planning.context` answers (N5, N6): the brand's history and the period's days. */
  planningHistory: PlanningHistoryEntry[];
  specialDays: SpecialDay[];
  planningCalls: { brandId: string; periodStart: string; periodEnd: string }[];
  closed: boolean;
  /** Brand administration, plan items and schedules (brand-admin-tools.ts); see the block below. */
  brandAdmin: FakeBrandAdminState;
  /** Posts / media / music management fakes (content-media-tools.ts); see `installContentMediaFakes`. */
  contentMedia?: ContentMediaFakeState;
  /** Simulate the owner clicking Allow or Deny on a pending consent card. */
  decideConsent(consentId: string, allow: boolean): void;
}

export interface FakePublishingState {
  /** The API's clock for claims (lateness); default NOW. */
  now: string;
  maxLatenessMs: number;
  claims: { id: string; claimed: boolean; reason: string | null; resumed: boolean }[];
  /** Saved publisher states per schedule (the last one) and every save in order. */
  states: Map<string, Record<string, unknown>>;
  saves: { id: string; phase: unknown }[];
  claimedAt: Map<string, number>;
  /** Make the next N state saves fail (API down). */
  failSaves: number;
}

/** Comment inbox and statistics the chat's engagement tools read and change. */
export interface FakeEngagementState {
  threads: CommentThread[];
  /** Calls in order: `[method, id or null, body / query]`. */
  calls: [string, string | null, unknown][];
  brandPerformance: Map<string, BrandPerformance>;
  bestTimes: Map<string, BestTimes>;
  summaries: Map<string, PerformanceSummary>;
  contentPerformance: Map<string, ContentPerformance>;
}

export function fakeRun(overrides: Partial<AgentRun> = {}): AgentRun {
  return {
    id: "run_1",
    conversationId: "conv_1",
    triggerMessageId: "msg_1",
    jobId: "job_1",
    status: "running",
    attempt: 1,
    model: null,
    usage: null,
    error: null,
    createdAt: NOW,
    updatedAt: NOW,
    startedAt: NOW,
    finishedAt: null,
    ...overrides,
  };
}

export function fakeBrand(overrides: Partial<Brand> = {}): Brand {
  return {
    id: "brand_1",
    name: "MTM Agro",
    slug: "mtm-agro",
    defaultLanguage: "tr",
    status: "active",
    createdAt: NOW,
    updatedAt: NOW,
    ...overrides,
  };
}

function message(parts: MessagePart[]): Message {
  return {
    id: "msg_assistant",
    conversationId: "conv_1",
    role: "assistant",
    status: "streaming",
    runId: "run_1",
    parts: parts.map((p) => ({ ...p })),
    mentions: [],
    createdAt: NOW,
    updatedAt: NOW,
  };
}

const conflict = (msg: string, code: "conflict" | "invalid_transition" = "conflict") =>
  new ApiError(msg, 409, code);

export function createFakeApi(init: Partial<FakeApiState> = {}): {
  api: StudioApi;
  state: FakeApiState;
} {
  const storedPlans = init.storedPlans ?? new Map<string, Plan>();
  if (init.context?.openPlan && !storedPlans.has(init.context.openPlan.id)) {
    storedPlans.set(init.context.openPlan.id, init.context.openPlan);
  }

  const state: FakeApiState = {
    parts: [],
    seqs: new Map(),
    opsCalls: [],
    plans: [],
    storedPlans,
    planAccepts: [],
    planGenerates: [],
    planItemPatches: [],
    completed: [],
    failed: [],
    brands: [],
    kits: new Map(),
    skills: [],
    profiles: new Map(),
    profileHistory: [],
    contents: new Map(),
    gridWrites: [],
    contentApprovals: [],
    approvalGate: null,
    contentTransitions: [],
    versions: [],
    versionCreates: [],
    versionUpdates: [],
    socialAccounts: [],
    accountTokens: new Map(),
    schedules: [],
    scheduleOutcomes: [],
    jobs: [],
    assetRecords: [],
    assetDeletes: [],
    analyses: new Map(),
    backfills: [],
    uploads: [],
    contentUpdates: [],
    conversationUpdates: [],
    aliases: new Map(),
    assets: new Map(),
    checkRuns: [],
    checkSettings: new Map(),
    products: [],
    productUpdates: [],
    kitPuts: [],
    approvalCreates: [],
    approvalApproves: [],
    approvalRecords: [],
    planningHistory: [],
    specialDays: [],
    planningCalls: [],
    closed: false,
    brandAdmin: emptyBrandAdminState(),
    decideConsent(consentId: string, allow: boolean) {
      const idx = state.parts.findIndex((p) => p.type === "consent" && p.consentId === consentId);
      const card = idx >= 0 ? state.parts[idx] : undefined;
      if (card?.type !== "consent") throw new Error(`consent ${consentId} not found`);
      state.parts[idx] = {
        ...card,
        state: allow ? "allowed" : "denied",
        decidedAt: NOW,
      };
    },
    ...init,
  };

  /** An asset as the API returns it: with the analysis the worker stored (N12). */
  function withAnalysis(a: Asset): Asset {
    const put = state.analyses.get(a.id);
    if (!put) return { ...a, analysis: a.analysis ?? null };
    return {
      ...a,
      analysis: {
        status: put.status,
        tags: put.tags ?? [],
        text: put.text ?? "",
        colors: put.colors ?? [],
        orientation: put.orientation ?? null,
        aspectRatio: put.aspectRatio ?? null,
        isCutout: put.isCutout ?? false,
        isLogoLike: put.isLogoLike ?? false,
        caption: put.caption ?? null,
        hasFeaturePrint: Boolean(put.featurePrint),
        note: put.note ?? null,
        analyzedAt: NOW,
      },
    };
  }

  const applyOp = (op: TurnOp) => {
    if (op.op === "text.delta") {
      const last = state.seqs.get(op.index) ?? 0;
      if (op.seq <= last) return; // retry: skipped
      if (op.seq !== last + 1) throw conflict(`seq gap at ${op.index}`);
      const existing = state.parts[op.index];
      if (!existing) {
        if (op.index !== state.parts.length || op.seq !== 1) throw conflict("index gap");
        state.parts.push({ type: "text", text: op.text });
      } else if (existing.type === "text") {
        existing.text += op.text;
      } else {
        throw conflict("type change");
      }
      state.seqs.set(op.index, op.seq);
      return;
    }
    if (op.index > state.parts.length) throw conflict("index gap");
    const existing = state.parts[op.index];
    if (existing && existing.type !== op.part.type) throw conflict("type change");
    if (existing?.type === "consent" && existing.state !== "pending") {
      // Server rule: once decided or expired, late updates of the same consentId are no-ops.
      if (op.part.type === "consent" && existing.consentId === op.part.consentId) return;
      throw conflict("consent already decided");
    }
    const part = { ...(op.part as object) } as MessagePart;
    if (part.type === "question") Object.assign(part, { answer: null });
    if (part.type === "progress") {
      Object.assign(part, {
        detail: (op.part as { detail?: string | null }).detail ?? null,
        current: null,
        total: null,
      });
    }
    if (part.type === "tool_step") {
      Object.assign(part, {
        summary: (op.part as { summary?: string | null }).summary ?? null,
      });
    }
    if (part.type === "consent") {
      const st = (op.part as { state?: "pending" | "expired" }).state ?? "pending";
      Object.assign(part, {
        detail: (op.part as { detail?: string | null }).detail ?? null,
        state: st,
        decidedAt: st === "expired" ? NOW : null,
      });
    }
    state.parts[op.index] = part;
  };

  const check = () => {
    if (state.closed) throw conflict("run is closed", "invalid_transition");
  };

  const client = {
    workerTurns: {
      start: async () => {
        if (!state.context) throw new ApiError("no context", 404, "not_found");
        return state.context;
      },
      message: async () => ({
        run: state.closed ? fakeRun({ status: "cancelled" }) : fakeRun(),
        message: state.parts.length > 0 ? message(state.parts) : null,
      }),
      ops: async (_runId: string, input: { ops: TurnOp[] }) => {
        check();
        state.opsCalls.push(input.ops);
        for (const op of input.ops) applyOp(op);
        return { run: fakeRun(), message: message(state.parts) };
      },
      putPlan: async (_runId: string, input: PlanProposalPut) => {
        check();
        state.plans.push(input);
        const planId = "plan_1";
        if (!state.parts.some((p) => p.type === "plan_proposal")) {
          state.parts.push({ type: "plan_proposal", planId });
        }
        const brandId = input.brandId ?? state.context?.conversation.brandId ?? "brand_1";
        if (state.context && !state.context.conversation.brandId) {
          state.context.conversation.brandId = brandId;
        }
        const plan: Plan = {
          id: planId,
          brandId,
          conversationId: "conv_1",
          runId: "run_1",
          title: input.title ?? "",
          periodStart: input.periodStart,
          periodEnd: input.periodEnd,
          status: "proposed",
          summary: input.summary ?? "",
          revision: state.plans.length,
          decidedAt: null,
          rejectionReason: null,
          items: input.items.map((item, position) => ({
            id: `item_${position}`,
            planId,
            position,
            date: item.date ?? null,
            platforms: item.platforms,
            contentType: item.contentType,
            title: item.title,
            brief: item.brief ?? "",
            pillar: item.pillar ?? null,
            hook: item.hook ?? null,
            imageSlot: item.imageSlot ?? "none",
            imageBrief: item.imageBrief ?? null,
            productIds: item.productIds ?? [],
            imageView: item.imageView ?? null,
            generate: item.generate ?? true,
            status: "planned",
            similar: [],
            contentId: null,
            generation: null,
            createdAt: NOW,
            updatedAt: NOW,
          })),
          createdAt: NOW,
          updatedAt: NOW,
        };
        state.storedPlans.set(planId, plan);
        return { plan, message: message(state.parts) };
      },
      complete: async (_runId: string, input: unknown) => {
        check();
        state.completed.push(input);
        return fakeRun({ status: "completed" });
      },
      fail: async (_runId: string, input: unknown) => {
        state.failed.push(input);
        return fakeRun({ status: "failed" });
      },
    },
    plans: {
      list: async (query: { conversationId?: string } = {}) => ({
        items: [...state.storedPlans.values()].filter(
          (p) => !query.conversationId || p.conversationId === query.conversationId,
        ),
        nextCursor: null,
      }),
      get: async (id: string) => {
        const p = state.storedPlans.get(id);
        if (!p) throw new ApiError("plan not found", 404, "not_found");
        return p;
      },
      accept: async (id: string, input: PlanAccept) => {
        const p = state.storedPlans.get(id);
        if (!p) throw new ApiError("plan not found", 404, "not_found");
        state.planAccepts.push({ id, input });
        const skip = new Set(input.skipItemIds ?? []);
        const updated: Plan = {
          ...p,
          status: "accepted",
          decidedAt: NOW,
          items: p.items.map((item, idx) =>
            skip.has(item.id)
              ? { ...item, status: "skipped" }
              : { ...item, status: "accepted", contentId: `content_plan_${idx + 1}` },
          ),
        };
        state.storedPlans.set(id, updated);
        return updated;
      },
      generate: async (id: string, input: PlanGenerate = {}) => {
        const p = state.storedPlans.get(id);
        if (!p) throw new ApiError("plan not found", 404, "not_found");
        state.planGenerates.push({ id, input });
        const targetIds = input.itemIds ? new Set(input.itemIds) : null;
        // Like the API: without itemIds a hand-made item is left alone (`manual`).
        const manual = targetIds
          ? []
          : p.items.filter((i) => i.status === "accepted" && i.generate === false);
        const acceptedItems = p.items.filter(
          (i) =>
            i.status === "accepted" && (!targetIds || targetIds.has(i.id)) && !manual.includes(i),
        );
        const jobs: Job[] = acceptedItems.map((item, idx) => ({
          id: `job_gen_${idx + 1}`,
          type: "content.generate",
          status: "queued",
          brandId: p.brandId,
          contentId: item.contentId ?? `content_plan_${idx + 1}`,
          payload: {
            brief: item.brief,
            ...(input.model ? { model: input.model } : {}),
            ...(input.effort ? { effort: input.effort } : {}),
          },
          createdAt: NOW,
          updatedAt: NOW,
        }));
        return {
          plan: p,
          jobs,
          skipped: manual.map((i) => ({ itemId: i.id, reason: "manual" as const })),
        };
      },
      updateItem: async (id: string, itemId: string, input: PlanItemPatch) => {
        const p = state.storedPlans.get(id);
        if (!p) throw new ApiError("plan not found", 404, "not_found");
        state.planItemPatches.push({ id, itemId, input });
        const updated: Plan = {
          ...p,
          revision: p.revision + 1,
          items: p.items.map((i) =>
            i.id === itemId ? ({ ...i, ...input } as Plan["items"][number]) : i,
          ),
        };
        state.storedPlans.set(id, updated);
        return updated;
      },
    },
    brands: {
      list: async () => ({ items: state.brands, nextCursor: null }),
      get: async (id: string) => {
        const b =
          state.brands.find((x) => x.id === id) ??
          (state.context?.brand?.id === id ? state.context.brand : undefined);
        if (!b) throw new ApiError("brand not found", 404, "not_found");
        return b;
      },
      create: async (input: BrandCreate) => {
        const brand: Brand = {
          id: `brand_${state.brands.length + 1}`,
          name: input.name,
          slug: input.slug ?? slugify(input.name),
          defaultLanguage: input.defaultLanguage ?? "tr",
          status: "active",
          createdAt: NOW,
          updatedAt: NOW,
        };
        state.brands.push(brand);
        return brand;
      },
      /** Products, then posts, named like the server does (contract mention.ts). */
      mentionCandidates: async (id: string) => {
        const taken = new Set<string>();
        const products = state.products.filter((p) => p.brandId === id);
        const posts = [...state.contents.values()].filter((c) => c.brandId === id);
        const productSlugs = allocateMentionSlugs(products, "product", taken);
        const postSlugs = allocateMentionSlugs(
          posts.map((c) => ({ id: c.id, name: c.title })),
          "content",
          taken,
        );
        return {
          items: [
            ...products.map((p) => ({
              kind: "product" as const,
              id: p.id,
              slug: productSlugs.get(p.id) ?? "",
              label: p.name,
              imageAssetId: p.imageAssetIds[0] ?? null,
              detail: p.category,
              pendingApprovals: 0,
            })),
            ...posts.map((c) => ({
              kind: "content" as const,
              id: c.id,
              slug: postSlugs.get(c.id) ?? "",
              label: c.title,
              imageAssetId: null,
              detail: c.status,
              pendingApprovals: c.pendingApprovals ?? 0,
            })),
          ],
        };
      },
    },
    brandSkills: {
      list: async (brandId: string) => ({
        items: state.skills.filter((s) => s.brandId === brandId),
        nextCursor: null,
      }),
      create: async (brandId: string, raw: unknown) => {
        const input = BrandSkillCreate.parse(raw);
        if (state.skills.some((s) => s.brandId === brandId && s.name === input.name)) {
          throw conflict(`a skill named "${input.name}" already exists`);
        }
        const created: BrandSkill = {
          id: `skill_${state.skills.length + 1}`,
          brandId,
          name: input.name,
          description: input.description,
          body: input.body,
          enabled: input.enabled,
          version: 1,
          origin: input.origin,
          createdAt: NOW,
          updatedAt: NOW,
        };
        state.skills.push(created);
        return created;
      },
    },
    planning: {
      context: async (
        brandId: string,
        query: { periodStart: string; periodEnd: string },
      ): Promise<PlanningContext> => {
        state.planningCalls.push({ brandId, ...query });
        return {
          brandId,
          periodStart: query.periodStart,
          periodEnd: query.periodEnd,
          settings: {
            brandId,
            sectorTags: [],
            disabledCategories: [],
            suggestedTags: ["tarim"],
            updatedAt: null,
          },
          specialDays: state.specialDays,
          history: {
            from: "2026-09-01",
            to: query.periodEnd,
            entries: state.planningHistory,
            truncated: false,
          },
        };
      },
    },
    brandCheckSettings: {
      get: async (brandId: string) =>
        state.checkSettings.get(brandId) ?? defaultCheckSettings(brandId),
      put: async (brandId: string, raw: unknown) => {
        const input = BrandCheckSettingsPut.parse(raw);
        const saved: BrandCheckSettings = { brandId, ...input, updatedAt: NOW };
        state.checkSettings.set(brandId, saved);
        return saved;
      },
    },
    brandProducts: {
      list: async (brandId: string) => ({
        items: state.products.filter((p) => p.brandId === brandId),
        nextCursor: null,
      }),
      get: async (brandId: string, productId: string) => {
        const p = state.products.find((x) => x.brandId === brandId && x.id === productId);
        if (!p) throw new ApiError("product not found", 404, "not_found");
        return p;
      },
      create: async (brandId: string, raw: unknown) => {
        const input = BrandProductCreate.parse(raw);
        const product = {
          id: `product_${state.products.length + 1}`,
          brandId,
          slug: slugify(input.name),
          ...input,
          createdAt: NOW,
          updatedAt: NOW,
        } as unknown as BrandProduct;
        state.products.push(product);
        return product;
      },
      update: async (brandId: string, productId: string, patch: Record<string, unknown>) => {
        const i = state.products.findIndex((x) => x.brandId === brandId && x.id === productId);
        if (i < 0) throw new ApiError("product not found", 404, "not_found");
        state.productUpdates.push({ productId, patch });
        const next = { ...(state.products[i] as BrandProduct), ...patch, updatedAt: NOW };
        state.products[i] = next as BrandProduct;
        return next as BrandProduct;
      },
    },
    brandKits: {
      get: async (brandId: string) => {
        if (!state.brands.some((b) => b.id === brandId) && state.context?.brand?.id !== brandId) {
          throw new ApiError("brand not found", 404, "not_found");
        }
        return state.kits.get(brandId) ?? emptyBrandKit(brandId);
      },
      put: async (brandId: string, raw: unknown) => {
        if (!state.brands.some((b) => b.id === brandId) && state.context?.brand?.id !== brandId) {
          throw new ApiError("brand not found", 404, "not_found");
        }
        const input = BrandKitPut.parse(raw);
        state.kitPuts.push({ brandId, input });
        const before = state.kits.get(brandId);
        const avatar =
          input.avatarAssetId === undefined ? before?.avatarAssetId : input.avatarAssetId;
        const kit: BrandKit = {
          brandId,
          logos: input.logos,
          fonts: input.fonts,
          palette: input.palette,
          samples: input.samples,
          notes: input.notes,
          ...(avatar ? { avatarAssetId: avatar } : {}),
          updatedAt: NOW,
        };
        state.kits.set(brandId, kit);
        return kit;
      },
    },
    brandProfiles: {
      list: async (brandId: string) => ({
        items: state.profileHistory.filter((p) => p.brandId === brandId),
        nextCursor: null,
      }),
      current: async (brandId: string) => {
        const p =
          state.profiles.get(brandId) ??
          (state.context?.brandProfile?.brandId === brandId
            ? state.context.brandProfile
            : undefined);
        if (!p) throw new ApiError("no approved profile", 404, "not_found");
        return p;
      },
      get: async (brandId: string, version?: number) => {
        const fromHist =
          version !== undefined
            ? state.profileHistory.find((x) => x.brandId === brandId && x.version === version)
            : undefined;
        const p = fromHist ?? state.profiles.get(brandId);
        if (!p) throw new ApiError("no profile", 404, "not_found");
        return p;
      },
      create: async (brandId: string, input: BrandProfileCreate = {}) => {
        const existingCount = state.profileHistory.filter((p) => p.brandId === brandId).length;
        const profile: BrandProfile = {
          id: `prof_${state.profileHistory.length + 1}`,
          brandId,
          version: existingCount + 1,
          status: "draft",
          isCurrent: false,
          tokens: (input.tokens ?? {}) as Record<string, unknown>,
          designRules: input.designRules ?? "",
          voice: input.voice ?? "",
          createdAt: NOW,
          updatedAt: NOW,
          approvedAt: null,
        };
        state.profileHistory.push(profile);
        return profile;
      },
      approve: async (brandId: string, version: number) => {
        const idx = state.profileHistory.findIndex(
          (p) => p.brandId === brandId && p.version === version,
        );
        if (idx < 0) throw new ApiError("profile version not found", 404, "not_found");
        for (const p of state.profileHistory) {
          if (p.brandId === brandId) p.isCurrent = false;
        }
        const target = state.profileHistory[idx] as BrandProfile;
        const approved: BrandProfile = {
          ...target,
          status: "approved",
          isCurrent: true,
          approvedAt: NOW,
          updatedAt: NOW,
        };
        state.profileHistory[idx] = approved;
        state.profiles.set(brandId, approved);
        return approved;
      },
    },
    socialAccounts: {
      list: async (query?: { brandId?: string; platform?: string }) => ({
        items: state.socialAccounts.filter(
          (a) =>
            (!query?.brandId || a.brandId === query.brandId) &&
            (!query?.platform || a.platform === query.platform),
        ),
        nextCursor: null,
      }),
      get: async (id: string) => {
        const a = state.socialAccounts.find((x) => x.id === id);
        if (!a) throw new ApiError("social account not found", 404, "not_found");
        return a;
      },
      create: async (raw: unknown) => {
        const input = SocialAccountCreate.parse(raw);
        const account = {
          id: `sa_${state.socialAccounts.length + 1}`,
          brandId: input.brandId,
          platform: input.platform,
          handle: input.handle,
          externalId: input.externalId ?? null,
          status: input.status,
          createdAt: NOW,
          updatedAt: NOW,
        } as unknown as SocialAccount;
        state.socialAccounts.push(account);
        return account;
      },
    },
    workerInstagramImport: {
      context: async (id: string) => {
        const a = state.socialAccounts.find((x) => x.id === id);
        if (!a) throw new ApiError("social account not found", 404, "not_found");
        return {
          socialAccountId: a.id,
          brandId: a.brandId,
          igUserId: a.externalId ?? "",
          handle: a.handle,
          accessToken: state.accountTokens.get(a.id) ?? null,
        };
      },
    },
    schedules: {
      list: async () => ({ items: state.schedules, nextCursor: null }),
      get: async (id: string) => {
        const s = state.schedules.find((x) => x.id === id);
        if (!s) throw new ApiError("schedule not found", 404, "not_found");
        return s;
      },
      create: async (input: ScheduleCreate) => {
        const content = state.contents.get(input.contentId);
        const account = state.socialAccounts.find((a) => a.id === input.socialAccountId);
        if (!content) throw new ApiError("content not found", 404, "not_found");
        if (!account) throw new ApiError("account not found", 404, "not_found");
        const schedule: Schedule = {
          id: `sched_${state.schedules.length + 1}`,
          contentId: content.id,
          brandId: content.brandId,
          platform: input.platform ?? account.platform,
          socialAccountId: account.id,
          versionId: content.approval?.versionId ?? content.currentVersion?.id ?? "ver_1",
          contentHash:
            content.approval?.contentHash ?? content.currentVersion?.contentHash ?? "a".repeat(64),
          scheduledAt: input.scheduledAt,
          status: "pending",
          cancelledAt: null,
          createdAt: NOW,
          updatedAt: NOW,
        };
        state.schedules.push(schedule);
        return schedule;
      },
    },
    workerSchedules: {
      due: async (query?: { before?: string; limit?: number; mode?: "cloud" | "local" }) => {
        const items = state.schedules
          .filter(
            (s) =>
              s.status === "pending" &&
              (query?.mode !== "local" || s.delivery !== "cloud") &&
              (!query?.before || Date.parse(s.scheduledAt) <= Date.parse(query.before)),
          )
          .slice(0, query?.limit ?? 100);
        return { items };
      },
      claim: async (id: string, input: { attempt?: number; staleAfterMs?: number } = {}) => {
        const pub = publishingState();
        const idx = state.schedules.findIndex((s) => s.id === id);
        if (idx < 0) throw new ApiError("schedule not found", 404, "not_found");
        const cur = state.schedules[idx] as Schedule;
        const now = Date.parse(pub.now);
        const attempt = input.attempt ?? 1;
        const refuse = (reason: string) => {
          pub.claims.push({ id, claimed: false, reason, resumed: false });
          return {
            claimed: false,
            reason,
            resumed: false,
            schedule: state.schedules[idx] as Schedule,
            publishState: null,
            attempt,
          };
        };
        if (cur.status === "cancelled" || cur.status === "published" || cur.status === "failed") {
          return refuse(cur.status);
        }
        if (cur.status === "publishing") {
          if (cur.delivery !== "local") return refuse("cloud");
          const at = pub.claimedAt.get(id);
          if (at !== undefined && at > now - (input.staleAfterMs ?? 20 * 60_000)) {
            return refuse("in_progress");
          }
          pub.claimedAt.set(id, now);
          pub.claims.push({ id, claimed: true, reason: null, resumed: true });
          return {
            claimed: true,
            reason: null,
            resumed: true,
            schedule: cur,
            publishState: pub.states.get(id) ?? null,
            attempt,
          };
        }
        if (cur.delivery === "cloud") return refuse("cloud");
        if (now - Date.parse(cur.scheduledAt) > pub.maxLatenessMs) {
          state.schedules[idx] = {
            ...cur,
            status: "failed",
            delivery: "local",
            lastError: "Mac kapalıyken kaçtı: test",
          };
          state.scheduleOutcomes.push({
            id,
            outcome: { status: "failed", attempt, error: "Mac kapalıyken kaçtı: test" },
          });
          return refuse("missed");
        }
        state.schedules[idx] = { ...cur, status: "publishing", delivery: "local" };
        pub.claimedAt.set(id, now);
        pub.claims.push({ id, claimed: true, reason: null, resumed: false });
        return {
          claimed: true,
          reason: null,
          resumed: false,
          schedule: state.schedules[idx] as Schedule,
          publishState: pub.states.get(id) ?? null,
          attempt,
        };
      },
      publishState: async (id: string, input: { state: Record<string, unknown> }) => {
        const pub = publishingState();
        const cur = state.schedules.find((s) => s.id === id);
        if (!cur) throw new ApiError("schedule not found", 404, "not_found");
        if (pub.failSaves > 0) {
          pub.failSaves--;
          throw new ApiError("api down", 503, "internal_error");
        }
        if (cur.status !== "publishing" || cur.delivery !== "local") {
          throw conflict("schedule is not being published on this Mac", "invalid_transition");
        }
        const copy = JSON.parse(JSON.stringify(input.state)) as Record<string, unknown>;
        pub.states.set(id, copy);
        pub.saves.push({ id, phase: copy.phase });
        pub.claimedAt.set(id, Date.parse(pub.now));
        return cur;
      },
      stale: async (query?: { staleAfterMs?: number; limit?: number }) => {
        const pub = publishingState();
        const now = Date.parse(pub.now);
        const items = state.schedules.filter((s) => {
          if (s.status !== "publishing" || s.delivery !== "local") return false;
          const at = pub.claimedAt.get(s.id);
          return at === undefined || at < now - (query?.staleAfterMs ?? 20 * 60_000);
        });
        return { items: items.slice(0, query?.limit ?? 20) };
      },
      credentials: async (id: string) => {
        const schedule = state.schedules.find((s) => s.id === id);
        if (!schedule) throw new ApiError("schedule not found", 404, "not_found");
        const account = state.socialAccounts.find((a) => a.id === schedule.socialAccountId);
        if (!account) throw new ApiError("account not found", 404, "not_found");
        const content = state.contents.get(schedule.contentId);
        if (!content) throw new ApiError("content not found", 404, "not_found");
        if (
          !content.approval ||
          content.approval.versionId !== schedule.versionId ||
          content.approval.contentHash !== schedule.contentHash
        ) {
          throw new ApiError("approval mismatch", 409, "hash_mismatch");
        }
        const version = state.versions.find((v) => v.id === schedule.versionId);
        if (!version) throw new ApiError("version not found", 404, "not_found");
        const accessToken = state.accountTokens.has(account.id)
          ? (state.accountTokens.get(account.id) ?? null)
          : "fake_access_token_123456";
        return { schedule, account, content, version, accessToken };
      },
      outcome: async (id: string, input: WorkerScheduleOutcome) => {
        const idx = state.schedules.findIndex((s) => s.id === id);
        if (idx < 0) throw new ApiError("schedule not found", 404, "not_found");
        state.scheduleOutcomes.push({ id, outcome: input });
        const cur = state.schedules[idx] as Schedule;
        const updated: Schedule = {
          ...cur,
          status: input.status,
          ...(input.permalink !== undefined ? { permalink: input.permalink } : {}),
          ...(input.status === "failed" ? { lastError: input.error ?? null } : {}),
          updatedAt: NOW,
        };
        state.schedules[idx] = updated;
        if (input.status === "published") state.publishing?.states.delete(id);
        if (input.accountNeedsReauth) {
          const accIdx = state.socialAccounts.findIndex((a) => a.id === cur.socialAccountId);
          if (accIdx >= 0 && state.socialAccounts[accIdx]) {
            state.socialAccounts[accIdx] = {
              ...state.socialAccounts[accIdx],
              status: "needs_reauth",
            };
          }
        }
        const c = state.contents.get(cur.contentId);
        if (c) {
          state.contents.set(cur.contentId, {
            ...c,
            status:
              input.status === "published"
                ? "published"
                : input.status === "failed"
                  ? "failed"
                  : "publishing",
          });
        }
        return updated;
      },
    },
    jobs: {
      create: async (input: JobCreate) => {
        const job: Job = {
          id: `job_created_${state.jobs.length + 1}`,
          type: input.type,
          status: "queued",
          payload: input.payload ?? {},
          ...(input.brandId ? { brandId: input.brandId } : {}),
          ...(input.contentId ? { contentId: input.contentId } : {}),
          createdAt: NOW,
          updatedAt: NOW,
        };
        state.jobs.push(job);
        return job;
      },
      get: async (id: string) => {
        const j = state.jobs.find((x) => x.id === id);
        if (!j) throw new ApiError("job not found", 404, "not_found");
        return j;
      },
      list: async () => ({ items: state.jobs, nextCursor: null }),
      cancel: async (id: string) => {
        const i = state.jobs.findIndex((x) => x.id === id);
        const j = state.jobs[i];
        if (!j) throw new ApiError("job not found", 404, "not_found");
        if (j.status !== "queued" && j.status !== "running")
          throw new ApiError("job already finished", 409, "conflict");
        const cancelled: Job = { ...j, status: "cancelled" };
        state.jobs[i] = cancelled;
        return cancelled;
      },
    },
    contents: {
      create: async (input: {
        brandId: string;
        type: Content["type"];
        title: string;
        brief?: string;
        targetPlatforms?: Content["targetPlatforms"];
      }) => {
        const created: Content = {
          id: `cnt_created_${state.contents.size + 1}`,
          brandId: input.brandId,
          type: input.type,
          title: input.title,
          brief: input.brief ?? "",
          status: "draft",
          targetPlatforms: input.targetPlatforms ?? [],
          caption: "",
          currentVersion: null,
          approval: null,
          createdAt: NOW,
          updatedAt: NOW,
        };
        state.contents.set(created.id, created);
        return created;
      },
      gridOrder: async (brandId: string) => fakeGrid(state, brandId),
      reorderGrid: async (brandId: string, input: { contentIds: string[] }) => {
        const ids = fakeGrid(state, brandId).items.map((i) => i.id);
        const missing = input.contentIds.filter((id) => !ids.includes(id));
        if (missing.length)
          throw new ApiError(`not posts of the brand: ${missing}`, 400, "validation_error");
        return storeFakeGrid(state, brandId, reorderInSlots(ids, input.contentIds));
      },
      moveInGrid: async (
        brandId: string,
        input: { contentId: string; beforeId?: string; afterId?: string },
      ) => {
        const ids = fakeGrid(state, brandId).items.map((i) => i.id);
        const named = [input.contentId, input.beforeId ?? input.afterId ?? ""];
        if (named.some((id) => !ids.includes(id)))
          throw new ApiError("not a post of the brand", 400, "validation_error");
        return storeFakeGrid(state, brandId, moveInOrder(ids, input.contentId, input));
      },
      list: async (query?: { brandId?: string; status?: string; type?: string }) => ({
        items: [...state.contents.values()].filter(
          (c) =>
            (!query?.brandId || c.brandId === query.brandId) &&
            (!query?.status || c.status === query.status) &&
            (!query?.type || c.type === query.type),
        ),
        nextCursor: null,
      }),
      get: async (id: string) => {
        const c = state.contents.get(id);
        if (!c) throw new ApiError("content not found", 404, "not_found");
        return c;
      },
      update: async (id: string, input: unknown) => {
        state.contentUpdates.push(input);
        const existing = state.contents.get(id);
        if (existing && input && typeof input === "object") {
          const updated = { ...existing, ...(input as Partial<Content>) };
          state.contents.set(id, updated);
          return updated;
        }
        return existing;
      },
      transition: async (id: string, to: ContentStatus) => {
        const c = state.contents.get(id);
        if (!c) throw new ApiError("content not found", 404, "not_found");
        state.contentTransitions.push({ id, to });
        const updated: Content = { ...c, status: to, updatedAt: NOW };
        state.contents.set(id, updated);
        return updated;
      },
      approve: async (
        id: string,
        input: string | { hash: string; acknowledgeChecks?: boolean },
      ) => {
        const { hash, acknowledgeChecks } = typeof input === "string" ? { hash: input } : input;
        const c = state.contents.get(id);
        if (!c) throw new ApiError("content not found", 404, "not_found");
        if (!c.currentVersion || c.currentVersion.contentHash !== hash) {
          throw new ApiError("hash mismatch", 409, "hash_mismatch");
        }
        if (state.approvalGate && !acknowledgeChecks) {
          throw new ApiError(
            `/api/contents/${id}/approve: ${state.approvalGate.message}`,
            409,
            "conflict",
            state.approvalGate.issues,
          );
        }
        state.contentApprovals.push({
          id,
          hash,
          ...(acknowledgeChecks ? { acknowledgeChecks: true as const } : {}),
        });
        const updated: Content = {
          ...c,
          status: "approved",
          approval: {
            versionId: c.currentVersion.id,
            contentHash: hash,
            approvedAt: NOW,
          },
          updatedAt: NOW,
        };
        state.contents.set(id, updated);
        return updated;
      },
      checks: {
        list: async (contentId: string, query?: { version?: number; limit?: number }) => {
          const items = state.checkRuns
            .filter(
              (r) =>
                r.contentId === contentId &&
                (query?.version === undefined || r.version === query.version),
            )
            .reverse();
          return { items: items.slice(0, query?.limit ?? 20), nextCursor: null };
        },
        create: async (contentId: string, raw: unknown) => {
          const input = ContentCheckRunCreate.parse(raw);
          const content = state.contents.get(contentId);
          const version = state.versions.find(
            (v) => v.contentId === contentId && v.version === input.version,
          );
          if (!content || !version) throw new ApiError("version not found", 404, "not_found");
          const results = sortCheckResults(input.results);
          const run: ContentCheckRun = {
            id: `check_${state.checkRuns.length + 1}`,
            contentId,
            brandId: content.brandId,
            version: input.version,
            versionId: version.id,
            trigger: input.trigger,
            jobId: input.jobId ?? null,
            strictness: input.strictness,
            ...summarizeCheckResults(results, input.strictness),
            results,
            model: input.model ?? null,
            fromVersion: input.fromVersion ?? null,
            fixedVersion: input.fixedVersion ?? null,
            note: input.note,
            createdAt: NOW,
          };
          state.checkRuns.push(run);
          return run;
        },
      },
      versions: {
        list: async (contentId: string) => ({
          items: state.versions.filter((v) => v.contentId === contentId),
          nextCursor: null,
        }),
        get: async (contentId: string, version: number) => {
          const v = state.versions.find((x) => x.contentId === contentId && x.version === version);
          if (!v) throw new ApiError("version not found", 404, "not_found");
          return v;
        },
        create: async (contentId: string, input: ContentVersionCreate) => {
          state.versionCreates.push(input);
          const verNum = state.versions.filter((v) => v.contentId === contentId).length + 1;
          const version: ContentVersion = {
            id: `ver_${state.versions.length + 1}`,
            contentId,
            version: verNum,
            origin: input.origin,
            contentHash: "a".repeat(64),
            slideCount: input.slides.length,
            note: input.note ?? null,
            jobId: input.jobId ?? null,
            createdAt: NOW,
            updatedAt: NOW,
            slides: input.slides.map((s, i) => ({
              ...s,
              renderedAssetId: input.renderedAssetIds?.[i] ?? null,
              layers: input.layouts?.[i] ?? null,
            })),
          };
          state.versions.push(version);
          const existingContent = state.contents.get(contentId);
          if (existingContent) {
            state.contents.set(contentId, {
              ...existingContent,
              status: "draft",
              approval: null,
              currentVersion: {
                id: version.id,
                version: version.version,
                contentHash: version.contentHash,
              },
              updatedAt: NOW,
            });
          }
          return version;
        },
        update: async (contentId: string, versionNum: number, input: ContentVersionUpdate) => {
          state.versionUpdates.push({ contentId, version: versionNum, input });
          const idx = state.versions.findIndex(
            (v) => v.contentId === contentId && v.version === versionNum,
          );
          if (idx < 0) throw new ApiError("version not found", 404, "not_found");
          const cur = state.versions[idx] as ContentVersion;
          const updated: ContentVersion = {
            ...cur,
            ...(input.note !== undefined ? { note: input.note } : {}),
            ...(input.design !== undefined ? { design: input.design } : {}),
            slides: cur.slides.map((s, i) => ({
              ...s,
              renderedAssetId:
                input.renderedAssetIds !== undefined
                  ? (input.renderedAssetIds[i] ?? null)
                  : s.renderedAssetId,
              layers: input.layouts !== undefined ? (input.layouts[i] ?? null) : (s.layers ?? null),
            })),
            updatedAt: NOW,
          };
          state.versions[idx] = updated;
          return updated;
        },
      },
    },
    assets: {
      list: async (query?: { brandId?: string; kind?: string; source?: string; q?: string }) => ({
        items: state.assetRecords
          .map(withAnalysis)
          .filter(
            (a) =>
              (!query?.brandId || a.brandId === query.brandId) &&
              (!query?.kind || a.kind === query.kind) &&
              (!query?.source || a.source === query.source) &&
              (!query?.q || assetMatchesQuery(a, query.q)),
          ),
        nextCursor: null,
      }),
      similar: async (id: string, query?: { limit?: number }) => {
        const own = state.analyses.get(id)?.featurePrint;
        if (!own) {
          return { assetId: id, items: [], note: "Bu görsel henüz okunmadı." };
        }
        const target = decodeFeaturePrint(own.data);
        const self = state.assetRecords.find((a) => a.id === id);
        const items = state.assetRecords
          .filter((a) => a.id !== id && a.brandId === self?.brandId)
          .map((a) => {
            const fp = state.analyses.get(a.id)?.featurePrint;
            const distance = fp ? featureDistance(target, decodeFeaturePrint(fp.data)) : Infinity;
            return { asset: withAnalysis(a), distance, similarity: featureSimilarity(distance) };
          })
          .filter((i) => Number.isFinite(i.distance))
          .sort((x, y) => x.distance - y.distance)
          .slice(0, query?.limit ?? 12);
        return { assetId: id, items, note: null };
      },
      backfillAnalysis: async (input?: unknown) => {
        state.backfills.push(input ?? {});
        return { pending: 0, queued: false, jobId: null };
      },
      get: async (id: string) => {
        const a = state.assetRecords.find((x) => x.id === id);
        if (!a) throw new ApiError("asset not found", 404, "not_found");
        return a;
      },
      contentUrl: (id: string) => `http://fake/api/assets/${encodeURIComponent(id)}/content`,
      upload: async (input: {
        brandId: string;
        kind?: string;
        source?: string;
        width?: number;
        height?: number;
        durationMs?: number;
        filename?: string;
        file: Blob;
      }) => {
        const bytes = new Uint8Array(await input.file.arrayBuffer());
        const id = `asset_gen_${state.uploads.length + 1}`;
        state.uploads.push({
          brandId: input.brandId,
          ...(input.kind ? { kind: input.kind } : {}),
          ...(input.source ? { source: input.source } : {}),
          ...(input.width ? { width: input.width } : {}),
          ...(input.height ? { height: input.height } : {}),
          bytes: bytes.byteLength,
        });
        state.assets.set(id, { bytes, contentType: input.file.type });
        const assetRecord: Asset = {
          id,
          brandId: input.brandId,
          kind: (input.kind as Asset["kind"]) ?? "image",
          source: (input.source as Asset["source"]) ?? "generated",
          objectKey: `brands/${input.brandId}/${id}`,
          mimeType: input.file.type || "application/octet-stream",
          bytes: bytes.byteLength,
          sha256: "0".repeat(64),
          width: input.width ?? null,
          height: input.height ?? null,
          durationMs: input.durationMs ?? null,
          originalFilename: input.filename ?? null,
          createdAt: NOW,
        };
        state.assetRecords.push(assetRecord);
        return assetRecord;
      },
      delete: async (id: string) => {
        state.assetDeletes.push(id);
        const at = state.assetRecords.findIndex((a) => a.id === id);
        if (at < 0) throw new ApiError("asset not found", 404, "not_found");
        state.assetRecords.splice(at, 1);
        state.assets.delete(id);
      },
    },
    approvals: {
      get: async (id: string): Promise<ApprovalRequest> => {
        const found = state.approvalRecords.find((a) => a.id === id);
        if (!found) throw new ApiError("approval request not found", 404, "not_found");
        return found;
      },
      approve: async (id: string, input: { assetId?: string } = {}) => {
        state.approvalApproves.push({ id, assetId: input.assetId });
        return { approval: { id, status: "approved" }, content: null, product: null, job: null };
      },
    },
    workerApprovals: {
      create: async (input: ApprovalCreate): Promise<ApprovalRequest> => {
        state.approvalCreates.push(input);
        const id = `apr_${state.approvalCreates.length}`;
        return {
          id,
          brandId: input.brandId,
          contentId: input.contentId ?? null,
          productId: input.productId ?? null,
          conversationId: input.conversationId ?? null,
          messageId: input.messageId ?? (input.chatMessage ? `msg_${id}` : null),
          kind: input.kind,
          assetIds: input.assetIds,
          checkReport: input.checkReport
            ? {
                passed: input.checkReport.passed,
                items: (input.checkReport.items ?? []).map((i) => ({ ...i, note: i.note ?? "" })),
                summary: input.checkReport.summary ?? "",
              }
            : null,
          status: "pending",
          slotId: input.slotId ?? null,
          replacesAssetId: input.replacesAssetId ?? null,
          approvedAssetId: null,
          sourceJobId: input.sourceJobId ?? null,
          regenerateJobId: null,
          canRegenerate: Boolean(input.request),
          decisionNote: null,
          createdAt: NOW,
          updatedAt: NOW,
          decidedAt: null,
        };
      },
    },
    workerAssets: {
      /** Pictures without an analysis (or `partial` ones when asked), with keyset cursor pagination. */
      pending: async (query?: {
        brandId?: string;
        limit?: number;
        includePartial?: string;
        cursor?: string;
      }) => {
        const candidates = state.assetRecords
          .filter((a) => a.kind === "image" || a.kind === "logo")
          .filter((a) => !query?.brandId || a.brandId === query.brandId);
        const afterCursor = query?.cursor
          ? (() => {
              const idx = candidates.findIndex((a) => a.id === query.cursor);
              return idx >= 0 ? candidates.slice(idx + 1) : [];
            })()
          : candidates;
        const matching = afterCursor.filter((a) => {
          const stored = state.analyses.get(a.id);
          return !stored || (query?.includePartial === "true" && stored.status === "partial");
        });
        const limit = query?.limit ?? 20;
        const slice = matching.slice(0, limit);
        const nextCursor = matching.length > limit ? (slice.at(-1)?.id ?? null) : null;
        return {
          items: slice.map(withAnalysis),
          nextCursor,
        };
      },
      putAnalysis: async (id: string, input: AssetAnalysisPut) => {
        const a = state.assetRecords.find((x) => x.id === id);
        if (!a) throw new ApiError("asset not found", 404, "not_found");
        state.analyses.set(id, input);
        return withAnalysis(a);
      },
    },
    conversations: {
      update: async (
        id: string,
        input: { brandId?: string; title?: string; status?: "active" | "archived" },
      ) => {
        state.conversationUpdates.push({ id, input });
        if (state.context && state.context.conversation.id === id) {
          if (input.brandId !== undefined) state.context.conversation.brandId = input.brandId;
          if (input.title !== undefined) state.context.conversation.title = input.title;
          if (input.status !== undefined) state.context.conversation.status = input.status;
          return state.context.conversation;
        }
        return {
          id,
          brandId: input.brandId ?? null,
          title: input.title ?? "",
          status: input.status ?? "active",
          activeRunId: null,
          lastSeq: 0,
          lastActivityAt: NOW,
          createdAt: NOW,
          updatedAt: NOW,
        };
      },
      aliases: {
        list: async (conversationId: string) => ({
          items: state.aliases.get(conversationId) ?? [],
        }),
      },
    },
  };

  function publishingState(): FakePublishingState {
    state.publishing ??= {
      now: NOW,
      maxLatenessMs: 2 * 3600_000,
      claims: [],
      states: new Map(),
      saves: [],
      claimedAt: new Map(),
      failSaves: 0,
    };
    return state.publishing;
  }
  // Local mode by default (no cloud publisher); tests replace it to configure one.
  (client as Record<string, unknown>).workerPublishing = {
    config: async () => ({
      cloud: null,
      syncRequestedAt: null,
      maxLatenessMs: publishingState().maxLatenessMs,
    }),
    report: async () => ({ cloud: null, syncRequestedAt: null }),
  };

  // --- comments and performance (engagement-tools.ts) ---------------------------------------
  function engagementState(): FakeEngagementState {
    state.engagement ??= {
      threads: [],
      calls: [],
      brandPerformance: new Map(),
      bestTimes: new Map(),
      summaries: new Map(),
      contentPerformance: new Map(),
    };
    return state.engagement;
  }
  const findThread = (id: string): CommentThread => {
    const t = engagementState().threads.find((x) => x.id === id);
    if (!t) throw new ApiError("comment not found", 404, "not_found");
    return t;
  };
  const engagementJob = (type: string, payload: Record<string, unknown>): Job => {
    const job: Job = {
      id: `job_created_${state.jobs.length + 1}`,
      type,
      status: "queued",
      payload,
      createdAt: NOW,
      updatedAt: NOW,
    } as Job;
    state.jobs.push(job);
    return job;
  };
  const noData = (what: string) => new ApiError(`${what} not found`, 404, "not_found");
  (client as Record<string, unknown>).comments = {
    list: async (query: CommentListQuery = {}) => {
      const e = engagementState();
      e.calls.push(["list", null, query]);
      const items = e.threads.filter(
        (t) =>
          (!query.brandId || t.brandId === query.brandId) &&
          (!query.contentId || t.contentId === query.contentId) &&
          (query.filter !== "unread" || t.readAt === null) &&
          (query.filter !== "unanswered" || !t.answered),
      );
      return { items: items.slice(0, Number(query.limit ?? 50)), nextCursor: null };
    },
    get: async (id: string) => findThread(id),
    summary: async (query: { brandId?: string } = {}) => {
      const e = engagementState();
      e.calls.push(["summary", null, query]);
      const ts = e.threads.filter((t) => !query.brandId || t.brandId === query.brandId);
      const brandIds = [...new Set(ts.map((t) => t.brandId))];
      return {
        unread: ts.filter((t) => t.readAt === null).length,
        brands: brandIds.map((brandId) => ({
          brandId,
          unread: ts.filter((t) => t.brandId === brandId && t.readAt === null).length,
          unanswered: ts.filter((t) => t.brandId === brandId && !t.answered).length,
        })),
        contents: [],
        lastSyncAt: NOW,
        needsReconnect: [],
      };
    },
    reply: async (id: string, input: { text: string }) => {
      const t = findThread(id);
      engagementState().calls.push(["reply", id, input]);
      t.answered = true;
      t.pendingAction = {
        id: `cact_${engagementState().calls.length}`,
        kind: "reply",
        status: "pending",
        text: input.text,
        error: null,
        createdAt: NOW,
        updatedAt: NOW,
      };
      return t;
    },
    moderate: async (id: string, input: { action: "hide" | "unhide" | "delete" }) => {
      const t = findThread(id);
      engagementState().calls.push(["moderate", id, input]);
      t.pendingAction = {
        id: `cact_${engagementState().calls.length}`,
        kind: input.action,
        status: "pending",
        text: null,
        error: null,
        createdAt: NOW,
        updatedAt: NOW,
      };
      return t;
    },
    retryAction: async (id: string) => {
      const t = findThread(id);
      if (t.pendingAction?.status !== "failed") {
        throw new ApiError("Yeniden denenecek bir işlem yok.", 409, "conflict");
      }
      engagementState().calls.push(["retry", id, null]);
      t.pendingAction = { ...t.pendingAction, status: "pending", error: null };
      return t;
    },
    read: async (input: {
      ids?: string[];
      brandId?: string;
      contentId?: string;
      unread?: boolean;
    }) => {
      const e = engagementState();
      e.calls.push(["read", null, input]);
      const hit = e.threads.filter((t) =>
        input.ids
          ? input.ids.includes(t.id)
          : (!input.brandId || t.brandId === input.brandId) &&
            (!input.contentId || t.contentId === input.contentId),
      );
      for (const t of hit) t.readAt = input.unread ? null : NOW;
      return { updated: hit.length };
    },
    suggest: async (id: string, input: { instruction?: string } = {}) => {
      findThread(id);
      engagementState().calls.push(["suggest", id, input]);
      return engagementJob("comments.suggest", { commentId: id, ...input });
    },
    sync: async (input: { brandId?: string } = {}) => {
      engagementState().calls.push(["sync", null, input]);
      return engagementJob("comments.sync", input);
    },
  };
  (client as Record<string, unknown>).insights = {
    brand: async (brandId: string, query: unknown) => {
      engagementState().calls.push(["insights.brand", brandId, query]);
      const p = engagementState().brandPerformance.get(brandId);
      if (!p) throw noData("performance");
      return p;
    },
    bestTimes: async (brandId: string, query: unknown) => {
      engagementState().calls.push(["insights.bestTimes", brandId, query]);
      const b = engagementState().bestTimes.get(brandId);
      if (!b) throw noData("best times");
      return b;
    },
    summary: async (brandId: string, query: unknown) => {
      engagementState().calls.push(["insights.summary", brandId, query]);
      const s = engagementState().summaries.get(brandId);
      if (!s) throw noData("summary");
      return s;
    },
    sync: async (input: { brandId?: string; contentId?: string } = {}) => {
      engagementState().calls.push(["insights.sync", null, input]);
      return engagementJob("insights.sync", input);
    },
  };
  (client.contents as Record<string, unknown>).performance = async (id: string) => {
    engagementState().calls.push(["contents.performance", id, null]);
    const p = engagementState().contentPerformance.get(id);
    if (!p) throw noData("content performance");
    return p;
  };

  installContentMediaFakes(client as unknown as Record<string, Record<string, unknown>>, state);

  installBrandAdminFakes(client as unknown as Record<string, Record<string, unknown>>, state);

  const api: StudioApi = {
    client: client as unknown as ApiClient,
    baseUrl: "http://fake",
    async downloadAsset(assetId) {
      const a = state.assets.get(assetId);
      if (!a) throw new ApiError(`asset ${assetId}: HTTP 404`, 404);
      return { bytes: a.bytes, contentType: a.contentType };
    },
  };
  return { api, state };
}

// --- Brand administration, plan items and schedules (brand-admin-tools.ts) ------------------------

export interface FakeBrandAdminState {
  skillVersions: BrandSkillVersion[];
  brandUpdates: { id: string; input: Record<string, unknown> }[];
  productDeletes: string[];
  users: BrandUser[];
  /** Answer 403 on the brand-user routes (the API refuses the worker token there). */
  usersForbidden: boolean;
  userCreates: { brandId: string; input: Record<string, unknown> }[];
  invites: { brandId: string; userId: string }[];
  planRejects: { id: string; reason?: string }[];
  planItemAdds: { id: string; input: Record<string, unknown> }[];
  planItemRemoves: { id: string; itemId: string }[];
  scheduleCancels: string[];
  scheduleUpdates: { id: string; scheduledAt: string }[];
  preflights: Record<string, unknown>[];
  planningSettings: Map<string, { sectorTags: string[]; disabledCategories: string[] }>;
  seriesSettings: Map<
    string,
    { disabledFamilies: string[]; rhythm: string; customGrounds: string[] }
  >;
  aiCaps: Map<string, number | null>;
  locations: Map<string, { id: string; name: string }[]>;
  overrides: { year: number; ramazanBayrami: string | null; kurbanBayrami: string | null }[];
  profileUpdates: { brandId: string; version: number; input: Record<string, unknown> }[];
}

export function emptyBrandAdminState(): FakeBrandAdminState {
  return {
    skillVersions: [],
    brandUpdates: [],
    productDeletes: [],
    users: [],
    usersForbidden: false,
    userCreates: [],
    invites: [],
    planRejects: [],
    planItemAdds: [],
    planItemRemoves: [],
    scheduleCancels: [],
    scheduleUpdates: [],
    preflights: [],
    planningSettings: new Map(),
    seriesSettings: new Map(),
    aiCaps: new Map(),
    locations: new Map(),
    overrides: [],
    profileUpdates: [],
  };
}

function installBrandAdminFakes(
  client: Record<string, Record<string, unknown>>,
  state: FakeApiState,
): void {
  const a = state.brandAdmin;
  const notFound = (what: string) => new ApiError(`${what} not found`, 404, "not_found");
  const forbidden = () => {
    if (a.usersForbidden) throw new ApiError("only the owner", 403, "forbidden");
  };
  const ensure = (key: string) => {
    client[key] ??= {};
    return client[key] as Record<string, unknown>;
  };
  const skillAt = (brandId: string, skillId: string) => {
    const i = state.skills.findIndex((x) => x.brandId === brandId && x.id === skillId);
    if (i < 0) throw notFound("skill");
    return i;
  };
  const addVersion = (s: BrandSkill, origin: BrandSkill["origin"], note = "") =>
    a.skillVersions.push({
      id: `skv_${a.skillVersions.length + 1}`,
      skillId: s.id,
      brandId: s.brandId,
      version: s.version,
      name: s.name,
      description: s.description,
      body: s.body,
      origin,
      note,
      jobId: null,
      createdAt: NOW,
    });
  const versionsOf = (skillId: string) => {
    const s = state.skills.find((x) => x.id === skillId);
    if (s && !a.skillVersions.some((v) => v.skillId === skillId && v.version === s.version)) {
      addVersion(s, s.origin);
    }
    return a.skillVersions.filter((v) => v.skillId === skillId);
  };

  const skills = ensure("brandSkills");
  const createSkill = skills.create as (b: string, i: unknown) => Promise<BrandSkill>;
  Object.assign(skills, {
    create: async (brandId: string, raw: unknown) => {
      const created = await createSkill(brandId, raw);
      addVersion(created, created.origin);
      return created;
    },
    get: async (brandId: string, skillId: string) => state.skills[skillAt(brandId, skillId)],
    update: async (brandId: string, skillId: string, input: Record<string, unknown>) => {
      const i = skillAt(brandId, skillId);
      const before = state.skills[i] as BrandSkill;
      versionsOf(skillId);
      const textChanged = ["name", "description", "body"].some(
        (k) => input[k] !== undefined && input[k] !== before[k as keyof BrandSkill],
      );
      const next: BrandSkill = {
        ...before,
        ...(input.name !== undefined ? { name: input.name as string } : {}),
        ...(input.description !== undefined ? { description: input.description as string } : {}),
        ...(input.body !== undefined ? { body: input.body as string } : {}),
        ...(input.enabled !== undefined ? { enabled: input.enabled as boolean } : {}),
        version: textChanged ? before.version + 1 : before.version,
        origin: textChanged ? "manual" : before.origin,
        updatedAt: NOW,
      };
      state.skills[i] = next;
      if (textChanged) addVersion(next, "manual", (input.note as string) ?? "");
      return next;
    },
    versions: {
      list: async (_brandId: string, skillId: string) => ({
        items: [...versionsOf(skillId)].sort((x, y) => y.version - x.version),
        nextCursor: null,
      }),
      get: async (_brandId: string, skillId: string, version: number) => {
        const v = versionsOf(skillId).find((x) => x.version === version);
        if (!v) throw notFound("skill version");
        return v;
      },
      restore: async (brandId: string, skillId: string, version: number) => {
        const i = skillAt(brandId, skillId);
        const v = versionsOf(skillId).find((x) => x.version === version);
        if (!v) throw notFound("skill version");
        const before = state.skills[i] as BrandSkill;
        const next: BrandSkill = {
          ...before,
          name: v.name,
          description: v.description,
          body: v.body,
          version: before.version + 1,
          origin: "restore",
          updatedAt: NOW,
        };
        state.skills[i] = next;
        addVersion(next, "restore", `v${version}`);
        return next;
      },
    },
  });

  Object.assign(ensure("brandProfiles"), {
    update: async (brandId: string, version: number, input: Record<string, unknown>) => {
      const i = state.profileHistory.findIndex(
        (p) => p.brandId === brandId && p.version === version,
      );
      if (i < 0) throw notFound("profile");
      const p = state.profileHistory[i] as BrandProfile;
      if (p.status !== "draft") throw conflict("only drafts can be edited");
      a.profileUpdates.push({ brandId, version, input });
      const next = { ...p, ...input, updatedAt: NOW } as BrandProfile;
      state.profileHistory[i] = next;
      return next;
    },
  });

  Object.assign(ensure("brands"), {
    update: async (id: string, input: Record<string, unknown>) => {
      const i = state.brands.findIndex((b) => b.id === id);
      if (i < 0) throw notFound("brand");
      a.brandUpdates.push({ id, input });
      const next = { ...(state.brands[i] as Brand), ...input, updatedAt: NOW } as Brand;
      state.brands[i] = next;
      return next;
    },
  });

  Object.assign(ensure("brandProducts"), {
    delete: async (brandId: string, productId: string) => {
      const i = state.products.findIndex((p) => p.brandId === brandId && p.id === productId);
      if (i < 0) throw notFound("product");
      state.products.splice(i, 1);
      a.productDeletes.push(productId);
    },
  });

  const invite = () => ({ token: `sui_${"x".repeat(40)}`, expiresAt: "2026-11-23T10:00:00.000Z" });
  Object.assign(ensure("brandUsers"), {
    list: async (brandId: string) => {
      forbidden();
      return { items: a.users.filter((u) => u.brandIds.includes(brandId)) };
    },
    create: async (brandId: string, input: Record<string, unknown>) => {
      forbidden();
      if ("password" in input) throw new Error("the chat never sets a password");
      a.userCreates.push({ brandId, input });
      const user = {
        id: `user_${a.users.length + 1}`,
        tenantId: "tenant_1",
        email: (input.email as string) ?? null,
        username: (input.username as string) ?? null,
        name: input.name as string,
        role: input.role as BrandUser["role"],
        roleLabel: input.role === "client" ? "Müşteri" : "Admin",
        status: "invited",
        brandIds: [brandId],
        createdAt: NOW,
        updatedAt: NOW,
      } as BrandUser;
      a.users.push(user);
      return { user, invite: invite() };
    },
    invite: async (brandId: string, userId: string) => {
      forbidden();
      const user = a.users.find((u) => u.id === userId && u.brandIds.includes(brandId));
      if (!user) throw notFound("user");
      a.invites.push({ brandId, userId });
      return { user, invite: invite() };
    },
    aiSpend: async (brandId: string) => {
      forbidden();
      const cap = a.aiCaps.get(brandId) ?? null;
      const totals = { usd: 0, calls: 0 };
      return {
        brandId,
        currency: "USD",
        today: totals,
        month: totals,
        monthlyCapUsd: cap,
        remainingUsd: cap,
        usedPercent: cap === null ? null : 0,
        warning: false,
        exhausted: false,
        dayStart: NOW,
        monthStart: NOW,
      };
    },
    setAiCap: async (brandId: string, input: { monthlyUsd: number | null }) => {
      forbidden();
      a.aiCaps.set(brandId, input.monthlyUsd);
      return (client.brandUsers as { aiSpend: (b: string) => Promise<unknown> }).aiSpend(brandId);
    },
  });

  const planning = ensure("planning");
  Object.assign(planning, {
    settings: async (brandId: string) => ({
      brandId,
      sectorTags: [],
      disabledCategories: [],
      suggestedTags: [],
      updatedAt: null,
      ...a.planningSettings.get(brandId),
    }),
    putSettings: async (
      brandId: string,
      input: { sectorTags: string[]; disabledCategories: string[] },
    ) => {
      a.planningSettings.set(brandId, input);
      return { brandId, ...input, suggestedTags: [], updatedAt: NOW };
    },
    overrides: async () => ({ overrides: a.overrides, updatedAt: null }),
    putOverrides: async (input: { overrides: FakeBrandAdminState["overrides"] }) => {
      a.overrides = input.overrides;
      return { overrides: input.overrides, updatedAt: NOW };
    },
  });

  Object.assign(ensure("brandSeries"), {
    get: async (brandId: string) => ({
      brandId,
      profile: null,
      settings: a.seriesSettings.get(brandId) ?? {
        disabledFamilies: [],
        rhythm: "auto",
        customGrounds: [],
      },
      next: null,
      updatedAt: null,
    }),
    putSettings: async (
      brandId: string,
      input: FakeBrandAdminState["seriesSettings"] extends Map<string, infer V> ? V : never,
    ) => {
      a.seriesSettings.set(brandId, input);
      return { brandId, profile: null, settings: input, next: null, updatedAt: NOW };
    },
    refresh: async (brandId: string) =>
      (client.jobs as { create: (i: JobCreate) => Promise<Job> }).create({
        type: "brand.series_profile",
        brandId,
        payload: {},
      }),
  });

  Object.assign(ensure("publishLocations"), {
    list: async (brandId: string) => ({ items: a.locations.get(brandId) ?? [] }),
    add: async (brandId: string, input: { id: string; name: string }) => {
      const list = [...(a.locations.get(brandId) ?? []).filter((l) => l.id !== input.id), input];
      a.locations.set(brandId, list);
      return { items: list };
    },
    remove: async (brandId: string, locationId: string) => {
      const list = (a.locations.get(brandId) ?? []).filter((l) => l.id !== locationId);
      a.locations.set(brandId, list);
      return { items: list };
    },
  });

  const planAt = (id: string) => {
    const p = state.storedPlans.get(id);
    if (!p) throw notFound("plan");
    return p;
  };
  Object.assign(ensure("plans"), {
    reject: async (id: string, input: { reason?: string } = {}) => {
      const p = planAt(id);
      a.planRejects.push({ id, ...input });
      const next: Plan = { ...p, status: "rejected", decidedAt: NOW };
      state.storedPlans.set(id, next);
      return next;
    },
    addItem: async (id: string, input: Record<string, unknown>) => {
      const p = planAt(id);
      a.planItemAdds.push({ id, input });
      const item = {
        id: `item_added_${a.planItemAdds.length}`,
        planId: id,
        position: p.items.length,
        date: null,
        brief: "",
        pillar: null,
        hook: null,
        imageSlot: "none",
        imageBrief: null,
        productIds: [],
        imageView: null,
        similar: [],
        contentId: null,
        generation: null,
        createdAt: NOW,
        updatedAt: NOW,
        ...input,
        status: p.status === "accepted" ? "accepted" : "proposed",
      } as unknown as Plan["items"][number];
      const next: Plan = { ...p, revision: p.revision + 1, items: [...p.items, item] };
      state.storedPlans.set(id, next);
      return next;
    },
    removeItem: async (id: string, itemId: string) => {
      const p = planAt(id);
      if (!p.items.some((i) => i.id === itemId)) throw notFound("plan item");
      a.planItemRemoves.push({ id, itemId });
      const next: Plan = {
        ...p,
        revision: p.revision + 1,
        items: p.items.filter((i) => i.id !== itemId),
      };
      state.storedPlans.set(id, next);
      return { plan: next, trashedContentId: null };
    },
  });

  const scheduleAt = (id: string) => {
    const i = state.schedules.findIndex((x) => x.id === id);
    if (i < 0) throw notFound("schedule");
    return i;
  };
  const schedules = ensure("schedules");
  Object.assign(schedules, {
    list: async (query: { brandId?: string; status?: string; contentId?: string } = {}) => ({
      items: state.schedules.filter(
        (s) =>
          (!query.brandId || s.brandId === query.brandId) &&
          (!query.status || s.status === query.status) &&
          (!query.contentId || s.contentId === query.contentId),
      ),
      nextCursor: null,
    }),
    cancel: async (id: string) => {
      const i = scheduleAt(id);
      a.scheduleCancels.push(id);
      const next: Schedule = {
        ...(state.schedules[i] as Schedule),
        status: "cancelled",
        cancelledAt: NOW,
      };
      state.schedules[i] = next;
      return next;
    },
    update: async (id: string, input: { scheduledAt: string }) => {
      const i = scheduleAt(id);
      a.scheduleUpdates.push({ id, scheduledAt: input.scheduledAt });
      const next: Schedule = {
        ...(state.schedules[i] as Schedule),
        scheduledAt: input.scheduledAt,
      };
      state.schedules[i] = next;
      return next;
    },
    preflight: async (input: Record<string, unknown>) => {
      a.preflights.push(input);
      const content = state.contents.get(input.contentId as string);
      const approved = content?.status === "approved";
      return {
        mode: "local",
        ok: approved,
        errors: approved
          ? []
          : [{ code: "not_approved", path: "content", message: "Post onaylı değil." }],
        targets: state.socialAccounts
          .filter((s) => s.brandId === content?.brandId)
          .map((s) => ({
            socialAccountId: s.id,
            platform: s.platform,
            handle: s.handle,
            kind: `${s.platform}.image`,
            ok: true,
            errors: [],
            warnings: [],
          })),
      };
    },
  });
}

// --- posts / media / music management (content-media-tools.ts) ----------------------------------

export interface ContentMediaFakeState {
  /** `contents.delete` calls; a set message makes the next delete a 409 with it. */
  contentDeletes: string[];
  contentDeleteRefusal: string | null;
  contentRestores: string[];
  duplicates: { id: string; title: string | undefined }[];
  versionRestores: { contentId: string; version: number; note: string | undefined }[];
  /** Customer shares by content id. */
  shares: Map<string, Record<string, unknown>>;
  shareSends: { contentId: string; input: Record<string, unknown> }[];
  withdrawals: string[];
  verbalApprovals: { contentId: string; input: Record<string, unknown> }[];
  templates: Map<string, Record<string, unknown>>;
  templateCreates: Record<string, unknown>[];
  templateUpdates: { id: string; input: Record<string, unknown> }[];
  templateDeletes: string[];
  /** Assets `assets.delete` moved to the trash (restorable here). */
  trashedAssets: Asset[];
  assetUsages: Map<string, { blocking: boolean; label: string }[]>;
  assetRestores: string[];
  music: Record<string, unknown>[];
  musicGenerationEnabled: boolean;
  musicUpdates: { id: string; input: Record<string, unknown> }[];
  musicDeletes: string[];
  musicGenerates: Record<string, unknown>[];
}

function installContentMediaFakes(
  client: Record<string, Record<string, unknown>>,
  state: FakeApiState,
): void {
  state.contentMedia ??= {
    contentDeletes: [],
    contentDeleteRefusal: null,
    contentRestores: [],
    duplicates: [],
    versionRestores: [],
    shares: new Map(),
    shareSends: [],
    withdrawals: [],
    verbalApprovals: [],
    templates: new Map(),
    templateCreates: [],
    templateUpdates: [],
    templateDeletes: [],
    trashedAssets: [],
    assetUsages: new Map(),
    assetRestores: [],
    music: [],
    musicGenerationEnabled: false,
    musicUpdates: [],
    musicDeletes: [],
    musicGenerates: [],
  };
  const cm = state.contentMedia;
  const notFound = (what: string) => new ApiError(`${what} not found`, 404, "not_found");
  const contents = client.contents as Record<string, unknown>;
  const content = (id: string) => {
    const c = state.contents.get(id);
    if (!c) throw notFound("content");
    return c;
  };

  const baseList = contents.list as (q?: Record<string, unknown>) => Promise<{ items: Content[] }>;
  contents.list = async (query?: Record<string, unknown>) => {
    const page = await baseList(query);
    const deleted = (query?.deleted as string | undefined) ?? "exclude";
    const items = page.items.filter((c) =>
      deleted === "only" ? Boolean(c.deletedAt) : deleted === "include" ? true : !c.deletedAt,
    );
    return { items, nextCursor: null };
  };
  contents.delete = async (id: string) => {
    const c = content(id);
    cm.contentDeletes.push(id);
    if (cm.contentDeleteRefusal) throw conflict(cm.contentDeleteRefusal);
    state.contents.set(id, { ...c, deletedAt: NOW });
  };
  contents.restore = async (id: string) => {
    const c = content(id);
    cm.contentRestores.push(id);
    const restored: Content = { ...c, deletedAt: null };
    state.contents.set(id, restored);
    return restored;
  };
  contents.duplicate = async (id: string, input: { title?: string } = {}) => {
    const c = content(id);
    cm.duplicates.push({ id, title: input.title });
    const copy: Content = {
      ...c,
      id: `cnt_copy_${cm.duplicates.length}`,
      title: input.title ?? `${c.title} (kopya)`,
      status: "draft",
      approval: null,
    };
    state.contents.set(copy.id, copy);
    return copy;
  };
  const versions = contents.versions as Record<string, unknown>;
  versions.restore = async (contentId: string, version: number, input: { note?: string } = {}) => {
    content(contentId);
    const from = state.versions.find((v) => v.contentId === contentId && v.version === version);
    if (!from) throw notFound("version");
    cm.versionRestores.push({ contentId, version, note: input.note });
    const next = state.versions.filter((v) => v.contentId === contentId).length + 1;
    const restored: ContentVersion = {
      ...from,
      id: `ver_${state.versions.length + 1}`,
      version: next,
      origin: "manual_edit",
      note: input.note ?? `v${version} geri yüklendi.`,
    };
    state.versions.push(restored);
    return restored;
  };

  const share = (contentId: string, extra: Record<string, unknown>) => {
    const c = content(contentId);
    const status = {
      contentId,
      brandId: c.brandId,
      versionId: c.currentVersion?.id ?? "ver_1",
      version: c.currentVersion?.version ?? 1,
      contentHash: c.currentVersion?.contentHash ?? "a".repeat(64),
      mode: "approval",
      state: "pending",
      title: null,
      message: null,
      sharedAt: NOW,
      sharedBy: "owner",
      decidedAt: null,
      decidedBy: null,
      stale: false,
      decisionSource: null,
      decisionNote: null,
      visible: true,
      ...extra,
    };
    cm.shares.set(contentId, status);
    return status;
  };
  client.clientShares = {
    get: async (contentId: string) => {
      const s = cm.shares.get(contentId);
      if (!s) throw notFound("client share");
      return s;
    },
    send: async (contentId: string, input: Record<string, unknown>) => {
      cm.shareSends.push({ contentId, input });
      return share(contentId, {
        mode: input.mode ?? "approval",
        title: input.title ?? null,
        message: input.message ?? null,
      });
    },
    withdraw: async (contentId: string) => {
      if (!cm.shares.has(contentId)) throw notFound("client share");
      cm.withdrawals.push(contentId);
      cm.shares.delete(contentId);
    },
    verbalApproval: async (contentId: string, input: Record<string, unknown> = {}) => {
      cm.verbalApprovals.push({ contentId, input });
      const before = cm.shares.get(contentId);
      return share(contentId, {
        ...(before ?? { visible: false }),
        state: "approved",
        decidedAt: NOW,
        decisionSource: "agency",
        decisionNote: input.note ?? null,
      });
    },
  };

  client.templates = {
    list: async (brandId: string) => ({
      items: [...cm.templates.values()].filter((t) => t.brandId === brandId),
      nextCursor: null,
    }),
    get: async (id: string) => {
      const t = cm.templates.get(id);
      if (!t) throw notFound("template");
      return t;
    },
    create: async (input: Record<string, unknown>) => {
      const c = content(String(input.contentId));
      if (c.status !== "approved" && c.status !== "published") {
        throw conflict("Yalnız onaylı ya da yayınlanmış bir post şablon olabilir.");
      }
      cm.templateCreates.push(input);
      const t = {
        id: `tpl_${cm.templateCreates.length}`,
        brandId: c.brandId,
        name: (input.name as string | undefined) ?? c.title,
        description: (input.description as string | undefined) ?? "",
        kind: "html",
        contentType: c.type,
        width: 1080,
        height: 1080,
        slideCount: 1,
        fields: [{ key: "headline", label: "Başlık", kind: "text" }],
      };
      cm.templates.set(t.id, t);
      return t;
    },
    update: async (id: string, input: Record<string, unknown>) => {
      const t = cm.templates.get(id);
      if (!t) throw notFound("template");
      cm.templateUpdates.push({ id, input });
      const updated = {
        ...t,
        ...(input.name !== undefined ? { name: input.name } : {}),
        ...(input.description !== undefined ? { description: input.description } : {}),
      };
      cm.templates.set(id, updated);
      return updated;
    },
    delete: async (id: string) => {
      if (!cm.templates.delete(id)) throw notFound("template");
      cm.templateDeletes.push(id);
    },
  };

  const assets = client.assets as Record<string, unknown>;
  const baseAssetList = assets.list as (
    q?: Record<string, unknown>,
  ) => Promise<{ items: Asset[]; nextCursor: null }>;
  assets.list = async (query?: Record<string, unknown>) => {
    if (query?.deleted === "only") {
      return {
        items: cm.trashedAssets.filter((a) => !query.brandId || a.brandId === query.brandId),
        nextCursor: null,
      };
    }
    return baseAssetList(query);
  };
  const baseAssetDelete = assets.delete as (id: string) => Promise<void>;
  assets.delete = async (id: string) => {
    if ((cm.assetUsages.get(id) ?? []).some((u) => u.blocking)) {
      state.assetDeletes.push(id);
      throw conflict("asset is in use");
    }
    const record = state.assetRecords.find((a) => a.id === id);
    await baseAssetDelete(id);
    if (record) cm.trashedAssets.push({ ...record, deletedAt: NOW });
  };
  assets.usage = async (id: string) => {
    const usages = (cm.assetUsages.get(id) ?? []).map((u) => ({
      kind: "content",
      contentId: null,
      version: null,
      productId: null,
      conversationId: null,
      ...u,
    }));
    return { assetId: id, usages, deletable: !usages.some((u) => u.blocking) };
  };
  assets.restore = async (id: string) => {
    const at = cm.trashedAssets.findIndex((a) => a.id === id);
    if (at < 0) throw notFound("asset");
    const [record] = cm.trashedAssets.splice(at, 1);
    const restored = { ...(record as Asset), deletedAt: null };
    state.assetRecords.push(restored);
    cm.assetRestores.push(id);
    return restored;
  };

  const track = (id: string) => {
    const t = cm.music.find((m) => m.id === id);
    if (!t) throw notFound("track");
    return t;
  };
  client.music = {
    list: async (query?: { brandId?: string; scope?: string }) => ({
      items: cm.music.filter((t) => {
        const scope = query?.scope ?? "all";
        if (scope === "global") return t.brandId === null;
        if (scope === "brand") return t.brandId === query?.brandId;
        return t.brandId === null || !query?.brandId || t.brandId === query.brandId;
      }),
      generationEnabled: cm.musicGenerationEnabled,
      canManageGlobal: true,
    }),
    get: async (id: string) => track(id),
    update: async (id: string, input: Record<string, unknown>) => {
      const t = track(id);
      cm.musicUpdates.push({ id, input });
      Object.assign(t, input);
      return t;
    },
    delete: async (id: string) => {
      track(id);
      cm.musicDeletes.push(id);
      cm.music = cm.music.filter((m) => m.id !== id);
    },
    generate: async (input: Record<string, unknown>) => {
      if (!cm.musicGenerationEnabled) throw conflict("Müzik üretimi kapalı.");
      cm.musicGenerates.push(input);
      const job: Job = {
        id: `job_music_${cm.musicGenerates.length}`,
        type: "music.generate",
        status: "queued",
        payload: input,
        createdAt: NOW,
        updatedAt: NOW,
      };
      state.jobs.push(job);
      return job;
    },
  };
}

/** The brand's grid as the API orders it (no schedules or plans in the fake). */
function fakeGrid(state: FakeApiState, brandId: string): GridOrder {
  const items = [...state.contents.values()]
    .filter((c) => c.brandId === brandId && !c.deletedAt)
    .sort((a, b) =>
      compareGridOrder(
        {
          id: a.id,
          gridPosition: a.gridPosition,
          day: null,
          createdAt: Date.parse(a.createdAt) || 0,
        },
        {
          id: b.id,
          gridPosition: b.gridPosition,
          day: null,
          createdAt: Date.parse(b.createdAt) || 0,
        },
      ),
    )
    .map((c) => ({
      id: c.id,
      type: c.type ?? "post",
      title: c.title,
      status: c.status,
      gridPosition: c.gridPosition ?? null,
    }));
  return { brandId, items };
}

function storeFakeGrid(state: FakeApiState, brandId: string, order: string[]): GridOrder {
  order.forEach((id, gridPosition) => {
    const c = state.contents.get(id);
    if (c) state.contents.set(id, { ...c, gridPosition });
  });
  state.gridWrites.push({ brandId, order });
  return fakeGrid(state, brandId);
}
