// The role audit of 2026-11-28 in the Mac app: an Admin's "Şimdi güncelle / yenile" for its own
// brand, the usage card showing the brand's spend (never the owner's 403 routes), no publishing
// nudge for an Admin, and the customer app on the contract's typed client.
import type { ApiClient, AuthMe, BrandAiSpend } from "@studio/contract";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, renderHook, screen } from "@testing-library/react";
import type { ReactNode } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { HostSnapshot } from "../../src/shared/ipc.ts";

const state = vi.hoisted(() => ({ host: null as unknown as HostSnapshot }));

vi.mock("../../src/renderer/state/studio.tsx", () => ({
  queryKeys: { brands: ["brands"], conversations: ["conversations"], accounts: ["accounts"] },
  isHostUp: () => true,
  useHost: () => state.host,
  useJobs: () => ({ jobs: [], presence: null, status: "open" }),
  useJobList: () => [],
  useConversationCache: () => null,
  useJobsController: () => null,
}));

import { UsageCard } from "../../src/renderer/components/chat/status-line.tsx";
import {
  type Access,
  accessOf,
  canSyncEngagement,
  LOCAL_ACCESS,
} from "../../src/renderer/features/access/access.ts";
import { AccessProvider } from "../../src/renderer/features/access/use-access.tsx";
import { createClientPortalApi } from "../../src/renderer/features/client/portal-api.ts";
import { usePublishingNudge } from "../../src/renderer/features/posts/data.ts";
import { ApiContext } from "../../src/renderer/lib/api.ts";
import { useAppStore } from "../../src/renderer/state/app-store.ts";

const T = "2026-11-28T10:00:00.000Z";

function me(role: "owner" | "member" | "client"): AuthMe {
  return {
    user: {
      id: `u-${role}`,
      tenantId: "00000000-0000-7000-8000-000000000001",
      email: `${role}@example.com`,
      name: role,
      role,
      status: "active",
      brandIds: role === "owner" ? [] : ["b1"],
      createdAt: T,
      updatedAt: T,
    },
    session: {
      id: "s1",
      deviceName: "Mac",
      platform: "macos",
      createdAt: T,
      lastSeenAt: T,
      expiresAt: T,
      current: true,
    },
    access: {
      role,
      roleLabel: { owner: "Süper admin", member: "Admin", client: "Müşteri" }[role],
      allBrands: role === "owner",
      brands: role === "owner" ? [] : [{ id: "b1", name: "MTM Agro" }],
      capabilities: (role === "owner"
        ? ["owner.settings", "studio"]
        : role === "member"
          ? ["studio", "brand.clients.manage", "brand.spend.read"]
          : ["client"]) as AuthMe["access"]["capabilities"],
    },
  };
}

const OWNER = accessOf(me("owner"), "owner");
const ADMIN = accessOf(me("member"), "member");
const CUSTOMER = accessOf(me("client"), "client");

function spend(over: Partial<BrandAiSpend> = {}): BrandAiSpend {
  return {
    brandId: "b1",
    currency: "USD",
    today: { costUsd: 1, calls: 1 },
    month: { costUsd: 42, calls: 10 },
    monthlyCapUsd: 50,
    remainingUsd: 8,
    usedPercent: 84,
    warning: true,
    exhausted: false,
    dayStart: T,
    monthStart: T,
    ...over,
  } as BrandAiSpend;
}

function providers(api: unknown, access: Access) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return ({ children }: { children: ReactNode }) => (
    <ApiContext.Provider value={api as ApiClient}>
      <QueryClientProvider client={client}>
        <AccessProvider value={access}>{children}</AccessProvider>
      </QueryClientProvider>
    </ApiContext.Provider>
  );
}

beforeEach(() => {
  state.host = {
    status: { kind: "running" },
    apiPort: null,
    lanPort: null,
    instance: null,
    lanUrls: [],
    tunnelUrl: null,
    tunnelNote: null,
    services: {},
    ownsChildren: true,
    cloud: {
      url: "https://studio.example.com",
      state: "connected",
      email: "a@example.com",
      detail: null,
      role: "member",
    },
  } as HostSnapshot;
  useAppStore.setState({ currentBrandId: "b1" });
});

