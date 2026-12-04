import type { HostSettingsPendingChange } from "@studio/contract";
import { describe, expect, it } from "vitest";
import { EDITABLE_WORKER_ENV } from "../../src/main/host/worker-env.ts";
import {
  applyHostChange,
  bridgeTarget,
  buildHostState,
  HostSettingsBridge,
  type HostSettingsPorts,
  settingsChangeRestart,
  WORKER_KEY_NAMES,
} from "../../src/main/host-settings-bridge.ts";
import { applyPatch, defaultSettings, type SettingsStore } from "../../src/main/settings.ts";
import type { HostSnapshot } from "../../src/shared/ipc.ts";

function memorySettings() {
  let value = defaultSettings("/repo");
  return {
    get: () => value,
    update: (patch: Parameters<SettingsStore["update"]>[0]) => {
      value = applyPatch(value, patch);
    },
  };
}

function fakes() {
  const settings = memorySettings();
  const env = new Map<string, string>();
  const secrets = new Map<string, string>();
  const ids = { metaAppId: "", linkedInClientId: "" };
  let login = false;
  const snapshot: HostSnapshot = {
    status: { kind: "running" },
    apiPort: 8790,
    lanPort: 8791,
    instance: "mac-1",
    lanUrls: ["http://192.168.1.2:8791"],
    tunnelUrl: null,
    tunnelNote: null,
    services: { api: { kind: "running", pid: 1 } },
    ownsChildren: true,
  };
  const ports: HostSettingsPorts = {
    settings,
    host: {
      snapshot: () => snapshot,
      macName: () => "Burak's Mac",
      tunnel: () => ({ state: "off", detail: "Kapalı." }),
    },
    loginItem: {
      get: () => ({ supported: true, enabled: login, needsApproval: false, note: "ok" }),
      set: (on) => {
        login = on;
        return { supported: true, enabled: login, needsApproval: false, note: "ok" };
      },
    },
    keepAwake: () => ({ active: false, reason: null }),
    workerEnv: {
      summary: async () => ({
        entries: [...env.keys()].map((name) => ({ name, source: "settings" as const })),
        sealed: true,
      }),
      set: async (name, value) => {
        env.set(name, value);
      },
      remove: (name) => env.delete(name),
      editable: [
        { name: "GEMINI_API_KEY", label: "Gemini", secret: true },
        { name: "ELEVENLABS_API_KEY", label: "ElevenLabs", secret: true },
      ],
    },
    accounts: {
      apps: async () => ({
        meta: { appId: ids.metaAppId, hasSecret: secrets.has("meta") },
        linkedIn: { clientId: ids.linkedInClientId, hasSecret: secrets.has("linkedin") },
      }),
      saveMetaApp: async ({ appId, secret }) => {
        if (!/^\d*$/.test(appId)) return { ok: false, message: "rakam" };
        ids.metaAppId = appId;
        if (secret) secrets.set("meta", secret);
        return { ok: true };
      },
      saveLinkedInApp: async ({ clientId, secret }) => {
        ids.linkedInClientId = clientId;
        if (secret) secrets.set("linkedin", secret);
        return { ok: true };
      },
      forgetMetaSecret: async () => secrets.delete("meta"),
      forgetLinkedInSecret: async () => {
        secrets.delete("linkedin");
      },
    },
    tunnelToken: {
      has: async () => secrets.has("tunnel"),
      save: async (value) => {
        if (value.length < 32) throw new Error("Tünel anahtarı geçersiz görünüyor");
        secrets.set("tunnel", value);
      },
      remove: async () => {
        secrets.delete("tunnel");
      },
    },
    appVersion: "1.2.3",
    mode: "dev",
    updatesNote: "elle",
  };
  return { ports, settings, env, secrets, ids, snapshot, login: () => login };
}

const change = (
  values: HostSettingsPendingChange["values"],
  keys: HostSettingsPendingChange["keys"] = [],
): HostSettingsPendingChange => ({
  id: "c1",
  values,
  keys,
  createdAt: new Date().toISOString(),
});

