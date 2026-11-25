import { describe, expect, it } from "vitest";
import {
  createApiClient,
  InviteAcceptRequest,
  LoginRequest,
  maskEmail,
  SessionIssued,
  UserCreate,
  UserUpdate,
} from "../src/index.ts";

const TOKEN = `sus_${"a".repeat(43)}`;

describe("account schemas (paket 1.1)", () => {
  it("normalises e-mails and defaults the platform", () => {
    const parsed = LoginRequest.parse({
      email: "  Deniz@Example.COM ",
      password: "x",
      deviceName: " Mac ",
    });
    expect(parsed).toEqual({
      email: "deniz@example.com",
      password: "x",
      deviceName: "Mac",
      platform: "other",
    });
    expect(
      LoginRequest.safeParse({ email: "nope", password: "x", deviceName: "Mac" }).success,
    ).toBe(false);
  });

  it("enforces the password length on accept, not on sign-in", () => {
    const base = { token: "sui_x", deviceName: "iPhone" };
    expect(InviteAcceptRequest.safeParse({ ...base, password: "123456789" }).success).toBe(false);
    expect(InviteAcceptRequest.safeParse({ ...base, password: "1234567890" }).success).toBe(true);
    expect(InviteAcceptRequest.safeParse({ ...base, password: "x".repeat(129) }).success).toBe(
      false,
    );
  });

  it("knows the roles and token shapes", () => {
    expect(UserCreate.safeParse({ name: "A", email: "a@b.co", role: "admin" }).success).toBe(false);
    expect(UserCreate.parse({ name: "A", email: "a@b.co", role: "client" }).brandIds).toEqual([]);
    expect(UserUpdate.safeParse({ role: "member", disabled: true }).success).toBe(true);
    const user = {
      id: "u",
      tenantId: "t",
      email: "a@b.co",
      name: "A",
      role: "client",
      status: "active",
      brandIds: [],
      createdAt: "2026-11-26T10:00:00.000Z",
      updatedAt: "2026-11-26T10:00:00.000Z",
    };
    const issued = { token: TOKEN, expiresAt: "2026-12-26T10:00:00.000Z", user };
    expect(SessionIssued.safeParse(issued).success).toBe(true);
    expect(SessionIssued.safeParse({ ...issued, token: "sdt_abc" }).success).toBe(false);
  });

  it("masks e-mails to the first character", () => {
    expect(maskEmail("deniz@example.com")).toBe("d***@example.com");
    expect(maskEmail("x@y.z")).toBe("x***@y.z");
    expect(maskEmail("broken")).toBe("***");
  });
});

describe("account client", () => {
  it("calls the account routes with the caller's session header", async () => {
    const seen: { url: string; method: string; auth: string | null }[] = [];
    const client = createApiClient({
      baseUrl: "http://studio.test",
      fetch: (async (input: RequestInfo | URL, init?: RequestInit) => {
        const headers = new Headers(init?.headers);
        seen.push({
          url: String(input),
          method: init?.method ?? "GET",
          auth: headers.get("authorization"),
        });
        return new Response(null, { status: 204 });
      }) as typeof fetch,
    });
    const init = { headers: { authorization: `Bearer ${TOKEN}` } };
    await client.auth.logout(init);
    await client.auth.revokeSession("s/1", init);
    await client.users.delete("u1");
    expect(seen).toEqual([
      { url: "http://studio.test/api/auth/logout", method: "POST", auth: `Bearer ${TOKEN}` },
      {
        url: "http://studio.test/api/auth/sessions/s%2F1",
        method: "DELETE",
        auth: `Bearer ${TOKEN}`,
      },
      { url: "http://studio.test/api/users/u1", method: "DELETE", auth: null },
    ]);
  });
});
