import { abortAllDurableObjects } from "cloudflare:test";
import { env, exports } from "cloudflare:workers";
import type { MirrorChanges, MirrorMediaMissing } from "@studio/contract";
import { beforeEach, describe, expect, it } from "vitest";
import {
  type CloudSchedule,
  decideSchedule,
  newerRevision,
} from "../../src/lib/mirror/cloud-apply.ts";
import { enqueueMacRequest } from "../../src/lib/mirror/settings.ts";
import {
  collectSince,
  decodeCursor,
  encodeCursor,
  START_CURSOR,
} from "../../src/lib/mirror/stamps.ts";
import { mintWorkerToken } from "../../src/lib/worker-tokens.ts";
import { bearer, CLOUD_BASE, call, expectCode, publicPeer, signedIn } from "./cloud-helpers.ts";
import { batch, macPost, mirrorToken, openStream } from "./mirror-fixtures.ts";

/*
 * Aşama 4: buluttaki aynalama uçları. Mac'in satırları /api/mirror/batch ile gelir, bulutun
 * değişiklikleri /api/mirror/changes ile Mac'e gider. Aynalama anahtarı (`smt_…`) yalnızca bu
 * uçlara erişir; bu uçlar da yalnızca onu kabul eder. Çakışma kuralları: iptal geri gelmez,
 * zamanın revizyonu kazanır, yayın başladıysa bulut kazanır, müşteri kararı bulutundur.
 */

beforeEach(async () => {
  await abortAllDurableObjects();
  await env.DB.prepare("delete from rate_limits").run();
});

const schedule = (id: string) =>
  env.DB.prepare(
    "select status, scheduled_at, rev, rev_source, publisher, delivery, cancelled_at from schedules where id = ?",
  )
    .bind(id)
    .first<{
      status: string;
      scheduled_at: number;
      rev: number;
      rev_source: string | null;
      publisher: string | null;
      delivery: string | null;
      cancelled_at: number | null;
    }>();

describe("the mirror token's scope", () => {
  it("reaches /api/mirror/* and nothing else, and /api/mirror/* takes nothing else", async () => {
    const { m, owner } = await mirrorToken();
    // Its own endpoints.
    const changes = await call<MirrorChanges>("GET", "/api/mirror/changes", m);
    expect(changes.status, JSON.stringify(changes.body)).toBe(200);
    // Everything else, public routes included, is refused.
    for (const [method, path] of [
      ["GET", "/api/brands"],
      ["GET", "/api/contents"],
      ["GET", "/api/schedules"],
      ["GET", "/api/social-accounts"],
      ["GET", "/api/health"],
      ["GET", "/api/client/brands"],
      ["GET", "/api/worker/publishing/config"],
      ["GET", "/api/workers/tokens"],
      ["GET", "/api/mirror-tokens"],
      ["POST", "/api/auth/logout"],
    ] as const) {
      const res = await call(method, path, m, method === "POST" ? {} : undefined);
      expect(res.status, `${method} ${path}: ${JSON.stringify(res.body)}`).toBe(403);
    }
    // Nor the worker's hub socket.
    const hub = await exports.default.fetch(`${CLOUD_BASE}/api/hub`, {
      headers: { Upgrade: "websocket", ...m, ...publicPeer() },
    });
    expect(hub.status).toBe(403);
    await hub.body?.cancel();

    // /api/mirror/* without a token, with a session, with a worker token: no.
    expectCode(await call("GET", "/api/mirror/changes"), 401, "unauthorized");
    expectCode(await call("GET", "/api/mirror/changes", bearer(owner.token)), 403, "forbidden");
    const worker = await mintWorkerToken();
    await env.DB.prepare(
      "insert into worker_tokens (id, name, token_hash, created_at) values (?, 'Mac', ?, ?)",
    )
      .bind(crypto.randomUUID(), worker.tokenHash, Date.now())
      .run();
    expectCode(await call("GET", "/api/mirror/changes", bearer(worker.token)), 403, "forbidden");
    // A made-up token of the right shape.
    expectCode(
      await call("GET", "/api/mirror/changes", bearer(`smt_${"x".repeat(43)}`)),
      401,
      "unauthorized",
    );
  });

  it("is minted only after a password check, and revoking it closes its stream", async () => {
    const me = await signedIn("owner");
    await env.DB.prepare("update user_sessions set reauthed_at = ? where id = ?")
      .bind(Date.now() - 3_600_000, me.sessionId)
      .run();
    expectCode(
      await call("POST", "/api/mirror-tokens", bearer(me.token), { name: "Mac" }),
      403,
      "reauth_required",
    );
    const admin = await signedIn("member");
    expectCode(await call("GET", "/api/mirror-tokens", bearer(admin.token)), 403, "forbidden");

    const t = await mirrorToken();
    const stream = await openStream(t.token);
    const list = await call<{ items: { id: string; revokedAt: string | null }[] }>(
      "GET",
      "/api/mirror-tokens",
      bearer(t.owner.token),
    );
    expect(list.body.items.find((i) => i.id === t.id)?.revokedAt).toBeNull();
    const revoked = await call("DELETE", `/api/mirror-tokens/${t.id}`, bearer(t.owner.token));
    expect(revoked.status).toBe(204);
    expect(await stream.closed).toBe(4004);
    expectCode(await call("GET", "/api/mirror/changes", t.m), 401, "unauthorized");
  });
});

