/**
 * Customer comments (Faz 4): the worker pulls them from the cloud into the Mac, acknowledges
 * them, keeps its cursor across restarts, and sends replies / statuses written on the Mac.
 */
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { PortalComment, WorkerCustomerFeedbackOutboxAck } from "@studio/contract";
import { describe, expect, it } from "vitest";
import type { StudioApi } from "../src/api.ts";
import { silentLogger } from "../src/log.ts";
import { PortalSync } from "../src/portal/sync.ts";

const CLOUD = "https://social.example.test";
const TOKEN = "portal-test-publisher-token";

const comment = (n: number, over: Partial<PortalComment> = {}): PortalComment => ({
  id: `c-${n}`,
  brandId: "brand-a",
  postId: "post-1",
  parentId: null,
  authorKind: "customer",
  authorName: "Ayşe",
  body: `Yorum ${n}`,
  kind: n === 1 ? "revision" : "comment",
  status: "open",
  deleted: false,
  createdAt: `2026-11-22T10:0${n}:00.000Z`,
  updatedAt: `2026-11-22T10:0${n}:00.000Z`,
  ...over,
});

function setup(stateDir: string) {
  const cloudComments: PortalComment[] = [comment(1), comment(2), comment(3)];
  const acked: string[] = [];
  const replies: unknown[] = [];
  const statuses: { id: string; status: string }[] = [];
  const queries: string[] = [];
  const fetch: typeof globalThis.fetch = async (input, init) => {
    const url = new URL(String(input));
    const method = init?.method ?? "GET";
    if (new Headers(init?.headers).get("authorization") !== `Bearer ${TOKEN}`) {
      return new Response(null, { status: 401 });
    }
    const p = url.pathname.replace(/^\/v1\/portal/, "");
    if (p === "/brands") return Response.json({ items: [] });
    if (p === "/comments" && method === "GET") {
      queries.push(url.search);
      const after = url.searchParams.get("after");
      const limit = Number(url.searchParams.get("limit"));
      const start = after ? cloudComments.findIndex((c) => c.id === after.split(":")[1]) + 1 : 0;
      const page = cloudComments.slice(start, start + Math.min(limit, 2)); // the cloud pages by 2 here
      const last = page.at(-1);
      const more = start + page.length < cloudComments.length;
      const cursor = last ? `1:${last.id}` : after;
      return Response.json({ items: page, nextCursor: more ? cursor : null, cursor });
    }
    if (p === "/comments/ack") {
      acked.push(...(JSON.parse(String(init?.body)) as { ids: string[] }).ids);
      return new Response(null, { status: 204 });
    }
    if (p === "/comments" && method === "POST") {
      replies.push(JSON.parse(String(init?.body)));
      return Response.json({ ok: true, created: true }, { status: 201 });
    }
    const status = p.match(/^\/comments\/([^/]+)\/status$/);
    if (status && method === "PUT") {
      statuses.push({
        id: status[1] as string,
        ...(JSON.parse(String(init?.body)) as { status: string }),
      });
      return new Response(null, { status: 204 });
    }
    return new Response(null, { status: 404 });
  };

  const stored: PortalComment[] = [];
  const outbox = {
    replies: [{ id: "mac-1", parentId: "c-1", body: "Düzeltiyoruz." }],
    statuses: [{ id: "c-2", status: "resolved" as const }],
  };
  const outboxAcks: WorkerCustomerFeedbackOutboxAck[] = [];
  const api = {
    baseUrl: "http://127.0.0.1:8790",
    client: {
      workerPublishing: {
        config: async () => ({ cloud: { url: CLOUD, token: TOKEN }, syncRequestedAt: null }),
      },
      brands: { list: async () => ({ items: [], nextCursor: null }) },
      workerCustomerFeedback: {
        report: async (input: { items: PortalComment[] }) => {
          stored.push(...input.items);
          return { stored: input.items.length, created: input.items.length };
        },
        outbox: async () => outbox,
        ackOutbox: async (input: WorkerCustomerFeedbackOutboxAck) => {
          outboxAcks.push(input);
          outbox.replies = [];
          outbox.statuses = [];
        },
      },
    },
    downloadAsset: async () => {
      throw new Error("not used");
    },
  } as unknown as StudioApi;
  const make = () =>
    new PortalSync({
      api,
      settings: { parentEnv: {} } as never,
      logger: silentLogger,
      publisherFetch: fetch,
      stateDir,
    });
  return { make, cloudComments, acked, replies, statuses, stored, outboxAcks, queries };
}

describe("portal comment sync", () => {
  it("pulls every page into the Mac, acknowledges, and sends the outbox", async () => {
    const t = setup(mkdtempSync(path.join(tmpdir(), "portal-comments-")));
    const report = await t.make().tick();
    expect(report.errors).toEqual([]);
    expect(t.stored.map((c) => c.id)).toEqual(["c-1", "c-2", "c-3"]);
    expect(t.acked).toEqual(["c-1", "c-2", "c-3"]);
    expect(report.comments).toEqual({ pulled: 3, sent: 2 });
    expect(t.replies).toEqual([{ id: "mac-1", parentId: "c-1", body: "Düzeltiyoruz." }]);
    expect(t.statuses).toEqual([{ id: "c-2", status: "resolved" }]);
    expect(t.outboxAcks).toEqual([
      { replyIds: ["mac-1"], statuses: [{ id: "c-2", status: "resolved" }] },
    ]);
  });

  it("continues from the saved cursor after a restart", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "portal-comments-"));
    const t = setup(dir);
    await t.make().tick();
    t.stored.length = 0;
    t.queries.length = 0;
    t.cloudComments.push(comment(4));
    const report = await t.make().tick(); // a new PortalSync = a restarted worker
    expect(t.queries[0]).toContain("after=1%3Ac-3");
    expect(t.stored.map((c) => c.id)).toEqual(["c-4"]);
    expect(report.comments.pulled).toBe(1);
  });
});
