import { env } from "cloudflare:workers";
import type { User } from "@studio/contract";
import { beforeEach, describe, expect, it } from "vitest";
import { BOOTSTRAP_TOKEN, bearer, call, expectCode, PASSWORD, signedIn } from "./cloud-helpers.ts";

/*
 * Son sahip kuralı (bulut kipi): sahibin kendini ya da son öteki sahibi silmesi, rolünü düşürmesi
 * ya da devre dışı bırakması ilk kurulumu (POST /api/auth/bootstrap) yeniden açmamalı ve kimseyi
 * dışarıda bırakmamalı. Son etkin sahip her yolda 409 alır.
 */

beforeEach(async () => {
  await env.DB.prepare("delete from rate_limits").run();
});

/** Leaves `keep` as the only enabled owner (other tests of this file made owners too). */
async function onlyOwner(keep: string) {
  await env.DB.prepare(
    "update users set disabled_at = ? where role = 'owner' and id <> ? and disabled_at is null",
  )
    .bind(Date.now(), keep)
    .run();
}

async function owners(): Promise<number> {
  const row = await env.DB.prepare(
    "select count(*) as n from users where role = 'owner' and disabled_at is null",
  ).first<{ n: number }>();
  return row?.n ?? 0;
}

async function bootstrapAnswer(): Promise<number> {
  const res = await call(
    "POST",
    "/api/auth/bootstrap",
    {},
    {
      bootstrapToken: BOOTSTRAP_TOKEN,
      email: `yeni-${crypto.randomUUID().slice(0, 8)}@example.com`,
      name: "Yabancı",
      password: "baska-parola-123",
      deviceName: "Yabancı Mac",
    },
  );
  return res.status;
}

