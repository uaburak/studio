// "Wecra dosyasından aktar" (W1): the Wecra files on this Mac, read by the main process
// (main/wecra-files.ts) for the brand settings' import card and the canvas runner's
// `canvas.import` job. A file is never read where Wecra keeps it: it is copied into Studio's own
// folder first (Wecra may have it open) and read from the copy, merged (snapshot + journal).
export const WECRA_FILES_IPC = {
  list: "wecra-files:list",
  open: "wecra-files:open",
  read: "wecra-files:read",
  close: "wecra-files:close",
} as const;

export interface WecraFileInfo {
  fileKey: string;
  name: string;
  /** Last edit (ms), when Wecra wrote it down. */
  updatedAt: number | null;
}

/** A top-level frame of a page (what can be a slide). */
export interface WecraOutlineFrame {
  id: string;
  name: string;
  width: number;
  height: number;
  x: number;
  y: number;
  visible: boolean;
}

export interface WecraOutlinePage {
  id: string;
  name: string;
  frames: WecraOutlineFrame[];
}

/** A copied, merged Wecra file (`read` gets its parts). */
export interface WecraOpenedFile {
  copyId: string;
  fileKey: string;
  name: string;
  pages: WecraOutlinePage[];
  /** Pictures the document uses that are in the copy (SHA-1). */
  images: string[];
  /** Pictures the document uses that Wecra's workspace does not have (yet). */
  missingImages: string[];
  /** What the merge could not read (a torn journal tail: the last edits Wecra had not written). */
  notes: string[];
}

/** What `read` returns: the merged document (a kiwi Message, current schema) or a picture. */
export type WecraFilePart = "document" | `image:${string}`;

export interface WecraFilesBridge {
  list(): Promise<WecraFileInfo[]>;
  open(fileKey: string): Promise<WecraOpenedFile>;
  read(copyId: string, part: WecraFilePart): Promise<Uint8Array>;
  close(copyId: string): Promise<void>;
}