describe("POST /api/mirror/batch", () => {
  it("writes the Mac's rows idempotently; a pending schedule becomes the cloud publisher's", async () => {
    const { m } = await mirrorToken();
    const post = macPost();
    const first = await batch(m, post.items);
    expect(first.rejected).toEqual([]);
    expect(first.applied).toBe(post.items.length);

    const s = await schedule(post.scheduleId);
    expect(s).toMatchObject({ status: "pending", publisher: "api", delivery: "cloud" });
    const content = await env.DB.prepare(
      "select current_version_id, approved_version_id, approved_hash, status from contents where id = ?",
    )
      .bind(post.contentId)
      .first();
    expect(content).toMatchObject({
      current_version_id: post.versionId,
      approved_version_id: post.versionId,
      approved_hash: post.hash,
      status: "scheduled",
    });
    // The sealed token byte for byte.
    const token = await env.DB.prepare(
      "select ciphertext, iv, key_version from social_account_tokens where social_account_id = ?",
    )
      .bind(post.accountId)
      .first();
    expect(token).toEqual({ ciphertext: "sealed-bytes-AAAA", iv: "iv-BBBB", key_version: 2 });

    // The same batch again changes nothing.
    const before = await schedule(post.scheduleId);
    const again = await batch(m, post.items);
    expect(again.rejected).toEqual([]);
    expect(again.applied).toBe(0);
    expect(again.kept).toBe(post.items.length);
    expect(await schedule(post.scheduleId)).toEqual(before);
  });

  it("refuses tables and columns outside the whitelist, and owner accounts", async () => {
    const { m } = await mirrorToken();
    const bad = await call("POST", "/api/mirror/batch", m, {
      items: [{ op: "upsert", table: "worker_tokens", row: { id: "x" } }],
    });
    expect(bad.status).toBe(400);
    const post = macPost();
    await batch(m, post.items);
    // An unknown column is ignored, never written.
    const sneaky = await batch(m, [
      {
        op: "upsert",
        table: "contents",
        row: {
          ...(post.items[3] as { row: Record<string, unknown> }).row,
          template_id: "evil",
          title: "Yeni başlık",
        } as never,
      },
    ]);
    expect(sneaky.rejected).toEqual([]);
    const row = await env.DB.prepare("select title, template_id from contents where id = ?")
      .bind(post.contentId)
      .first();
    expect(row).toEqual({ title: "Yeni başlık", template_id: null });
    // An owner account is never written by the mirror.
    const owner = await batch(m, [
      {
        op: "upsert",
        table: "users",
        row: {
          id: crypto.randomUUID(),
          tenant_id: "00000000-0000-7000-8000-000000000001",
          email: `sahte-${Date.now()}@example.com`,
          name: "Sahte sahip",
          role: "owner",
          password_hash: "x",
          disabled_at: null,
          created_at: Date.now(),
          updated_at: Date.now(),
        },
      },
    ]);
    expect(owner.rejected).toHaveLength(1);
  });
});

