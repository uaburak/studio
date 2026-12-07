// Studio's own updates (main/updater.ts): when the updater runs, its state machine (quiet daily
// check, shown manual check, a private repository's 404 as a calm message), the restart that
// waits for the host's shutdown, and the menu item that follows it.
import { describe, expect, it, vi } from "vitest";

vi.mock("electron", () => ({
  app: { isPackaged: false, getVersion: () => "1.0.0", on: vi.fn(), quit: vi.fn(), exit: vi.fn() },
  crashReporter: { start: vi.fn() },
  powerSaveBlocker: { start: vi.fn(() => 1), stop: vi.fn() },
  powerMonitor: { on: vi.fn() },
  Menu: { buildFromTemplate: vi.fn((template: unknown) => ({ template })) },
}));

import { updateMenuItems, updateMenuKey } from "../../src/main/menu.ts";
import { loginItemSupported } from "../../src/main/system-services.ts";
import {
  type AutoUpdaterLike,
  CHECK_EVERY_MS,
  describeUpdateError,
  RESTART_INTENT_MS,
  Updater,
  type UpdaterHost,
  updaterBlocked,
  updatesNote,
} from "../../src/main/updater.ts";
import type { UpdaterStatus } from "../../src/shared/updates.ts";

type Listener = (...args: never[]) => void;

class FakeAutoUpdater implements AutoUpdaterLike {
  autoDownload = false;
  autoInstallOnAppQuit = false;
  listeners = new Map<string, Listener[]>();
  checks = 0;
  installs: [boolean | undefined, boolean | undefined][] = [];
  next: () => Promise<unknown> = async () => null;
  on(event: string, listener: Listener) {
    this.listeners.set(event, [...(this.listeners.get(event) ?? []), listener]);
  }
  emit(event: string, value?: unknown) {
    for (const l of this.listeners.get(event) ?? []) (l as (v: unknown) => void)(value);
  }
  checkForUpdates() {
    this.checks++;
    return this.next();
  }
  quitAndInstall(isSilent?: boolean, isForceRunAfter?: boolean) {
    this.installs.push([isSilent, isForceRunAfter]);
  }
}

function setup(blocked: string | null = null) {
  const fake = new FakeAutoUpdater();
  let now = 1_000_000;
  const seen: UpdaterStatus[] = [];
  const host: UpdaterHost & { quits: number; installed: number } = {
    quits: 0,
    installed: 0,
    changed: (s) => seen.push(s),
    quit() {
      this.quits++;
    },
    install(u) {
      this.installed++;
      u.quitAndInstall(true, true);
    },
    log: () => {},
    now: () => now,
  };
  const updater = new Updater(fake, host, "1.0.0", blocked);
  return {
    fake,
    host,
    updater,
    seen,
    advance: (ms: number) => {
      now += ms;
    },
  };
}

describe("updaterBlocked: when Studio updates itself", () => {
  const base = { packaged: true, platform: "darwin" as const, nsis: false, disabled: false };
  it("runs in the installed Mac app and the NSIS-installed Windows app", () => {
    expect(updaterBlocked(base)).toBeNull();
    expect(updaterBlocked({ ...base, platform: "win32", nsis: true })).toBeNull();
  });
  it("stays off in development, when disabled, for Windows without its installer, on Linux", () => {
    expect(updaterBlocked({ ...base, packaged: false })).toMatch(/Geliştirme kopyası/);
    expect(updaterBlocked({ ...base, disabled: true })).toMatch(/STUDIO_DISABLE_UPDATES/);
    expect(updaterBlocked({ ...base, platform: "win32" })).toMatch(/kurucuyla/);
    expect(updaterBlocked({ ...base, platform: "linux" })).toMatch(/otomatik güncelleme yok/);
  });
});