describe("host settings bridge: state", () => {
  it("reports values and which keys are saved, never their values", async () => {
    const f = fakes();
    f.env.set("ELEVENLABS_API_KEY", "sk_secret_value");
    const state = await buildHostState(f.ports);
    expect(state.values).toMatchObject({
      lanEnabled: false,
      remoteControlEnabled: false,
      keepAwake: true,
      defaultModel: null,
    });
    expect(state.info).toMatchObject({ macName: "Burak's Mac", apiPort: 8790, hostError: false });
    expect(state.keys.find((k) => k.name === "ELEVENLABS_API_KEY")).toMatchObject({
      saved: true,
      source: "settings",
    });
    expect(state.keys.find((k) => k.name === "CLOUDFLARE_TUNNEL_TOKEN")?.saved).toBe(false);
    expect(JSON.stringify(state)).not.toContain("sk_secret_value");
  });
  it("does not expose removed legacy cloud publisher keys", () => {
    expect(WORKER_KEY_NAMES).not.toContain("STUDIO_CLOUD_PUBLISHER_URL");
    expect(WORKER_KEY_NAMES).not.toContain("STUDIO_CLOUD_PUBLISHER_TOKEN");
    const editableNames = EDITABLE_WORKER_ENV.map((e) => e.name);
    expect(editableNames).not.toContain("STUDIO_CLOUD_PUBLISHER_URL");
    expect(editableNames).not.toContain("STUDIO_CLOUD_PUBLISHER_TOKEN");
  });
});