describe("conflict rules for schedules", () => {
  it("a schedule cancelled in the cloud never comes back from the Mac", async () => {
    const { m, owner } = await mirrorToken();
    const post = macPost();
    await batch(m, post.items);
    const cancel = await call(
      "POST",
      `/api/schedules/${post.scheduleId}/cancel`,
      bearer(owner.token),
    );
    expect(cancel.status, JSON.stringify(cancel.body)).toBe(200);
    const cancelled = await schedule(post.scheduleId);
    expect(cancelled).toMatchObject({ status: "cancelled", rev: 1, rev_source: "cloud" });

    // The Mac, not knowing yet, pushes its pending copy (even with a higher revision).
    const res = await batch(m, [
      {
        op: "upsert",
        table: "schedules",
        row: { ...post.schedule, rev: 5, rev_at: Date.now(), scheduled_at: Date.now() + 7_200_000 },
      },
    ]);
    expect(res.kept).toBe(1);
    expect(await schedule(post.scheduleId)).toMatchObject({ status: "cancelled" });

    // The change feed carries the cancel to the Mac.
    const feed = await call<MirrorChanges>("GET", "/api/mirror/changes", m);
    const change = feed.body.items.find(
      (i) => i.table === "schedules" && i.row.id === post.scheduleId,
    );
    expect(change?.row).toMatchObject({ status: "cancelled", rev: 1, rev_source: "cloud" });
  });

  it("the time with the newer revision wins", async () => {
    const { m } = await mirrorToken();
    const post = macPost();
    await batch(m, post.items);
    const cloudTime = Date.now() + 5 * 3_600_000;
    // A move in the cloud (what PATCH /api/schedules/{id} does: rev + 1, source cloud).
    await env.DB.prepare(
      "update schedules set scheduled_at = ?, rev = rev + 1, rev_at = ?, rev_source = 'cloud', updated_at = ? where id = ?",
    )
      .bind(cloudTime, Date.now(), Date.now(), post.scheduleId)
      .run();

    // The Mac's older copy (rev 0) does not move it back.
    const stale = await batch(m, [{ op: "upsert", table: "schedules", row: post.schedule }]);
    expect(stale.kept).toBe(1);
    expect((await schedule(post.scheduleId))?.scheduled_at).toBe(cloudTime);

    // A later move on the Mac (rev 2) wins.
    const macTime = Date.now() + 9 * 3_600_000;
    const newer = await batch(m, [
      {
        op: "upsert",
        table: "schedules",
        row: {
          ...post.schedule,
          scheduled_at: macTime,
          rev: 2,
          rev_at: Date.now() + 1,
          rev_source: "mac",
        },
      },
    ]);
    expect(newer.applied).toBe(1);
    expect(await schedule(post.scheduleId)).toMatchObject({
      status: "pending",
      scheduled_at: macTime,
      rev: 2,
      rev_source: "mac",
    });
  });

  it("once the cloud started publishing, its record wins over the Mac's cancel", async () => {
    const { m } = await mirrorToken();
    const post = macPost();
    await batch(m, post.items);
    await env.DB.prepare(
      "update schedules set status = 'publishing', publish_lease = 'run-1', updated_at = ? where id = ?",
    )
      .bind(Date.now(), post.scheduleId)
      .run();
    const res = await batch(m, [
      {
        op: "upsert",
        table: "schedules",
        row: { ...post.schedule, status: "cancelled", cancelled_at: Date.now(), rev: 3 },
      },
      { op: "delete", table: "schedules", id: post.scheduleId },
    ]);
    expect(res.kept).toBe(2);
    expect((await schedule(post.scheduleId))?.status).toBe("publishing");
  });

  it("a cancel from the Mac cancels a pending schedule in the cloud", async () => {
    const { m } = await mirrorToken();
    const post = macPost();
    await batch(m, post.items);
    await batch(m, [
      {
        op: "upsert",
        table: "schedules",
        row: {
          ...post.schedule,
          status: "cancelled",
          cancelled_at: Date.now(),
          rev: 1,
          rev_source: "mac",
        },
      },
    ]);
    expect(await schedule(post.scheduleId)).toMatchObject({ status: "cancelled", rev: 1 });
  });

  it("decides by the documented rules (pure)", () => {
    const now = Date.now();
    const cloud: CloudSchedule = {
      status: "pending",
      rev: 1,
      rev_at: 100,
      publish_lease: null,
      scheduled_at: 1_000,
      version_id: "v1",
      content_hash: "h1",
      details_rev: 0,
      social_account_id: "a1",
      updated_at: 1,
    };
    const mac = {
      status: "pending",
      rev: 1,
      rev_at: 100,
      scheduled_at: 2_000,
      version_id: "v1",
      content_hash: "h1",
      details_rev: 0,
    };
    // Equal revision: nothing changes.
    expect(decideSchedule(cloud, mac, now).kind).toBe("keep");
    // Newer on the Mac: its time.
    const newer = decideSchedule(cloud, { ...mac, rev: 2, rev_at: 50 }, now);
    expect(newer).toMatchObject({ kind: "update", set: { scheduled_at: 2_000, rev: 2 } });
    // Same rev, later edit time wins.
    expect(newerRevision({ rev: 1, rev_at: 101 }, { rev: 1, rev_at: 100 })).toBe(true);
    expect(newerRevision({ rev: 1, rev_at: 100 }, { rev: 1, rev_at: 100 })).toBe(false);
    // Published / leased / cancelled in the cloud: kept whatever the Mac says.
    for (const c of [
      { ...cloud, status: "published" },
      { ...cloud, status: "publishing" },
      { ...cloud, publish_lease: "run" },
      { ...cloud, status: "cancelled" },
    ]) {
      expect(decideSchedule(c, { ...mac, rev: 9, status: "pending" }, now).kind).toBe("keep");
      expect(decideSchedule(c, { ...mac, rev: 9, status: "cancelled" }, now).kind).toBe("keep");
    }
    // Failed in the cloud: only a retry (newer, pending) restarts it.
    const failed = { ...cloud, status: "failed" };
    expect(decideSchedule(failed, mac, now).kind).toBe("keep");
    expect(decideSchedule(failed, { ...mac, rev: 2 }, now)).toMatchObject({
      kind: "update",
      set: { status: "pending", publisher: "api" },
    });
    // The Mac published it itself (before mirroring): never again here.
    expect(decideSchedule(cloud, { ...mac, status: "published" }, now)).toMatchObject({
      kind: "update",
      set: { status: "published", publisher: null },
    });
    // A new version on the Mac: the prepared media goes.
    expect(
      decideSchedule(cloud, { ...mac, version_id: "v2", content_hash: "h2" }, now),
    ).toMatchObject({
      kind: "update",
      set: { version_id: "v2", content_hash: "h2", publish_media: null },
    });
  });
});

