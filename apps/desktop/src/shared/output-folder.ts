// The output folder (Çıktı klasörü): where approved posts, reels, stories and generated images
// are written as files, `Marka / Ürün (ya da Genel) / Postlar · Reels · Story · Görseller`. The
// path is `DesktopSettings.outputFolder` ("" = not chosen yet); Studio's own data folder
// (~/Library/Application Support/Studio) is separate and never moves. The first-run guide makes
// the owner choose one before anything else, Ayarlar → Genel changes it. Only plain values cross
// this bridge; the main process checks the folder, creates the suggested one and saves the path.

export const OUTPUT_FOLDER_IPC = {
  /** The macOS folder picker: the chosen path, or null when cancelled (nothing is saved). */
  choose: "output-folder:choose",
  /** ~/Documents/Studio, not created yet. */
  suggested: "output-folder:suggested",
  /** Creates ~/Documents/Studio when missing, checks it and saves it. */
  createSuggested: "output-folder:create-suggested",
  /** Checks an existing folder (nothing is created) and saves it. */
  select: "output-folder:select",
  /** Shows the saved folder in Finder. */
  reveal: "output-folder:reveal",
} as const;

/** The suggested folder's name under the user's Documents folder. */
export const SUGGESTED_OUTPUT_FOLDER_NAME = "Studio";

/** A folder Studio can write to (`path` as saved), or a Turkish reason it cannot. */
export type OutputFolderResult = { ok: true; path: string } | { ok: false; message: string };

export interface OutputFolderBridge {
  /** The suggested folder (~/Documents/Studio) as an absolute path; it may not exist yet. */
  suggested(): Promise<string>;
  /** "Önerileni kullan": creates the suggested folder when missing, checks it, saves it. */
  createSuggested(): Promise<OutputFolderResult>;
  /** A folder from the picker: checks Studio can write there (creates nothing), saves it. */
  select(path: string): Promise<OutputFolderResult>;
  /** "Finder'da göster" of the saved folder. */
  reveal(): Promise<OutputFolderResult>;
}

/** The longest path accepted (anything longer is not a folder the picker returned). */
export const OUTPUT_FOLDER_MAX_LENGTH = 1024;
