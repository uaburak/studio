import { env, exports } from "cloudflare:workers";
import {
  type Content,
  type ContentVersion,
  Plan,
  PlanScheduleResult,
  ScheduleList,
  type SessionIssued,
  studioDate,
  type UserWithInvite,
} from "@studio/contract";
import { describe, expect, it } from "vitest";
import {
  addVersion,
  api,
  BASE,
  createAccount,
  createBrand,
  expectError,
  getContent,
  LOCAL,
  uniq,
} from "./helpers.ts";
import { type SeedItem, seedPlan } from "./lifecycle-helpers.ts";

/*
 * Plan → calendar in one step: `POST /api/plans/{id}/schedule` puts the plan's APPROVED posts on
 * their dates at the brand's best times (posts of one day spaced), after a preflight (`dryRun`).
 * Unapproved posts are never scheduled. The owner and an Admin on its own brand may; another
 * brand's plan or account is 404 for the Admin; a customer never reaches it (403).
 */

const DAY = 86_400_000;
/** A Türkiye date `days` from today. */
const inDays = (days: number) => studioDate(Date.now() + days * DAY);

async function acceptedPlan(brandId: string, items: SeedItem[]): Promise<Plan> {
  const planId = await seedPlan(brandId, items);
  const res = await api("POST", `/api/plans/${planId}/accept`, { revision: 1 });
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  return Plan.parse(res.body);
}

/** Give the item's draft post a design and approve it (the checks acknowledged). */
async function approve(contentId: string): Promise<ContentVersion> {
  const version = await addVersion(contentId);
  const res = await api<Content>("POST", `/api/contents/${contentId}/approve`, {
    hash: version.contentHash,
    acknowledgeChecks: true,
  });
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  return version;
}

