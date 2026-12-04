/**
 * Aşama 5, Mac tarafı (yerel kip): aynalama ayarı, worker uçları ve çift yayın koruması.
 *
 * - Varsayılan kapalı: anahtar yokken worker'ın aynalama yapılandırması `enabled: false`, outbox 409.
 * - Açıkken yayının sahibi bulut: worker'ın yayın yapılandırması `apiPublishes: true`, yerel liste
 *   boş, sahiplenme reddedilir, "hemen yayınla" worker işi açmaz, ayrı bulut yayıncı kaydedilemez.
 * - Outbox: değişen satırlar ve bağımlılıkları (post, sürüm, slayt, marka, hesap), sayfa sayfa;
 *   onaydan sonra boş; Mac'te silinenler bulutta da silinir.
 * - Uygulama: buluttan iptal, taşıma (revizyon), yayın sonucu, müşteri kararı ve notu, üretim
 *   isteği yerelde doğru yere yazılır; aynı sayfa iki kez uygulanınca bir şey değişmez.
 */
import { env, exports } from "cloudflare:workers";
import {
  type BrandUserWithInvite,
  type Content,
  type MirrorChange,
  PublishingStatus,
  type Schedule,
  WorkerMirrorConfig,
  WorkerMirrorOutbox,
  WorkerPublishingConfig,
} from "@studio/contract";
import { afterEach, describe, expect, it } from "vitest";
import { sha256Hex } from "../src/lib/crypto.ts";
import {
  api,
  approvedContent,
  BASE,
  createAccount,
  createBrand,
  expectError,
  inOneHour,
  localFetch,
  uniq,
} from "./helpers.ts";
import { solidPng, uploadFile } from "./lifecycle-helpers.ts";

const AUTH = () => ({ Authorization: `Bearer ${env.WORKER_TOKEN}` });
const TOKEN = `smt_${"a".repeat(43)}`;
const CLOUD = "https://cloud.studio.test";

async function worker<T>(method: string, path: string, body?: unknown) {
  const res = await localFetch(`${BASE}${path}`, {
    method,
    headers: { ...AUTH(), ...(body !== undefined ? { "content-type": "application/json" } : {}) },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const text = await res.text();
  return { status: res.status, body: (text ? JSON.parse(text) : null) as T };
}

const realFetch = globalThis.fetch;
/** The cloud as the Mac's probe sees it: `ok` answers 200, else unreachable. */
function fakeCloud(answer: "ok" | "refused" | "down") {
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = String(input instanceof Request ? input.url : input);
    if (!url.startsWith(CLOUD)) return realFetch(input as RequestInfo);
    if (answer === "down") throw new TypeError("fetch failed");
    if (answer === "refused") return new Response("{}", { status: 401 });
    return Response.json({ items: [], cursor: "2:0:-1:", more: false });
  }) as typeof fetch;
}

afterEach(async () => {
  globalThis.fetch = realFetch;
  await env.DB.prepare(
    "update publishing_settings set mirror_url = null, mirror_token_ciphertext = null, mirror_token_iv = null, " +
      "mirror_push_cursor = null, mirror_pull_cursor = null, cloud_url = null, cloud_token_ciphertext = null, cloud_token_iv = null",
  ).run();
  await env.DB.prepare("delete from mirror_marks").run();
});

async function enable() {
  fakeCloud("ok");
  const res = await api<PublishingStatus>("PUT", "/api/publishing/mirror", {
    url: CLOUD,
    token: TOKEN,
  });
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  globalThis.fetch = realFetch;
  return res.body;
}

async function scheduledPost() {
  const brand = await createBrand();
  const account = await createAccount(brand.id);
  const { content, version } = await approvedContent(brand.id);
  const res = await api<Schedule>("POST", "/api/schedules", {
    contentId: content.id,
    socialAccountId: account.id,
    scheduledAt: inOneHour(),
  });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  return { brand, account, content, version, schedule: res.body };
}

