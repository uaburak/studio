// "Wecra dosyasından aktar" (W3): which frames of a Wecra page are which post of the brand. Pure:
// the brand settings' import card previews it, the canvas runner's `canvas.import` acts on it.
//
// The match is by the leading number of the names: a frame "06 · Özellik · Akora dokun, duy" is
// the post titled "06 · …" (the words after the number may differ). A carousel's extra slides
// are frames named "NN · k/m · …": slide k of post NN (the frame without "k/m" is slide 1).
// Frames whose number has no post (or no number: covers) and posts no frame matches (Reels made in
// Studio, unnumbered posts) are reported, never invented.
import type { ContentStatus, ContentType } from "@studio/contract";
import { SLIDE_LIMITS } from "@studio/contract";

export interface ImportFrame {
  id: string;
  name: string;
  width: number;
  height: number;
  visible?: boolean;
}

export interface ImportPost {
  id: string;
  title: string;
  type: ContentType;
  status: ContentStatus;
}

export interface FrameNumber {
  /** The post number (6 for "06"). */
  number: number;
  /** 1-based slide of the post. */
  slide: number;
  /** "k/m": the slide count the name states (null: not stated). */
  of: number | null;
}

/** A separator after the number: "·", "•", "|", ":", a dash. */
const SEP = "[·•|:\\-–—]";
const FRAME_NAME = new RegExp(
  `^\\s*(\\d{1,3})\\s*${SEP}\\s*(?:(\\d{1,2})\\s*\\/\\s*(\\d{1,2})\\s*(?:${SEP}|$))?`,
);
const POST_TITLE = new RegExp(`^\\s*(\\d{1,3})\\s*${SEP}`);

/** "07 · 2/4 · Kapo tablosu" → post 7, slide 2 of 4; "06 · Özellik · …" → post 6, slide 1. */
export function frameNumber(name: string): FrameNumber | null {
  const m = FRAME_NAME.exec(name);
  if (!m) return null;
  const number = Number(m[1]);
  if (m[2] && m[3]) {
    const slide = Number(m[2]);
    const of = Number(m[3]);
    if (slide >= 1 && of >= 1) return { number, slide, of };
  }
  return { number, slide: 1, of: null };
}

/** "06 · Özellik · Akora dokun, duy" → 6; "R3 · Ton değiştirme" → null. */
export function postNumber(title: string): number | null {
  const m = POST_TITLE.exec(title);
  return m ? Number(m[1]) : null;
}

/** The number as both names write it ("06"). */
export const numberLabel = (n: number) => String(n).padStart(2, "0");

export interface ImportMatch {
  number: string;
  post: ImportPost;
  /** The post's frames in slide order. */
  frames: ImportFrame[];
  /** Why these frames can't become the post's version as they are (null: they can). */
  problem: string | null;
}

export interface ImportPlan {
  matches: ImportMatch[];
  unmatchedFrames: (ImportFrame & { reason: string })[];
  unmatchedPosts: (ImportPost & { reason: string })[];
}

/** What is wrong with a post's frames (null: nothing). */
export function framesProblem(post: ImportPost, slides: { frame: ImportFrame; n: FrameNumber }[]) {
  const frames = slides.map((s) => s.frame);
  if (post.type === "reel") return "Reels Wecra karelerinden aktarılmaz.";
  const seen = new Map<number, ImportFrame>();
  for (const { frame, n } of slides) {
    const other = seen.get(n.slide);
    if (other) return `“${other.name}” ve “${frame.name}” aynı kare (${n.slide}).`;
    seen.set(n.slide, frame);
  }
  const stated = slides.map((s) => s.n.of).find((of) => of !== null) ?? null;
  const count = frames.length;
  for (let k = 1; k <= Math.max(count, stated ?? 0); k++)
    if (!seen.has(k))
      return `${k}. kare yok (${stated ? `${stated} kare yazıyor, ` : ""}${count} kare var).`;
  if (stated !== null && stated !== count) return `Adlar ${stated} kare diyor; ${count} kare var.`;
  const hidden = frames.find((f) => f.visible === false);
  if (hidden) return `“${hidden.name}” Wecra'da gizli.`;
  const first = frames[0];
  const odd = frames.find((f) => f.width !== first?.width || f.height !== first?.height);
  if (first && odd) return `Kareler aynı ölçüde değil (“${odd.name}” ${odd.width}×${odd.height}).`;
  const limits = SLIDE_LIMITS[post.type];
  if (count > limits.max)
    return limits.max === 1
      ? `Bu post tek kare; Wecra'da ${count} kare var.`
      : `En fazla ${limits.max} kare olabilir; ${count} kare var.`;
  if (count < limits.min) return `Carousel en az ${limits.min} kare ister; ${count} kare var.`;
  return null;
}