describe("describeUpdateError: failures in the owner's words", () => {
  it("a private repository (404) is a calm 'not reachable now'", () => {
    expect(
      describeUpdateError(
        new Error(
          'HttpError: 404 \n"method: GET url: https://github.com/uaburak/studio/releases.atom',
        ),
      ),
    ).toBe("Güncelleme kaynağına şu an ulaşılamıyor.");
    expect(describeUpdateError(new Error("No published versions on GitHub"))).toBe(
      "Güncelleme kaynağına şu an ulaşılamıyor.",
    );
  });
  it("network and signature failures", () => {
    expect(describeUpdateError(new Error("getaddrinfo ENOTFOUND github.com"))).toMatch(/İnternete/);
    expect(describeUpdateError(new Error("net::ERR_INTERNET_DISCONNECTED"))).toMatch(/İnternete/);
    expect(describeUpdateError(new Error("Code signature at URL did not pass validation"))).toMatch(
      /imzası/,
    );
    expect(describeUpdateError("weird")).toMatch(/denetlenemedi/);
  });
});

describe("Updater", () => {
  it("downloads by itself and installs on quit", () => {
    const { fake } = setup();
    expect(fake.autoDownload).toBe(true);
    expect(fake.autoInstallOnAppQuit).toBe(true);
  });

  it("is off (no listeners, no checks) when blocked", async () => {
    const { fake, updater } = setup("Geliştirme kopyası");
    expect(updater.enabled).toBe(false);
    expect(fake.listeners.size).toBe(0);
    await updater.check(true);
    expect(fake.checks).toBe(0);
    expect(updater.status().disabledReason).toBe("Geliştirme kopyası");
  });

  it("a manual check shows checking, then up to date", async () => {
    const { fake, updater } = setup();
    await updater.check(true);
    expect(updater.status()).toMatchObject({ manual: true, state: { kind: "checking" } });
    fake.emit("update-not-available");
    expect(updater.status().state).toEqual({ kind: "upToDate", version: "1.0.0" });
    expect(updater.status().checkedAt).not.toBeNull();
  });

  it("a background check that fails goes back to idle, quietly", async () => {
    const { fake, updater } = setup();
    fake.next = async () => {
      throw new Error("HttpError: 404");
    };
    await updater.check(false);
    expect(updater.status().state).toEqual({ kind: "idle" });
    // the event that follows the rejected promise changes nothing
    fake.emit("error", new Error("HttpError: 404"));
    expect(updater.status().state).toEqual({ kind: "idle" });
  });

  it("a manual check that hits the private repository shows a calm message", async () => {
    const { fake, updater } = setup();
    fake.next = async () => {
      throw new Error("HttpError: 404 Not Found");
    };
    await updater.check(true);
    expect(updater.status().state).toEqual({
      kind: "error",
      message: "Güncelleme kaynağına şu an ulaşılamıyor.",
    });
  });

  it("found → downloading with progress → ready", async () => {
    const { fake, updater } = setup();
    await updater.check(false);
    fake.emit("update-available", { version: "1.1.0" });
    fake.emit("download-progress", { percent: 41.6 });
    expect(updater.status().state).toEqual({ kind: "downloading", percent: 42, version: "1.1.0" });
    fake.emit("download-progress", { percent: 140 });
    expect(updater.status().state).toMatchObject({ percent: 100 });
    fake.emit("update-downloaded", { version: "1.1.0" });
    expect(updater.status().state).toEqual({ kind: "ready", version: "1.1.0" });
    // a later failure keeps the downloaded update
    fake.emit("error", new Error("boom"));
    expect(updater.status().state.kind).toBe("ready");
  });

  it("one check at a time; a manual check during a background one only shows it", async () => {
    const { fake, updater } = setup();
    let release: () => void = () => {};
    fake.next = () => new Promise<void>((resolve) => (release = resolve));
    const first = updater.check(false);
    expect(updater.status().manual).toBe(false);
    await updater.check(true);
    expect(fake.checks).toBe(1);
    expect(updater.status().manual).toBe(true);
    release();
    await first;
  });

  it("checks again only when a day has gone by", async () => {
    const { fake, updater, advance } = setup();
    await updater.check(false);
    fake.emit("update-not-available");
    updater.checkIfDue();
    expect(fake.checks).toBe(1);
    advance(CHECK_EVERY_MS);
    updater.checkIfDue();
    expect(fake.checks).toBe(2);
  });

  it("restart: Studio's normal quit first, the installer only at its last step", async () => {
    const { fake, updater, host } = setup();
    // nothing to install yet
    updater.restart();
    expect(host.quits).toBe(0);
    expect(updater.exitForUpdate()).toBe(false);

    await updater.check(false);
    fake.emit("update-downloaded", { version: "1.1.0" });
    updater.restart();
    expect(host.quits).toBe(1);
    expect(updater.restarting).toBe(true);
    // app.ts shutdown: the host is stopped, then
    expect(updater.exitForUpdate()).toBe(true);
    expect(fake.installs).toEqual([[true, true]]);
    // once only
    expect(updater.exitForUpdate()).toBe(false);
  });

  it("a quit long after a cancelled restart does not reopen Studio", async () => {
    const { fake, updater, advance } = setup();
    await updater.check(false);
    fake.emit("update-downloaded", { version: "1.1.0" });
    updater.restart();
    advance(RESTART_INTENT_MS + 1);
    updater.beforeQuit();
    expect(updater.restarting).toBe(false);
    expect(updater.exitForUpdate()).toBe(false);
    expect(fake.installs).toEqual([]);
  });

  it("updatesNote sums the state up for Ayarlar and the phone", () => {
    const status = (state: UpdaterStatus["state"], enabled = true): UpdaterStatus => ({
      enabled,
      disabledReason: enabled ? null : "Geliştirme kopyası",
      state,
      manual: false,
      current: "1.0.0",
      checkedAt: null,
    });
    expect(updatesNote(status({ kind: "idle" }))).toBe("Güncellemeler otomatik denetlenir.");
    expect(updatesNote(status({ kind: "idle" }, false))).toBe("Geliştirme kopyası");
    expect(updatesNote(status({ kind: "ready", version: "1.2.0" }))).toMatch(/1\.2\.0 indirildi/);
  });
});