/** Every outbox page until empty, acknowledged as the worker would; the items pushed. */
async function drainOutbox() {
  const pushed: WorkerMirrorOutbox["items"] = [];
  for (let i = 0; i < 30; i++) {
    const page = await worker<WorkerMirrorOutbox>("GET", "/api/worker/mirror/outbox");
    expect(page.status, JSON.stringify(page.body)).toBe(200);
    const out = WorkerMirrorOutbox.parse(page.body);
    pushed.push(...out.items);
    const ack = await worker("POST", "/api/worker/mirror/outbox/ack", {
      cursor: out.cursor,
      marks: out.marks,
      deleted: out.deleted,
      smallHash: out.smallHash,
    });
    expect(ack.status).toBe(204);
    if (!out.more) return pushed;
  }
  throw new Error("outbox did not drain");
}

const rowOf = (id: string) =>
  env.DB.prepare(
    "select status, scheduled_at, rev, rev_source, delivery, permalink, external_post_id from schedules where id = ?",
  )
    .bind(id)
    .first<Record<string, string | number | null>>();

describe("mirroring is off unless configured", () => {
  it("has no config, no outbox, and the Mac publishes as before", async () => {
    const config = await worker<WorkerMirrorConfig>("GET", "/api/worker/mirror/config");
    expect(config.status).toBe(200);
    expect(config.body).toEqual({ enabled: false, url: null, token: null, pullCursor: null });
    expectError((await worker("GET", "/api/worker/mirror/outbox")) as never, 409, "conflict");
    const status = PublishingStatus.parse((await api("GET", "/api/publishing/status")).body);
    expect(status.mirror?.enabled).toBe(false);
    expect(status.mode).toBe("local");
    const publishing = WorkerPublishingConfig.parse(
      (await worker("GET", "/api/worker/publishing/config")).body,
    );
    expect(publishing.apiPublishes).toBeUndefined();
    // The cloud's mirror endpoints do not exist on the Mac.
    expect((await api("GET", "/api/mirror/changes")).status).toBe(404);
  });
});

describe("PUT /api/publishing/mirror", () => {
  it("saves the cloud and seals the token; a refused token is 400; only the Mac itself", async () => {
    fakeCloud("refused");
    const refused = await api("PUT", "/api/publishing/mirror", { url: CLOUD, token: TOKEN });
    expectError(refused, 400, "validation_error");
    fakeCloud("down");
    const down = await api<PublishingStatus>("PUT", "/api/publishing/mirror", {
      url: CLOUD,
      token: TOKEN,
    });
    expect(down.status).toBe(200);
    expect(down.body.mirror).toMatchObject({ enabled: true, url: CLOUD, lastOk: null });
    expect(down.body.mirror?.lastError).toContain("ulaşılamadı");
    expect(down.body.mode).toBe("cloud");
    // The token is sealed in the vault, never stored in the clear.
    const row = await env.DB.prepare(
      "select mirror_token_ciphertext from publishing_settings where id = 'main'",
    ).first<{ mirror_token_ciphertext: string }>();
    expect(row?.mirror_token_ciphertext).toBeTruthy();
    expect(row?.mirror_token_ciphertext).not.toContain(TOKEN);
    const config = WorkerMirrorConfig.parse(
      (await worker("GET", "/api/worker/mirror/config")).body,
    );
    expect(config).toMatchObject({ enabled: true, url: CLOUD, token: TOKEN });
    // Only the Mac itself: the worker token (without the app's owner secret) is refused.
    const byWorker = await exports.default.fetch(`${BASE}/api/publishing/mirror`, {
      method: "PUT",
      headers: { "CF-Connecting-IP": "127.0.0.1", ...AUTH(), "content-type": "application/json" },
      body: JSON.stringify({ url: CLOUD, token: TOKEN }),
    });
    expect(byWorker.status).toBe(403);
    await byWorker.body?.cancel();
    expectError(
      await api("PUT", "/api/publishing/mirror", { url: "http://cloud.example.com", token: TOKEN }),
      400,
      "validation_error",
    );
  });

  it("is refused while a separate cloud publisher is set, and the other way round", async () => {
    await env.DB.prepare(
      "insert into publishing_settings (id, cloud_url, cloud_token_ciphertext, cloud_token_iv, updated_at) values ('main', 'https://social.example.com', 'x', 'y', 0) " +
        "on conflict (id) do update set cloud_url = excluded.cloud_url, cloud_token_ciphertext = 'x', cloud_token_iv = 'y'",
    ).run();
    fakeCloud("ok");
    expectError(
      await api("PUT", "/api/publishing/mirror", { url: CLOUD, token: TOKEN }),
      409,
      "conflict",
    );
    await env.DB.prepare(
      "update publishing_settings set cloud_url = null, cloud_token_ciphertext = null, cloud_token_iv = null",
    ).run();
    await enable();
    expectError(
      await api("PUT", "/api/publishing/cloud", {
        url: "https://social.example.com",
        token: "t".repeat(40),
      }),
      409,
      "conflict",
    );
  });
});

