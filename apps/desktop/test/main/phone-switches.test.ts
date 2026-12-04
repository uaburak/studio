// Mac öncelikli plan, Aşama 2: the right panel's "Aynı Wi-Fi" / "Uzaktan erişim" switches start
// off (also once for a settings file written before them), and Ayarlar → "Mac uyumasın" keeps the
// Mac awake as long as Studio runs. The gateway / Bonjour / tunnel side is in local-host.test.ts.
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { defaultSettings, migrateSettings, SettingsStore } from "../../src/main/settings.ts";
import {
  ALWAYS_AWAKE_REASON,
  KEEP_AWAKE_BLOCKER,
  KeepAwake,
} from "../../src/main/system-services.ts";

describe("phone switches: defaults", () => {
  it("both connection switches and Mac uyumasın start off", () => {
    const d = defaultSettings("/repo");
    expect(d.lanEnabled).toBe(false);
    expect(d.remoteControlEnabled).toBe(false);
    expect(d.alwaysAwake).toBe(false);
    // The conditional keep-awake rule stays on by default.
    expect(d.keepAwake).toBe(true);
  });

  it("a new install's file starts with both off", () => {
    const dir = mkdtempSync(join(tmpdir(), "studio-settings-"));
    const store = new SettingsStore(join(dir, "desktop-settings.json"), defaultSettings("/repo"));
    expect(store.get()).toMatchObject({ lanEnabled: false, remoteControlEnabled: false });
  });

  it("an older file (local network on by default) is moved to both off once", () => {
    const dir = mkdtempSync(join(tmpdir(), "studio-settings-"));
    const file = join(dir, "desktop-settings.json");
    writeFileSync(
      file,
      JSON.stringify({ lanEnabled: true, remoteControlEnabled: true, ownerName: "Burak" }),
    );
    const store = new SettingsStore(file, defaultSettings("/repo"));
    expect(store.get()).toMatchObject({
      lanEnabled: false,
      remoteControlEnabled: false,
      alwaysAwake: false,
      ownerName: "Burak",
    });
    // Written back, so the owner's later choice is kept from then on.
    const saved = JSON.parse(readFileSync(file, "utf8"));
    expect(saved).toMatchObject({ lanEnabled: false, alwaysAwake: false });
    store.update({ lanEnabled: true });
    const again = new SettingsStore(file, defaultSettings("/repo"));
    expect(again.get().lanEnabled).toBe(true);
  });

  it("migrateSettings leaves new and empty files alone", () => {
    const current = { lanEnabled: true, alwaysAwake: false };
    expect(migrateSettings(current)).toBe(current);
    const empty = {};
    expect(migrateSettings(empty)).toBe(empty);
    expect(migrateSettings(null)).toBeNull();
  });
});

describe("Mac uyumasın (KeepAwake always)", () => {
  function keeper(input: {
    always: boolean;
    enabled?: boolean;
    busy?: { jobs: number; nextScheduleAt: number | null } | null;
  }) {
    const state = { ...input };
    const start = vi.fn((_type: typeof KEEP_AWAKE_BLOCKER) => 11);
    const stop = vi.fn();
    const busy = vi.fn(async () => state.busy ?? null);
    const k = new KeepAwake({
      always: () => state.always,
      enabled: () => state.enabled ?? true,
      busy,
      now: () => 0,
      start,
      stop,
    });
    return { k, state, start, stop, busy };
  }

  it("holds a system-sleep blocker (never display sleep) with no work at all", async () => {
    const { k, start } = keeper({ always: true, enabled: false });
    await k.check();
    expect(k.active).toBe(true);
    expect(k.reason).toBe(ALWAYS_AWAKE_REASON);
    expect(start).toHaveBeenCalledWith("prevent-app-suspension");
    expect(KEEP_AWAKE_BLOCKER).not.toBe("prevent-display-sleep");
    await k.check();
    expect(start).toHaveBeenCalledTimes(1);
  });

  it("off again: falls back to the conditional rule (work now or within the hour)", async () => {
    const t = keeper({ always: true, busy: null });
    await t.k.check();
    expect(t.k.active).toBe(true);
    t.state.always = false;
    await t.k.check();
    expect(t.k.active).toBe(false);
    expect(t.stop).toHaveBeenCalledWith(11);

    t.state.busy = { jobs: 1, nextScheduleAt: null };
    await t.k.check();
    expect(t.k.active).toBe(true);
    expect(t.k.reason).toContain("1 iş");

    t.state.busy = { jobs: 0, nextScheduleAt: 30 * 60_000 };
    await t.k.check();
    expect(t.k.reason).toContain("bir saat içinde");

    t.state.busy = { jobs: 0, nextScheduleAt: null };
    await t.k.check();
    expect(t.k.active).toBe(false);
  });

  it("off with the conditional rule off too: never holds", async () => {
    const t = keeper({ always: false, enabled: false, busy: { jobs: 3, nextScheduleAt: null } });
    await t.k.check();
    expect(t.k.active).toBe(false);
    expect(t.start).not.toHaveBeenCalled();
  });

  it("stopAll lets go even while always is on (quitting Studio)", async () => {
    const t = keeper({ always: true });
    await t.k.check();
    t.k.stopAll();
    expect(t.k.active).toBe(false);
    expect(t.stop).toHaveBeenCalledWith(11);
  });
});
