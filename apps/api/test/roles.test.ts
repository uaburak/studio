import { exports } from "cloudflare:workers";
import {
  AuthMe,
  type ClientContentList,
  fullPermissions,
  permissionOfRequest,
  Role,
  RoleList,
  type SessionIssued,
  SIMPLE_PERMISSIONS,
  SYSTEM_ROLE_IDS,
  setSimple,
  simpleAllowed,
  type UserWithInvite,
} from "@studio/contract";
import { describe, expect, it } from "vitest";
import { BASE, createBrand, LOCAL, uniq } from "./helpers.ts";

/*
 * Roles and permissions (0190): two fixed roles (Admin, Müşteri) whose permissions the owner ticks;
 * every request of an Admin or customer session is checked against them, area by area.
 */

const PASSWORD = "dogru-parola-123";
let ip = 0;
const lan = () => ({ "CF-Connecting-IP": `10.48.0.${(ip++ % 250) + 1}`, "X-Studio-Gateway": "1" });

async function call<T = unknown>(
  method: string,
  path: string,
  headers: Record<string, string>,
  body?: unknown,
): Promise<{ status: number; body: T }> {
  const res = await exports.default.fetch(`${BASE}${path}`, {
    method,
    headers: { ...headers, ...(body !== undefined ? { "content-type": "application/json" } : {}) },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const text = await res.text();
  const parsed = res.headers.get("content-type")?.includes("json") ? JSON.parse(text) : text;
  return { status: res.status, body: parsed as T };
}

async function account(role: "member" | "client", brandIds: string[]) {
  const created = await call<UserWithInvite>("POST", "/api/users", LOCAL, {
    name: "Deneme",
    email: `${uniq(role)}@example.com`,
    role,
    brandIds,
  });
  expect(created.status, JSON.stringify(created.body)).toBe(201);
  const accepted = await call<SessionIssued>("POST", "/api/auth/invites/accept", lan(), {
    token: created.body.invite.token,
    password: PASSWORD,
    deviceName: "Mac",
    platform: "macos",
  });
  expect(accepted.status).toBe(200);
  const token = accepted.body.token;
  return {
    user: created.body.user,
    headers: () => ({ ...lan(), Authorization: `Bearer ${token}` }),
  };
}

const ADMIN = SYSTEM_ROLE_IDS.member;
const CLIENT = SYSTEM_ROLE_IDS.client;

async function setPermissions(id: string, permissions: Record<string, string[]>) {
  const res = await call<Role>("PATCH", `/api/roles/${id}`, LOCAL, { permissions });
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  return Role.parse(res.body);
}

describe("roles (owner)", () => {
  it("lists the two fixed roles with their full permissions", async () => {
    const res = await call<RoleList>("GET", "/api/roles", LOCAL);
    expect(res.status).toBe(200);
    const list = RoleList.parse(res.body);
    expect(list.items.map((r) => r.id).sort()).toEqual([ADMIN, CLIENT].sort());
    const admin = list.items.find((r) => r.id === ADMIN);
    const client = list.items.find((r) => r.id === CLIENT);
    expect(admin?.permissions.posts).toEqual(["view", "create", "edit", "publish", "delete"]);
    expect(client?.permissions.posts).toEqual(["view", "edit", "publish"]);
  });

  it("only changes permissions, keeps known ones, and is the owner's alone", async () => {
    const saved = await setPermissions(CLIENT, {
      posts: ["view", "publish", "create"],
      nope: ["view"],
    });
    expect(saved.permissions).toEqual({ posts: ["view", "publish"] });
    expect(saved.name).toBe("Müşteri");
    expect((await call("POST", "/api/roles", LOCAL, { name: "x", kind: "member" })).status).toBe(
      404,
    );
    expect((await call("DELETE", `/api/roles/${ADMIN}`, LOCAL)).status).toBe(404);
    const brand = await createBrand({ name: uniq("Rol markası") });
    const admin = await account("member", [brand.id]);
    expect((await call("GET", "/api/roles", admin.headers())).status).toBe(403);
    await setPermissions(CLIENT, fullPermissions("client"));
  });
});

describe("permissions are enforced", () => {
  it("Admin without create or media cannot do either; /me names its permissions", async () => {
    const brand = await createBrand({ name: uniq("Yetki markası") });
    const viewer = await account("member", [brand.id]);
    await setPermissions(ADMIN, { posts: ["view"], brand: ["view"] });
    try {
      const me = AuthMe.parse((await call("GET", "/api/auth/me", viewer.headers())).body);
      expect(me.access.roleName).toBe("Admin");
      expect(me.access.permissions).toEqual({ posts: ["view"], brand: ["view"] });
      expect(
        (await call("GET", `/api/contents?brandId=${brand.id}`, viewer.headers())).status,
      ).toBe(200);
      expect((await call("GET", "/api/brands", viewer.headers())).status).toBe(200);
      const create = await call<{ error: { message: string } }>(
        "POST",
        "/api/contents",
        viewer.headers(),
        { brandId: brand.id, title: "Yeni", format: "post" },
      );
      expect(create.status).toBe(403);
      expect(create.body.error.message).toContain("Rolünüz");
      expect((await call("GET", `/api/assets?brandId=${brand.id}`, viewer.headers())).status).toBe(
        403,
      );
      // The owner ticks it again: the next request already may.
      await setPermissions(ADMIN, { posts: ["view", "create"], brand: ["view"], media: ["view"] });
      expect((await call("GET", `/api/assets?brandId=${brand.id}`, viewer.headers())).status).toBe(
        200,
      );
    } finally {
      await setPermissions(ADMIN, fullPermissions("member"));
    }
  });

  it("a customer without approve or chat cannot do either", async () => {
    const brand = await createBrand({ name: uniq("Müşteri markası") });
    const client = await account("client", [brand.id]);
    await setPermissions(CLIENT, { posts: ["view"] });
    try {
      const list = await call<ClientContentList>("GET", "/api/client/contents", client.headers());
      expect(list.status).toBe(200);
      const approve = await call("POST", "/api/client/contents/nope/approve", client.headers(), {});
      expect(approve.status).toBe(403);
      expect((await call("GET", "/api/client/conversations", client.headers())).status).toBe(403);
    } finally {
      await setPermissions(CLIENT, fullPermissions("client"));
    }
  });
});

describe("simple permission rows", () => {
  it("tick and clear every action they cover; a side without the row is untouched", () => {
    const publish = SIMPLE_PERMISSIONS.find((p) => p.id === "posts.publish");
    const brandRow = SIMPLE_PERMISSIONS.find((p) => p.id === "brand");
    if (!publish || !brandRow) throw new Error("rows");
    const full = fullPermissions("member");
    expect(simpleAllowed(full, "member", publish)).toBe(true);
    const off = setSimple(full, "member", publish, false);
    expect(off.posts).toEqual(["view", "create", "edit", "delete"]);
    expect(off.plans).toEqual(["view", "create", "edit", "delete"]);
    expect(simpleAllowed(off, "member", publish)).toBe(false);
    expect(setSimple(off, "member", publish, true)).toEqual(full);
    expect(simpleAllowed(fullPermissions("client"), "client", brandRow)).toBeNull();
    // Every action of every area is covered by some row on its side.
    for (const kind of ["member", "client"] as const) {
      let none = fullPermissions(kind);
      for (const row of SIMPLE_PERMISSIONS) none = setSimple(none, kind, row, false);
      expect(none).toEqual({});
    }
  });
});

describe("permissionOfRequest", () => {
  it("maps requests to areas and actions", () => {
    expect(permissionOfRequest("member", "GET", "/api/contents")).toEqual({
      area: "posts",
      action: "view",
    });
    expect(permissionOfRequest("member", "POST", "/api/contents")).toEqual({
      area: "posts",
      action: "create",
    });
    expect(permissionOfRequest("member", "PATCH", "/api/contents/x")).toEqual({
      area: "posts",
      action: "edit",
    });
    expect(permissionOfRequest("member", "POST", "/api/contents/x/approve")).toEqual({
      area: "posts",
      action: "publish",
    });
    expect(permissionOfRequest("member", "POST", "/api/schedules")).toEqual({
      area: "posts",
      action: "publish",
    });
    expect(permissionOfRequest("member", "DELETE", "/api/assets/x")).toEqual({
      area: "media",
      action: "delete",
    });
    expect(permissionOfRequest("member", "GET", "/api/brands/x/performance")).toEqual({
      area: "performance",
      action: "view",
    });
    expect(permissionOfRequest("member", "GET", "/api/brands")).toBeNull();
    expect(permissionOfRequest("member", "GET", "/api/brands/x")).toBeNull();
    expect(permissionOfRequest("member", "PUT", "/api/brands/x/kit")).toEqual({
      area: "brand",
      action: "edit",
    });
    expect(permissionOfRequest("client", "POST", "/api/client/contents/x/approve")).toEqual({
      area: "posts",
      action: "publish",
    });
    expect(permissionOfRequest("client", "GET", "/api/client/brands")).toBeNull();
  });
});
