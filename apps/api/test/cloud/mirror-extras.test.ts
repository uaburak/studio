import { abortAllDurableObjects } from "cloudflare:test";
import { env, exports } from "cloudflare:workers";
import {
  ClientBrandList,
  DEFAULT_TENANT_ID,
  type MirrorChanges,
  type MirrorItem,
  type SessionIssued,
} from "@studio/contract";
import { beforeEach, describe, expect, it } from "vitest";
import { randomToken, sha256Hex } from "../../src/lib/crypto.ts";
import { newId } from "../../src/lib/ids.ts";
import { bearer, CLOUD_BASE, call, publicPeer } from "./cloud-helpers.ts";
import { batch, macPost, mirrorToken } from "./mirror-fixtures.ts";

/*
 * Aynalama eksikleri: Mac'te davet edilen müşteri bulutta daveti kabul eder (bulutta konan parola
 * Mac'in kopyasıyla silinmez); markanın logosu ve renkleri müşteriye görünür (dosyası `brands/…`
 * altında); bulutun yayıncısının `needs_reauth` dediği hesap değişiklik akışıyla Mac'e gider.
 */

beforeEach(async () => {
  await abortAllDurableObjects();
  await env.DB.prepare("delete from rate_limits").run();
});

function brandRow(id: string, now: number): MirrorItem {
  return {
    op: "upsert",
    table: "brands",
    row: {
      id,
      name: "Gituar",
      slug: `gituar-${id.slice(-8)}`,
      default_language: "tr",
      status: "active",
      tenant_id: DEFAULT_TENANT_ID,
      created_at: now,
      updated_at: now,
    },
  };
}

function customerRow(id: string, now: number, extra: Record<string, string | number | null> = {}) {
  return {
    op: "upsert" as const,
    table: "users" as const,
    row: {
      id,
      tenant_id: DEFAULT_TENANT_ID,
      email: `musteri-${id.slice(-8)}@example.com`,
      name: "Müşteri",
      role: "client",
      password_hash: null,
      disabled_at: null,
      created_at: now,
      updated_at: now,
      ...extra,
    },
  };
}

async function accept(token: string, password = "musteri-parola-123") {
  return call<SessionIssued>(
    "POST",
    "/api/auth/invites/accept",
    {},
    { token, password, deviceName: "Müşterinin telefonu", platform: "ios" },
  );
}

describe("invites made on the Mac", () => {
  it("are accepted in the cloud; the password set there survives the Mac's later copies", async () => {
    const { m } = await mirrorToken();
    const now = Date.now();
    const brandId = newId();
    const userId = newId();
    const token = `sui_${randomToken(32)}`;
    const invite = {
      id: newId(),
      user_id: userId,
      code_hash: await sha256Hex(token),
      created_by: newId(), // the Mac's owner: not an account of the cloud
      created_at: now,
      expires_at: now + 72 * 3_600_000,
      used_at: null,
    };
    const first = await batch(m, [
      brandRow(brandId, now),
      customerRow(userId, now),
      {
        op: "replace",
        table: "user_brands",
        parentId: userId,
        rows: [{ user_id: userId, brand_id: brandId, created_at: now }],
      },
      { op: "upsert", table: "user_invites", row: invite },
    ]);
    expect(first.rejected).toEqual([]);

    const accepted = await accept(token);
    expect(accepted.status, JSON.stringify(accepted.body)).toBe(200);
    const signedIn = bearer(accepted.body.token);
    expect((await call("GET", "/api/client/brands", signedIn)).status).toBe(200);
    // Single use.
    expect((await accept(token)).status).toBe(401);

    // The Mac pushes the account again (a newer change there, no password) and the invite unused.
    const later = await batch(m, [
      customerRow(userId, Date.now() + 1_000, { name: "Müşteri Hanım" }),
      { op: "upsert", table: "user_invites", row: invite },
    ]);
    expect(later.rejected).toEqual([]);
    const row = await env.DB.prepare("select name, password_hash from users where id = ?")
      .bind(userId)
      .first<{ name: string; password_hash: string | null }>();
    expect(row?.name).toBe("Müşteri Hanım");
    expect(row?.password_hash).toBeTruthy();
    const used = await env.DB.prepare("select used_at from user_invites where id = ?")
      .bind(invite.id)
      .first<{ used_at: number | null }>();
    expect(used?.used_at).not.toBeNull();
    expect((await accept(token)).status).toBe(401);
    // Still signs in with the password set in the cloud.
    const login = await call(
      "POST",
      "/api/auth/login",
      {},
      {
        email: `musteri-${userId.slice(-8)}@example.com`,
        password: "musteri-parola-123",
        deviceName: "Müşterinin telefonu",
        platform: "ios",
      },
    );
    expect(login.status, JSON.stringify(login.body)).toBe(200);
  });

  it("never for an owner account or an account the cloud does not hold", async () => {
    const { m, owner } = await mirrorToken();
    const now = Date.now();
    const token = `sui_${randomToken(32)}`;
    const result = await batch(m, [
      {
        op: "upsert",
        table: "user_invites",
        row: {
          id: newId(),
          user_id: owner.userId,
          code_hash: await sha256Hex(token),
          created_by: null,
          created_at: now,
          expires_at: now + 3_600_000,
          used_at: null,
        },
      },
      {
        op: "upsert",
        table: "user_invites",
        row: {
          id: newId(),
          user_id: newId(),
          code_hash: await sha256Hex(`sui_${randomToken(32)}`),
          created_by: null,
          created_at: now,
          expires_at: now + 3_600_000,
          used_at: null,
        },
      },
    ]);
    expect(result.rejected).toHaveLength(2);
    expect((await accept(token)).status).toBe(401);
  });
});

