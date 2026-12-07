import { describe, expect, it } from "vitest";
import {
  ComputerInput,
  DESKTOP_REDIRECT_RE,
  DesktopExchange,
  DirectoryLink,
  GOOGLE_IOS_CLIENT_ID,
  GOOGLE_IOS_REDIRECT_SCHEME,
  GOOGLE_SCOPES,
  PairingTicketClaim,
  TicketKey,
} from "../src/index.ts";

const key = {
  kid: "k1",
  kty: "EC",
  crv: "P-256",
  x: "TbR3qlearjo1ygOqaDw1k9C-dxjTHbfhley1iD-dywo",
  y: "0rtPGJkwToSzGXU7wkdIvm3mx6hVnYMG0zWiutftXQ4",
} as const;

describe("account directory schemas", () => {
  it("asks Google only for openid, email and profile", () => {
    expect(GOOGLE_SCOPES.split(" ").sort()).toEqual(["email", "openid", "profile"]);
  });

  it("derives the iOS redirect scheme from the iOS client id", () => {
    const prefix = GOOGLE_IOS_CLIENT_ID.replace(".apps.googleusercontent.com", "");
    expect(GOOGLE_IOS_REDIRECT_SCHEME).toBe(`com.googleusercontent.apps.${prefix}`);
  });

  it("accepts only a loopback IPv4 redirect on /studio-auth for the desktop", () => {
    expect(DESKTOP_REDIRECT_RE.test("http://127.0.0.1:53111/studio-auth")).toBe(true);
    for (const bad of [
      "http://localhost:53111/studio-auth",
      "https://127.0.0.1:53111/studio-auth",
      "http://127.0.0.1:53111/studio-auth/x",
      "http://127.0.0.1.evil.test:53111/studio-auth",
      "http://127.0.0.1/studio-auth",
    ]) {
      expect(DESKTOP_REDIRECT_RE.test(bad), bad).toBe(false);
    }
  });

  it("keeps only public EC P-256 keys as ticket keys", () => {
    expect(TicketKey.safeParse(key).success).toBe(true);
    expect(TicketKey.safeParse({ ...key, crv: "P-384" }).success).toBe(false);
    // A private `d` is stripped, never kept.
    const parsed = TicketKey.parse({ ...key, d: "secret" });
    expect("d" in parsed).toBe(false);
  });

  it("fills a computer's empty routes and refuses a malformed exchange", () => {
    const computer = ComputerInput.parse({ name: "Ayşe'nin Mac'i", platform: "macos" });
    expect(computer.routes.lanAddresses).toEqual([]);
    expect(computer.macId).toBeNull();
    const exchange = {
      code: `sdx_${"a".repeat(43)}`,
      codeVerifier: "v".repeat(43),
      installId: "i".repeat(32),
      computer: { name: "PC", platform: "windows" },
    };
    expect(DesktopExchange.safeParse(exchange).success).toBe(true);
    expect(DesktopExchange.safeParse({ ...exchange, code: "sdx_short" }).success).toBe(false);
    expect(DesktopExchange.safeParse({ ...exchange, installId: "short" }).success).toBe(false);
  });

  it("needs at least one key to link and a ticket to pair", () => {
    const link = { computerId: "c1", accountId: "a1", email: "a@b.test", keys: [key] };
    expect(DirectoryLink.safeParse(link).success).toBe(true);
    expect(DirectoryLink.safeParse({ ...link, keys: [] }).success).toBe(false);
    expect(
      PairingTicketClaim.parse({ ticket: "x".repeat(20), deviceName: "iPhone" }).platform,
    ).toBe("other");
    expect(PairingTicketClaim.safeParse({ ticket: "short", deviceName: "iPhone" }).success).toBe(
      false,
    );
  });
});