describe("customer decisions are the cloud's", () => {
  it("a decision made in the cloud survives the Mac's undecided copy; a re-send resets it", async () => {
    const { m } = await mirrorToken();
    const post = macPost();
    await batch(m, post.items);
    const decidedAt = Date.now();
    await env.DB.prepare(
      "update client_shares set state = 'approved', decided_at = ?, decision_source = 'client', updated_at = ? where content_id = ?",
    )
      .bind(decidedAt, decidedAt, post.contentId)
      .run();
    // The Mac's copy still says pending (same send).
    await batch(m, [
      { op: "upsert", table: "client_shares", row: { ...post.share, title: "Hasat 2" } },
    ]);
    const kept = await env.DB.prepare(
      "select state, decided_at, title from client_shares where content_id = ?",
    )
      .bind(post.contentId)
      .first();
    expect(kept).toEqual({ state: "approved", decided_at: decidedAt, title: "Hasat 2" });

    // The Mac sent the post again (a new share): undecided again.
    await batch(m, [
      { op: "upsert", table: "client_shares", row: { ...post.share, shared_at: decidedAt + 10 } },
    ]);
    const reset = await env.DB.prepare("select state from client_shares where content_id = ?")
      .bind(post.contentId)
      .first<{ state: string }>();
    expect(reset?.state).toBe("pending");
    // Withdrawn on the Mac: gone here too.
    await batch(m, [{ op: "delete", table: "client_shares", id: post.contentId }]);
    expect(
      await env.DB.prepare("select 1 from client_shares where content_id = ?")
        .bind(post.contentId)
        .first(),
    ).toBeNull();
  });

  it("a post the cloud published keeps its status when the Mac's copy is older", async () => {
    const { m } = await mirrorToken();
    const post = macPost();
    await batch(m, post.items);
    await env.DB.prepare("update contents set status = 'published' where id = ?")
      .bind(post.contentId)
      .run();
    await batch(m, [post.items[3] as never]);
    const row = await env.DB.prepare("select status from contents where id = ?")
      .bind(post.contentId)
      .first<{ status: string }>();
    expect(row?.status).toBe("published");
  });
});