describe("host settings bridge: applying a change", () => {
  it("writes settings, the default chat choice and the login item", async () => {
    const f = fakes();
    const out = await applyHostChange(
      change({ keepAwake: false, appearance: "dark", defaultModel: "opus", loginItem: true }),
      f.ports,
    );
    expect(out.result.ok).toBe(true);
    expect(out.restart).toBeNull();
    expect(f.settings.get()).toMatchObject({ keepAwake: false, appearance: "dark" });
    expect(f.settings.get().agent.last).toEqual({ model: "opus", effort: "medium" });
    expect(f.login()).toBe(true);
  });

  it("the Wi-Fi and remote access switches only touch the connection, never the whole host", async () => {
    const f = fakes();
    // Unchanged (both start off): nothing to do.
    expect((await applyHostChange(change({ lanEnabled: false }), f.ports)).restart).toBeNull();
    const lanOn = await applyHostChange(change({ lanEnabled: true }), f.ports);
    expect(lanOn.restart).toBe("network");
    const remoteOn = await applyHostChange(change({ remoteControlEnabled: true }), f.ports);
    expect(remoteOn.restart).toBe("network");
    expect(f.settings.get().remoteControlEnabled).toBe(true);
    const bothOff = await applyHostChange(
      change({ lanEnabled: false, remoteControlEnabled: false }),
      f.ports,
    );
    expect(bothOff.restart).toBe("network");
    expect(bothOff.result.message).not.toContain("Sunucu yeniden başlatılıyor");
    // Only an explicit "restart the server" restarts the host.
    expect((await applyHostChange(change({ restartHost: true }), f.ports)).restart).toBe("host");
  });

  it("writes CLOUDFLARE_TUNNEL_TOKEN before updating settings so listeners never see a missing token", async () => {
    const f = fakes();
    const order: string[] = [];
    const origSave = f.ports.tunnelToken.save;
    f.ports.tunnelToken.save = async (value) => {
      await origSave(value);
      order.push(`token:${f.secrets.has("tunnel")}`);
    };
    const origUpdate = f.ports.settings.update;
    f.ports.settings.update = (patch) => {
      order.push(`settings:${f.secrets.has("tunnel")}`);
      origUpdate(patch);
    };
    const out = await applyHostChange(
      change({ remoteControlEnabled: true, remoteHostname: "studio.example.com" }, [
        { name: "CLOUDFLARE_TUNNEL_TOKEN", value: "t".repeat(40) },
      ]),
      f.ports,
    );
    expect(out.result.ok).toBe(true);
    // The switch turns the tunnel on (with the token saved first).
    expect(out.restart).toBe("network");
    expect(order).toEqual(["token:true", "settings:true"]);
  });

  it("computes desktop settings.onChange actions: the connection, never the whole host", () => {
    const base = { lanEnabled: true, remoteControlEnabled: false, remoteHostname: "" };
    expect(settingsChangeRestart(base, { ...base, remoteControlEnabled: true })).toBe("network");
    expect(settingsChangeRestart(base, { ...base, lanEnabled: false })).toBe("network");
    // A new address matters only while the tunnel is on.
    expect(settingsChangeRestart(base, { ...base, remoteHostname: "s.example.com" })).toBeNull();
    const remote = { ...base, remoteControlEnabled: true };
    expect(settingsChangeRestart(remote, { ...remote, remoteHostname: "s.example.com" })).toBe(
      "network",
    );
    expect(settingsChangeRestart(base, { ...base })).toBeNull();
  });

  it("stores keys where they belong and restarts the tunnel for its token", async () => {
    const f = fakes();
    const out = await applyHostChange(
      change({ metaAppId: "1688" }, [
        { name: "ELEVENLABS_API_KEY", value: "sk_eleven" },
        { name: "CLOUDFLARE_TUNNEL_TOKEN", value: "t".repeat(40) },
        { name: "META_APP_SECRET", value: "meta-secret" },
      ]),
      f.ports,
    );
    expect(out.result.ok).toBe(true);
    expect(out.restart).toBe("tunnel");
    expect(f.env.get("ELEVENLABS_API_KEY")).toBe("sk_eleven");
    expect(f.secrets.get("tunnel")).toBe("t".repeat(40));
    expect(f.secrets.get("meta")).toBe("meta-secret");
    expect(f.ids.metaAppId).toBe("1688");
    expect(out.result.message).toContain("yeniden başlayınca");

    const removed = await applyHostChange(
      change({}, [
        { name: "ELEVENLABS_API_KEY", value: null },
        { name: "META_APP_SECRET", value: null },
      ]),
      f.ports,
    );
    expect(removed.result.ok).toBe(true);
    expect(f.env.has("ELEVENLABS_API_KEY")).toBe(false);
    expect(f.secrets.has("meta")).toBe(false);
  });

  it("reports what failed in Turkish", async () => {
    const f = fakes();
    const out = await applyHostChange(
      change({}, [{ name: "CLOUDFLARE_TUNNEL_TOKEN", value: "short" }]),
      f.ports,
    );
    expect(out.result.ok).toBe(false);
    expect(out.result.message).toContain("Tünel anahtarı");
  });
});

