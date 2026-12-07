// "Google ile giriş yap" of this computer (main/directory/service.ts): the loopback sign-in, the
// one-time code trade, the local API's link, the heartbeat, the managed tunnel (never over a
// manual one) and signing out. The directory and the local API are fakes behind `fetch`.
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TicketKey } from "@studio/contract";
import { describe, expect, it } from "vitest";
import { MemorySecretStore } from "../../src/main/accounts/secrets.ts";
import { directoryUrl, UNAVAILABLE } from "../../src/main/directory/ipc.ts";
import {
  base64Url,
  codeFromCallback,
  type DirectoryDeps,
  DirectoryService,
  parseStored,
  pkcePair,
  platformOf,
} from "../../src/main/directory/service.ts";
import type { MacRoutesInput } from "../../src/main/host/local-host.ts";

const DIR = "https://dir.studio.test";
const KEY: TicketKey = {
  kid: "k1",
  kty: "EC",
  crv: "P-256",
  x: "TbR3qlearjo1ygOqaDw1k9C-dxjTHbfhley1iD-dywo",
  y: "0rtPGJkwToSzGXU7wkdIvm3mx6hVnYMG0zWiutftXQ4",
};
const KEY2: TicketKey = { ...KEY, kid: "k2" };
const SESSION = `sds_${"s".repeat(43)}`;
const CODE = `sdx_${"c".repeat(43)}`;

interface Call {
  method: string;
  url: string;
  headers: Record<string, string>;
  body: unknown;
}

function computer(overrides: Record<string, unknown> = {}) {
  return {
    id: "comp-1",
    name: "Ayşe'nin Mac'i",
    platform: "macos",
    macId: "mac-1",
    routes: { lanAddresses: [], lanPort: null, bonjourName: null, tunnelUrl: null },
    tunnelManaged: false,
    lastSeenAt: null,
    createdAt: "2026-12-07T10:00:00.000Z",
    ...overrides,
  };
}