describe("the last enabled owner", () => {
  it("cannot delete, demote or disable itself; the first-owner setup stays closed", async () => {
    const owner = await signedIn("owner");
    await onlyOwner(owner.userId);
    const me = bearer(owner.token);

    for (const [method, body] of [
      ["DELETE", undefined],
      ["PATCH", { role: "member" }],
      ["PATCH", { role: "client", brandIds: [] }],
      ["PATCH", { disabled: true }],
    ] as const) {
      const res = await call(method, `/api/users/${owner.userId}`, me, body);
      // A client without brands is a 400 before the rule; every other change is the rule's 409.
      if (res.status === 400) continue;
      expectCode(res, 409, "conflict");
    }
    // Still there, still an enabled owner, still signed in.
    const row = await env.DB.prepare("select role, disabled_at from users where id = ?")
      .bind(owner.userId)
      .first<{ role: string; disabled_at: number | null }>();
    expect(row).toEqual({ role: "owner", disabled_at: null });
    expect((await call("GET", "/api/auth/me", me)).status).toBe(200);
    // Nothing was recorded that did not happen.
    const audits = await env.DB.prepare(
      "select count(*) as n from audit_log where entity_id = ? and action in ('user.delete', 'user.update', 'user.disable')",
    )
      .bind(owner.userId)
      .first<{ n: number }>();
    expect(audits?.n).toBe(0);
    expect(await bootstrapAnswer()).toBe(409);
    // A harmless change of the last owner still goes through.
    const renamed = await call<User>("PATCH", `/api/users/${owner.userId}`, me, { name: "Sahip" });
    expect(renamed.status, JSON.stringify(renamed.body)).toBe(200);
  });

  it("an owner goes while another enabled owner stays, but never the last one", async () => {
    const first = await signedIn("owner");
    await onlyOwner(first.userId);
    const second = await signedIn("owner");
    // The second deletes the first: fine, the second stays.
    expect((await call("DELETE", `/api/users/${first.userId}`, bearer(second.token))).status).toBe(
      204,
    );
    expect(await owners()).toBe(1);
    // Now the second is the last one.
    expectCode(
      await call("DELETE", `/api/users/${second.userId}`, bearer(second.token)),
      409,
      "conflict",
    );
    expect(await bootstrapAnswer()).toBe(409);
  });

  it("a disabled owner does not count as the one that stays", async () => {
    const active = await signedIn("owner");
    await onlyOwner(active.userId);
    const other = await signedIn("owner");
    // Disabling the other one is fine (the active one stays).
    expect(
      (await call("PATCH", `/api/users/${other.userId}`, bearer(active.token), { disabled: true }))
        .status,
    ).toBe(200);
    // The active one cannot now leave the owners on the strength of a disabled one.
    expectCode(
      await call("PATCH", `/api/users/${active.userId}`, bearer(active.token), { role: "member" }),
      409,
      "conflict",
    );
    expectCode(
      await call("DELETE", `/api/users/${active.userId}`, bearer(active.token)),
      409,
      "conflict",
    );
    // Deleting the disabled one is fine.
    expect((await call("DELETE", `/api/users/${other.userId}`, bearer(active.token))).status).toBe(
      204,
    );
    expect(await owners()).toBe(1);
  });

  it("an owner of another tenant does not count as the one that stays", async () => {
    const me = await signedIn("owner");
    await onlyOwner(me.userId);
    // An enabled owner, but of another tenant: it cannot sign in to this one.
    const tenantId = `kiraci-${crypto.randomUUID().slice(0, 8)}`;
    const now = Date.now();
    await env.DB.prepare(
      "insert into tenants (id, name, created_at, updated_at) values (?, 'Başka ajans', ?, ?)",
    )
      .bind(tenantId, now, now)
      .run();
    const strangerId = crypto.randomUUID();
    await env.DB.prepare(
      `insert into users (id, tenant_id, email, name, role, password_hash, disabled_at, created_at, updated_at)
       values (?, ?, ?, 'Yabancı sahip', 'owner', null, null, ?, ?)`,
    )
      .bind(strangerId, tenantId, `yabanci-${now}@example.com`, now, now)
      .run();

    // Deleting itself (the KVKK / App Store route) is refused: it is its tenant's last owner.
    expectCode(
      await call("POST", "/api/auth/account/delete", bearer(me.token), { password: PASSWORD }),
      409,
      "conflict",
    );
    // Nor can it be deleted, demoted or disabled on the other tenant's strength.
    expectCode(await call("DELETE", `/api/users/${me.userId}`, bearer(me.token)), 409, "conflict");
    expectCode(
      await call("PATCH", `/api/users/${me.userId}`, bearer(me.token), { disabled: true }),
      409,
      "conflict",
    );
    const row = await env.DB.prepare("select role, disabled_at from users where id = ?")
      .bind(me.userId)
      .first<{ role: string; disabled_at: number | null }>();
    expect(row).toEqual({ role: "owner", disabled_at: null });
    expect((await call("GET", "/api/auth/me", bearer(me.token))).status).toBe(200);

    // A second owner of its own tenant: now it may delete itself.
    await signedIn("owner");
    expect(
      (await call("POST", "/api/auth/account/delete", bearer(me.token), { password: PASSWORD }))
        .status,
    ).toBe(204);
    await env.DB.prepare("delete from users where id = ?").bind(strangerId).run();
  });

  it("two owners deleting each other at once leave one owner", async () => {
    const a = await signedIn("owner");
    await onlyOwner(a.userId);
    const b = await signedIn("owner");
    const results = await Promise.all([
      call("DELETE", `/api/users/${b.userId}`, bearer(a.token)),
      call("DELETE", `/api/users/${a.userId}`, bearer(b.token)),
    ]);
    const statuses = results.map((r) => r.status).sort();
    // One goes (204); the other is refused (409), or finds its own session gone (401).
    expect(statuses.filter((s) => s === 204)).toHaveLength(1);
    expect(await owners()).toBe(1);
    expect(await bootstrapAnswer()).toBe(409);
  });
});
