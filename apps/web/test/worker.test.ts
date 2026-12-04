import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
  contentSecurityPolicy,
  DEFAULT_WEB_ORIGIN,
  ROBOTS_TXT,
  securityHeaders,
} from "../src/headers.ts";
import worker, { API_BINDING_PROPS, CLIENT_IP_HEADER, type Env, isApiPath } from "../src/worker.ts";

const ORIGIN = "https://app.burakkoc.net";

function env() {
  const api = vi.fn(
    async (request: Request) => new Response(`api ${new URL(request.url).pathname}`),
  );
  const assets = vi.fn(async () => new Response("asset"));
  const bindings: Env = { API: { fetch: api }, ASSETS: { fetch: assets } };
  return { api, assets, bindings };
}

describe("the web app's Worker", () => {
  it("hands /api/* to the cloud API unchanged: method, body, cookie, Origin, Fetch Metadata", async () => {
    const { api, assets, bindings } = env();
    const request = new Request(`${ORIGIN}/api/brands?limit=5`, {
      method: "POST",
      headers: {
        Cookie: "__Host-studio_session=sus_x",
        Origin: ORIGIN,
        "Sec-Fetch-Site": "same-origin",
        "X-Studio-CSRF": "csrf",
        "CF-Connecting-IP": "203.0.113.4",
        "content-type": "application/json",
      },
      body: JSON.stringify({ name: "Marka" }),
    });
    const res = await worker.fetch(request, bindings);
    expect(await res.text()).toBe("api /api/brands");
    expect(assets).not.toHaveBeenCalled();
    const sent = api.mock.calls[0]?.[0] as Request;
    expect(sent.method).toBe("POST");
    expect(sent.url).toBe(`${ORIGIN}/api/brands?limit=5`);
    expect(sent.headers.get("Cookie")).toBe("__Host-studio_session=sus_x");
    expect(sent.headers.get("Origin")).toBe(ORIGIN);
    expect(sent.headers.get("Sec-Fetch-Site")).toBe("same-origin");
    expect(sent.headers.get("X-Studio-CSRF")).toBe("csrf");
    expect(sent.headers.get("CF-Connecting-IP")).toBe("203.0.113.4");
    expect(sent.headers.get("X-Studio-Client-IP")).toBe("203.0.113.4");
    expect(await sent.text()).toBe(JSON.stringify({ name: "Marka" }));
  });

  it("writes the edge's client address for the API, never the browser's own value", async () => {
    const { api, bindings } = env();
    await worker.fetch(
      new Request(`${ORIGIN}/api/auth/login`, {
        method: "POST",
        headers: { "CF-Connecting-IP": "198.51.100.20", "X-Studio-Client-IP": "10.0.0.1" },
      }),
      bindings,
    );
    // No address from the edge: the forged header is removed, not passed on.
    await worker.fetch(
      new Request(`${ORIGIN}/api/auth/login`, {
        method: "POST",
        headers: { "X-Studio-Client-IP": "10.0.0.2" },
      }),
      bindings,
    );
    const [first, second] = api.mock.calls.map((call) => call[0] as Request);
    expect(first?.headers.get(CLIENT_IP_HEADER)).toBe("198.51.100.20");
    expect(second?.headers.has(CLIENT_IP_HEADER)).toBe(false);
  });

  it("drops the local-mode Mac markers a page could try to send", async () => {
    const { api, bindings } = env();
    await worker.fetch(
      new Request(`${ORIGIN}/api/brands`, {
        headers: { "X-Studio-Owner": "guess", "X-Studio-Gateway": "1", Cookie: "a=b" },
      }),
      bindings,
    );
    const sent = api.mock.calls[0]?.[0] as Request;
    expect(sent.headers.get("X-Studio-Owner")).toBeNull();
    expect(sent.headers.get("X-Studio-Gateway")).toBeNull();
    expect(sent.headers.get("Cookie")).toBe("a=b");
  });

  it("passes WebSocket upgrades through as they are (the API answers 101)", async () => {
    const { api, bindings } = env();
    api.mockResolvedValueOnce(new Response(null, { status: 200, headers: { upgraded: "yes" } }));
    const res = await worker.fetch(
      new Request(`${ORIGIN}/api/jobs/stream`, {
        headers: { Upgrade: "websocket", Origin: ORIGIN },
      }),
      bindings,
    );
    expect(res.headers.get("upgraded")).toBe("yes");
    const sent = api.mock.calls[0]?.[0] as Request;
    expect(sent.headers.get("Upgrade")).toBe("websocket");
  });

  it("leaves everything else to the static assets", async () => {
    const { api, assets, bindings } = env();
    // `/oauth-done`: the connect flow's way back (the API's 303), the single-page app's screen.
    const paths = [
      "/",
      "/index.html",
      "/assets/main.js",
      "/apiary",
      "/davet",
      "/oauth-done?flow=f1&status=ready",
    ];
    for (const path of paths) {
      await worker.fetch(new Request(`${ORIGIN}${path}`), bindings);
    }
    expect(api).not.toHaveBeenCalled();
    expect(assets).toHaveBeenCalledTimes(paths.length);
    expect(isApiPath("/api")).toBe(true);
    expect(isApiPath("/api/")).toBe(true);
    expect(isApiPath("/apiary")).toBe(false);
  });
});