describe("no post is published twice: while mirroring the Mac publishes nothing", () => {
  it("tells the worker the cloud publishes, lists nothing, refuses claims and queues no publish job", async () => {
    const { content, account, schedule } = await scheduledPost();
    await enable();
    const publishing = WorkerPublishingConfig.parse(
      (await worker("GET", "/api/worker/publishing/config")).body,
    );
    expect(publishing).toMatchObject({ apiPublishes: true, cloud: null });
    const due = await worker<{ items: unknown[] }>(
      "GET",
      `/api/worker/schedules/due?before=${encodeURIComponent(new Date(Date.now() + 7_200_000).toISOString())}&mode=local`,
    );
    expect(due.body.items).toEqual([]);
    const claim = await worker<{ claimed: boolean; reason: string }>(
      "POST",
      `/api/worker/schedules/${schedule.id}/claim`,
      { attempt: 1 },
    );
    expect(claim.body).toMatchObject({ claimed: false, reason: "cloud" });
    expect((await worker("GET", `/api/worker/schedules/${schedule.id}/credentials`)).status).toBe(
      409,
    );
    // "Hemen yayınla": the cloud publishes it once mirrored; no local schedule.publish job.
    const now = await api<{ jobs: unknown[]; schedules: Schedule[] }>(
      "POST",
      "/api/schedules/publish-now",
      { contentId: content.id, socialAccountIds: [account.id] },
    );
    expect(now.status, JSON.stringify(now.body)).toBe(201);
    expect(now.body.jobs).toEqual([]);
    expect(now.body.schedules[0]?.id).toBe(schedule.id);
    // The move counts as a Mac revision for the cloud's conflict rules.
    expect(await rowOf(schedule.id)).toMatchObject({ rev: 1, rev_source: "mac" });
  });
});

describe("the outbox", () => {
  it("pushes what the cloud needs, once, and deletions of what is gone here", async () => {
    const { brand, content, version, schedule } = await scheduledPost();
    await enable();
    const first = await drainOutbox();
    const has = (table: string, id?: string) =>
      first.some(
        (i) =>
          i.op === "upsert" &&
          i.table === table &&
          (id === undefined || Object.values(i.row).includes(id)),
      );
    expect(has("brands", brand.id)).toBe(true);
    expect(has("social_accounts")).toBe(true);
    expect(has("contents", content.id)).toBe(true);
    expect(has("content_versions", version.id)).toBe(true);
    expect(has("schedules", schedule.id)).toBe(true);
    expect(
      first.some(
        (i) =>
          i.op === "replace" && i.table === "content_version_slides" && i.parentId === version.id,
      ),
    ).toBe(true);
    // A post neither shared nor scheduled stays on the Mac.
    const { content: privatePost } = await approvedContent(brand.id);
    const second = await drainOutbox();
    expect(second.some((i) => i.op === "upsert" && i.row.id === privatePost.id)).toBe(false);

    // A move on the Mac: only that schedule (and its post) goes, with its revision.
    const moved = await api("PATCH", `/api/schedules/${schedule.id}`, {
      scheduledAt: new Date(Date.now() + 2 * 3_600_000).toISOString(),
    });
    expect(moved.status, JSON.stringify(moved.body)).toBe(200);
    const third = await drainOutbox();
    const pushed = third.find(
      (i) => i.op === "upsert" && i.table === "schedules" && i.row.id === schedule.id,
    );
    expect(pushed && pushed.op === "upsert" ? pushed.row : null).toMatchObject({
      id: schedule.id,
      rev: 1,
      rev_source: "mac",
    });
    expect(third.some((i) => i.op === "upsert" && i.table === "brands")).toBe(false);

    // Removed here: removed in the cloud.
    await env.DB.prepare("delete from schedules where id = ?").bind(schedule.id).run();
    const fourth = await drainOutbox();
    expect(fourth).toContainEqual({ op: "delete", table: "schedules", id: schedule.id });
    expect(await drainOutbox()).not.toContainEqual({
      op: "delete",
      table: "schedules",
      id: schedule.id,
    });
  });
});

