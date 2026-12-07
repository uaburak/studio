// "Çıktı klasörü": where Studio keeps approved content and generated images, by brand and
// product. The main process checks that it can write there and saves `outputFolder`
// (main/output-folder.ts); the guide's required step and Ayarlar → Genel use this hook and
// picker. Studio's own data folder (database, media, logs) is separate and never moves.
import { CircleCheck, Folder, FolderOpen } from "lucide-react";
import { useEffect, useState } from "react";
import { Button, cn, Spinner } from "../../components/ui/controls.tsx";
import { bridge } from "../../lib/bridge.ts";
import { useSettings } from "../../state/studio.tsx";
import { displayPath } from "./model.ts";

export interface OutputFolderControls {
  /** The saved folder ("" = none). */
  path: string;
  /** ~/Documents/Studio as an absolute path (null until the main process answered). */
  suggested: string | null;
  busy: "suggested" | "choose" | "reveal" | null;
  error: string | null;
  /** The Mac app's main process can pick and check folders (not the web app or a browser). */
  available: boolean;
  takeSuggested(): Promise<void>;
  choose(): Promise<void>;
  reveal(): Promise<void>;
}

function message(error: unknown): string {
  return error instanceof Error && error.message
    ? `Klasör kaydedilemedi: ${error.message}`
    : "Klasör kaydedilemedi. Yeniden dene.";
}

export function useOutputFolder(): OutputFolderControls {
  const { settings } = useSettings();
  const group = bridge().outputFolder;
  const [suggested, setSuggested] = useState<string | null>(null);
  const [busy, setBusy] = useState<OutputFolderControls["busy"]>(null);
  const [error, setError] = useState<string | null>(null);
  // The folder just saved, until the settings broadcast brings it (an instant answer on screen).
  const [saved, setSaved] = useState<string | null>(null);
  const stored = settings.outputFolder ?? "";
  useEffect(() => {
    setSaved(null);
  }, [stored]);

  useEffect(() => {
    if (!group) return;
    let alive = true;
    group
      .suggested()
      .then((path) => {
        if (alive) setSuggested(path);
      })
      .catch(() => undefined);
    return () => {
      alive = false;
    };
  }, [group]);

  const run = async (kind: NonNullable<OutputFolderControls["busy"]>, fn: () => Promise<void>) => {
    if (busy) return;
    setBusy(kind);
    setError(null);
    try {
      await fn();
    } catch (e) {
      setError(message(e));
    } finally {
      setBusy(null);
    }
  };

  return {
    path: saved ?? stored,
    suggested,
    busy,
    error,
    available: group !== undefined,
    takeSuggested: () =>
      run("suggested", async () => {
        if (!group) return;
        const result = await group.createSuggested();
        if (result.ok) setSaved(result.path);
        else setError(result.message);
      }),
    choose: () =>
      run("choose", async () => {
        if (!group) return;
        const picked = await bridge().chooseOutputFolder();
        // Cancelled: nothing changes.
        if (!picked) return;
        const result = await group.select(picked);
        if (result.ok) setSaved(result.path);
        else setError(result.message);
      }),
    reveal: () =>
      run("reveal", async () => {
        if (!group) return;
        const result = await group.reveal();
        if (!result.ok) setError(result.message);
      }),
  };
}

/** Marka / Ürün (ya da Genel) / Postlar · Reels · Story · Görseller, as a small folder tree. */
export function OutputFolderTree({ root }: { root: string }) {
  const lines: { depth: number; text: string; note?: string }[] = [
    { depth: 0, text: root },
    { depth: 1, text: "Marka" },
    { depth: 2, text: "Ürün", note: "ya da Genel" },
    { depth: 3, text: "Postlar · Reels · Story · Görseller" },
  ];
  return (
    <figure
      aria-label="Çıktı klasörünün düzeni"
      className="rounded-[12px] border border-hairline bg-surface-1 px-4 py-3"
    >
      <ul className="flex flex-col gap-1.5">
        {lines.map((line) => (
          <li
            key={line.text}
            className="flex items-center gap-2 text-body text-fg"
            style={{ paddingLeft: line.depth * 18 }}
          >
            {line.depth > 0 && (
              <span aria-hidden="true" className="-ml-3 w-2 text-fg-3">
                └
              </span>
            )}
            <Folder size={15} strokeWidth={1.5} className="shrink-0 text-fg-2" aria-hidden="true" />
            <span className={cn(line.depth === 0 && "font-medium")}>{line.text}</span>
            {line.note && <span className="text-footnote text-fg-3">({line.note})</span>}
          </li>
        ))}
      </ul>
    </figure>
  );
}

/**
 * The guide's picker: the chosen folder (or none), "Önerileni kullan" (creates
 * ~/Documents/Studio and selects it in one click) and "Klasör seç…".
 */
export function OutputFolderPicker({ controls }: { controls: OutputFolderControls }) {
  const { path, suggested, busy, error } = controls;
  const chosen = path.trim() !== "";
  const suggestedShown = suggested ? displayPath(suggested) : "~/Documents/Studio";
  return (
    <div className="flex flex-col gap-3">
      <div
        className={cn(
          "flex items-center gap-3 rounded-[12px] border px-4 py-3 transition-colors duration-200",
          chosen ? "border-accent bg-accent-subtle" : "border-border",
        )}
      >
        {chosen ? (
          <CircleCheck
            size={18}
            strokeWidth={1.75}
            className="shrink-0 text-accent-text"
            aria-hidden="true"
          />
        ) : (
          <FolderOpen
            size={18}
            strokeWidth={1.5}
            className="shrink-0 text-fg-3"
            aria-hidden="true"
          />
        )}
        <div className="min-w-0 flex-1" aria-live="polite">
          <div className="text-body-lg text-fg">
            {chosen ? "Seçilen klasör" : "Klasör seçilmedi"}
          </div>
          <div
            className={cn("selectable truncate text-footnote", chosen ? "text-fg" : "text-fg-2")}
            title={chosen ? path : undefined}
          >
            {chosen ? displayPath(path) : `Önerilen: ${suggestedShown}`}
          </div>
        </div>
        {chosen && (
          <Button
            size="sm"
            variant="ghost"
            disabled={busy !== null}
            onClick={() => void controls.reveal()}
          >
            Finder'da göster
          </Button>
        )}
      </div>
      <div className="flex flex-wrap items-center gap-2">
        {(!chosen || path !== suggested) && (
          <Button
            variant={chosen ? "secondary" : "primary"}
            disabled={!controls.available || busy !== null}
            icon={busy === "suggested" ? <Spinner size={12} /> : undefined}
            title={`${suggestedShown} klasörünü oluşturur ve seçer`}
            data-autofocus={chosen ? undefined : ""}
            onClick={() => void controls.takeSuggested()}
          >
            Önerileni kullan
          </Button>
        )}
        <Button
          disabled={!controls.available || busy !== null}
          icon={busy === "choose" ? <Spinner size={12} /> : undefined}
          onClick={() => void controls.choose()}
        >
          {chosen ? "Başka klasör seç…" : "Klasör seç…"}
        </Button>
      </div>
      {error && (
        <p role="alert" className="selectable text-footnote text-danger">
          {error}
        </p>
      )}
    </div>
  );
}
