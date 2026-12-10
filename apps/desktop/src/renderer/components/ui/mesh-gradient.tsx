// A post being made (2026-12-07, Burak: "üretim animasyonu güzel soft renkli gradient geçiş
// animasyonu olsun, mesh gradient"): soft colour blobs drifting slowly under a blur. `seed` shifts
// the phase so tiles side by side do not move in step. The CSS is in styles/app.css.
import type { CSSProperties } from "react";

/**
 * making: the theme's colours (a picture being made: orange); design: purple (a post's design
 * being made); waiting: grey (a post in line); stuck: red (it failed).
 */
export type MeshTone = "making" | "design" | "waiting" | "stuck";

export function MeshGradient({
  seed = 0,
  tone = "making",
  className,
}: {
  seed?: number;
  tone?: MeshTone;
  className?: string;
}) {
  const style = { "--mesh-delay": `${-((seed * 2.3) % 9)}s` } as CSSProperties;
  return (
    <span
      aria-hidden="true"
      data-mesh-tone={tone === "making" ? undefined : tone}
      className={className ? `mesh-gradient ${className}` : "mesh-gradient"}
    >
      <span style={style} />
      <span style={style} />
      <span style={style} />
      <span style={style} />
    </span>
  );
}