describe("the outbox: invites and the brand kit", () => {
  it("sends a customer's invite (hash only) and the kit's logos and colours, never the rest", async () => {
    const brand = await createBrand();
    const invited = await api<BrandUserWithInvite>("POST", `/api/brands/${brand.id}/users`, {
      name: "Müşteri",
      email: `${uniq("musteri")}@example.com`,
      role: "client",
    });
    expect(invited.status, JSON.stringify(invited.body)).toBe(201);
    const logo = await uploadFile(brand.id, await solidPng(8, 8), "image/png", "logo.png");
    const kit = await api("PUT", `/api/brands/${brand.id}/kit`, {
      logos: [{ assetId: logo.id, background: "light" }],
      palette: [{ name: "primary", hex: "#112233" }],
      notes: "Ajansın iç notu",
    });
    expect(kit.status, JSON.stringify(kit.body)).toBe(200);
    await enable();
    const pushed = await drainOutbox();

    const invite = pushed.find((i) => i.op === "upsert" && i.table === "user_invites");
    expect(invite && invite.op === "upsert" ? invite.row : null).toMatchObject({
      user_id: invited.body.user.id,
      code_hash: await sha256Hex(invited.body.invite.token),
      used_at: null,
    });
    expect(JSON.stringify(pushed)).not.toContain(invited.body.invite.token);

    const kitItem = pushed.find((i) => i.op === "upsert" && i.table === "brand_kits");
    expect(kitItem && kitItem.op === "upsert" ? kitItem.row : null).toEqual({
      brand_id: brand.id,
      logos: JSON.stringify([{ assetId: logo.id, background: "light" }]),
      palette: JSON.stringify([{ name: "primary", hex: "#112233" }]),
    });
    expect(JSON.stringify(pushed)).not.toContain("Ajansın iç notu");
    // The logo's asset row goes with it (its file is uploaded from the page's media list).
    expect(
      pushed.some((i) => i.op === "upsert" && i.table === "assets" && i.row.id === logo.id),
    ).toBe(true);
    // Nothing changed: the kit and the invite do not go again.
    const quiet = await drainOutbox();
    expect(
      quiet.some(
        (i) => i.op === "upsert" && (i.table === "brand_kits" || i.table === "user_invites"),
      ),
    ).toBe(false);
    // A new colour: the kit goes again.
    await api("PUT", `/api/brands/${brand.id}/kit`, {
      logos: [{ assetId: logo.id, background: "light" }],
      palette: [{ name: "primary", hex: "#445566" }],
    });
    const again = await drainOutbox();
    expect(again.some((i) => i.op === "upsert" && i.table === "brand_kits")).toBe(true);
  });
});

