// Electron side of "Wecra dosyasından aktar" (wecra-files.ts): `window.studio.wecraFiles` for the
// brand settings' import card and the hidden canvas runner's `canvas.import` job.
import { join } from "node:path";
import { ipcMain } from "electron";
import { WECRA_FILES_IPC, type WecraFilePart } from "../shared/wecra-files.ts";
import { defaultWecraWorkspace, WecraFiles } from "./wecra-files.ts";

export function setupWecraFiles(stateDir: string): WecraFiles {
  const files = new WecraFiles({
    workspace: defaultWecraWorkspace(),
    copies: join(stateDir, "wecra-import"),
  });
  ipcMain.handle(WECRA_FILES_IPC.list, () => files.list());
  ipcMain.handle(WECRA_FILES_IPC.open, (_e, fileKey: unknown) => files.open(String(fileKey)));
  ipcMain.handle(WECRA_FILES_IPC.read, (_e, copyId: unknown, part: unknown) =>
    files.read(String(copyId), String(part) as WecraFilePart),
  );
  ipcMain.handle(WECRA_FILES_IPC.close, (_e, copyId: unknown) => files.close(String(copyId)));
  return files;
}