describe("GET /api/mirror/changes", () => {
  it("carries notes, decisions, cancels, logs, uploads, customer chats and requests, by cursor", async () => {
    const { m } = await mirrorToken();
    const post = macPost();
    await batch(m, post.items);
    const start = await call<MirrorChanges>("GET", "/api/mirror/changes", m);
    let cursor = start.body.cursor;
    // Drain what earlier tests left.
    for (let i = 0; i < 50 && start.body.more; i++) {
      const next = await call<MirrorChanges>("GET", `/api/mirror/changes?since=${cursor}`, m);
      cursor = next.body.cursor;
      if (!next.body.more) break;
    }
    const t = Date.now();
    await env.DB.batch([
      env.DB.prepare(
        "insert into client_feedback (id, content_id, brand_id, version_id, user_id, author_kind, author_name, kind, body, created_at) values (?, ?, ?, ?, null, 'client', 'Müşteri', 'comment', 'Rengi koyulaştıralım', ?)",
      ).bind(crypto.randomUUID(), post.contentId, post.brandId, post.versionId, t),
      env.DB.prepare(
        "insert into publish_logs (id, schedule_id, attempt, status, started_at, finished_at, created_at) values (?, ?, 1, 'succeeded', ?, ?, ?)",
      ).bind(crypto.randomUUID(), post.scheduleId, t, t, t),
    ]);
    const requestId = await enqueueMacRequest(env, {
      brandId: post.brandId,
      payload: { title: "Bayram postu", brief: "Kurban bayramı için bir post" },
      requestedBy: null,
      requestedByKind: "client",
    });
    // A page is cut below the read horizon (5 s) only for its newest rows: read with a clock ahead.
    const page = await call<MirrorChanges>(
      "GET",
      `/api/mirror/changes?since=${encodeURIComponent(cursor)}`,
      m,
    );
    expect(page.status).toBe(200);
    const tables = page.body.items.map((i) => i.table);
    expect(tables).toEqual(
      expect.arrayContaining(["client_feedback", "publish_logs", "mac_requests"]),
    );
    const request = page.body.items.find(
      (i) => i.table === "mac_requests" && i.row.id === requestId,
    );
    expect(request?.row).toMatchObject({ status: "queued", kind: "content.generate" });
  });

  it("pages by stamp without losing rows that share one", async () => {
    // Seven rows, three of them in one millisecond each (a batch writes many with one `now`).
    const rows = Array.from({ length: 7 }, (_, i) => ({
      stamp: 100 + Math.floor(i / 3),
      key: `k${i}`,
      value: i,
    }));
    // In memory, the WHERE `afterCursor` builds: `>= s` (one bind) or `> s OR (= s AND key > k)`.
    const source = {
      stampSql: "stamp",
      keySql: "key",
      fetch: async (_where: string, binds: (string | number)[], limit: number) =>
        rows
          .filter((r) =>
            binds.length === 1
              ? r.stamp >= Number(binds[0])
              : r.stamp > Number(binds[0]) ||
                (r.stamp === Number(binds[0]) && r.key > String(binds[2])),
          )
          .slice(0, limit),
    };
    const seen: number[] = [];
    let cursor = START_CURSOR;
    for (let i = 0; i < 20; i++) {
      const page = await collectSince([source], cursor, 2, 10_000, 0);
      for (const e of page.entries) seen.push(e.value);
      cursor = page.next;
      if (!page.more) break;
    }
    // Each row exactly once, in order.
    expect(seen).toEqual([0, 1, 2, 3, 4, 5, 6]);
    expect(decodeCursor(encodeCursor(cursor))).toEqual(cursor);
    // The last page's cursor is held back before "now − skew".
    const held = await collectSince([source], START_CURSOR, 100, 1_101, 1_000);
    expect(held.entries).toHaveLength(7);
    expect(held.next).toEqual({ stamp: 101, source: -1, key: "" });
  });
});