describe("the app menu's update item", () => {
  const status = (state: UpdaterStatus["state"], enabled = true): UpdaterStatus => ({
    enabled,
    disabledReason: null,
    state,
    manual: false,
    current: "1.0.0",
    checkedAt: null,
  });
  const updates = (s: UpdaterStatus) => ({ status: () => s, check: vi.fn(), restart: vi.fn() });

  it("'Güncellemeleri denetle…', then 'Yeniden başlat ve güncelle', none while off", () => {
    const idle = updates(status({ kind: "idle" }));
    const [check] = updateMenuItems(idle);
    expect(check?.label).toBe("Güncellemeleri denetle…");
    const checkClick = check?.click as (() => void) | undefined;
    checkClick?.();
    expect(idle.check).toHaveBeenCalled();

    const ready = updates(status({ kind: "ready", version: "1.1.0" }));
    const [restart] = updateMenuItems(ready);
    expect(restart?.label).toBe("Yeniden başlat ve güncelle (1.1.0)");
    const restartClick = restart?.click as (() => void) | undefined;
    restartClick?.();
    expect(ready.restart).toHaveBeenCalled();

    expect(updateMenuItems(updates(status({ kind: "idle" }, false)))).toEqual([]);
    expect(updateMenuItems(undefined)).toEqual([]);
  });

  it("is rebuilt only when the item changes, not on every percent", () => {
    expect(updateMenuKey(status({ kind: "checking" }))).toBe("check");
    expect(updateMenuKey(status({ kind: "downloading", percent: 5, version: null }))).toBe("check");
    expect(updateMenuKey(status({ kind: "ready", version: "1.1.0" }))).toBe("ready:1.1.0");
    expect(updateMenuKey(status({ kind: "idle" }, false))).toBe("off");
  });
});

describe("login item", () => {
  it("the installed app registers itself on a Mac and on Windows", () => {
    expect(loginItemSupported(true, "darwin")).toBe(true);
    expect(loginItemSupported(true, "win32")).toBe(true);
    expect(loginItemSupported(false, "darwin")).toBe(false);
    expect(loginItemSupported(true, "linux")).toBe(false);
  });
});
