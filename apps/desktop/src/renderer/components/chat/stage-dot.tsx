// A post stage's colour beside its step (2026-12-10, Burak's Figma "Sohbette üretim akışı"): the
// design purple, the picture orange, the placing and checks teal — the colours the post's frame
// takes at that stage (styles/app.css `--stage-*`).

const STAGE_COLOR: Record<string, string> = {
  design: "var(--stage-design)",
  picture: "var(--stage-picture)",
  place: "var(--stage-checks)",
  checks: "var(--stage-checks)",
};

/** The stage a step's words name ("Tasarım · 2/3", "Kontroller"), for steps that say no key. */
export function stageOfLabel(label: string): string | null {
  const word = label.trim().toLocaleLowerCase("tr");
  if (word.startsWith("tasarım") || word.startsWith("düzeltme")) return "design";
  if (word.startsWith("görsel")) return "picture";
  if (word.startsWith("yerleştirme")) return "place";
  if (word.startsWith("kontrol")) return "checks";
  return null;
}

export function StageDot({ stage }: { stage: string | null }) {
  const color = stage ? STAGE_COLOR[stage] : undefined;
  if (!color) return null;
  return (
    <span
      aria-hidden="true"
      data-stage-dot={stage ?? undefined}
      className="size-[7px] shrink-0 rounded-full"
      style={{ background: color }}
    />
  );
}
