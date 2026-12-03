import { exports } from "cloudflare:workers";
import { WEB_SESSION_COOKIE } from "@studio/contract";
import { describe, expect, it } from "vitest";
import { BASE } from "./helpers.ts";

/*
 * Local mode (the API on the owner's Mac) has no web app: the web sign-in routes do not exist and
 * the session cookie is never read, whatever it holds (lib/web-session.ts is cloud mode only).
 */

const page = { "Sec-Fetch-Site": "same-origin", Origin: "http://127.0.0.1:5183" };

describe("web session in local mode", () => {
  it("has no web sign-in routes (404)", async () => {
    for (const path of ["/api/auth/web/login", "/api/auth/web/invites/accept"]) {
      const res = await exports.default.fetch(`${BASE}${path}`, {
        method: "POST",
        headers: { ...page, "content-type": "application/json" },
        body: JSON.stringify({ email: "a@example.com", password: "x", deviceName: "Safari" }),
      });
      expect(res.status, path).toBe(404);
      expect(res.headers.get("Set-Cookie")).toBeNull();
    }
  });

  it("ignores the cookie: a request with only a cookie is not signed in", async () => {
    const res = await exports.default.fetch(`${BASE}/api/brands`, {
      headers: {
        "CF-Connecting-IP": "203.0.113.5",
        Cookie: `${WEB_SESSION_COOKIE}=sus_${"a".repeat(43)}`,
        "Sec-Fetch-Site": "same-origin",
      },
    });
    expect(res.status).toBe(401);
    // Nothing to clear: the cookie is not this mode's business.
    expect(res.headers.get("Set-Cookie")).toBeNull();
  });
});
