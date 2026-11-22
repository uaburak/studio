/**
 * Customer notes (müşteri paneli Faz 4): pulled notes are stored apart from Instagram comments,
 * answered and marked here, and handed back to the worker through the outbox.
 */
import { exports } from "cloudflare:workers";
import type {
  CustomerFeedbackList,
  CustomerFeedbackSummary,
  CustomerFeedbackThread,
  PortalComment,
  WorkerCustomerFeedbackOutbox,
} from "@studio/contract";
import { describe, expect, it } from "vitest";
import { api, BASE, createBrand, createContent, expectError } from "./helpers.ts";

const WORKER = { authorization: "Bearer test-worker-token", "CF-Connecting-IP": "127.0.0.1" };

async function worker<T = unknown>(method: string, path: string, body?: unknown) {
  const res = await exports.default.fetch(`${BASE}${path}`, {
    method,
    headers: { ...WORKER, ...(body !== undefined ? { "content-type": "application/json" } : {}) },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const text = await res.text();
  return { status: res.status, body: (text ? JSON.parse(text) : null) as T };
}

function note(
  over: Partial<PortalComment> & Pick<PortalComment, "id" | "brandId" | "postId">,
): PortalComment {
  return {
    parentId: null,
    authorKind: "customer",
    authorName: "Ayşe",
    body: "Logoyu büyütür müsünüz?",
    kind: "revision",
    status: "open",
    deleted: false,
    createdAt: "2026-11-22T10:00:00.000Z",
    updatedAt: "2026-11-22T10:00:00.000Z",
    ...over,
  };
}

describe("customer notes", () => {
  it("stores pulled notes, shows them per post and counts open revisions", async () => {
    const brand = await createBrand();
    const content = await createContent(brand.id);
    const n1 = note({ id: crypto.randomUUID(), brandId: brand.id, postId: content.id });
    const n2 = note({
      id: crypto.randomUUID(),
      brandId: brand.id,
      postId: content.id,
      kind: "comment",
      body: "Ne zaman paylaşılacak?",
      createdAt: "2026-11-22T11:00:00.000Z",
    });
    const reply = note({
      id: crypto.randomUUID(),
      brandId: brand.id,
      postId: content.id,
      parentId: n1.id,
      kind: "comment",
      body: "Bir de renk.",
    });
    const unknownBrand = note({ id: crypto.randomUUID(), brandId: "not-on-this-mac", postId: "x" });
    const stored = await worker("POST", "/api/worker/customer-feedback", {
      items: [n1, n2, reply, unknownBrand],
    });
    expect(stored.status).toBe(200);
    expect(stored.body).toEqual({ stored: 3, created: 3 });
    // Pulling the same notes again is harmless and announces nothing new.
    expect((await worker("POST", "/api/worker/customer-feedback", { items: [n1] })).body).toEqual({
      stored: 1,
      created: 0,
    });

    const list = await api<CustomerFeedbackList>(
      "GET",
      `/api/contents/${content.id}/customer-feedback`,
    );
    expect(list.status).toBe(200);
    expect(list.body.items.map((t) => t.id)).toEqual([n1.id, n2.id]);
    expect(list.body.items[0]?.replies.map((r) => r.body)).toEqual(["Bir de renk."]);

    const sum = await api<CustomerFeedbackSummary>(
      "GET",
      `/api/customer-feedback/summary?brandId=${brand.id}`,
    );
    expect(sum.body).toEqual({
      items: [{ contentId: content.id, brandId: brand.id, open: 2, revisions: 1 }],
      open: 2,
      revisions: 1,
    });

    // Instagram / Facebook comments are a separate inbox: nothing shows up there.
    const ig = await api<{ items: unknown[] }>("GET", `/api/comments?brandId=${brand.id}`);
    expect(ig.body.items ?? []).toEqual([]);
  });

  it("queues a reply and a status for the worker, and clears them once delivered", async () => {
    const brand = await createBrand();
    const content = await createContent(brand.id);
    const n1 = note({ id: crypto.randomUUID(), brandId: brand.id, postId: content.id });
    await worker("POST", "/api/worker/customer-feedback", { items: [n1] });

    const replied = await api<CustomerFeedbackThread>(
      "POST",
      `/api/customer-feedback/${n1.id}/reply`,
      {
        body: "Düzeltip gönderiyoruz.",
      },
    );
    expect(replied.status).toBe(200);
    expect(replied.body.status).toBe("seen"); // answering marks it seen
    expect(replied.body.replies).toHaveLength(1);
    expect(replied.body.replies[0]).toMatchObject({ authorKind: "studio", pending: true });

    const resolved = await api<CustomerFeedbackThread>(
      "POST",
      `/api/customer-feedback/${n1.id}/status`,
      {
        status: "resolved",
      },
    );
    expect(resolved.body).toMatchObject({ status: "resolved", pending: true });

    const box = await worker<WorkerCustomerFeedbackOutbox>(
      "GET",
      "/api/worker/customer-feedback/outbox",
    );
    const replyId = replied.body.replies[0]?.id as string;
    expect(box.body.replies).toContainEqual({
      id: replyId,
      parentId: n1.id,
      body: "Düzeltip gönderiyoruz.",
    });
    expect(box.body.statuses).toContainEqual({ id: n1.id, status: "resolved" });

    // A pull that still shows the old cloud status does not undo the owner's choice.
    await worker("POST", "/api/worker/customer-feedback", { items: [n1] });
    const still = await api<CustomerFeedbackList>(
      "GET",
      `/api/contents/${content.id}/customer-feedback`,
    );
    expect(still.body.items[0]?.status).toBe("resolved");

    expect(
      (
        await worker("POST", "/api/worker/customer-feedback/outbox/ack", {
          replyIds: [replyId],
          statuses: [{ id: n1.id, status: "resolved" }],
        })
      ).status,
    ).toBe(204);
    const after = await worker<WorkerCustomerFeedbackOutbox>(
      "GET",
      "/api/worker/customer-feedback/outbox",
    );
    expect(after.body.replies.find((r) => r.id === replyId)).toBeUndefined();
    expect(after.body.statuses.find((s) => s.id === n1.id)).toBeUndefined();
    const final = await api<CustomerFeedbackList>(
      "GET",
      `/api/contents/${content.id}/customer-feedback`,
    );
    expect(final.body.items[0]).toMatchObject({ status: "resolved", pending: false });
  });

  it("refuses replies to a deleted note, status on a reply, and unknown ids", async () => {
    const brand = await createBrand();
    const content = await createContent(brand.id);
    const gone = note({
      id: crypto.randomUUID(),
      brandId: brand.id,
      postId: content.id,
      deleted: true,
      body: "",
    });
    const top = note({ id: crypto.randomUUID(), brandId: brand.id, postId: content.id });
    const child = note({
      id: crypto.randomUUID(),
      brandId: brand.id,
      postId: content.id,
      parentId: top.id,
    });
    await worker("POST", "/api/worker/customer-feedback", { items: [gone, top, child] });
    expectError(
      await api("POST", `/api/customer-feedback/${gone.id}/reply`, { body: "x" }),
      400,
      "validation_error",
    );
    expectError(
      await api("POST", `/api/customer-feedback/${child.id}/status`, { status: "seen" }),
      400,
      "validation_error",
    );
    expectError(
      await api("POST", "/api/customer-feedback/nope/reply", { body: "x" }),
      404,
      "not_found",
    );
    expectError(
      await api("POST", `/api/customer-feedback/${top.id}/reply`, { body: "   " }),
      400,
      "validation_error",
    );
  });

  it("worker routes need the worker token", async () => {
    const res = await api("GET", "/api/worker/customer-feedback/outbox");
    expect(res.status).toBe(401);
  });
});
