import { describe, expect, it } from "vitest";
import {
  createApiClient,
  InviteAcceptRequest,
  isPlaceholderEmail,
  LoginRequest,
  loginIdentifierOf,
  maskEmail,
  normalizeLoginIdentifier,
  normalizeUsername,
  placeholderEmail,
  SessionIssued,
  User,
  UserCreate,
  Username,
  UserUpdate,
} from "../src/index.ts";

const TOKEN = `sus_${"a".repeat(43)}`;

describe("account schemas (paket 1.1)", () => {
  it("takes an identifier (or the older e-mail field) and defaults the platform", () => {
    const parsed = LoginRequest.parse({
      identifier: "  Burak1 ",
      password: "x",
      deviceName: " Mac ",
    });
    expect(parsed).toEqual({
      identifier: "Burak1",
      password: "x",
      deviceName: "Mac",
      platform: "other",
    });
    // Older clients: `email` (anything; the server decides by the `@`).
    const legacy = LoginRequest.parse({
      email: "Deniz@Example.COM",
      password: "x",
      deviceName: "Mac",
    });
    expect(loginIdentifierOf(legacy)).toBe("Deniz@Example.COM");
    expect(loginIdentifierOf({ identifier: "a", email: "b@c.d" })).toBe("a");
    expect(LoginRequest.safeParse({ password: "x", deviceName: "Mac" }).success).toBe(false);
    expect(
      LoginRequest.safeParse({ identifier: " ", password: "x", deviceName: "Mac" }).success,
    ).toBe(false);
  });

  it("normalizes sign-in identifiers: `@` means e-mail, otherwise an ASCII lower-cased username", () => {
    expect(normalizeLoginIdentifier(" Deniz@Example.COM ")).toEqual({
      kind: "email",
      value: "deniz@example.com",
    });
    expect(normalizeLoginIdentifier(" Burak1 ")).toEqual({ kind: "username", value: "burak1" });
    expect(normalizeUsername("BURAK.Koc_1-x")).toBe("burak.koc_1-x");
    // Non-ASCII is never case-folded (no `İ` -> `i̇` surprise): it just matches no account.
    expect(normalizeUsername("İnci")).toBe("İnci");
  });

  it("validates usernames: ASCII letters, digits, . _ -, 3–40, a clear Turkish message", () => {
    expect(Username.parse(" Burak1 ")).toBe("Burak1");
    for (const ok of ["abc", "burak.koc", "b_k-1", "x".repeat(40)]) {
      expect(Username.safeParse(ok).success, ok).toBe(true);
    }
    for (const bad of ["ab", "x".repeat(41), "a@b", "boş luk", "a b", "emoji😀"]) {
      expect(Username.safeParse(bad).success, bad).toBe(false);
    }
    const turkish = Username.safeParse("Işıl");
    expect(turkish.success).toBe(false);
    expect(turkish.error?.issues[0]?.message).toContain("Türkçe karakter");
    const other = Username.safeParse("a+b");
    expect(other.error?.issues[0]?.message).toContain("yalnızca İngilizce harfler");
  });

  it("knows the placeholder e-mail of username-only accounts", () => {
    const email = placeholderEmail("0190aaaa-0000-7000-8000-000000000001");
    expect(email).toBe("0190aaaa-0000-7000-8000-000000000001@kullanici-adi.invalid");
    expect(isPlaceholderEmail(email)).toBe(true);
    expect(isPlaceholderEmail(email.toUpperCase())).toBe(true);
    expect(isPlaceholderEmail("deniz@example.com")).toBe(false);
  });

  it("creates accounts with a username and password, or an e-mail and an invite", () => {
    const base = { name: "Burak", role: "member" as const };
    expect(
      UserCreate.safeParse({ ...base, username: "Burak1", password: "1234567s" }).success,
    ).toBe(true);
    expect(UserCreate.safeParse({ ...base, email: "a@b.co" }).success).toBe(true);
    expect(UserCreate.safeParse({ ...base, email: "a@b.co", password: "1234567s" }).success).toBe(
      true,
    );
    // A username without a password cannot get an invite (no e-mail).
    expect(UserCreate.safeParse({ ...base, username: "Burak1" }).success).toBe(false);
    expect(UserCreate.safeParse({ ...base, password: "1234567s" }).success).toBe(false);
    expect(UserCreate.safeParse({ ...base, username: "Burak1", password: "1234567" }).success).toBe(
      false,
    );
    expect(UserUpdate.safeParse({ username: null }).success).toBe(true);
    expect(UserUpdate.safeParse({ username: "ş" }).success).toBe(false);
  });

  it("reads accounts with a null e-mail, and older answers without a username", () => {
    const base = {
      id: "u",
      tenantId: "t",
      name: "A",
      role: "client",
      status: "active",
      brandIds: [],
      createdAt: "2026-11-26T10:00:00.000Z",
      updatedAt: "2026-11-26T10:00:00.000Z",
    };
    expect(User.parse({ ...base, email: null, username: "Burak1" })).toMatchObject({
      email: null,
      username: "Burak1",
    });
    expect(User.parse({ ...base, email: "a@b.co" }).username ?? null).toBeNull();
  });

  it("enforces the password length (8) on accept, not on sign-in", () => {
    const base = { token: "sui_x", deviceName: "iPhone" };
    expect(InviteAcceptRequest.safeParse({ ...base, password: "1234567" }).success).toBe(false);
    expect(InviteAcceptRequest.safeParse({ ...base, password: "1234567s" }).success).toBe(true);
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