function world(
  options: {
    callback?: (start: URL) => string;
    tunnel?: number;
    heartbeat?: number;
    keys?: TicketKey[];
    remoteHostname?: string;
    remoteControlEnabled?: boolean;
    secrets?: MemorySecretStore;
    localApi?: boolean;
  } = {},
) {
  const calls: Call[] = [];
  const opened: string[] = [];
  const settings = {
    remoteControlEnabled: options.remoteControlEnabled ?? false,
    remoteHostname: options.remoteHostname ?? "",
  };
  let restarts = 0;
  let challenge = "";
  let routes: MacRoutesInput | null = {
    macName: "Ayşe'nin Mac'i",
    macId: "mac-1",
    lanAddresses: ["192.168.1.20", "fe80::1"],
    lanPort: 8791,
    bonjourName: "Ayşe'nin Mac'i",
    tunnelUrl: null,
  };
  const secrets = options.secrets ?? new MemorySecretStore();
  const stateDir = mkdtempSync(join(tmpdir(), "studio-directory-"));
  const fetchFake = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    const method = (init?.method ?? "GET").toUpperCase();
    const headers = Object.fromEntries(
      Object.entries((init?.headers ?? {}) as Record<string, string>).map(([k, v]) => [
        k.toLowerCase(),
        v,
      ]),
    );
    const body = typeof init?.body === "string" ? JSON.parse(init.body) : null;
    calls.push({ method, url, headers, body });
    if (url === `${DIR}/auth/google/exchange`) {
      const verifierOk =
        base64Url(createHash("sha256").update(String(body.codeVerifier)).digest()) === challenge;
      if (body.code !== CODE || !verifierOk) {
        return Response.json({ error: { message: "kod geçersiz" } }, { status: 401 });
      }
      return Response.json(
        {
          token: SESSION,
          expiresAt: "2027-06-01T00:00:00.000Z",
          account: {
            id: "acct-1",
            email: "ayse@studio.test",
            name: "Ayşe",
            pictureUrl: "https://lh3.googleusercontent.com/a/x",
          },
          computer: computer({ name: body.computer.name }),
          ticketKeys: [KEY],
        },
        { status: 201 },
      );
    }
    if (url === "https://lh3.googleusercontent.com/a/x") {
      return new Response(new Uint8Array([1, 2, 3]), { headers: { "content-type": "image/png" } });
    }
    if (url === `${DIR}/directory/computers/self/tunnel`) {
      const status = options.tunnel ?? 200;
      if (status !== 200) return Response.json({ error: { message: "x" } }, { status });
      return Response.json({
        hostname: "studio-ab12cd.studio.test",
        url: "https://studio-ab12cd.studio.test",
        token: "t".repeat(64),
      });
    }
    if (url === `${DIR}/directory/computers/self`) {
      const status = options.heartbeat ?? 200;
      if (status !== 200) return Response.json({ error: { message: "x" } }, { status });
      return Response.json({ computer: computer(), ticketKeys: options.keys ?? [KEY] });
    }
    if (url === `${DIR}/directory/sign-out`) return Response.json({ ok: true });
    if (url === "http://127.0.0.1:8790/api/pairing/directory") {
      return Response.json({ ok: true, revokedDevices: method === "DELETE" ? 1 : 0 });
    }
    return new Response("not mocked", { status: 599 });
  }) as typeof fetch;

  const deps: DirectoryDeps = {
    url: DIR,
    stateDir,
    secrets,
    fetch: fetchFake,
    openExternal: async (url) => {
      opened.push(url);
    },
    waitForCallback: async (path, opts) => {
      expect(path).toBe("/studio-auth");
      expect(opts.hosts).toEqual(["127.0.0.1"]);
      opts.onReady?.(53111);
      const start = new URL(opened.at(-1) ?? "");
      challenge = start.searchParams.get("code_challenge") ?? "";
      const back =
        options.callback?.(start) ?? `?code=${CODE}&state=${start.searchParams.get("state") ?? ""}`;
      return new URL(`http://127.0.0.1:53111/studio-auth${back}`);
    },
    platform: "macos",
    computerName: async () => "Ayşe'nin Mac'i",
    routes: () => routes,
    localApi: () =>
      options.localApi === false ? null : { port: 8790, ownerSecret: "owner-secret" },
    tunnelSettings: () => ({ ...settings }),
    setTunnelSettings: (patch) => Object.assign(settings, patch),
    restartTunnel: () => {
      restarts += 1;
    },
    log: () => undefined,
  };
  return {
    deps,
    calls,
    opened,
    settings,
    secrets,
    stateDir,
    restarts: () => restarts,
    setRoutes: (next: MacRoutesInput | null) => {
      routes = next;
    },
    service: new DirectoryService(deps),
  };
}

describe("directory sign-in helpers", () => {
  it("makes an RFC 7636 S256 pair", () => {
    const { verifier, challenge } = pkcePair();
    expect(verifier).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(challenge).toBe(base64Url(createHash("sha256").update(verifier).digest()));
  });

  it("maps node platforms", () => {
    expect(platformOf("darwin")).toBe("macos");
    expect(platformOf("win32")).toBe("windows");
    expect(platformOf("linux")).toBe("linux");
  });

  it("takes the code only with the app's own state", () => {
    const ok = new URL(`http://127.0.0.1:1/studio-auth?code=${CODE}&state=abc`);
    expect(codeFromCallback(ok, "abc")).toBe(CODE);
    expect(() => codeFromCallback(ok, "other")).toThrow(/bu oturuma ait değil/);
    const denied = new URL("http://127.0.0.1:1/studio-auth?error=not_allowed&state=abc");
    expect(() => codeFromCallback(denied, "abc")).toThrow(/kullanamaz/);
  });

  it("reads only well-formed account files", () => {
    expect(parseStored({ v: 1 })).toBeNull();
    expect(
      parseStored({
        v: 1,
        accountId: "a",
        computerId: "c",
        email: "e",
        name: "n",
        computerName: "m",
        ticketKeys: [{ ...KEY, d: "secret" }],
      })?.ticketKeys[0],
    ).toEqual(KEY);
  });

  it("uses https directories only (or a local one)", () => {
    expect(directoryUrl({})).toBe("https://studio-api.burakkoc.net");
    expect(directoryUrl({ STUDIO_DIRECTORY_URL: "http://evil.test" })).toBe(
      "https://studio-api.burakkoc.net",
    );
    expect(directoryUrl({ STUDIO_DIRECTORY_URL: "http://127.0.0.1:8787/x" })).toBe(
      "http://127.0.0.1:8787",
    );
    expect(UNAVAILABLE.available).toBe(false);
  });
});