describe("engagement sync by role", () => {
  it("the owner always; an Admin for its own brand; never a customer", () => {
    expect(canSyncEngagement(LOCAL_ACCESS)).toBe(true);
    expect(canSyncEngagement(OWNER, "x")).toBe(true);
    expect(canSyncEngagement(ADMIN, "b1")).toBe(true);
    expect(canSyncEngagement(ADMIN)).toBe(true);
    expect(canSyncEngagement(ADMIN, "b2")).toBe(false);
    expect(canSyncEngagement(ADMIN, null)).toBe(false);
    expect(canSyncEngagement(CUSTOMER, "b1")).toBe(false);
  });
});

describe("the usage card", () => {
  it("shows an Admin its brand's spend and cap, never the owner's routes", async () => {
    const api = {
      brandUsers: { aiSpend: vi.fn(async () => spend()) },
      ai: { spend: vi.fn(), preferences: vi.fn() },
    };
    render(<UsageCard presence={null} />, { wrapper: providers(api, ADMIN) });
    expect(await screen.findByText("$42.00")).toBeInTheDocument();
    expect(screen.getByText(/Yapay zekâ harcaması · MTM Agro/)).toBeInTheDocument();
    expect(screen.getByText("Aylık tavan $50.00")).toBeInTheDocument();
    expect(api.brandUsers.aiSpend).toHaveBeenCalledWith("b1", expect.anything());
    expect(api.ai.spend).not.toHaveBeenCalled();
    expect(api.ai.preferences).not.toHaveBeenCalled();
  });

  it("says when the brand's cap is used up", async () => {
    const api = { brandUsers: { aiSpend: vi.fn(async () => spend({ exhausted: true })) } };
    render(<UsageCard presence={null} />, { wrapper: providers(api, ADMIN) });
    expect(await screen.findByText(/doldu; yeni ücretli işler bekler/)).toBeInTheDocument();
  });

  it("keeps the owner's subscription card for the owner", () => {
    const api = { brandUsers: { aiSpend: vi.fn() }, ai: { spend: vi.fn(async () => null) } };
    render(<UsageCard presence={null} />, { wrapper: providers(api, OWNER) });
    expect(screen.getByText(/Kullanım limitlerin/)).toBeInTheDocument();
    expect(api.brandUsers.aiSpend).not.toHaveBeenCalled();
  });
});

describe("the publishing nudge after scheduling", () => {
  it("asks the worker only for the owner (an Admin's request would be 403)", () => {
    const requestSync = vi.fn(async () => ({}));
    const api = { publishing: { requestSync } };
    const admin = renderHook(() => usePublishingNudge(), { wrapper: providers(api, ADMIN) });
    admin.result.current();
    expect(requestSync).not.toHaveBeenCalled();
    const owner = renderHook(() => usePublishingNudge(), { wrapper: providers(api, OWNER) });
    owner.result.current();
    expect(requestSync).toHaveBeenCalledTimes(1);
  });
});

describe("the customer app's API", () => {
  it("goes through the contract's typed client to /api/client/* only", async () => {
    const seen: string[] = [];
    const doFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      seen.push(`${init?.method ?? "GET"} ${String(input)}`);
      const path = String(input);
      const body = path.startsWith("/api/client/brands")
        ? { items: [{ id: "b1", name: "MTM Agro", logoAssetId: null }] }
        : path.startsWith("/api/client/contents/")
          ? { error: { code: "not_found", message: "Bulunamadı." } }
          : { items: [], nextCursor: null };
      return new Response(JSON.stringify(body), {
        status: path.startsWith("/api/client/contents/") ? 404 : 200,
        headers: { "content-type": "application/json" },
      });
    }) as typeof fetch;
    const api = createClientPortalApi(doFetch);
    expect((await api.brands()).items[0]?.name).toBe("MTM Agro");
    await api.conversations.list({ brandId: "b1" });
    await expect(api.content("p1")).rejects.toMatchObject({ status: 404, code: "not_found" });
    expect(api.conversations.streamPath("c1", 4)).toBe(
      "/api/client/conversations/c1/stream?after=4",
    );
    expect(seen).toEqual([
      "GET /api/client/brands",
      "GET /api/client/conversations?brandId=b1",
      "GET /api/client/contents/p1",
    ]);
  });
});
