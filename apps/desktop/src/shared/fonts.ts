// Fonts installed on this Mac (Marka Kiti, the future post editor): what the main process lists
// through AppKit (NSFontManager) and the renderer shows in the FontPicker. Plain JSON only.

export interface InstalledFontStyle {
  /** Style name as macOS shows it: "Regular", "Demi Bold Italic". */
  name: string;
  /** PostScript name: "AvenirNext-DemiBoldItalic". */
  postscriptName: string;
  /** CSS weight 100 … 900. */
  weight: number;
  italic: boolean;
}

export interface InstalledFontFamily {
  /** Family name as CSS (and Chromium on the Mac) knows it: "Avenir Next". */
  family: string;
  /** Lightest first; upright before italic. */
  styles: InstalledFontStyle[];
}

export interface InstalledFonts {
  /** Sorted by family name. */
  families: InstalledFontFamily[];
  scannedAt: string;
  /**
   * `appkit`: the Mac's own font list (main process); `local-font-access`: the browser's
   * `queryLocalFonts()`; `sample`: a stand-in list outside Electron.
   */
  source: "appkit" | "local-font-access" | "sample";
  /** Why the list is empty or partial (Turkish). */
  error?: string;
}

export interface FontsBridge {
  /** Cached; rescanned when a font folder changed or with `refresh`. */
  list(options?: { refresh?: boolean }): Promise<InstalledFonts>;
  /**
   * One installed face's font file by PostScript name (a face of a collection as a file of its
   * own), for the post editor's text engine; null when it is not installed or not readable.
   */
  read?(postscriptName: string): Promise<Uint8Array | null>;
  /**
   * The brand's font files (sfnt bytes; WOFF / WOFF2 decoded first) for Wecra's text engine:
   * each file's faces as its own tables say, subset files of one face (latin + latin-ext) joined
   * into one font. Readable through `window.designer.fonts.read(face.id)`.
   */
  brand?(files: BrandFontFileInput[]): Promise<BrandFontsResult>;
  /**
   * WOFF2 → sfnt in the main process: the decoder's WebAssembly glue builds functions from strings,
   * which the pages' Content-Security-Policy (no 'unsafe-eval') refuses. Null when not WOFF2-able.
   */
  woff2ToSfnt?(bytes: Uint8Array): Promise<Uint8Array>;
}

export const FONTS_IPC = { list: "fonts:list", read: "fonts:read" } as const;

// --- Wecra's font service (the post editor's and the canvas runner's text engine) ---------------
//
// Studio's main process runs Wecra's own main-process font service (vendored with the editor:
// src/main/designer-fonts.ts) and the preload hands it to the page as `window.designer.fonts`,
// the shape Wecra's renderer reads (its engine/fonts.ts `desktopFonts()`): the installed fonts
// listed from their files, the Google Fonts catalog (a family's file downloaded on first use, the
// Noto fallbacks too) and, from Studio, the brand's font files.

export const DESIGNER_FONTS_IPC = {
  list: "designer-fonts:list",
  read: "designer-fonts:read",
  preview: "designer-fonts:preview",
  changed: "designer-fonts:changed",
  brand: "designer-fonts:brand",
  woff2ToSfnt: "designer-fonts:woff2-to-sfnt",
} as const;

/** Largest WOFF2 file the main process decodes for a page (a font family's file is far smaller). */
export const WOFF2_MAX_BYTES = 32 * 1024 * 1024;

/** One face of a font file, as Wecra's font index lists it (its shared/ipc.ts FontFaceInfo). */
export interface DesignerFontFace {
  /** Wecra: the first 16 hex of sha1(path + "#" + collectionIndex); Studio's fallback: `ps:…` / `b:…`. */
  id: string;
  /** Typographic family (`name` 16, else 1). */
  family: string;
  /** Typographic subfamily (`name` 17, else 2): "Semi Bold Italic". */
  style: string;
  postscriptName?: string;
  /** 100–900 (`OS/2`, a variable font's instance coordinate). */
  weight: number;
  italic: boolean;
  stretch?: number;
  source: "system" | "user";
  collectionIndex: number;
  /** A variable font (`fvar`): its styles are named instances. */
  variable?: boolean;
}

/** A Google Fonts family in the index (Wecra's GoogleFontFamily). */
export interface DesignerGoogleFamily {
  family: string;
  category: string;
  popularity: number;
  axes: unknown[];
  styles: { style: string; weight: number; italic: boolean; id: string }[];
}

