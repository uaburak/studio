import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
  checkOutputFolder,
  folderErrorText,
  isInside,
  setupOutputFolder,
  suggestedOutputFolder,
} from "../../src/main/output-folder.ts";
import { defaultSettings } from "../../src/main/settings.ts";
import type { DesktopSettings, SettingsPatch } from "../../src/shared/ipc.ts";
import { OUTPUT_FOLDER_IPC, type OutputFolderResult } from "../../src/shared/output-folder.ts";

function temp(): string {
  return mkdtempSync(join(tmpdir(), "studio-output-"));
}

/** The IPC handlers setupOutputFolder registers, callable like the renderer would. */
function harness(options: { picked?: string | null; openProblem?: string } = {}) {
  const root = temp();
  const stateDir = join(root, "Application Support", "Studio");
  const documents = join(root, "Documents");
  mkdirSync(stateDir, { recursive: true });
  mkdirSync(documents, { recursive: true });
  let settings: DesktopSettings = defaultSettings("/repo");
  const update = vi.fn((patch: SettingsPatch) => {
    settings = { ...settings, ...patch } as DesktopSettings;
    return settings;
  });
  const handlers = new Map<string, (event: unknown, ...args: unknown[]) => unknown>();
  const pickFolder = vi.fn(async (_defaultPath: string) => options.picked ?? null);
  const openPath = vi.fn(async (_path: string) => options.openProblem ?? "");
  setupOutputFolder({
    ipc: {
      handle: (channel: string, fn: (event: unknown, ...args: unknown[]) => unknown) => {
        handlers.set(channel, fn);
      },
    } as never,
    stateDir,
    documentsDir: () => documents,
    settings: { get: () => settings, update },
    pickFolder,
    openPath,
  });
  const call = async <T>(channel: string, ...args: unknown[]): Promise<T> => {
    const fn = handlers.get(channel);
    if (!fn) throw new Error(`no handler: ${channel}`);
    return (await fn({}, ...args)) as T;
  };
  return {
    root,
    stateDir,
    documents,
    update,
    pickFolder,
    openPath,
    call,
    settings: () => settings,
  };
}

describe("output folder: checks", () => {
  it("suggests ~/Documents/Studio and knows what is inside what", () => {
    expect(suggestedOutputFolder("/Users/b/Documents")).toBe("/Users/b/Documents/Studio");
    expect(isInside("/a/b/c", "/a/b")).toBe(true);
    expect(isInside("/a/b", "/a/b")).toBe(true);
    expect(isInside("/a/bc", "/a/b")).toBe(false);
  });

  it("accepts a writable folder and leaves nothing behind", async () => {
    const dir = temp();
    const result = await checkOutputFolder(dir, { create: false, stateDir: join(temp(), "s") });
    expect(result).toEqual({ ok: true, path: dir });
    expect(readdirSync(dir)).toEqual([]);
  });

  it("creates a missing folder only when asked", async () => {
    const missing = join(temp(), "yeni", "Studio");
    const stateDir = join(temp(), "s");
    const refused = await checkOutputFolder(missing, { create: false, stateDir });
    expect(refused.ok).toBe(false);
    if (!refused.ok) expect(refused.message).toContain("bulunamadı");
    expect(existsSync(missing)).toBe(false);
    expect(await checkOutputFolder(missing, { create: true, stateDir })).toEqual({
      ok: true,
      path: missing,
    });
    expect(existsSync(missing)).toBe(true);
  });

  it("refuses a relative path, a file, and Studio's own data folder", async () => {
    const stateDir = temp();
    const relative = await checkOutputFolder("Documents/Studio", { create: false, stateDir });
    expect(relative.ok).toBe(false);
    const file = join(temp(), "not-a-folder.txt");
    writeFileSync(file, "x");
    const notDir = await checkOutputFolder(file, { create: false, stateDir });
    expect(notDir).toEqual({ ok: false, message: "Seçilen yol bir klasör değil. Bir klasör seç." });
    const own = await checkOutputFolder(join(stateDir, "media"), { create: true, stateDir });
    expect(own.ok).toBe(false);
    if (!own.ok) expect(own.message).toContain("Studio'nun kendi veri klasörü");
  });

  it.skipIf(process.getuid?.() === 0)("says why a read-only folder cannot be used", async () => {
    const dir = temp();
    chmodSync(dir, 0o500);
    try {
      const result = await checkOutputFolder(dir, { create: false, stateDir: join(temp(), "s") });
      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.message).toContain("yazamıyor");
    } finally {
      chmodSync(dir, 0o700);
    }
  });

  it("turns errors into Turkish the owner can act on (Belgeler permission named)", () => {
    expect(
      folderErrorText({ code: "EPERM" }, "/Users/b/Documents/Studio", "/Users/b/Documents"),
    ).toContain("Belgeler");
    expect(folderErrorText({ code: "EACCES" }, "/Volumes/X")).toContain("izin yok");
    expect(folderErrorText({ code: "EROFS" }, "/Volumes/X")).toContain("salt okunur");
    expect(folderErrorText({ code: "ENOSPC" }, "/Volumes/X")).toContain("yer kalmamış");
    expect(folderErrorText({ code: "EWHAT" }, "/x")).toContain("(EWHAT)");
  });
});

