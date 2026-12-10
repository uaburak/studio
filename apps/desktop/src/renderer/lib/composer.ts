// Composer logic (pure): `@` mention queries and suggestions, inserting a mention, alias
// allocation for attached images, and what a send contains.
import {
  autoAlias,
  type MentionCandidate as ContractMentionCandidate,
  slugify,
} from "@studio/contract";
import type { OutgoingMessage } from "./transcript.ts";

const WORD_BEFORE = /[\p{L}\p{N}\p{M}_.+\-@/\\=&%#~]/u;
export const NAME_CHAR = /[\p{L}\p{N}-]/u;

/**
 * The `@query` being typed at `caret` (start = UTF-16 index of `@`), or null. Uses code-point
 * safe boundary checks so emojis / surrogate pairs before `@` or inside the query never split
 * UTF-16 code units.
 */
export function activeMention(
  text: string,
  caret: number,
): { start: number; query: string } | null {
  const clamped = Math.max(0, Math.min(caret, text.length));
  const cps = Array.from(text.slice(0, clamped));
  let idx = cps.length - 1;
  let offset = clamped;
  while (idx >= 0 && NAME_CHAR.test(cps[idx] ?? "")) {
    offset -= (cps[idx] ?? "").length;
    idx--;
  }
  if (idx < 0 || cps[idx] !== "@") return null;
  const start = offset - 1;
  if (idx > 0 && WORD_BEFORE.test(cps[idx - 1] ?? "")) return null;
  return { start, query: text.slice(start + 1, clamped).toLocaleLowerCase("tr") };
}

export const mentionQuery = activeMention;

/** What `@` can name: a file of the chat (or one being attached), a product, a post. */
export type MentionKind = "file" | "product" | "content";

export interface MentionCandidate {
  /** The name inserted after `@` (a file alias or a product's / post's mention name). */
  alias: string;
  assetId: string | null;
  previewUrl: string | null;
  isDraft: boolean;
  /** Default `file`. */
  kind?: MentionKind;
  /** Products and posts: the name / title (also searched). */
  label?: string;
  /** Products: the category; posts: the status. */
  detail?: string;
  /** Posts: post, carousel, story or reel. */
  contentType?: ContractMentionCandidate["contentType"];
}

/** Folded for matching: Turkish letters to ASCII, spaces to `-` (`"Venta Böro"` → `venta-boro`). */
export function foldMention(text: string): string {
  return slugify(text);
}

/**
 * Prefix matches of the name first, then names containing the query and products / posts whose
 * label contains it; files, then products, then posts within each group (the order a sent
 * `@name` resolves in).
 */
export function mentionSuggestions(
  candidates: MentionCandidate[],
  query: string,
): MentionCandidate[] {
  const q = foldMention(query) || query.toLowerCase();
  if (!q) return candidates;
  const rank = (c: MentionCandidate) => (c.kind === "product" ? 1 : c.kind === "content" ? 2 : 0);
  const byKind = (list: MentionCandidate[]) =>
    list.map((c, i) => ({ c, i })).sort((a, b) => rank(a.c) - rank(b.c) || a.i - b.i);
  const prefix = candidates.filter((c) => c.alias.startsWith(q));
  const other = candidates.filter(
    (c) =>
      !c.alias.startsWith(q) &&
      (c.alias.includes(q) || (c.label !== undefined && foldMention(c.label).includes(q))),
  );
  return [...byKind(prefix), ...byKind(other)].map((x) => x.c);
}

/**
 * The brand's products and posts as composer candidates; names a file of the chat already uses
 * are left out (the file wins when the message is sent).
 */
export function entityCandidates(
  items: readonly ContractMentionCandidate[],
  fileAliases: ReadonlySet<string>,
): MentionCandidate[] {
  return items
    .filter((item) => !fileAliases.has(item.slug))
    .map((item) => ({
      alias: item.slug,
      assetId: item.imageAssetId,
      previewUrl: null,
      isDraft: false,
      kind: item.kind,
      label: item.label,
      detail: item.detail,
      contentType: item.contentType,
    }));
}

/**
 * What `@` offers in a chat that takes no new files (the post dock): the conversation's files,
 * then the brand's products and posts.
 */
export function chatMentionCandidates(
  aliases: readonly { alias: string; assetId: string }[],
  entities: readonly ContractMentionCandidate[],
): MentionCandidate[] {
  const files: MentionCandidate[] = aliases.map((a) => ({
    alias: a.alias,
    assetId: a.assetId,
    previewUrl: null,
    isDraft: false,
  }));
  return [...files, ...entityCandidates(entities, new Set(files.map((f) => f.alias)))];
}

/** UTF-16 length of contiguous `NAME_CHAR` code points starting at `from`. */
export function trailingNameLength(text: string, from: number): number {
  let pos = Math.max(0, Math.min(from, text.length));
  let len = 0;
  while (pos < text.length) {
    const cp = text.codePointAt(pos);
    if (cp === undefined) break;
    const ch = String.fromCodePoint(cp);
    if (!NAME_CHAR.test(ch)) break;
    pos += ch.length;
    len += ch.length;
  }
  return len;
}

/**
 * Replace `@query` (including any contiguous `NAME_CHAR` suffix after `caret` when editing
 * mid-mention) with `@alias ` and return the new text and caret.
 */
export function insertMention(
  text: string,
  start: number,
  caret: number,
  alias: string,
): { text: string; caret: number } {
  const end = caret + trailingNameLength(text, caret);
  let tail = text.slice(end);
  if (tail.startsWith(" ")) tail = tail.slice(1);
  const head = text.slice(0, start);
  const token = `@${alias} `;
  return { text: head + token + tail, caret: head.length + token.length };
}

/** Next free alias of `base` ("image", "image-1", …) not in `used`. */
export function allocateAlias(base: string, used: ReadonlySet<string>): string {
  for (let n = 0; n < 10_000; n++) {
    const candidate = autoAlias(base, n);
    if (!used.has(candidate)) return candidate;
  }
  return `${base}-${Date.now()}`;
}

export type DraftState =
  | { kind: "uploading" }
  | { kind: "uploaded"; assetId: string }
  | { kind: "failed"; error: string };

export interface Draft {
  id: string;
  alias: string;
  previewUrl: string;
  filename: string;
  state: DraftState;
  /** The brand the image was (or is being) uploaded to; the API takes only the chat's brand. */
  brandId?: string | null;
  /** Monotonic upload attempt token so stale A→B→A uploads are ignored. */
  attemptId?: number;
}

export function canSend(text: string, drafts: Draft[]): boolean {
  if (drafts.some((d) => d.state.kind === "uploading")) return false;
  return text.trim().length > 0 || drafts.some((d) => d.state.kind === "uploaded");
}

/**
 * Why the message cannot go as it is (null: it can): an image that failed to upload would be
 * dropped silently — and the text may name it with its @alias.
 */
export function sendProblem(text: string, drafts: Draft[]): string | null {
  const failed = drafts.filter((d) => d.state.kind === "failed");
  if (failed.length === 0) return null;
  const named = failed.filter((d) => new RegExp(`@${d.alias}(?![A-Za-z0-9-])`).test(text));
  const list = (named.length > 0 ? named : failed).map((d) => `@${d.alias}`).join(", ");
  return named.length > 0
    ? `${list} yüklenemedi ama mesajda geçiyor. Görseli kaldırıp yeniden ekle.`
    : `${list} yüklenemedi. Göndermek için görseli kaldır ya da yeniden ekle.`;
}

export function makeMessage(
  text: string,
  drafts: Draft[],
  clientMessageId: string,
): OutgoingMessage {
  return {
    clientMessageId,
    text: text.trim(),
    attachments: drafts.flatMap((d) =>
      d.state.kind === "uploaded" ? [{ assetId: d.state.assetId, alias: d.alias }] : [],
    ),
  };
}

/** What the send button shows: send (accent), stop (a reply runs, nothing typed) or idle. */
export function sendButtonMode(hasContent: boolean, working: boolean): "send" | "stop" | "idle" {
  if (hasContent) return "send";
  return working ? "stop" : "idle";
}

/** A piece of the composer's text: plain, or a known `@name` (drawn as a badge). */
export type TextPiece = { text: string; candidate: MentionCandidate | null };

/** The text cut at every `@name` that names something `@` offers (a file, a product, a post). */
export function mentionPieces(text: string, candidates: readonly MentionCandidate[]): TextPiece[] {
  const known = new Map(candidates.map((c) => [c.alias, c]));
  const pieces: TextPiece[] = [];
  let last = 0;
  for (const m of text.matchAll(/@([\p{L}\p{N}_][\p{L}\p{N}_-]*)/gu)) {
    const at = m.index;
    // An e-mail's "@" is no mention.
    if (at > 0 && /[\p{L}\p{N}_.]/u.test(text[at - 1] as string)) continue;
    // The longest known name the token starts with ("@gorsel-1." keeps its dot outside).
    let name = m[1] as string;
    while (name && !known.has(name)) name = name.replace(/-?[^-]*$/u, "");
    const candidate = name ? known.get(name) : undefined;
    if (!candidate) continue;
    if (at > last) pieces.push({ text: text.slice(last, at), candidate: null });
    pieces.push({ text: `@${name}`, candidate });
    last = at + name.length + 1;
  }
  if (last < text.length) pieces.push({ text: text.slice(last), candidate: null });
  return pieces;
}

/** `@alias ` put in at `caret`, with a space before it when it would touch a word. */
export function insertAlias(
  text: string,
  caret: number,
  alias: string,
): { text: string; caret: number } {
  const at = Math.max(0, Math.min(caret, text.length));
  const head = text.slice(0, at);
  const tail = text.slice(at).replace(/^ /, "");
  const token = `${head && !/\s$/.test(head) ? " " : ""}@${alias} `;
  return { text: head + token + tail, caret: head.length + token.length };
}
