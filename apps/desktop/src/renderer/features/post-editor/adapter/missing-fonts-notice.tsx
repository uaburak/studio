// The HTML / SVG canvases' missing-font warning (adapter/missing-fonts.ts): read again a moment
// after each edit and when the Mac's font list changes, shown in the title bar (the warning icon a
// Wecra blocker shows, here without blocking the save) and once over the canvas, like Wecra's
// import report — "Tamam" closes it for these fonts (while the app runs).
import { useEffect, useMemo, useState } from "react";
import { Button } from "../../../components/ui/controls.tsx";
import { IconWarning } from "../../../components/ui/icons.tsx";
import { useInstalledFonts } from "../../../lib/fonts.ts";
import { documentMissingFonts, installedFontNames } from "./missing-fonts.ts";

/** What the hook reads: the slides' markup as it is now, and when it changes. */
export interface MarkupSource {
  subscribe(listener: () => void): () => void;
  slides(): string[];
}

const same = (a: readonly string[], b: readonly string[]) =>
  a.length === b.length && a.every((x, i) => x === b[i]);

/** The families the document's slides name that the renderer does not have. */
export function useDocumentMissingFonts(source: MarkupSource | null, brandCss: string): string[] {
  const installedQuery = useInstalledFonts();
  const installed = useMemo(() => installedFontNames(installedQuery.data), [installedQuery.data]);
  const [families, setFamilies] = useState<string[]>([]);
  useEffect(() => {
    if (!source || !installed) {
      setFamilies((prev) => (prev.length ? [] : prev));
      return;
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    const read = () => {
      timer = undefined;
      let next: string[] = [];
      try {
        next = documentMissingFonts({ slides: source.slides(), brandCss, installed });
      } catch {
        // the document is going
      }
      setFamilies((prev) => (same(prev, next) ? prev : next));
    };
    read();
    const off = source.subscribe(() => {
      if (!timer) timer = setTimeout(read, 300);
    });
    return () => {
      off();
      clearTimeout(timer);
    };
  }, [source, brandCss, installed]);
  return families;
}

/** Warnings closed with "Tamam" (this run of the app). */
const closed = new Set<string>();

/** Over the canvas: "Eksik font: X …" until "Tamam". */
export function MissingFontsNotice({
  message,
  closeKey,
}: {
  message: string | null;
  /** Closing is remembered for this key (the post and the fonts). */
  closeKey: string;
}) {
  const [, setTick] = useState(0);
  if (!message || closed.has(closeKey)) return null;
  return (
    <div
      role="status"
      aria-label="Eksik font"
      data-missing-fonts=""
      className="glass pointer-events-auto absolute top-3 left-3 z-20 flex max-w-[440px] items-center gap-2 rounded-[16px] py-2 pr-2 pl-3 text-body text-fg-2"
    >
      <IconWarning size={14} className="shrink-0 text-warning" />
      <span className="min-w-0 flex-1 [overflow-wrap:anywhere]">{message}</span>
      <Button
        size="sm"
        variant="secondary"
        onClick={() => {
          closed.add(closeKey);
          setTick((t) => t + 1);
        }}
      >
        Tamam
      </Button>
    </div>
  );
}
