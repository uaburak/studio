// "Çıktı klasörü" in the main process (shared/output-folder.ts): the folder picker, the suggested
// ~/Documents/Studio, the check that Studio can write there, saving `outputFolder`, and
// "Finder'da göster". The writer that puts approved content into the folder is not here; it reads
// `settings.outputFolder` like everything else.
import { mkdir, realpath, rm, stat, writeFile } from "node:fs/promises";
import { join, resolve, sep } from "node:path";
import type { IpcMain } from "electron";
import type { DesktopSettings, SettingsPatch } from "../shared/ipc.ts";
import {
  OUTPUT_FOLDER_IPC,
  type OutputFolderResult,
  SUGGESTED_OUTPUT_FOLDER_NAME,
} from "../shared/output-folder.ts";
import { outputFolderPath } from "./settings.ts";

/** ~/Documents/Studio of this user. */
export function suggestedOutputFolder(documentsDir: string): string {
  return join(documentsDir, SUGGESTED_OUTPUT_FOLDER_NAME);
}

/** `child` is `parent` or inside it. */
export function isInside(child: string, parent: string): boolean {
  const c = resolve(child);
  const p = resolve(parent);
  return c === p || c.startsWith(p.endsWith(sep) ? p : `${p}${sep}`);
}

async function real(path: string): Promise<string> {
  try {
    return await realpath(path);
  } catch {
    return resolve(path);
  }
}

/** A file-system error in words the owner can act on. */
export function folderErrorText(error: unknown, path: string, documentsDir?: string): string {
  const code = (error as NodeJS.ErrnoException | null)?.code;
  switch (code) {
    case "EACCES":
    case "EPERM":
      if (documentsDir && isInside(path, documentsDir)) {
        return "macOS, Studio'nun Belgeler klasörüne yazmasına izin vermedi. Sistem Ayarları → Gizlilik ve Güvenlik → Dosyalar ve Klasörler'den Studio'ya izin ver ya da “Klasör seç…” ile başka bir klasör seç.";
      }
      return "Studio bu klasöre yazamıyor (izin yok). Başka bir klasör seç ya da Finder'da klasörün izinlerini değiştir.";
    case "EROFS":
      return "Bu klasör salt okunur bir diskte; Studio buraya dosya kaydedemez. Başka bir klasör seç.";
    case "ENOENT":
      return "Klasör bulunamadı; taşınmış ya da silinmiş olabilir. Yeniden seç.";
    case "ENOTDIR":
    case "EEXIST":
      return "Seçilen yol bir klasör değil. Bir klasör seç.";
    case "ENOSPC":
      return "Diskte yer kalmamış; Studio buraya dosya kaydedemez.";
    default:
      return `Klasör kullanılamıyor${code ? ` (${code})` : ""}. Başka bir klasör seç.`;
  }
}

/**
 * Whether Studio can keep its output in `raw`: an absolute path, not Studio's own data folder,
 * a folder (created first when `create`), and a file can be written and removed there.
 */
export async function checkOutputFolder(
  raw: unknown,
  options: { create: boolean; stateDir: string; documentsDir?: string },
): Promise<OutputFolderResult> {
  const given = outputFolderPath(raw);
  if (!given) return { ok: false, message: "Geçerli bir klasör yolu değil. Bir klasör seç." };
  const path = resolve(given);
  const ownData =
    "Bu, Studio'nun kendi veri klasörü (ya da içinde); çıktılar için başka bir klasör seç. Studio'nun verileri olduğu yerde kalır.";
  if (isInside(path, options.stateDir)) return { ok: false, message: ownData };
  try {
    if (options.create) await mkdir(path, { recursive: true });
    const info = await stat(path);
    if (!info.isDirectory()) {
      return { ok: false, message: "Seçilen yol bir klasör değil. Bir klasör seç." };
    }
    // A link into Studio's data folder is refused too.
    if (isInside(await real(path), await real(options.stateDir))) {
      return { ok: false, message: ownData };
    }
    const probe = join(path, `.studio-yazma-denemesi-${process.pid}-${Date.now()}`);
    await writeFile(probe, "", { flag: "wx" });
    await rm(probe, { force: true });
    return { ok: true, path };
  } catch (error) {
    return { ok: false, message: folderErrorText(error, path, options.documentsDir) };
  }
}

export interface OutputFolderDeps {
  ipc: Pick<IpcMain, "handle">;
  stateDir: string;
  /** The user's Documents folder (`app.getPath("documents")`). */
  documentsDir(): string;
  settings: {
    get(): DesktopSettings;
    update(patch: SettingsPatch): DesktopSettings;
  };
  /** The folder picker over the window; null when cancelled. */
  pickFolder(defaultPath: string): Promise<string | null>;
  /** `shell.openPath`: "" when it opened, else the reason. */
  openPath(path: string): Promise<string>;
  log?(message: string): void;
}

/** Registers the output folder's IPC (shared/output-folder.ts, `chooseOutputFolder`). */
export function setupOutputFolder(deps: OutputFolderDeps): void {
  const { ipc, stateDir } = deps;
  const save = (result: OutputFolderResult): OutputFolderResult => {
    if (!result.ok) return result;
    if (deps.settings.get().outputFolder !== result.path) {
      deps.settings.update({ outputFolder: result.path });
      deps.log?.(`output folder: ${result.path}`);
    }
    return result;
  };

  ipc.handle(OUTPUT_FOLDER_IPC.choose, async () => {
    const current = deps.settings.get().outputFolder;
    const picked = await deps.pickFolder(current || deps.documentsDir());
    return picked ? outputFolderPath(picked) || null : null;
  });
  ipc.handle(OUTPUT_FOLDER_IPC.suggested, () => suggestedOutputFolder(deps.documentsDir()));
  ipc.handle(OUTPUT_FOLDER_IPC.createSuggested, async () => {
    const documentsDir = deps.documentsDir();
    return save(
      await checkOutputFolder(suggestedOutputFolder(documentsDir), {
        create: true,
        stateDir,
        documentsDir,
      }),
    );
  });
  ipc.handle(OUTPUT_FOLDER_IPC.select, async (_event, path: unknown) =>
    save(
      await checkOutputFolder(path, {
        create: false,
        stateDir,
        documentsDir: deps.documentsDir(),
      }),
    ),
  );
  ipc.handle(OUTPUT_FOLDER_IPC.reveal, async (): Promise<OutputFolderResult> => {
    const path = deps.settings.get().outputFolder;
    if (!path) return { ok: false, message: "Çıktı klasörü henüz seçilmedi." };
    try {
      const info = await stat(path);
      if (!info.isDirectory())
        return { ok: false, message: folderErrorText({ code: "ENOTDIR" }, path) };
    } catch (error) {
      return { ok: false, message: folderErrorText(error, path) };
    }
    const problem = await deps.openPath(path);
    return problem ? { ok: false, message: `Finder'da açılamadı: ${problem}` } : { ok: true, path };
  });
}