/** The frames of a page matched to the brand's posts by number (see the top). */
export function planImport(
  frames: readonly ImportFrame[],
  posts: readonly ImportPost[],
): ImportPlan {
  const unmatchedFrames: ImportPlan["unmatchedFrames"] = [];
  const unmatchedPosts: ImportPlan["unmatchedPosts"] = [];
  const byNumber = new Map<number, { frame: ImportFrame; n: FrameNumber }[]>();
  for (const frame of frames) {
    const n = frameNumber(frame.name);
    if (!n) {
      unmatchedFrames.push({ ...frame, reason: "Adında post numarası yok." });
      continue;
    }
    const list = byNumber.get(n.number) ?? [];
    list.push({ frame, n });
    byNumber.set(n.number, list);
  }
  const postsByNumber = new Map<number, ImportPost[]>();
  for (const post of posts) {
    const n = postNumber(post.title);
    if (n === null) {
      unmatchedPosts.push({ ...post, reason: "Başlığında numara yok." });
      continue;
    }
    const list = postsByNumber.get(n) ?? [];
    list.push(post);
    postsByNumber.set(n, list);
  }
  const matches: ImportMatch[] = [];
  for (const [number, list] of postsByNumber) {
    const slides = byNumber.get(number);
    if (!slides) {
      for (const post of list)
        unmatchedPosts.push({ ...post, reason: `Wecra sayfasında ${numberLabel(number)} yok.` });
      continue;
    }
    if (list.length > 1) {
      for (const post of list)
        unmatchedPosts.push({
          ...post,
          reason: `${numberLabel(number)} numaralı ${list.length} post var; hangisi olduğu belli değil.`,
        });
      continue;
    }
    const post = list[0] as ImportPost;
    const ordered = [...slides].sort((a, b) => a.n.slide - b.n.slide);
    matches.push({
      number: numberLabel(number),
      post,
      frames: ordered.map((s) => s.frame),
      problem: framesProblem(post, ordered),
    });
  }
  for (const [number, slides] of byNumber) {
    const owners = postsByNumber.get(number);
    if (owners?.length === 1) continue;
    for (const { frame } of slides)
      unmatchedFrames.push({
        ...frame,
        reason: owners?.length
          ? `${numberLabel(number)} numaralı birden çok post var.`
          : `${numberLabel(number)} numaralı post yok.`,
      });
  }
  matches.sort((a, b) => Number(a.number) - Number(b.number));
  return { matches, unmatchedFrames, unmatchedPosts };
}

/**
 * The page holding the posts: the one named / with this id, else the one whose frames make the
 * most posts' versions as they are (with `posts`; a page of numbered app screens "11 · 00 · …"
 * makes none), then the one with the most numbered frames (the first page when none has any).
 */
export function pickPage<P extends { id: string; name: string; frames: readonly ImportFrame[] }>(
  pages: readonly P[],
  wanted?: string,
  posts?: readonly ImportPost[],
): P | null {
  if (wanted) {
    const w = wanted.trim().toLocaleLowerCase("tr-TR");
    return (
      pages.find((p) => p.id === wanted.trim()) ??
      pages.find((p) => p.name.trim().toLocaleLowerCase("tr-TR") === w) ??
      null
    );
  }
  let best: P | null = null;
  let bestScore = [-1, -1];
  for (const page of pages) {
    const fit = posts ? planImport(page.frames, posts).matches.filter((m) => !m.problem).length : 0;
    const numbered = page.frames.filter((f) => frameNumber(f.name)).length;
    const [a = -1, b = -1] = bestScore;
    if (fit > a || (fit === a && numbered > b)) {
      best = page;
      bestScore = [fit, numbered];
    }
  }
  return best;
}