describe("host settings bridge: sync loop", () => {
  it("applies pending changes, reports them before restarting, and never applies twice", async () => {
    const f = fakes();
    const bodies: { results: { id: string; ok: boolean }[] }[] = [];
    let served = false;
    const events: string[] = [];
    const fakeFetch = (async (_url: string, init: RequestInit) => {
      const body = JSON.parse(String(init.body));
      bodies.push(body);
      events.push(`sync:${body.results.length}`);
      const pending =
        !served && body.results.length === 0
          ? [
              {
                id: "c1",
                values: { lanEnabled: true },
                keys: [],
                createdAt: new Date().toISOString(),
              },
            ]
          : [];
      served = served || pending.length > 0;
      return new Response(JSON.stringify({ pending }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }) as unknown as typeof fetch;
    const bridge = new HostSettingsBridge({
      ports: f.ports,
      target: () => ({ port: 8790, ownerSecret: "owner" }),
      restartHost: () => events.push("restart:host"),
      restartTunnel: () => events.push("restart:tunnel"),
      applyNetwork: () => events.push("restart:network"),
      fetch: fakeFetch,
    });
    await bridge.sync();
    expect(f.settings.get().lanEnabled).toBe(true);
    expect(events).toEqual(["sync:0", "sync:1", "restart:network"]);
    expect(bodies[1]?.results[0]).toMatchObject({ id: "c1", ok: true });
    await bridge.sync();
    expect(events.at(-1)).toBe("sync:0");
  });

  it("stays quiet while the host is down", async () => {
    const f = fakes();
    let calls = 0;
    const bridge = new HostSettingsBridge({
      ports: f.ports,
      target: () => null,
      restartHost: () => undefined,
      restartTunnel: () => undefined,
      applyNetwork: () => undefined,
      fetch: (async () => {
        calls++;
        return new Response("{}");
      }) as unknown as typeof fetch,
    });
    await bridge.sync();
    expect(calls).toBe(0);
  });

  it("never runs or consumes iPhone settings changes on an attached secondary instance (F5.1)", async () => {
    const f = fakes();
    f.snapshot.status = { kind: "attached" };
    expect(bridgeTarget(f.snapshot, "owner")).toBeNull();
    let calls = 0;
    const bridge = new HostSettingsBridge({
      ports: f.ports,
      target: () => bridgeTarget(f.snapshot, "owner"),
      restartHost: () => undefined,
      restartTunnel: () => undefined,
      applyNetwork: () => undefined,
      fetch: (async () => {
        calls++;
        return new Response(
          JSON.stringify({
            pending: [
              {
                id: "c-attached",
                values: { ownerName: "stolen" },
                keys: [],
                createdAt: new Date().toISOString(),
              },
            ],
          }),
        );
      }) as unknown as typeof fetch,
    });
    await bridge.sync();
    expect(calls).toBe(0);
    expect(f.settings.get().ownerName).toBe("");

    // Even if a custom target() returned a port while snapshot is attached, post() refuses to sync.
    const bridgeWithPort = new HostSettingsBridge({
      ports: f.ports,
      target: () => ({ port: 8790, ownerSecret: "owner" }),
      restartHost: () => undefined,
      restartTunnel: () => undefined,
      applyNetwork: () => undefined,
      fetch: (async () => {
        calls++;
        return new Response("{}");
      }) as unknown as typeof fetch,
    });
    await bridgeWithPort.sync();
    expect(calls).toBe(0);
  });
});

describe("HostSettingsBridge: request budget", () => {
  function counted(f: ReturnType<typeof fakes>, clock: { t: number }) {
    const posts: number[] = [];
    const bridge = new HostSettingsBridge({
      ports: f.ports,
      target: () => ({ port: 8790, ownerSecret: "owner" }),
      restartHost: () => undefined,
      restartTunnel: () => undefined,
      applyNetwork: () => undefined,
      now: () => clock.t,
      fetch: (async () => {
        posts.push(clock.t);
        return new Response(JSON.stringify({ pending: [] }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }) as unknown as typeof fetch,
    });
    return { bridge, posts };
  }

  it("an idle hour: a sync every 30 s at most (it was every 3 s); a change goes out at once", async () => {
    const f = fakes();
    const clock = { t: 0 };
    const { bridge, posts } = counted(f, clock);
    await bridge.sync();
    // The local look every 3 s for an hour (start()'s timer, driven by hand here).
    for (clock.t = 3_000; clock.t <= 3_600_000; clock.t += 3_000) await bridge.check();
    expect(posts.length).toBeLessThanOrEqual(121);
    expect(posts.length).toBeGreaterThanOrEqual(120);
    // Before: 1 200 an hour.

    // The owner changes a setting on the Mac: sent with the next local look (≤ 3 s).
    const before = posts.length;
    clock.t += 3_000;
    f.settings.update({ ownerName: "Burak" });
    await bridge.check();
    expect(posts.length).toBe(before + 1);
    // Unchanged again: quiet until the idle interval.
    clock.t += 3_000;
    await bridge.check();
    expect(posts.length).toBe(before + 1);
  });

  it("a phone's queued change (the host-settings nudge calls sync) is fetched at once", async () => {
    const f = fakes();
    const clock = { t: 0 };
    const { bridge, posts } = counted(f, clock);
    await bridge.sync();
    clock.t = 1_000;
    await bridge.sync();
    expect(posts).toEqual([0, 1_000]);
  });
});