/** `designer-fonts:list` (Wecra's FontIndex). */
export interface DesignerFontIndex {
  version: number;
  faces: DesignerFontFace[];
  google: DesignerGoogleFamily[];
  shared?: unknown[];
  /** Studio: the index comes from Wecra's service (`wecra`) or the AppKit stand-in (`appkit`). */
  service?: "wecra" | "appkit";
}

/** `window.designer.fonts`: what Wecra's renderer expects of its desktop app. */
export interface DesignerFontsBridge {
  list(): Promise<DesignerFontIndex>;
  /** A face's font file (a collection's face sliced, a Google face downloaded first). */
  read(id: string): Promise<Uint8Array>;
  /** A tiny font drawing `text` in the family (the font picker's rows). */
  preview(family: string, text: string): Promise<Uint8Array>;
  /** Fonts installed or removed, or the Google catalog refreshed. */
  onChanged(listener: () => void): () => void;
}

export interface BrandFontFileInput {
  /** The caller's key for the file (the asset id). */
  key: string;
  bytes: Uint8Array;
}

export interface BrandFontsResult {
  /** Each key's faces (a merged subset file: the merged font's, for every key of the group). */
  faces: Record<string, DesignerFontFace[]>;
  /** Subset files joined into one font: the keys, and how many characters the others added. */
  merged: { keys: string[]; family: string; added: number }[];
  /** What could not be used or joined (Turkish). */
  notes: string[];
}

const STYLE_WEIGHTS: [RegExp, number][] = [
  [/\b(hairline|thin)\b/i, 100],
  [/\b(extra|ultra)[\s-]?light\b/i, 200],
  [/\blight\b/i, 300],
  [/\b(semi|demi)[\s-]?bold\b/i, 600],
  [/\b(extra|ultra)[\s-]?bold\b/i, 800],
  [/\b(black|heavy|fat|poster)\b/i, 900],
  [/\bbold\b/i, 700],
  [/\bmedium\b/i, 500],
  [/\b(regular|book|roman|normal|plain|text)\b/i, 400],
];

/** AppKit's 0–15 weight scale (5 = regular, 9 = bold) as a CSS weight. */
export function cssWeightFromAppKit(weight: number): number {
  if (weight <= 2) return 100;
  if (weight === 3) return 200;
  if (weight === 4) return 300;
  if (weight === 5) return 400;
  if (weight <= 7) return 500;
  if (weight === 8) return 600;
  if (weight === 9) return 700;
  if (weight <= 11) return 800;
  return 900;
}

/** CSS weight of a style: from its name ("Semibold" → 600), else from AppKit's weight. */
export function weightFromStyle(name: string, appKitWeight?: number): number {
  const spaced = name.replace(/([a-z])([A-Z])/g, "$1 $2");
  for (const [pattern, weight] of STYLE_WEIGHTS) if (pattern.test(spaced)) return weight;
  return appKitWeight === undefined ? 400 : cssWeightFromAppKit(appKitWeight);
}

export function isItalicStyle(name: string): boolean {
  return /\b(italic|oblique|kursiv)\b/i.test(name.replace(/([a-z])([A-Z])/g, "$1 $2"));
}

/** Lightest first, upright before italic, then by name. */
export function sortStyles(styles: InstalledFontStyle[]): InstalledFontStyle[] {
  return [...styles].sort(
    (a, b) =>
      a.weight - b.weight || Number(a.italic) - Number(b.italic) || a.name.localeCompare(b.name),
  );
}

/** The style a family is shown in by default: upright 400 (or the nearest upright one). */
export function defaultStyle(family: InstalledFontFamily): InstalledFontStyle | null {
  const upright = family.styles.filter((s) => !s.italic);
  const pool = upright.length > 0 ? upright : family.styles;
  let best: InstalledFontStyle | null = null;
  for (const style of pool) {
    if (!best || Math.abs(style.weight - 400) < Math.abs(best.weight - 400)) best = style;
  }
  return best;
}

/** Families the brand kit's contract accepts (letters, digits, spaces, dashes). */
export function isKitFamilyName(family: string): boolean {
  return /^[\p{L}\p{N}][\p{L}\p{N} -]{0,63}$/u.test(family);
}