async function schedulePlan(
  planId: string,
  body: Record<string, unknown>,
  headers: Record<string, string> = LOCAL,
) {
  const res = await exports.default.fetch(`${BASE}/api/plans/${planId}/schedule`, {
    method: "POST",
    headers: { ...headers, "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  return {
    status: res.status,
    body: (res.headers.get("content-type")?.includes("json") ? JSON.parse(text) : text) as unknown,
  };
}

async function pendingOf(brandId: string) {
  const list = ScheduleList.parse(
    (await api("GET", `/api/schedules?brandId=${brandId}&status=pending`)).body,
  );
  return list.items;
}

/** A plan of four posts: 0 and 1 share a day, 2 is later, 3 is not approved. */
async function world() {
  const brand = await createBrand();
  const ig = await createAccount(brand.id, { status: "connected", handle: `@${uniq("ig")}` });
  // Another platform: the posts target Instagram only, so it gets nothing.
  await createAccount(brand.id, {
    status: "connected",
    platform: "facebook",
    handle: `@${uniq("fb")}`,
  });
  const day = inDays(3);
  const plan = await acceptedPlan(brand.id, [
    { date: day, title: "Birinci" },
    { date: day, title: "İkinci" },
    { date: inDays(5), title: "Üçüncü" },
    { date: inDays(6), title: "Onaysız" },
  ]);
  const ids = plan.items.map((i) => i.contentId as string);
  for (const id of ids.slice(0, 3)) await approve(id);
  // The fourth has a design but is only in review: never scheduled.
  await addVersion(ids[3] as string);
  return { brand, ig, plan, ids, day };
}

describe("plan → calendar (POST /api/plans/{id}/schedule)", () => {
  it("previews first, then schedules only the approved posts at spaced best times", async () => {
    const w = await world();
    const preview = await schedulePlan(w.plan.id, { dryRun: true });
    expect(preview.status, JSON.stringify(preview.body)).toBe(200);
    const dry = PlanScheduleResult.parse(preview.body);
    expect(dry.dryRun).toBe(true);
    expect(dry.basis).toBe("general");
    expect(dry.counts).toEqual({ posts: 3, schedules: 3, notApproved: 1, skipped: 0, problems: 0 });
    expect(dry.summary).toContain("3 post zamanlanacak");
    expect(dry.summary).toContain("1 onaylanmamış post atlandı");
    const [first, second, third, unapproved] = dry.entries;
    expect(first?.targets).toEqual([
      expect.objectContaining({ socialAccountId: w.ig.id, status: "ready", scheduleId: null }),
    ]);
    // On the plan's day, two hours apart on the shared day.
    expect(studioDate(first?.scheduledAt as string)).toBe(w.day);
    expect(studioDate(second?.scheduledAt as string)).toBe(w.day);
    const gap = Math.abs(
      Date.parse(first?.scheduledAt as string) - Date.parse(second?.scheduledAt as string),
    );
    expect(gap).toBeGreaterThanOrEqual(2 * 3_600_000);
    expect(studioDate(third?.scheduledAt as string)).toBe(w.plan.items[2]?.date);
    expect(unapproved).toMatchObject({ skipped: "not_approved", scheduledAt: null, targets: [] });
    // Nothing written by the preview.
    expect(await pendingOf(w.brand.id)).toEqual([]);

    const done = PlanScheduleResult.parse((await schedulePlan(w.plan.id, {})).body);
    expect(done.dryRun).toBe(false);
    expect(done.counts).toMatchObject({ posts: 3, schedules: 3, notApproved: 1 });
    expect(done.summary).toContain("3 post zamanlandı");
    const pending = await pendingOf(w.brand.id);
    expect(pending.map((s) => s.contentId).sort()).toEqual(w.ids.slice(0, 3).sort());
    // The times the preview showed.
    expect(done.entries.map((e) => e.scheduledAt)).toEqual(dry.entries.map((e) => e.scheduledAt));
    for (const e of done.entries.slice(0, 3)) {
      expect(e.targets[0]?.status).toBe("scheduled");
      expect(pending.find((s) => s.id === e.targets[0]?.scheduleId)?.scheduledAt).toBe(
        e.scheduledAt,
      );
    }
    expect((await getContent(w.ids[0] as string)).status).toBe("scheduled");
    // The approval gate held: the unapproved post is not scheduled.
    expect((await getContent(w.ids[3] as string)).status).not.toBe("scheduled");

    // Again: everything approved waits already.
    const again = PlanScheduleResult.parse((await schedulePlan(w.plan.id, {})).body);
    expect(again.counts).toMatchObject({ posts: 0, schedules: 0, notApproved: 1, skipped: 3 });
    expect(again.entries.slice(0, 3).map((e) => e.skipped)).toEqual(
      Array(3).fill("already_scheduled"),
    );
    expect(await pendingOf(w.brand.id)).toHaveLength(3);
  });

  it("keeps clear of the brand's pending schedules and skips past or undated items", async () => {
    const brand = await createBrand();
    const ig = await createAccount(brand.id, { status: "connected" });
    const day = inDays(4);
    const plan = await acceptedPlan(brand.id, [
      { date: day },
      { date: inDays(-2) },
      { date: null },
      { date: day },
    ]);
    for (const item of plan.items) await approve(item.contentId as string);
    // Post 3 is scheduled by hand on the plan day already.
    const preview = PlanScheduleResult.parse(
      (await schedulePlan(plan.id, { dryRun: true, socialAccountIds: [ig.id] })).body,
    );
    const at = preview.entries[0]?.scheduledAt as string;
    const manual = await api("POST", "/api/schedules", {
      contentId: plan.items[3]?.contentId,
      socialAccountId: ig.id,
      scheduledAt: at,
    });
    expect(manual.status, JSON.stringify(manual.body)).toBe(201);

    const out = PlanScheduleResult.parse(
      (await schedulePlan(plan.id, { socialAccountIds: [ig.id], gapMinutes: 180 })).body,
    );
    expect(out.entries.map((e) => e.skipped)).toEqual([
      null,
      "past",
      "no_date",
      "already_scheduled",
    ]);
    // Moved off the taken time, at least the gap away from it, still on the plan day.
    const moved = out.entries[0]?.scheduledAt as string;
    expect(Math.abs(Date.parse(moved) - Date.parse(at))).toBeGreaterThanOrEqual(3 * 3_600_000);
    expect(studioDate(moved)).toBe(day);
    expect(out.counts).toMatchObject({ posts: 1, skipped: 3, notApproved: 0 });
  });

  it("refuses a plan that is not accepted and accounts of another brand", async () => {
    const brand = await createBrand();
    const other = await createBrand();
    const foreign = await createAccount(other.id, { status: "connected" });
    const proposed = await seedPlan(brand.id, [{ date: inDays(3) }]);
    const refused = expectError(
      { ...(await schedulePlan(proposed, { dryRun: true })), headers: new Headers() },
      409,
      "invalid_transition",
    );
    expect(refused.message).toContain("onaylanmadı");
    const plan = await acceptedPlan(brand.id, [{ date: inDays(3) }]);
    expectError(
      {
        ...(await schedulePlan(plan.id, { dryRun: true, socialAccountIds: [foreign.id] })),
        headers: new Headers(),
      },
      409,
      "conflict",
    );
    expectError(
      { ...(await schedulePlan("missing-plan", { dryRun: true })), headers: new Headers() },
      404,
      "not_found",
    );
  });
});

// --- roles ---------------------------------------------------------------------------------------

const PASSWORD = "dogru-parola-123";
let ip = 0;
const lan = () => ({
  "CF-Connecting-IP": `10.48.${Math.floor(ip / 250)}.${(ip++ % 250) + 1}`,
  "X-Studio-Gateway": "1",
});

async function session(role: "member" | "client", brandIds: string[]) {
  const created = await exports.default.fetch(`${BASE}/api/users`, {
    method: "POST",
    headers: { ...LOCAL, "content-type": "application/json" },
    body: JSON.stringify({
      name: role === "member" ? "Admin" : "Müşteri",
      email: `${uniq(role)}@example.com`,
      role,
      brandIds,
    }),
  });
  expect(created.status).toBe(201);
  const invite = ((await created.json()) as UserWithInvite).invite.token;
  const accepted = await exports.default.fetch(`${BASE}/api/auth/invites/accept`, {
    method: "POST",
    headers: { ...lan(), "content-type": "application/json" },
    body: JSON.stringify({
      token: invite,
      password: PASSWORD,
      deviceName: "Test Mac'i",
      platform: "macos",
    }),
  });
  expect(accepted.status).toBe(200);
  const token = ((await accepted.json()) as SessionIssued).token;
  return () => ({ ...lan(), Authorization: `Bearer ${token}` });
}

describe("plan → calendar: who may schedule (default deny)", () => {
  it("lets an Admin schedule its own brand's plan only, never a customer", async () => {
    const a = await world();
    const b = await world();
    const admin = await session("member", [a.brand.id]);
    const client = await session("client", [a.brand.id]);

    // Admin, own brand: preview and schedule.
    const preview = await schedulePlan(a.plan.id, { dryRun: true }, admin());
    expect(preview.status, JSON.stringify(preview.body)).toBe(200);
    const done = await schedulePlan(a.plan.id, { socialAccountIds: [a.ig.id] }, admin());
    expect(done.status, JSON.stringify(done.body)).toBe(200);
    expect(PlanScheduleResult.parse(done.body).counts.schedules).toBe(3);

    // Admin, another brand's plan or account: 404 (never learns it exists).
    const foreignPlan = await schedulePlan(b.plan.id, { dryRun: true }, admin());
    expect(foreignPlan.status).toBe(404);
    const foreignAccount = await schedulePlan(
      a.plan.id,
      { dryRun: true, socialAccountIds: [b.ig.id] },
      admin(),
    );
    expect(foreignAccount.status).toBe(404);
    expect(await pendingOf(b.brand.id)).toEqual([]);

    // A customer: 403 on the owner's surface, even for its own brand; nothing written.
    const asClient = await schedulePlan(b.plan.id, {}, client());
    expect(asClient.status).toBe(403);
    const ownAsClient = await schedulePlan(a.plan.id, {}, client());
    expect(ownAsClient.status).toBe(403);
    expect(await pendingOf(b.brand.id)).toEqual([]);
    // And the single-post schedule route stays closed to a customer too.
    const single = await exports.default.fetch(`${BASE}/api/schedules`, {
      method: "POST",
      headers: { ...client(), "content-type": "application/json" },
      body: JSON.stringify({
        contentId: b.ids[0],
        socialAccountId: b.ig.id,
        scheduledAt: new Date(Date.now() + 3 * DAY).toISOString(),
      }),
    });
    expect(single.status).toBe(403);
  });

  it("refuses an agent turn of a customer conversation", async () => {
    const w = await world();
    const client = await session("client", [w.brand.id]);
    // The customer opens a conversation and writes: the agent's turn is a customer-mode run.
    const conv = await exports.default.fetch(`${BASE}/api/client/conversations`, {
      method: "POST",
      headers: { ...client(), "content-type": "application/json" },
      body: JSON.stringify({ brandId: w.brand.id }),
    });
    expect(conv.status).toBe(201);
    const { id } = (await conv.json()) as { id: string };
    const sent = await exports.default.fetch(`${BASE}/api/client/conversations/${id}/messages`, {
      method: "POST",
      headers: { ...client(), "content-type": "application/json" },
      body: JSON.stringify({ text: "Postları takvime koyar mısın?" }),
    });
    expect(sent.status).toBe(201);
    const runs = (await api<{ items: { id: string }[] }>("GET", `/api/conversations/${id}/runs`))
      .body;
    const runId = runs.items[0]?.id as string;
    expect(runId).toBeTruthy();
    const res = await schedulePlan(
      w.plan.id,
      {},
      {
        ...lan(),
        Authorization: `Bearer ${env.WORKER_TOKEN}`,
        "X-Studio-Run": runId,
      },
    );
    expect(res.status).toBe(403);
    expect(await pendingOf(w.brand.id)).toEqual([]);
    // The same worker without a customer run (the owner's agent) may.
    const owner = await schedulePlan(
      w.plan.id,
      { dryRun: true },
      {
        ...lan(),
        Authorization: `Bearer ${env.WORKER_TOKEN}`,
      },
    );
    expect(owner.status, JSON.stringify(owner.body)).toBe(200);
  });
});
