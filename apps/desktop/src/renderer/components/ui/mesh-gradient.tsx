// A post being made (2026-12-07, Burak: "üretim animasyonu güzel soft renkli gradient geçiş
// animasyonu olsun, mesh gradient"): soft colour blobs drifting slowly under a blur. `seed` shifts
// the phase so tiles side by side do not move in step. The CSS is in styles/app.css.
import type { CSSProperties } from "react";

export function MeshGradient({ seed = 0, className }: { seed?: number; className?: string }) {
  const style = { "--mesh-delay": `${-((seed * 2.3) % 9)}s` } as CSSProperties;
  return (
    <span aria-hidden="true" className={className ? `mesh-gradient ${className}` : "mesh-gradient"}>
      <span style={style} />
      <span style={style} />
      <span style={style} />
      <span style={style} />
    </span>
  );
}