describe("the brand kit's customer-visible part", () => {
  it("shows the Mac's logo and colours to the brand's customers; the rest of the kit stays", async () => {
    const { m } = await mirrorToken();
    const now = Date.now();
    const brandId = newId();
    const logoId = newId();
    const customerId = newId();
    const key = `brands/${brandId}/assets/${logoId}.png`;
    const bytes = new TextEncoder().encode(`logo-${now}`);
    const sha256 = [...new Uint8Array(await crypto.subtle.digest("SHA-256", bytes))]
      .map((b) => b.toString(16).padStart(2, "0"))
      .join("");
    const put = await exports.default.fetch(
      `${CLOUD_BASE}/api/mirror/media/${encodeURIComponent(key)}`,
      {
        method: "PUT",
        headers: { ...m, ...publicPeer(), "content-type": "image/png", "x-studio-sha256": sha256 },
        body: bytes,
      },
    );
    expect(put.status).toBe(200);
    // A kit the cloud already had (from before mirroring): its notes are not the Mac's to clear.
    await env.MEDIA.put(
      `brands/${brandId}/kit.json`,
      JSON.stringify({
        logos: [],
        fonts: [],
        palette: [],
        samples: [],
        notes: "eski not",
        updatedAt: null,
      }),
    );
    const result = await batch(m, [
      brandRow(brandId, now),
      customerRow(customerId, now),
      {
        op: "replace",
        table: "user_brands",
        parentId: customerId,
        rows: [{ user_id: customerId, brand_id: brandId, created_at: now }],
      },
      {
        op: "upsert",
        table: "brand_kits",
        row: {
          brand_id: brandId,
          logos: JSON.stringify([
            { assetId: logoId, background: "light" },
            { assetId: newId(), background: "dark" },
          ]),
          palette: JSON.stringify([{ name: "primary", hex: "#1A2B3C" }]),
        },
      },
      {
        op: "upsert",
        table: "assets",
        row: {
          id: logoId,
          brand_id: brandId,
          kind: "logo",
          source: "upload",
          object_key: key,
          mime_type: "image/png",
          bytes: bytes.byteLength,
          sha256,
          width: 10,
          height: 10,
          duration_ms: null,
          original_filename: "logo.png",
          created_at: now,
          deleted_at: null,
          updated_at: now,
        },
      },
    ]);
    expect(result.rejected).toEqual([]);
    const kit = (await (await env.MEDIA.get(`brands/${brandId}/kit.json`))?.json()) as {
      logos: { assetId: string }[];
      palette: { hex: string }[];
      notes: string;
    };
    // The unknown logo is left out; the notes the cloud held stay.
    expect(kit.logos.map((l) => l.assetId)).toEqual([logoId]);
    expect(kit.palette).toEqual([{ name: "primary", hex: "#1A2B3C" }]);
    expect(kit.notes).toBe("eski not");

    // The customer sees the logo and can load it.
    await env.DB.prepare("update users set password_hash = ? where id = ?")
      .bind(
        await (await import("../../src/lib/passwords.ts")).hashPassword("musteri-parola-123"),
        customerId,
      )
      .run();
    const login = await call<SessionIssued>(
      "POST",
      "/api/auth/login",
      {},
      {
        email: `musteri-${customerId.slice(-8)}@example.com`,
        password: "musteri-parola-123",
        deviceName: "Telefon",
        platform: "ios",
      },
    );
    expect(login.status, JSON.stringify(login.body)).toBe(200);
    const c = bearer(login.body.token);
    const brands = ClientBrandList.parse((await call("GET", "/api/client/brands", c)).body);
    expect(brands.items).toEqual([{ id: brandId, name: "Gituar", logoAssetId: logoId }]);
    const file = await exports.default.fetch(`${CLOUD_BASE}/api/client/media/${logoId}`, {
      headers: { ...c, ...publicPeer() },
    });
    expect(file.status).toBe(200);
    expect(new Uint8Array(await file.arrayBuffer())).toEqual(bytes);

    // The same kit again: nothing written.
    const again = await batch(m, [
      {
        op: "upsert",
        table: "brand_kits",
        row: {
          brand_id: brandId,
          logos: JSON.stringify([{ assetId: logoId, background: "light" }]),
          palette: JSON.stringify([{ name: "primary", hex: "#1A2B3C" }]),
        },
      },
    ]);
    expect(again).toMatchObject({ applied: 0, kept: 1, rejected: [] });
    // Garbage is refused.
    const bad = await batch(m, [
      { op: "upsert", table: "brand_kits", row: { brand_id: brandId, logos: "{", palette: "[]" } },
    ]);
    expect(bad.rejected).toHaveLength(1);
  });
});

