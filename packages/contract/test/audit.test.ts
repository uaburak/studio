import { describe, expect, it } from "vitest";
import {
  AUDIT_ACTIONS,
  AuditEntry,
  AuditLogQuery,
  createApiClient,
  DeviceSelfRevokeResult,
} from "../src/index.ts";

/* Audit log and device self-revoke (paket 1.3). */

const entry = {
  id: "0193a000-0000-7000-8000-000000000001",
  tenantId: "00000000-0000-7000-8000-000000000001",
  at: "2026-11-26T10:00:00.000Z",
  actor: { kind: "device", id: "d1", label: "Burak'ın iPhone'u" },
  action: "schedule.cancel",
  brandId: "b1",
  entityType: "schedule",
  entityId: "s1",
  detail: { contentId: "c1" },
};

function recordingFetch(body: unknown) {
  const calls: Array<{ url: string; method: string }> = [];
  const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
    calls.push({ url: String(input), method: init?.method ?? "GET" });
    return new Response(JSON.stringify(body), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  }) as typeof fetch;
  return { calls, fetchImpl };
}

describe("audit log contract", () => {
  it("parses an entry and refuses unknown actions and actor kinds", () => {
    expect(AuditEntry.parse(entry)).toEqual(entry);
    expect(AuditEntry.safeParse({ ...entry, action: "content.hack" }).success).toBe(false);
    expect(
      AuditEntry.safeParse({ ...entry, actor: { kind: "robot", id: null, label: null } }).success,
    ).toBe(false);
    expect(new Set(AUDIT_ACTIONS).size).toBe(AUDIT_ACTIONS.length);
  });

  it("pages with the shared limit and filters", () => {
    expect(AuditLogQuery.parse({})).toMatchObject({ limit: 20 });
    expect(AuditLogQuery.safeParse({ limit: 500 }).success).toBe(false);
    expect(AuditLogQuery.parse({ entityType: "content", entityId: "c1" })).toMatchObject({
      entityType: "content",
      entityId: "c1",
    });
  });

  it("is read by the typed client", async () => {
    const { calls, fetchImpl } = recordingFetch({ items: [entry], nextCursor: null });
    const client = createApiClient({ baseUrl: "http://mac", fetch: fetchImpl });
    const page = await client.auditLog.list({ brandId: "b1", action: "schedule.cancel" });
    expect(page.items[0]?.action).toBe("schedule.cancel");
    expect(calls[0]?.url).toBe("http://mac/api/audit-log?brandId=b1&action=schedule.cancel");
  });
});

describe("device self-revoke contract", () => {
  it("answers { ok: true } and the client posts to /api/devices/self/revoke", async () => {
    expect(DeviceSelfRevokeResult.safeParse({ ok: false }).success).toBe(false);
    const { calls, fetchImpl } = recordingFetch({ ok: true });
    const client = createApiClient({ baseUrl: "http://mac", fetch: fetchImpl });
    await expect(client.devices.revokeSelf()).resolves.toEqual({ ok: true });
    expect(calls[0]).toEqual({ url: "http://mac/api/devices/self/revoke", method: "POST" });
  });
});
