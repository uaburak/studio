import { env, exports } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { portalCleanup } from "../src/portal/api.ts";
import { AUTH, BASE } from "./helpers.ts";
import {
  bootstrapAdmin,
  call,
  customer,
  db,
  expectPortalError,
  fakeTurnstile,
  resetPortal,
} from "./portal-helpers.ts";

const H = (n: number) => n.toString(16).padStart(64, "0");

async function v1(method: string, path: string, body?: unknown, headers = AUTH) {
  const res = await exports.default.fetch(`${BASE}/v1/portal${path}`, {
    method,
    headers: { ...headers, ...(body !== undefined ? { "content-type": "application/json" } : {}) },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const text = await res.text();
  return {
    status: res.status,
    text,
    // biome-ignore lint/suspicious/noExplicitAny: test-only response bodies
    body: (text ? JSON.parse(text) : null) as any,
  };
}

const post = (n: number) => ({
  hash: H(n),
  type: "post",
  title: `Post ${n}`,
  caption: "Metin",
  status: "in_review",
  platforms: ["instagram"],
  scheduledAt: null,
  publishedAt: null,
  permalink: null,
  planItemId: null,
  media: [],
});

beforeEach(async () => {
  await resetPortal();
  await db().batch(
    ["DELETE FROM portal_comments", "DELETE FROM portal_posts", "DELETE FROM portal_plans"].map(
      (s) => db().prepare(s),
    ),
  );
  fakeTurnstile();
});

afterEach(() => {
  vi.restoreAllMocks();
});

/** Admin; customers A (brand-a) and B (brand-b); one post in each brand. */
async function world() {
  const admin = await bootstrapAdmin();
  const a = await customer(admin, "a@example.com");
  const b = await customer(admin, "b@example.com");
  for (const [brand, user] of [
    ["brand-a", a],
    ["brand-b", b],
  ] as const) {
    await v1("PUT", `/brands/${brand}`, { hash: H(1), name: brand, logo: null });
    await call("PUT", `/portal/api/admin/users/${user.userId}/brands/${brand}`, { token: admin });
  }
  expect((await v1("PUT", "/brands/brand-a/posts/post-a", post(1))).status).toBe(200);
  expect((await v1("PUT", "/brands/brand-b/posts/post-b", post(2))).status).toBe(200);
  return { admin, a, b };
}

const commentsPath = (brand = "brand-a", postId = "post-a") =>
  `/portal/api/brands/${brand}/posts/${postId}/comments`;

describe("customer comments", () => {
  it("writes a revision request and a reply, and reads the thread", async () => {
    const { a } = await world();
    const created = await call("POST", commentsPath(), {
      token: a.session,
      body: { body: "Logoyu biraz büyütür müsünüz?", kind: "revision" },
    });
    expect(created.status, created.text).toBe(201);
    expect(created.body.comment).toMatchObject({
      kind: "revision",
      status: "open",
      author: { name: "a", team: false },
      canDelete: true,
    });
    const reply = await call("POST", commentsPath(), {
      token: a.session,
      body: {
        body: "Bir de renk koyu olsun.",
        kind: "revision",
        parentId: created.body.comment.id,
      },
    });
    expect(reply.status).toBe(201);
    expect(reply.body.comment.kind).toBe("comment"); // replies are never revision requests

    const thread = await call("GET", commentsPath(), { token: a.session });
    expect(thread.body.comments).toHaveLength(1);
    expect(thread.body.comments[0].replies.map((r: { body: string }) => r.body)).toEqual([
      "Bir de renk koyu olsun.",
    ]);
  });

  it("replies are one level deep and stay on the same post", async () => {
    const { a } = await world();
    const top = await call("POST", commentsPath(), { token: a.session, body: { body: "Soru" } });
    const reply = await call("POST", commentsPath(), {
      token: a.session,
      body: { body: "Ek", parentId: top.body.comment.id },
    });
    expectPortalError(
      await call("POST", commentsPath(), {
        token: a.session,
        body: { body: "Üçüncü seviye", parentId: reply.body.comment.id },
      }),
      400,
      "validation_error",
    );
    await v1("PUT", "/brands/brand-a/posts/post-a2", post(3));
    expectPortalError(
      await call("POST", commentsPath("brand-a", "post-a2"), {
        token: a.session,
        body: { body: "Başka posttan", parentId: top.body.comment.id },
      }),
      404,
      "not_found",
    );
  });

  it("validates the text and rate-limits a flood", async () => {
    const { a } = await world();
    expectPortalError(
      await call("POST", commentsPath(), { token: a.session, body: { body: "   " } }),
      400,
      "validation_error",
    );
    expectPortalError(
      await call("POST", commentsPath(), { token: a.session, body: { body: "x".repeat(2001) } }),
      400,
      "validation_error",
    );
    for (let i = 0; i < 20; i++) {
      await call("POST", commentsPath(), { token: a.session, body: { body: `Yorum ${i}` } });
    }
    expectPortalError(
      await call("POST", commentsPath(), { token: a.session, body: { body: "Bir tane daha" } }),
      429,
      "rate_limited",
    );
  });

  it("lets the author delete within 10 minutes only, and nobody else", async () => {
    const { admin, a } = await world();
    const mine = await call("POST", commentsPath(), {
      token: a.session,
      body: { body: "Sil beni" },
    });
    const id = mine.body.comment.id;
    // Another customer of the same brand cannot delete it.
    const other = await customer(admin, "a2@example.com");
    await call("PUT", `/portal/api/admin/users/${other.userId}/brands/brand-a`, { token: admin });
    expectPortalError(
      await call("DELETE", `${commentsPath()}/${id}`, { token: other.session }),
      404,
      "not_found",
    );
    expect((await call("DELETE", `${commentsPath()}/${id}`, { token: a.session })).status).toBe(
      200,
    );
    expect((await call("GET", commentsPath(), { token: a.session })).body.comments).toEqual([]);

    const late = await call("POST", commentsPath(), { token: a.session, body: { body: "Geç" } });
    await db()
      .prepare("UPDATE portal_comments SET created_at = created_at - 600001 WHERE id = ?")
      .bind(late.body.comment.id)
      .run();
    const thread = await call("GET", commentsPath(), { token: a.session });
    expect(thread.body.comments[0].canDelete).toBe(false);
    expectPortalError(
      await call("DELETE", `${commentsPath()}/${late.body.comment.id}`, { token: a.session }),
      409,
      "conflict",
    );
  });

  it("another brand's threads are 404, even through a post id of the own brand", async () => {
    const { a, b } = await world();
    await call("POST", commentsPath("brand-b", "post-b"), {
      token: b.session,
      body: { body: "B" },
    });
    for (const [method, path] of [
      ["GET", commentsPath("brand-b", "post-b")],
      ["POST", commentsPath("brand-b", "post-b")],
      ["GET", commentsPath("brand-a", "post-b")],
      ["POST", commentsPath("brand-a", "post-b")],
    ] as const) {
      expectPortalError(
        await call(method, path, {
          token: a.session,
          ...(method === "POST" ? { body: { body: "x" } } : {}),
        }),
        404,
        "not_found",
      );
    }
  });

  it("needs CSRF protection like every other write", async () => {
    const { a } = await world();
    expectPortalError(
      await call("POST", commentsPath(), {
        token: a.session,
        origin: "https://evil.test",
        body: { body: "x" },
      }),
      403,
      "csrf_failed",
    );
  });
});

describe("admin inbox", () => {
  it("lists open threads, team replies mark them seen, and status can be changed", async () => {
    const { admin, a } = await world();
    const top = await call("POST", commentsPath(), {
      token: a.session,
      body: { body: "Rengi değişsin", kind: "revision" },
    });
    const inbox = await call("GET", "/portal/api/admin/comments", { token: admin });
    expect(inbox.body.comments).toMatchObject([
      {
        id: top.body.comment.id,
        brand: { id: "brand-a" },
        post: { id: "post-a", title: "Post 1" },
        kind: "revision",
      },
    ]);
    // The admin replies on the post page: the thread becomes "seen".
    const reply = await call("POST", commentsPath(), {
      token: admin,
      body: { body: "Hemen bakıyoruz.", parentId: top.body.comment.id },
    });
    expect(reply.body.comment.author.team).toBe(true);
    expect(
      (await call("GET", "/portal/api/admin/comments", { token: admin })).body.comments,
    ).toEqual([]);
    expect(
      (await call("GET", "/portal/api/admin/comments?status=seen", { token: admin })).body.comments,
    ).toHaveLength(1);
    // The customer answers: the thread opens again.
    await call("POST", commentsPath(), {
      token: a.session,
      body: { body: "Teşekkürler", parentId: top.body.comment.id },
    });
    expect(
      (await call("GET", "/portal/api/admin/comments", { token: admin })).body.comments,
    ).toHaveLength(1);

    const resolved = await call(
      "POST",
      `/portal/api/admin/comments/${top.body.comment.id}/status`,
      {
        token: admin,
        body: { status: "resolved" },
      },
    );
    expect(resolved.status).toBe(200);
    expectPortalError(
      await call("GET", "/portal/api/admin/comments", { token: a.session }),
      403,
      "forbidden",
    );
  });
});

describe("Mac pull and push", () => {
  it("pulls changes with a cursor, acks them, and replies / sets status", async () => {
    const { a } = await world();
    const first = await call("POST", commentsPath(), {
      token: a.session,
      body: { body: "Revize: başlık", kind: "revision" },
    });
    await call("POST", commentsPath(), { token: a.session, body: { body: "Soru" } });

    const page = await v1("GET", "/comments?limit=1");
    expect(page.body.items).toHaveLength(1);
    expect(page.body.items[0]).toMatchObject({
      brandId: "brand-a",
      postId: "post-a",
      authorKind: "customer",
      kind: "revision",
      deleted: false,
    });
    expect(page.body.nextCursor).toMatch(/^\d+:/);
    const rest = await v1("GET", `/comments?after=${encodeURIComponent(page.body.nextCursor)}`);
    expect(rest.body.items).toHaveLength(1);
    expect(rest.body.nextCursor).toBeNull();
    const cursor = rest.body.cursor as string;
    expect((await v1("GET", `/comments?after=${encodeURIComponent(cursor)}`)).body.items).toEqual(
      [],
    );

    expect((await v1("POST", "/comments/ack", { ids: [first.body.comment.id] })).status).toBe(204);
    const pulled = await db()
      .prepare("SELECT pulled_at FROM portal_comments WHERE id = ?")
      .bind(first.body.comment.id)
      .first<{ pulled_at: number | null }>();
    expect(pulled?.pulled_at).not.toBeNull();

    // Reply from the Mac: idempotent, shown to the customer as the team, thread becomes seen.
    const reply = {
      id: "mac-reply-1",
      parentId: first.body.comment.id,
      body: "Düzeltip gönderiyoruz.",
    };
    expect((await v1("POST", "/comments", reply)).status).toBe(201);
    expect((await v1("POST", "/comments", reply)).body).toEqual({ ok: true, created: false });
    expect((await v1("POST", "/comments", { ...reply, parentId: "other" })).status).toBe(409);
    const thread = await call("GET", commentsPath(), { token: a.session });
    const top = thread.body.comments.find((c: { id: string }) => c.id === first.body.comment.id);
    expect(top.status).toBe("seen");
    expect(top.replies[0]).toMatchObject({
      body: "Düzeltip gönderiyoruz.",
      author: { name: "Burak KOÇ", team: true },
    });

    expect(
      (await v1("PUT", `/comments/${first.body.comment.id}/status`, { status: "resolved" })).status,
    ).toBe(204);
    expect((await v1("PUT", "/comments/mac-reply-1/status", { status: "resolved" })).status).toBe(
      404,
    );
    // Changes made on the Mac come back in the next pull (the Mac stores them idempotently).
    const changes = await v1("GET", `/comments?after=${encodeURIComponent(cursor)}`);
    expect(changes.body.items.map((c: { id: string }) => c.id).sort()).toEqual(
      [first.body.comment.id, "mac-reply-1"].sort(),
    );
  });

  it("needs the publisher token", async () => {
    await world();
    expect((await v1("GET", "/comments", undefined, {} as typeof AUTH)).status).toBe(401);
    expect(
      (
        await v1(
          "POST",
          "/comments",
          { id: "x", parentId: "y", body: "z" },
          { authorization: "Bearer no" },
        )
      ).status,
    ).toBe(401);
  });

  it("drops pulled comments of a brand nobody sees any more", async () => {
    const { admin, a } = await world();
    const c1 = await call("POST", commentsPath(), { token: a.session, body: { body: "Pulled" } });
    await call("POST", commentsPath(), { token: a.session, body: { body: "Not pulled" } });
    await v1("POST", "/comments/ack", { ids: [c1.body.comment.id] });
    await call("DELETE", `/portal/api/admin/users/${a.userId}/brands/brand-a`, { token: admin });
    await portalCleanup(env);
    const rows = await db().prepare("SELECT body FROM portal_comments").all<{ body: string }>();
    expect(rows.results.map((r) => r.body)).toEqual(["Not pulled"]);
  });
});