describe("applying the cloud's changes", () => {
  async function apply(items: MirrorChange[], cursor = "2:1:0:x") {
    const res = await worker<{ applied: number; skipped: number; jobs: string[] }>(
      "POST",
      "/api/worker/mirror/apply",
      { items, cursor },
    );
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    return res.body;
  }

  it("an account the cloud found signed out is marked here, unless it changed here since", async () => {
    const { account } = await scheduledPost();
    await enable();
    const before = await env.DB.prepare("select updated_at from social_accounts where id = ?")
      .bind(account.id)
      .first<{ updated_at: number }>();
    const at = (before?.updated_at ?? 0) + 1_000;
    const signedOut: MirrorChange[] = [
      { table: "social_accounts", row: { id: account.id, status: "needs_reauth", updated_at: at } },
      {
        table: "social_account_tokens",
        row: { social_account_id: account.id, health: "invalid", checked_at: at, updated_at: at },
      },
    ];
    // A token row to mark (the account was made without one).
    await env.DB.prepare(
      "insert into social_account_tokens (social_account_id, ciphertext, iv, health, created_at, updated_at) values (?, 'c', 'i', 'valid', ?, ?) on conflict do nothing",
    )
      .bind(account.id, before?.updated_at ?? 0, before?.updated_at ?? 0)
      .run();
    expect((await apply(signedOut)).applied).toBe(2);
    const marked = await env.DB.prepare(
      "select a.status, a.updated_at, t.health from social_accounts a join social_account_tokens t on t.social_account_id = a.id where a.id = ?",
    )
      .bind(account.id)
      .first();
    expect(marked).toEqual({ status: "needs_reauth", updated_at: at, health: "invalid" });
    // Twice: nothing.
    expect((await apply(signedOut)).applied).toBe(0);
    // Reconnected here later: an older mark from the cloud does not undo it.
    await env.DB.prepare(
      "update social_accounts set status = 'connected', updated_at = ? where id = ?",
    )
      .bind(at + 5_000, account.id)
      .run();
    expect((await apply(signedOut)).applied).toBe(0);
    expect(
      await env.DB.prepare("select status from social_accounts where id = ?")
        .bind(account.id)
        .first(),
    ).toEqual({ status: "connected" });
  });

  it("a cancel from the cloud cancels here; a newer move is taken; the same page twice changes nothing", async () => {
    const a = await scheduledPost();
    const b = await scheduledPost();
    await enable();
    const later = Date.now() + 5 * 3_600_000;
    const changes: MirrorChange[] = [
      {
        table: "schedules",
        row: {
          id: a.schedule.id,
          status: "cancelled",
          cancelled_at: Date.now(),
          rev: 1,
          rev_at: Date.now(),
          rev_source: "cloud",
        },
      },
      {
        table: "schedules",
        row: {
          id: b.schedule.id,
          status: "pending",
          scheduled_at: later,
          rev: 1,
          rev_at: Date.now(),
          rev_source: "cloud",
        },
      },
    ];
    const first = await apply(changes);
    expect(first.applied).toBe(2);
    expect(await rowOf(a.schedule.id)).toMatchObject({ status: "cancelled", rev_source: "cloud" });
    expect((await api<Content>("GET", `/api/contents/${a.content.id}`)).body.status).toBe(
      "approved",
    );
    expect(await rowOf(b.schedule.id)).toMatchObject({
      status: "pending",
      scheduled_at: later,
      rev: 1,
    });
    const again = await apply(changes);
    expect(again.applied).toBe(0);
    // An older revision does not move it back.
    await apply([
      {
        table: "schedules",
        row: {
          id: b.schedule.id,
          status: "pending",
          scheduled_at: Date.now() + 3_600_000,
          rev: 0,
          rev_at: null,
        },
      },
    ]);
    expect((await rowOf(b.schedule.id))?.scheduled_at).toBe(later);
    // The saved cursor is the config's next time.
    const config = WorkerMirrorConfig.parse(
      (await worker("GET", "/api/worker/mirror/config")).body,
    );
    expect(config.pullCursor).toBe("2:1:0:x");
  });

  it("a publish in the cloud is the truth here: status, post, log and statistics row", async () => {
    const { content, schedule } = await scheduledPost();
    await enable();
    const at = Date.now();
    await apply([
      {
        table: "schedules",
        row: {
          id: schedule.id,
          status: "published",
          permalink: "https://www.instagram.com/p/abc/",
          external_post_id: "1789",
          published_at: at,
          rev: 0,
        },
      },
    ]);
    expect(await rowOf(schedule.id)).toMatchObject({
      status: "published",
      delivery: "cloud",
      permalink: "https://www.instagram.com/p/abc/",
      external_post_id: "1789",
    });
    expect((await api<Content>("GET", `/api/contents/${content.id}`)).body.status).toBe(
      "published",
    );
    const insight = await env.DB.prepare("select status from post_insights where schedule_id = ?")
      .bind(schedule.id)
      .first<{ status: string }>();
    expect(insight?.status).toBe("pending");
    // A late "failed" never undoes a publish.
    await apply([
      { table: "schedules", row: { id: schedule.id, status: "failed", last_error: "x" } },
    ]);
    expect((await rowOf(schedule.id))?.status).toBe("published");
  });

  it("a customer's decision and note arrive; a production request becomes a draft and a job", async () => {
    const { brand, content, version } = await scheduledPost();
    await enable();
    const share = await api("POST", `/api/contents/${content.id}/client-share`, {
      mode: "approval",
    });
    expect(share.status, JSON.stringify(share.body)).toBe(200);
    const local = await env.DB.prepare(
      "select shared_at, version_id, content_hash from client_shares where content_id = ?",
    )
      .bind(content.id)
      .first<{ shared_at: number; version_id: string; content_hash: string }>();
    const decidedAt = Date.now() + 1;
    const noteId = crypto.randomUUID();
    const requestId = crypto.randomUUID();
    const result = await apply([
      {
        table: "client_shares",
        row: {
          content_id: content.id,
          brand_id: brand.id,
          version_id: local?.version_id ?? version.id,
          content_hash: local?.content_hash ?? null,
          state: "approved",
          shared_at: local?.shared_at ?? null,
          decided_at: decidedAt,
          decided_by: null,
          decision_source: "client",
          decision_note: null,
          decided_by_label: null,
        },
      },
      {
        table: "client_feedback",
        row: {
          id: noteId,
          content_id: content.id,
          brand_id: brand.id,
          version_id: version.id,
          user_id: null,
          author_kind: "client",
          author_name: "Müşteri",
          kind: "approved",
          body: "Harika",
          slide_index: null,
          x: null,
          y: null,
          created_at: decidedAt,
        },
      },
      {
        table: "mac_requests",
        row: {
          id: requestId,
          brand_id: brand.id,
          kind: "content.generate",
          payload: JSON.stringify({
            title: "Bayram postu",
            brief: "Kurban bayramı için",
            type: "post",
          }),
          requested_by: null,
          requested_by_kind: "client",
          conversation_id: null,
          status: "queued",
          job_id: null,
          content_id: null,
          error: null,
          created_at: decidedAt,
          updated_at: decidedAt,
        },
      },
    ]);
    expect(result.applied).toBe(3);
    expect(result.jobs).toHaveLength(1);
    const decided = await env.DB.prepare(
      "select state, decided_at, decision_source from client_shares where content_id = ?",
    )
      .bind(content.id)
      .first();
    expect(decided).toEqual({
      state: "approved",
      decided_at: decidedAt,
      decision_source: "client",
    });
    expect(
      await env.DB.prepare("select body from client_feedback where id = ?").bind(noteId).first(),
    ).toEqual({ body: "Harika" });
    const request = await env.DB.prepare(
      "select status, job_id, content_id from mac_requests where id = ?",
    )
      .bind(requestId)
      .first<{ status: string; job_id: string; content_id: string }>();
    expect(request).toMatchObject({ status: "accepted", job_id: result.jobs[0] });
    const job = await env.DB.prepare("select type, content_id from jobs where id = ?")
      .bind(request?.job_id)
      .first();
    expect(job).toEqual({ type: "content.generate", content_id: request?.content_id });
    // Applied twice: one job only.
    const again = await apply([
      {
        table: "mac_requests",
        row: {
          id: requestId,
          brand_id: brand.id,
          kind: "content.generate",
          payload: "{}",
          requested_by_kind: "client",
          status: "queued",
          created_at: decidedAt,
          updated_at: decidedAt,
        },
      },
    ]);
    expect(again.jobs).toEqual([]);
    // The job ends: the request's state goes to the cloud with the next push.
    await env.DB.prepare("update jobs set status = 'cancelled' where id = ?")
      .bind(request?.job_id)
      .run();
    const pushed = await drainOutbox();
    const state = pushed.find((i) => i.op === "upsert" && i.table === "mac_requests");
    expect(state && state.op === "upsert" ? state.row : null).toMatchObject({
      id: requestId,
      status: "cancelled",
    });
  });
});

describe("DELETE /api/publishing/mirror", () => {
  it("is refused while the cloud holds this Mac's pending schedules; forced, they stay the cloud's", async () => {
    const { schedule } = await scheduledPost();
    await enable();
    await drainOutbox();
    expectError(await api("DELETE", "/api/publishing/mirror"), 409, "conflict");
    const off = await api<PublishingStatus>("DELETE", "/api/publishing/mirror?force=true");
    expect(off.status).toBe(200);
    expect(off.body.mirror?.enabled).toBe(false);
    // Never published here: the local due list skips it.
    expect((await rowOf(schedule.id))?.delivery).toBe("cloud");
  });
});
