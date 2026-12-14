// Electron side of post export (post-files.ts): the save / folder dialogs, the macOS share menu
// and Finder, wired to the page's `window.studio.postFiles`.
import { type ChildProcess, spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  app,
  type BrowserWindow,
  ClipboardItem,
  clipboard,
  dialog,
  ipcMain,
  nativeImage,
  ShareMenu,
  shell,
} from "electron";
import { POST_FILES_IPC, type PostFilesRequest } from "../shared/post-files.ts";
import type { ApiTarget } from "./cloud/target.ts";
import { dialogFilter, PostFiles } from "./post-files.ts";

/**
 * studio-pasteboard (apps/vision-helper): `STUDIO_HOST_DIR`/packaged: `<host>/bin`; dev: the
 * Swift package's release build. Null when it was never built.
 */
export function pasteboardHelperPath(input: {
  isPackaged: boolean;
  resourcesPath: string;
  appPath: string;
  hostDir?: string | undefined;
}): string | null {
  const host = input.hostDir?.trim();
  const path = host
    ? join(host, "bin", "studio-pasteboard")
    : input.isPackaged
      ? join(input.resourcesPath, "host", "bin", "studio-pasteboard")
      : join(input.appPath, "..", "vision-helper", ".build", "release", "studio-pasteboard");
  return existsSync(path) ? path : null;
}

let pasteHelper: ChildProcess | null = null;

export function setupPostFiles(options: {
  window(): BrowserWindow | null;
  target(): ApiTarget | null;
}): PostFiles {
  const files = new PostFiles({
    target: options.target,
    chooseFile: async (suggestedName, format) => {
      const settings = {
        title: "Dışa aktar",
        buttonLabel: "Kaydet",
        defaultPath: join(app.getPath("downloads"), suggestedName),
        filters: [dialogFilter(format)],
      };
      const w = options.window();
      const result = w
        ? await dialog.showSaveDialog(w, settings)
        : await dialog.showSaveDialog(settings);
      return result.canceled || !result.filePath ? null : result.filePath;
    },
    chooseFolder: async (count) => {
      const settings = {
        title: "Dışa aktar",
        buttonLabel: "Bu klasöre kaydet",
        message: `${count} dosya bu klasöre kaydedilecek.`,
        defaultPath: app.getPath("downloads"),
        properties: ["openDirectory" as const, "createDirectory" as const],
      };
      const w = options.window();
      const result = w
        ? await dialog.showOpenDialog(w, settings)
        : await dialog.showOpenDialog(settings);
      return result.canceled ? null : (result.filePaths[0] ?? null);
    },
    shareDir: join(app.getPath("temp"), "Studio-Paylas"),
    showShareMenu: (filePaths, text) => {
      const w = options.window();
      const menu = new ShareMenu(text ? { filePaths, texts: [text] } : { filePaths });
      menu.popup(w ? { window: w } : {});
    },
    showInFolder: (path) => shell.showItemInFolder(path),
    openExternal: (url) => shell.openExternal(url),
    pasteSequence: async (bytes, caption) => {
      const helper = pasteboardHelperPath({
        isPackaged: app.isPackaged,
        resourcesPath: process.resourcesPath,
        appPath: app.getAppPath(),
        hostDir: process.env.STUDIO_HOST_DIR,
      });
      if (!helper) return false;
      const dir = join(app.getPath("temp"), "Studio-WhatsApp");
      await mkdir(dir, { recursive: true });
      const image = join(dir, "post.jpg");
      const text = join(dir, "caption.txt");
      await writeFile(image, bytes);
      await writeFile(text, caption, "utf8");
      // One sequence at a time: a new "WhatsApp'a gönder" replaces the previous one.
      pasteHelper?.kill();
      const child = spawn(helper, [image, text, "300"], { stdio: "ignore" });
      pasteHelper = child;
      child.on("exit", () => {
        if (pasteHelper === child) pasteHelper = null;
      });
      // Give it a moment to own the clipboard before WhatsApp comes to the front.
      const started = await new Promise<boolean>((resolve) => {
        child.once("error", () => resolve(false));
        setTimeout(() => resolve(child.exitCode === null), 300);
      });
      return started;
    },
    writeClipboard: async (bytes, text) => {
      const image = nativeImage.createFromBuffer(Buffer.from(bytes));
      if (image.isEmpty()) return false;
      // One pasteboard item: the picture as lossless PNG at full size + the plain text.
      const png = new Blob([new Uint8Array(image.toPNG())], { type: "image/png" });
      const entry: Record<string, string | Blob> = { "image/png": png };
      if (text) entry["text/plain"] = text;
      await clipboard.write([new ClipboardItem(entry)]);
      return true;
    },
  });
  ipcMain.handle(POST_FILES_IPC.save, (_e, request: PostFilesRequest) => files.save(request));
  ipcMain.handle(POST_FILES_IPC.share, (_e, request: PostFilesRequest) => files.share(request));
  ipcMain.handle(POST_FILES_IPC.reveal, (_e, paths: unknown) => files.reveal(paths));
  ipcMain.handle(POST_FILES_IPC.copy, (_e, request: PostFilesRequest, text: unknown) =>
    files.copy(request, text),
  );
  ipcMain.handle(POST_FILES_IPC.whatsapp, (_e, request: PostFilesRequest, text: unknown) =>
    files.whatsapp(request, text),
  );
  return files;
}
