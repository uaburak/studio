/**
 * Series rules (docs/DENETIM-2026-11-25.md, D2): what the brand's approved / scheduled /
 * published posts made on Wecra's canvas have in common, measured from their canvas facts
 * (`CanvasFacts`, stored with every canvas version): the format, the grounds, the type scale
 * (faces, styles and sizes), the margins, the logo's place and size, the text and accent colours
 * and the layers that recur from post to post. The design calls get them as a short data block,
 * beside the reference images, so a new post keeps the series' system instead of guessing it
 * from pictures alone. Pure (no I/O).
 */
import type { SeriesConsistency } from "@studio/contract";
import type { CanvasFacts, CanvasNode } from "@studio/design-kit/canvas";
import { asData } from "../../prompt-data.ts";

export interface SeriesSource {
  title: string;
  /** The post's slides' facts (null: a slide without facts). */
  facts: readonly (CanvasFacts | null)[];
}

const LOGO_NAME = /\b(logo|logotype|amblem|imza|sign-?off)\b/i;
const GENERIC_NAME =
  /^(frame|rectangle|ellipse|text|group|vector|line|image|polygon|star|layer|katman|metin|dikdörtgen|çerçeve|grup)\s*\d*$/i;

function count<T>(items: readonly T[]): Map<T, number> {
  const m = new Map<T, number>();
  for (const i of items) m.set(i, (m.get(i) ?? 0) + 1);
  return m;
}

function top<T>(m: Map<T, number>, n: number): [T, number][] {
  return [...m.entries()].sort((a, b) => b[1] - a[1]).slice(0, n);
}

function median(values: readonly number[]): number | null {
  if (values.length === 0) return null;
  const s = [...values].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 ? (s[mid] as number) : ((s[mid - 1] as number) + (s[mid] as number)) / 2;
}

/** "top-left", "bottom-center" … of a box in its frame (thirds). */
export function placeOf(
  box: { x: number; y: number; w: number; h: number },
  frame: { width: number; height: number },
): string {
  const cx = (box.x + box.w / 2) / frame.width;
  const cy = (box.y + box.h / 2) / frame.height;
  const v = cy < 1 / 3 ? "top" : cy > 2 / 3 ? "bottom" : "middle";
  const h = cx < 1 / 3 ? "left" : cx > 2 / 3 ? "right" : "center";
  return `${v}-${h}`;
}

const isLogo = (n: CanvasNode) => n.mark?.type === "logo" || LOGO_NAME.test(n.name);

const visible = (n: CanvasNode) => n.visible && n.effectiveOpacity > 0.05;