describe("output folder: IPC", () => {
  it("“Önerileni kullan” creates ~/Documents/Studio, checks it and saves it", async () => {
    const h = harness();
    expect(await h.call<string>(OUTPUT_FOLDER_IPC.suggested)).toBe(join(h.documents, "Studio"));
    const result = await h.call<OutputFolderResult>(OUTPUT_FOLDER_IPC.createSuggested);
    expect(result).toEqual({ ok: true, path: join(h.documents, "Studio") });
    expect(existsSync(join(h.documents, "Studio"))).toBe(true);
    expect(h.update).toHaveBeenCalledWith({ outputFolder: join(h.documents, "Studio") });
    // The same folder again: nothing to save.
    await h.call(OUTPUT_FOLDER_IPC.createSuggested);
    expect(h.update).toHaveBeenCalledTimes(1);
  });

  it("the picker returns a path without saving; select checks and saves it", async () => {
    const picked = temp();
    const h = harness({ picked });
    expect(await h.call<string | null>(OUTPUT_FOLDER_IPC.choose)).toBe(picked);
    // It opens at Documents while nothing is chosen.
    expect(h.pickFolder).toHaveBeenCalledWith(h.documents);
    expect(h.update).not.toHaveBeenCalled();
    expect(await h.call(OUTPUT_FOLDER_IPC.select, picked)).toEqual({ ok: true, path: picked });
    expect(h.settings().outputFolder).toBe(picked);
    // Next time the picker starts at the chosen folder.
    await h.call(OUTPUT_FOLDER_IPC.choose);
    expect(h.pickFolder).toHaveBeenLastCalledWith(picked);
  });

  it("a cancelled picker answers null; a bad folder is never saved", async () => {
    const h = harness({ picked: null });
    expect(await h.call(OUTPUT_FOLDER_IPC.choose)).toBeNull();
    const own = await h.call<OutputFolderResult>(OUTPUT_FOLDER_IPC.select, h.stateDir);
    expect(own.ok).toBe(false);
    const relative = await h.call<OutputFolderResult>(OUTPUT_FOLDER_IPC.select, "göreli/yol");
    expect(relative.ok).toBe(false);
    expect(h.update).not.toHaveBeenCalled();
    expect(h.settings().outputFolder).toBe("");
  });

  it("“Finder'da göster” opens the saved folder, or says why not", async () => {
    const h = harness();
    expect(await h.call(OUTPUT_FOLDER_IPC.reveal)).toEqual({
      ok: false,
      message: "Çıktı klasörü henüz seçilmedi.",
    });
    await h.call(OUTPUT_FOLDER_IPC.createSuggested);
    expect(await h.call(OUTPUT_FOLDER_IPC.reveal)).toEqual({
      ok: true,
      path: join(h.documents, "Studio"),
    });
    expect(h.openPath).toHaveBeenCalledWith(join(h.documents, "Studio"));
  });
});
