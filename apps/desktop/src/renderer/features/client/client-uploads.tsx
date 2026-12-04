// The customer's Malzeme gönder in the web app (the iPhone's Client/ClientUploadsViewController
// .swift): photos, videos and files the customer sends the agency for the brand, with a note
// (`POST /api/client/uploads`), and what the brand's customers sent so far (`GET`).
import { CLIENT_UPLOAD_NOTE_MAX, type ClientUpload } from "@studio/contract";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useRef, useState } from "react";
import { Button, Spinner } from "../../components/ui/controls.tsx";
import { IconDocument, IconUpload, IconVideo } from "../../components/ui/icons.tsx";
import { describeError } from "../../lib/api.ts";
import { thumbUrl } from "../../lib/thumbnail.ts";
import { useAppStore } from "../../state/app-store.ts";
import { clientTime } from "./adapter.ts";
import { clientKeys, useClient } from "./client-context.ts";

/** "2,4 MB" style size. */
export function fileSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  const units = ["KB", "MB", "GB"];
  let value = bytes / 1024;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  return `${value.toFixed(value < 10 ? 1 : 0).replace(".", ",")} ${units[unit]}`;
}

function UploadRow({ upload }: { upload: ClientUpload }) {
  return (
    <li className="flex items-center gap-3 border-b border-hairline py-2.5 last:border-b-0">
      {upload.kind === "image" ? (
        <img
          src={thumbUrl(upload.id, 48)}
          alt=""
          className="size-12 shrink-0 rounded-[8px] bg-field object-cover"
        />
      ) : (
        <span className="flex size-12 shrink-0 items-center justify-center rounded-[8px] bg-field text-icon">
          {upload.kind === "video" ? <IconVideo size={18} /> : <IconDocument size={18} />}
        </span>
      )}
      <span className="flex min-w-0 flex-1 flex-col">
        <span className="truncate text-body text-fg">{upload.originalFilename ?? "Dosya"}</span>
        <span className="truncate text-footnote text-fg-3">
          {`${fileSize(upload.bytes)} · ${clientTime(upload.createdAt)}${upload.mine ? "" : " · başka bir hesap"}`}
        </span>
        {upload.note && <span className="truncate text-footnote text-fg-2">{upload.note}</span>}
      </span>
    </li>
  );
}

export function ClientUploads() {
  const { api, brandId, brands } = useClient();
  const queryClient = useQueryClient();
  const showToast = useAppStore((s) => s.showToast);
  const input = useRef<HTMLInputElement | null>(null);
  const [files, setFiles] = useState<File[]>([]);
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const list = useQuery({
    queryKey: clientKeys.uploads(brandId),
    queryFn: async () => (await api.uploads({ ...(brandId ? { brandId } : {}), limit: 50 })).items,
    enabled: brandId !== null,
    staleTime: 30_000,
  });
  const brand = brands.find((b) => b.id === brandId)?.name ?? "Marka";

  const send = async () => {
    if (!brandId || files.length === 0) return;
    setError(null);
    try {
      for (const [i, file] of files.entries()) {
        setBusy(`${i + 1} / ${files.length} gönderiliyor…`);
        await api.upload({ brandId, note: note.trim(), file, filename: file.name });
      }
      setFiles([]);
      setNote("");
      if (input.current) input.current.value = "";
      showToast({ message: "Gönderildi; ajansın haberi oldu." });
      await queryClient.invalidateQueries({ queryKey: clientKeys.uploads(brandId) });
    } catch (e) {
      setError(describeError(e));
    } finally {
      setBusy(null);
    }
  };

  return (
    <div className="scroll-area min-h-0 flex-1" data-page="uploads">
      <div className="mx-auto flex w-full max-w-[640px] flex-col gap-5 px-5 pt-6 pb-12">
        <header>
          <h1 className="text-title font-semibold text-fg">Malzeme gönder</h1>
          <p className="text-body text-fg-2">
            Fotoğraf, video ya da dosyalarını ajansına gönder; istersen bir not ekle.
          </p>
        </header>
        <section className="flex flex-col gap-2.5 rounded-[14px] bg-surface-1 p-4">
          <input
            ref={input}
            type="file"
            multiple
            aria-label="Dosya seç"
            className="sr-only"
            onChange={(e) => setFiles([...(e.target.files ?? [])])}
          />
          <Button
            icon={<IconUpload size={15} />}
            className="h-11 self-start"
            onClick={() => input.current?.click()}
            disabled={busy !== null}
          >
            {files.length > 0 ? `${files.length} dosya seçildi` : "Dosya seç"}
          </Button>
          {files.length > 0 && (
            <ul className="flex flex-col text-footnote text-fg-2">
              {files.map((f) => (
                <li key={`${f.name}-${f.size}`} className="truncate">
                  {`${f.name} · ${fileSize(f.size)}`}
                </li>
              ))}
            </ul>
          )}
          <textarea
            aria-label="Not"
            placeholder="Not (isteğe bağlı)"
            rows={2}
            maxLength={CLIENT_UPLOAD_NOTE_MAX}
            value={note}
            onChange={(e) => setNote(e.target.value)}
            className="selectable w-full resize-none rounded-[10px] bg-field px-3 py-2 text-body text-fg shadow-[inset_0_0_0_1px_var(--border-hairline)] outline-none placeholder:text-fg-3"
          />
          <div className="flex items-center gap-3">
            <Button
              variant="primary"
              className="h-11"
              disabled={files.length === 0 || busy !== null || !brandId}
              onClick={() => void send()}
            >
              Gönder
            </Button>
            {busy && (
              <span className="flex items-center gap-2 text-footnote text-fg-2">
                <Spinner /> {busy}
              </span>
            )}
          </div>
          {error && (
            <p role="alert" className="text-footnote text-danger">
              {error}
            </p>
          )}
        </section>
        <section aria-label="Gönderilenler" className="flex flex-col">
          <h2 className="pb-1 text-footnote font-semibold text-fg-2">{`${brand} için gönderilenler`}</h2>
          {list.isLoading ? (
            <p className="flex items-center gap-2 text-body text-fg-2">
              <Spinner /> Yükleniyor…
            </p>
          ) : list.isError ? (
            <p role="alert" className="text-body text-danger">
              {describeError(list.error)}
            </p>
          ) : (list.data ?? []).length === 0 ? (
            <p className="text-body text-fg-2">Henüz bir şey gönderilmedi.</p>
          ) : (
            <ul className="flex flex-col">
              {(list.data ?? []).map((u) => (
                <UploadRow key={u.id} upload={u} />
              ))}
            </ul>
          )}
        </section>
      </div>
    </div>
  );
}
