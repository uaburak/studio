import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  defaultSettings,
  normalizeSettings,
  outputFolderPath,
  SettingsStore,
} from "../../src/main/settings.ts";

describe("desktop settings: side panel widths", () => {
  const defaults = defaultSettings("/repo");

  it("defaults the widths for older files and keeps saved ones within bounds", () => {
    expect(
      normalizeSettings({ session: { sidebarPresented: false } }, defaults).session,
    ).toMatchObject({ sidebarPresented: false, sidebarWidth: 265, panelWidth: 357 });
    const saved = normalizeSettings(
      { session: { sidebarWidth: 312.6, panelWidth: 480 } },
      defaults,
    );
    expect(saved.session).toMatchObject({ sidebarWidth: 313, panelWidth: 480 });
    const wild = normalizeSettings(
      { session: { sidebarWidth: 5000, panelWidth: -3 } },
      defaults,
    ).session;
    expect(wild).toMatchObject({ sidebarWidth: 420, panelWidth: 300 });
    const broken = normalizeSettings(
      { session: { sidebarWidth: "wide", panelWidth: null } },
      defaults,
    ).session;
    expect(broken).toMatchObject({ sidebarWidth: 265, panelWidth: 357 });
  });

  it("keeps the sidebar's Genel / Marka switch; older files pick it from the current brand", () => {
    expect(defaults.session.chatScope).toBe("general");
    expect(normalizeSettings({ session: { chatScope: "brand" } }, defaults).session.chatScope).toBe(
      "brand",
    );
    expect(
      normalizeSettings({ session: { currentBrandId: "b1" } }, defaults).session.chatScope,
    ).toBe("brand");
    expect(normalizeSettings({ session: {} }, defaults).session.chatScope).toBe("general");
    expect(
      normalizeSettings({ session: { chatScope: "code", currentBrandId: null } }, defaults).session
        .chatScope,
    ).toBe("general");
  });

  it("persists a width change to the file", () => {
    const file = join(mkdtempSync(join(tmpdir(), "studio-settings-")), "desktop-settings.json");
    const store = new SettingsStore(file, defaults);
    store.update({ session: { sidebarWidth: 300, panelWidth: 440 } });
    const written = JSON.parse(readFileSync(file, "utf8"));
    expect(written.session).toMatchObject({ sidebarWidth: 300, panelWidth: 440 });
    // Other session fields stay as they were.
    expect(written.session.route).toBe("new");
    expect(new SettingsStore(file, defaults).get().session.panelWidth).toBe(440);
  });

  it("reloads settings from disk and notifies listeners after a backup restore", () => {
    const file = join(mkdtempSync(join(tmpdir(), "studio-settings-")), "desktop-settings.json");
    const store = new SettingsStore(file, defaults);
    const seen: string[] = [];
    store.onChange((s) => seen.push(s.ownerName));
    // Simulate `installBackupData` replacing `desktop-settings.json` on disk.
    const other = new SettingsStore(file, defaults);
    other.update({ ownerName: "Yedekten Gelen", appearance: "dark" });
    expect(store.get().ownerName).toBe("");
    const reloaded = store.reload();
    expect(reloaded).toMatchObject({ ownerName: "Yedekten Gelen", appearance: "dark" });
    expect(seen).toEqual(["Yedekten Gelen"]);
  });
});

describe("desktop settings: output folder and the setup guide's progress", () => {
  const defaults = defaultSettings("/repo");

  it("has no output folder by default, and older files get one empty", () => {
    expect(defaults.outputFolder).toBe("");
    expect(normalizeSettings({}, defaults).outputFolder).toBe("");
    expect(normalizeSettings({ ownerName: "Burak" }, defaults).outputFolder).toBe("");
  });

  it("keeps an absolute path (trimmed) and drops anything else", () => {
    const folder = (value: unknown) =>
      normalizeSettings({ outputFolder: value }, defaults).outputFolder;
    expect(folder("/Users/burak/Documents/Studio")).toBe("/Users/burak/Documents/Studio");
    expect(folder("  /Volumes/Disk/Çıktı  ")).toBe("/Volumes/Disk/Çıktı");
    expect(folder("Documents/Studio")).toBe("");
    expect(folder("")).toBe("");
    expect(folder(42)).toBe("");
    expect(folder(null)).toBe("");
    expect(folder("/a\u0000b")).toBe("");
    expect(folder(`/${"x".repeat(2000)}`)).toBe("");
    expect(outputFolderPath("/tmp/out")).toBe("/tmp/out");
  });

  it("fills the guide's new fields for an older file and maps nothing away", () => {
    const old = normalizeSettings(
      { onboarding: { completed: true, skipped: false, step: "done" } },
      defaults,
    ).onboarding;
    expect(old).toEqual({
      completed: true,
      skipped: false,
      step: "done",
      doneSteps: [],
      skippedSteps: [],
      reminderDismissed: false,
    });
    const messy = normalizeSettings(
      {
        onboarding: {
          completed: "yes",
          step: 7,
          doneSteps: ["folder", "folder", " ai ", 3, "x".repeat(80)],
          skippedSteps: "tools",
          reminderDismissed: true,
        },
      },
      defaults,
    ).onboarding;
    expect(messy).toEqual({
      completed: false,
      skipped: false,
      step: "welcome",
      doneSteps: ["folder", "ai"],
      skippedSteps: [],
      reminderDismissed: true,
    });
  });

  it("merges an onboarding patch into the saved progress and persists the folder", () => {
    const file = join(mkdtempSync(join(tmpdir(), "studio-settings-")), "desktop-settings.json");
    const store = new SettingsStore(file, defaults);
    store.update({ onboarding: { step: "ai", skippedSteps: ["tools"] } });
    store.update({ onboarding: { reminderDismissed: true } });
    store.update({ outputFolder: "/Users/burak/Documents/Studio" });
    const again = new SettingsStore(file, defaults).get();
    expect(again.onboarding).toMatchObject({
      completed: false,
      step: "ai",
      skippedSteps: ["tools"],
      reminderDismissed: true,
    });
    expect(again.outputFolder).toBe("/Users/burak/Documents/Studio");
  });
});
