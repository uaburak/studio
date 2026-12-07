// Çıktı klasörünün düzeni (output-folder/service.ts): which folder and which file name an
// approved post or a generated picture gets. Pure, so the layout is tested on its own.
//
//   <Çıktı klasörü>/<Marka>/<Ürün adı | Genel>/<Postlar | Reels | Story | Görseller>/
//       <YYYY-AA-GG> <başlık>.jpg + <YYYY-AA-GG> <başlık>.txt      (one picture / a reel's video)
//       <YYYY-AA-GG> <başlık>/01.jpg, 02.jpg … + açıklama.txt       (a carousel)
//
// Names follow the post export's rules (shared/post-files.ts `safeFileName`: no folders, no
// control or reserved characters, no hidden names) and its "ad 2" convention for a name already
// taken (main/post-files.ts `uniquePath`).
import { join } from "node:path";

/** A post without a product goes here. */
export const GENERAL_FOLDER = "Genel";
/** A carousel's caption, next to its slides. */
export const CAPTION_FILE = "açıklama.txt";

const KIND_FOLDERS: Record<string, string> = {
  post: "Postlar",
  carousel: "Postlar",
  story: "Story",
  reel: "Reels",
  image: "Görseller",
};

/** The type's folder ("Postlar" for posts and carousels, "Reels", "Story", "Görseller"). */
export function kindFolder(type: string): string {
  return KIND_FOLDERS[type] ?? "Postlar";
}

/**
 * One safe path segment (a folder or a file name without its extension): slashes and the
 * characters Finder or other disks refuse become "-", control characters go, no leading dot
 * (hidden) or trailing dot / space, at most `max` characters. `fallback` when nothing is left.
 */
export function safeSegment(text: string, fallback: string, max = 80): string {
  const clean = text
    .normalize("NFC")
    // biome-ignore lint/suspicious/noControlCharactersInRegex: control characters are removed on purpose
    .replace(/[\u0000-\u001f\u007f]/g, " ")
    .replace(/[/\\:*?"<>|]/g, "-")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/^[.\s-]+/, "")
    .slice(0, max)
    .replace(/[.\s]+$/, "")
    .trim();
  return clean || fallback;
}

const two = (n: number) => String(n).padStart(2, "0");

/** `2026-12-07` in this Mac's time zone (the day the owner approved it). */
export function dayStamp(date: Date): string {
  return `${date.getFullYear()}-${two(date.getMonth() + 1)}-${two(date.getDate())}`;
}

/** `2026-12-07 Kış kampanyası` */
export function baseName(date: Date, title: string, fallbackTitle = "Post"): string {
  return `${dayStamp(date)} ${safeSegment(title, fallbackTitle)}`;
}

/** A carousel's slide: `01.jpg`, `02.jpg` … */
export function slideFileName(index: number, ext: string): string {
  return `${two(index + 1)}.${ext}`;
}

/** `<root>/<Marka>/<Ürün | Genel>/<tür klasörü>` */
export function outputDir(
  root: string,
  brand: string,
  product: string | null,
  type: string,
): string {
  return join(
    root,
    safeSegment(brand, "Marka"),
    product ? safeSegment(product, GENERAL_FOLDER) : GENERAL_FOLDER,
    kindFolder(type),
  );
}

const MIME_EXTENSIONS: Record<string, string> = {
  "image/jpeg": "jpg",
  "image/png": "png",
  "image/webp": "webp",
  "image/gif": "gif",
  "video/mp4": "mp4",
  "video/quicktime": "mov",
};

/** The file extension of a stored asset (`fallback` when the type is unknown). */
export function extensionFor(mimeType: string | null | undefined, fallback: string): string {
  const bare = (mimeType ?? "").split(";")[0]?.trim().toLowerCase() ?? "";
  return MIME_EXTENSIONS[bare] ?? fallback;
}

/** The caption file: the caption (its hashtags with it) and, when there is one, the first comment. */
export function captionText(input: { caption: string; firstComment?: string | null }): string {
  const caption = input.caption.trim();
  const first = input.firstComment?.trim() ?? "";
  const parts = [caption || "(Açıklama yok)"];
  if (first) parts.push(`İlk yorum:\n${first}`);
  return `${parts.join("\n\n")}\n`;
}

/** A generated picture's title from its prompt: the first words, at most `max` characters. */
export function promptTitle(prompt: string, max = 60): string {
  const words = prompt.replace(/\s+/g, " ").trim();
  if (words.length <= max) return words;
  const cut = words.slice(0, max);
  const space = cut.lastIndexOf(" ");
  return (space > max / 2 ? cut.slice(0, space) : cut).trim();
}

/**
 * The first free `<base>` in `dir` (then `<base> 2`, `<base> 3` …, as `uniquePath` numbers): free
 * when no `<stem><suffix>` is `taken` for every suffix (`[".jpg", ".txt"]` for a picture and its
 * caption, `[""]` for a carousel's folder). Null when all are taken.
 */
export function freeStem(
  dir: string,
  base: string,
  suffixes: readonly string[],
  taken: (path: string) => boolean,
): string | null {
  for (let n = 1; n < 1000; n++) {
    const stem = join(dir, n === 1 ? base : `${base} ${n}`);
    if (suffixes.every((suffix) => !taken(`${stem}${suffix}`))) return stem;
  }
  return null;
}