describe("accounts signed out in the cloud", () => {
  it("reach the Mac through the change feed (status and token health only)", async () => {
    const { m } = await mirrorToken();
    const post = macPost();
    await batch(m, post.items);
    const start = await call<MirrorChanges>("GET", "/api/mirror/changes", m);
    let cursor = start.body.cursor;
    for (let i = 0; i < 20 && start.body.more; i++) {
      const next = await call<MirrorChanges>("GET", `/api/mirror/changes?since=${cursor}`, m);
      cursor = next.body.cursor;
      if (!next.body.more) break;
    }
    // A connected account is not news for the Mac.
    const quiet = await call<MirrorChanges>("GET", `/api/mirror/changes?since=${cursor}`, m);
    expect(quiet.body.items.filter((i) => i.table.startsWith("social_account"))).toEqual([]);

    // The cloud's publisher finds the account signed out.
    const at = Date.now() + 5;
    await env.DB.batch([
      env.DB.prepare(
        "update social_accounts set status = 'needs_reauth', updated_at = ? where id = ?",
      ).bind(at, post.accountId),
      env.DB.prepare(
        "update social_account_tokens set health = 'invalid', checked_at = ?, updated_at = ? where social_account_id = ?",
      ).bind(at, at, post.accountId),
    ]);
    const news = await call<MirrorChanges>("GET", `/api/mirror/changes?since=${cursor}`, m);
    const rows = news.body.items.filter((i) => i.table.startsWith("social_account"));
    expect(rows).toEqual([
      {
        table: "social_accounts",
        row: { id: post.accountId, status: "needs_reauth", updated_at: at },
      },
      {
        table: "social_account_tokens",
        row: {
          social_account_id: post.accountId,
          health: "invalid",
          checked_at: at,
          updated_at: at,
        },
      },
    ]);
    // Never the sealed token.
    expect(JSON.stringify(news.body)).not.toContain("sealed-bytes");

    // The Mac's copy of the same row comes back unchanged: the cloud keeps its record.
    const echo = await batch(m, [
      {
        op: "upsert",
        table: "social_accounts",
        row: {
          ...(post.items[1] as { row: Record<string, unknown> }).row,
          status: "needs_reauth",
          updated_at: at,
        } as never,
      },
    ]);
    expect(echo).toMatchObject({ applied: 0, kept: 1 });
  });
});