describe("DirectoryService", () => {
  it("signs in through the loopback, links the local API and makes a tunnel", async () => {
    const w = world();
    const result = await w.service.signIn();
    expect(result.ok).toBe(true);
    // The browser went to the directory with a loopback redirect and a PKCE challenge.
    const start = new URL(w.opened[0] ?? "");
    expect(start.origin + start.pathname).toBe(`${DIR}/auth/google/start`);
    expect(start.searchParams.get("redirect_uri")).toBe("http://127.0.0.1:53111/studio-auth");
    expect(start.searchParams.get("code_challenge_method")).toBe("S256");
    // The exchange carried a sealed install id and only IPv4 LAN addresses.
    const exchange = w.calls.find((c) => c.url.endsWith("/auth/google/exchange"));
    const body = exchange?.body as { installId: string; computer: { routes: unknown } };
    expect(body.installId).toBe(await w.secrets.load("directory-install-id"));
    expect(body.computer.routes).toEqual({
      lanAddresses: ["192.168.1.20"],
      lanPort: 8791,
      bonjourName: "Ayşe'nin Mac'i",
      tunnelUrl: null,
    });
    expect(await w.secrets.load("directory-session")).toBe(SESSION);
    // The local API got the link with the owner secret.
    const link = w.calls.find(
      (c) => c.method === "PUT" && c.url.endsWith("/api/pairing/directory"),
    );
    expect(link?.headers["x-studio-owner"]).toBe("owner-secret");
    expect(link?.body).toEqual({
      computerId: "comp-1",
      accountId: "acct-1",
      email: "ayse@studio.test",
      keys: [KEY],
    });
    // No manual tunnel here: the directory's own is set up and remote access turned on.
    expect(await w.secrets.load("cloudflare-tunnel-token")).toBe("t".repeat(64));
    expect(w.settings).toEqual({
      remoteControlEnabled: true,
      remoteHostname: "studio-ab12cd.studio.test",
    });
    const view = w.service.view();
    expect(view.state).toBe("signed_in");
    expect(view.account?.picture).toBe("data:image/png;base64,AQID");
    expect(view.managedTunnel).toBe("studio-ab12cd.studio.test");
    // Nothing secret in the account file.
    const file = readFileSync(join(w.stateDir, "directory-account.json"), "utf8");
    expect(file).not.toContain(SESSION);
    expect(file).not.toContain("t".repeat(64));
    // A new service reads the same account back.
    expect(new DirectoryService(w.deps).view().account?.email).toBe("ayse@studio.test");
  });

  it("never replaces the owner's own tunnel", async () => {
    const secrets = new MemorySecretStore({ "cloudflare-tunnel-token": "m".repeat(64) });
    const w = world({ secrets, remoteHostname: "studio.burakkoc.net", remoteControlEnabled: true });
    expect((await w.service.signIn()).ok).toBe(true);
    expect(w.calls.some((c) => c.url.endsWith("/tunnel"))).toBe(false);
    expect(await secrets.load("cloudflare-tunnel-token")).toBe("m".repeat(64));
    expect(w.settings.remoteHostname).toBe("studio.burakkoc.net");
    // Signing out leaves it alone too.
    await w.service.signOut();
    expect(await secrets.load("cloudflare-tunnel-token")).toBe("m".repeat(64));
    expect(w.settings).toEqual({
      remoteControlEnabled: true,
      remoteHostname: "studio.burakkoc.net",
    });
  });

  it("refuses a callback of another sign-in and a Google refusal", async () => {
    const stolen = world({ callback: () => `?code=${CODE}&state=someone-else` });
    const result = await stolen.service.signIn();
    expect(result).toEqual({ ok: false, message: expect.stringMatching(/bu oturuma ait değil/) });
    expect(stolen.calls.some((c) => c.url.endsWith("/exchange"))).toBe(false);
    expect(stolen.service.view().state).toBe("signed_out");

    const refused = world({
      callback: (start) => `?error=not_allowed&state=${start.searchParams.get("state")}`,
    });
    const refusal = await refused.service.signIn();
    expect(refusal.ok).toBe(false);
    expect(refused.service.view().detail).toMatch(/kullanamaz/);
  });

  it("keeps working without managed tunnels (409)", async () => {
    const w = world({ tunnel: 409 });
    expect((await w.service.signIn()).ok).toBe(true);
    expect(w.settings).toEqual({ remoteControlEnabled: false, remoteHostname: "" });
    expect(w.service.view().managedTunnel).toBeNull();
  });

  it("sends changed routes, refreshes rotated keys and expires on 401", async () => {
    const keys = [KEY, KEY2];
    const w = world({ keys });
    await w.service.signIn();
    const beats = () => w.calls.filter((c) => c.url.endsWith("/directory/computers/self")).length;
    // Same routes right after sign-in: nothing sent.
    await w.service.tick();
    expect(beats()).toBe(0);
    w.setRoutes({
      macName: "Ayşe'nin Mac'i",
      macId: "mac-1",
      lanAddresses: ["10.0.0.5"],
      lanPort: 8791,
      bonjourName: null,
      tunnelUrl: "https://studio-ab12cd.studio.test",
    });
    await w.service.tick();
    expect(beats()).toBe(1);
    const beat = w.calls.filter((c) => c.url.endsWith("/directory/computers/self")).at(-1);
    expect(beat?.headers.authorization).toBe(`Bearer ${SESSION}`);
    // New keys reached the local link.
    const links = w.calls.filter((c) => c.method === "PUT" && c.url.endsWith("/pairing/directory"));
    expect((links.at(-1)?.body as { keys?: TicketKey[] } | undefined)?.keys).toEqual(keys);

    const gone = world({ heartbeat: 401 });
    await gone.service.signIn();
    gone.setRoutes(null);
    await gone.service.tick();
    expect(gone.service.view().state).toBe("expired");
  });

  it("signs out: the directory, the local link, the managed tunnel, the session", async () => {
    const w = world();
    await w.service.signIn();
    const result = await w.service.signOut();
    expect(result.ok).toBe(true);
    expect(w.calls.some((c) => c.url === `${DIR}/directory/sign-out`)).toBe(true);
    expect(
      w.calls.some((c) => c.method === "DELETE" && c.url.endsWith("/api/pairing/directory")),
    ).toBe(true);
    expect(await w.secrets.load("directory-session")).toBeNull();
    expect(await w.secrets.load("cloudflare-tunnel-token")).toBeNull();
    // The install id stays: signing in again replaces this computer's own record.
    expect(await w.secrets.load("directory-install-id")).not.toBeNull();
    expect(w.settings).toEqual({ remoteControlEnabled: false, remoteHostname: "" });
    expect(existsSync(join(w.stateDir, "directory-account.json"))).toBe(false);
    expect(w.service.view().state).toBe("signed_out");
  });

  it("unlinks later when the local API was down at sign-out", async () => {
    const up = world();
    await up.service.signIn();
    const down = new DirectoryService({ ...up.deps, localApi: () => null });
    await down.signOut();
    expect(existsSync(join(up.stateDir, "directory-account.json"))).toBe(true);
    // The next round, with the API back, drops the link and the file.
    const back = new DirectoryService(up.deps);
    expect(back.view().state).toBe("signed_out");
    await back.tick();
    expect(
      up.calls.filter((c) => c.method === "DELETE" && c.url.endsWith("/api/pairing/directory")),
    ).toHaveLength(1);
    expect(existsSync(join(up.stateDir, "directory-account.json"))).toBe(false);
  });
});