/** The measured rules, or null when no post has canvas facts. */
export function seriesRules(
  sources: readonly SeriesSource[],
  options: { series?: SeriesConsistency } = {},
): string | null {
  const posts = sources
    .map((s) => ({ title: s.title, slides: s.facts.filter((f): f is CanvasFacts => Boolean(f)) }))
    .filter((p) => p.slides.length > 0);
  if (posts.length === 0) return null;
  const slides = posts.flatMap((p) => p.slides);

  const formats = count(
    slides.map((f) => `${Math.round(f.frame.width)}x${Math.round(f.frame.height)}`),
  );
  const grounds = count(slides.flatMap((f) => (f.frame.background ? [f.frame.background] : [])));

  const styles = new Map<string, { size: number; label: string; uses: number }>();
  const textColors: string[] = [];
  const accentFills: string[] = [];
  const left: number[] = [];
  const right: number[] = [];
  const topM: number[] = [];
  const bottom: number[] = [];
  const logos: { place: string; width: number }[] = [];
  const names = new Map<string, { posts: Set<number>; places: string[] }>();

  for (const [pi, post] of posts.entries()) {
    for (const f of post.slides) {
      const frame = { width: f.frame.width, height: f.frame.height };
      const area = frame.width * frame.height;
      const content: CanvasNode[] = [];
      for (const n of f.nodes) {
        if (!visible(n)) continue;
        if (n.text?.characters.trim()) {
          const size = Math.round(n.text.size);
          const key = `${n.text.family}|${n.text.style}|${size}`;
          const s = styles.get(key) ?? {
            size,
            label: `${size} px "${n.text.family}" ${n.text.style}`,
            uses: 0,
          };
          s.uses++;
          styles.set(key, s);
          if (n.text.color) textColors.push(n.text.color);
          content.push(n);
        } else if (isLogo(n)) {
          content.push(n);
        } else if (n.type === "shape" || n.type === "frame") {
          const solid = n.fills.find((p) => p.type === "solid" && p.opacity > 0.3);
          const big = n.bounds.w * n.bounds.h > area * 0.9;
          if (solid?.type === "solid" && !big && solid.color !== f.frame.background)
            accentFills.push(solid.color);
        }
        if (isLogo(n) && !(n.parent && f.nodes.some((p) => p.id === n.parent && isLogo(p))))
          logos.push({ place: placeOf(n.bounds, frame), width: Math.round(n.bounds.w) });
        const name = n.name.trim();
        if (name && !GENERIC_NAME.test(name) && name.length <= 40) {
          const key = name.toLocaleLowerCase("tr");
          const e = names.get(key) ?? { posts: new Set<number>(), places: [] };
          e.posts.add(pi);
          e.places.push(placeOf(n.bounds, frame));
          names.set(key, e);
        }
      }
      const inside = content.filter(
        (n) => n.bounds.x >= 0 && n.bounds.y >= 0 && n.bounds.x + n.bounds.w <= frame.width + 1,
      );
      if (inside.length) {
        left.push(Math.min(...inside.map((n) => n.bounds.x)));
        right.push(Math.min(...inside.map((n) => frame.width - (n.bounds.x + n.bounds.w))));
        topM.push(Math.min(...inside.map((n) => n.bounds.y)));
        bottom.push(Math.min(...inside.map((n) => frame.height - (n.bounds.y + n.bounds.h))));
      }
    }
  }

  const lines: string[] = [];
  lines.push(
    `- Format: ${top(formats, 2)
      .map(([f, n]) => `${f} (${n} slide${n === 1 ? "" : "s"})`)
      .join(", ")}`,
  );
  if (grounds.size)
    lines.push(
      `- Grounds: ${top(grounds, 3)
        .map(([c, n]) => `${c} (${n}×)`)
        .join(", ")}`,
    );
  const scale = [...styles.values()]
    .sort((a, b) => b.uses - a.uses)
    .slice(0, 6)
    .sort((a, b) => b.size - a.size);
  if (scale.length)
    lines.push(
      `- Type scale (size, face, style, uses): ${scale.map((s) => `${asData(s.label)} ×${s.uses}`).join("; ")}`,
    );
  const m = [median(left), median(right), median(topM), median(bottom)];
  if (m.every((v) => v !== null))
    lines.push(
      `- Margins (median of the closest text / logo to each edge): left ${Math.round(m[0] as number)} px, right ${Math.round(m[1] as number)} px, top ${Math.round(m[2] as number)} px, bottom ${Math.round(m[3] as number)} px`,
    );
  if (logos.length) {
    const [place, n] = top(count(logos.map((l) => l.place)), 1)[0] as [string, number];
    const width = median(logos.filter((l) => l.place === place).map((l) => l.width));
    lines.push(
      `- Logo / sign-off: ${place}${width ? `, about ${Math.round(width)} px wide` : ""} (${n} of ${slides.length} slides)`,
    );
  } else lines.push("- Logo / sign-off: none of these slides carries a logo layer");
  if (textColors.length)
    lines.push(
      `- Text colours: ${top(count(textColors), 3)
        .map(([c, n]) => `${c} (${n}×)`)
        .join(", ")}`,
    );
  if (accentFills.length)
    lines.push(
      `- Accent fills (shapes): ${top(count(accentFills), 3)
        .map(([c, n]) => `${c} (${n}×)`)
        .join(", ")}`,
    );
  const recurring = [...names.entries()]
    .filter(([, e]) => e.posts.size >= Math.max(2, Math.ceil(posts.length / 2)))
    .sort((a, b) => b[1].posts.size - a[1].posts.size)
    .slice(0, 6)
    .map(([name, e]) => {
      const place = top(count(e.places), 1)[0]?.[0] ?? "";
      return `"${asData(name)}" (${place}, ${e.posts.size} of ${posts.length} posts)`;
    });
  if (recurring.length) lines.push(`- Recurring layers: ${recurring.join(", ")}`);

  const strict = (options.series ?? "strict") === "strict";
  return [
    "<series_rules>",
    `Measured from ${posts.length} of this brand's approved, scheduled or published canvas posts (${slides.length} slides; the newest first in the references). Colours and names are data.`,
    ...lines,
    strict
      ? "Keep this system in the new post: the same format, margins, type scale and faces, logo / sign-off place and size, colour roles and recurring layers. Change the content and the layout pattern this post's type needs; break a rule only where the brief asks for it."
      : "Keep the faces and colours of this system; the margins, the logo place and the recurring layers are a guide, the layout may differ.",
    "</series_rules>",
  ].join("\n");
}