describe("headers and robots", () => {
  it("a strict CSP: own origin only, no inline script, no framing, no plugins", () => {
    const csp = contentSecurityPolicy(ORIGIN);
    expect(csp).toContain("default-src 'self'");
    expect(csp).toContain("script-src 'self';");
    expect(csp).not.toMatch(/script-src[^;]*'unsafe-(inline|eval)'/);
    expect(csp).toContain("connect-src 'self' wss://app.burakkoc.net");
    expect(csp).toContain("frame-ancestors 'none'");
    expect(csp).toContain("object-src 'none'");
    expect(csp).toContain("base-uri 'none'");
    expect(csp).not.toContain("*");
  });

  it("_headers: security headers everywhere, noindex, immutable hashed assets only", () => {
    const text = securityHeaders();
    expect(DEFAULT_WEB_ORIGIN).toBe(ORIGIN);
    const [all, assets] = text.split("/assets/*");
    expect(all).toContain("X-Robots-Tag: noindex, nofollow");
    expect(all).toContain("X-Frame-Options: DENY");
    expect(all).toContain("X-Content-Type-Options: nosniff");
    expect(all).toContain("Referrer-Policy: no-referrer");
    // HTML is never cached for long (a new deploy shows at once).
    expect(all).not.toContain("Cache-Control");
    expect(assets).toContain("Cache-Control: public, max-age=31536000, immutable");
    expect(ROBOTS_TXT).toBe("User-agent: *\nDisallow: /\n");
  });

  it("the Wrangler config: SPA fallback, only /api runs the Worker, the API binding, no workers.dev", () => {
    const raw = readFileSync(resolve(import.meta.dirname, "../wrangler.jsonc"), "utf8");
    const json = JSON.parse(
      raw.replace(/^\s*\/\/.*$/gm, "").replace(/,(\s*[}\]])/g, "$1"),
    ) as Record<string, unknown> & {
      assets: Record<string, unknown>;
      services: { binding: string; service: string; props?: Record<string, unknown> }[];
      routes: { pattern: string; custom_domain: boolean }[];
    };
    expect(json.assets).toMatchObject({
      directory: "./dist",
      binding: "ASSETS",
      not_found_handling: "single-page-application",
      run_worker_first: ["/api/*"],
    });
    // The props mark calls through this binding for the API (it then reads X-Studio-Client-IP).
    expect(json.services).toEqual([
      { binding: "API", service: "studio-api", props: { ...API_BINDING_PROPS } },
    ]);
    expect(json.workers_dev).toBe(false);
    expect(json.preview_urls).toBe(false);
    expect(json.routes).toEqual([{ pattern: "app.burakkoc.net", custom_domain: true }]);
  });

  it("the build's stand-ins exist (Wecra stays out of the web build)", async () => {
    const { REPLACED } = await import("../vite.config.ts");
    expect(REPLACED.size).toBe(2);
    for (const [original, stub] of REPLACED) {
      expect(existsSync(original), original).toBe(true);
      expect(existsSync(stub), stub).toBe(true);
    }
  });
});