describe("mirror media", () => {
  it("stores a file once, skips it by hash afterwards, and refuses keys outside the brands", async () => {
    const { m } = await mirrorToken();
    const bytes = new TextEncoder().encode(`pixel-${Date.now()}`);
    const digest = await crypto.subtle.digest("SHA-256", bytes);
    const sha256 = [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
    const key = `brands/b-${Date.now()}/assets/a.png`;
    const ref = { key, sha256, bytes: bytes.byteLength };
    const before = await call<MirrorMediaMissing>("POST", "/api/mirror/media/check", m, {
      items: [ref],
    });
    expect(before.body.missing).toEqual([key]);
    const put = (body: Uint8Array, hash = sha256) =>
      exports.default.fetch(`${CLOUD_BASE}/api/mirror/media/${encodeURIComponent(key)}`, {
        method: "PUT",
        headers: { ...m, ...publicPeer(), "content-type": "image/png", "x-studio-sha256": hash },
        body,
      });
    const first = await put(bytes);
    expect(await first.json()).toEqual({ key, stored: true, skipped: false });
    const second = await put(bytes);
    expect(await second.json()).toEqual({ key, stored: false, skipped: true });
    const after = await call<MirrorMediaMissing>("POST", "/api/mirror/media/check", m, {
      items: [ref],
    });
    expect(after.body.missing).toEqual([]);
    expect((await env.MEDIA.head(key))?.customMetadata?.sha256).toBe(sha256);
    // A damaged upload (hash does not match) is not stored.
    const otherKey = `brands/b-${Date.now()}/assets/b.png`;
    const damaged = await exports.default.fetch(
      `${CLOUD_BASE}/api/mirror/media/${encodeURIComponent(otherKey)}`,
      {
        method: "PUT",
        headers: { ...m, ...publicPeer(), "content-type": "image/png", "x-studio-sha256": sha256 },
        body: new TextEncoder().encode("başka bayt"),
      },
    );
    expect(damaged.status).toBe(400);
    expect(await env.MEDIA.head(otherKey)).toBeNull();
    // Only the brands' files; never the publisher's own keys.
    const evil = await exports.default.fetch(
      `${CLOUD_BASE}/api/mirror/media/${encodeURIComponent("publish/s1/slide-1.jpg")}`,
      {
        method: "PUT",
        headers: { ...m, ...publicPeer(), "x-studio-sha256": sha256 },
        body: bytes,
      },
    );
    expect(evil.status).toBe(400);
    // Reading: only customers' uploads.
    const read = await exports.default.fetch(
      `${CLOUD_BASE}/api/mirror/media/${encodeURIComponent(key)}`,
      { headers: { ...m, ...publicPeer() } },
    );
    expect(read.status).toBe(404);
  });
});

describe("the mirror stream", () => {
  it("nudges the Mac when the change feed has news (not for the mirror's own writes)", async () => {
    const { m, token, owner } = await mirrorToken();
    const post = macPost();
    await batch(m, post.items);
    const stream = await openStream(token);
    await batch(m, [{ op: "upsert", table: "client_shares", row: { ...post.share, title: "X" } }]);
    // The mirror's own write: no nudge.
    await new Promise((r) => setTimeout(r, 50));
    expect(stream.inbox).toEqual([]);
    const cancel = await call(
      "POST",
      `/api/schedules/${post.scheduleId}/cancel`,
      bearer(owner.token),
    );
    expect(cancel.status).toBe(200);
    const deadline = Date.now() + 2_000;
    while (stream.inbox.length === 0 && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 20));
    }
    expect(stream.inbox).toContainEqual({ type: "studio.changed", topics: ["mirror"] });
    stream.ws.close();
  });
});
