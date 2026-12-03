// Medya → Müzik: the music library Reels pick their beds from. The brand's own tracks and the
// general ones (every brand), each with play / pause, its moods, tempo, measured BPM and length,
// the licence note; "Etiketle" and "Sil" where the account may (the owner every track, an admin
// its brand's), "Parça yükle" (button or drop audio files on the page) and "Müzik üret"
// (ElevenLabs, only while switched on in Ayarlar → Yapay zekâ).
import { MUSIC_TEMPO_LABEL, type MusicTempo, type MusicTrack } from "@studio/contract";
import { useEffect, useMemo, useRef, useState } from "react";
import {
  Button,
  Checkbox,
  IconButton,
  SearchField,
  SegmentedControl,
  TagPill,
  TextField,
} from "../../components/ui/controls.tsx";
import { ConfirmDialog } from "../../components/ui/dialog.tsx";
import {
  IconAudio,
  IconPencil,
  IconPlay,
  IconSparkles,
  IconSquare,
  IconTrash,
  IconUpload,
} from "../../components/ui/icons.tsx";
import { Sheet } from "../../components/ui/sheet.tsx";
import { describeError } from "../../lib/api.ts";
import { useAppStore } from "../../state/app-store.ts";
import { PaneMessage } from "../pane-ui.tsx";
import {
  musicTrackUrl,
  useDeleteTrack,
  useGenerateMusic,
  useMusicTracks,
  useUpdateTrack,
} from "./music-data.ts";
import {
  filterTracks,
  GENERATE_LENGTHS,
  generateCostText,
  MUSIC_UPLOAD_ACCEPT,
  type MusicGenerateForm,
  type TrackTagForm,
  trackMeta,
  trackOriginLabel,
  trackScopeLabel,
  trackTagForm,
  trackTagPatch,
} from "./music-model.ts";

const FIELD =
  "selectable w-full resize-none rounded-[12px] bg-field px-3 py-2 text-body text-fg outline-none shadow-[inset_0_0_0_1px_var(--border-hairline)] placeholder:text-fg-3";

const TEMPO_OPTIONS: { value: MusicTempo; label: string }[] = (
  ["slow", "medium", "fast"] as const
).map((t) => ({ value: t, label: MUSIC_TEMPO_LABEL[t] }));

export interface MusicUploads {
  upload(files: File[], global?: boolean): Promise<void>;
  uploading: number;
}

export function MusicLibrary({
  brandId,
  uploads,
  global,
  onGlobal,
}: {
  brandId: string;
  uploads: MusicUploads;
  /** Uploads go to the general library (the owner's choice). */
  global: boolean;
  onGlobal(global: boolean): void;
}) {
  const tracks = useMusicTracks(brandId);
  const showToast = useAppStore((s) => s.showToast);
  const removeTrack = useDeleteTrack(brandId);
  const [query, setQuery] = useState("");
  const [playing, setPlaying] = useState<string | null>(null);
  const [editing, setEditing] = useState<MusicTrack | null>(null);
  const [deleting, setDeleting] = useState<MusicTrack | null>(null);
  const [deleteBusy, setDeleteBusy] = useState(false);
  const [generator, setGenerator] = useState(false);
  const audio = useRef<HTMLAudioElement | null>(null);
  const fileInput = useRef<HTMLInputElement | null>(null);
  const data = tracks.data;
  const canGlobal = data?.canManageGlobal ?? false;
  const shown = useMemo(() => filterTracks(data?.items ?? [], query), [data?.items, query]);
  const ownCount = (data?.items ?? []).filter((t) => t.brandId !== null).length;
  const generalCount = (data?.items ?? []).length - ownCount;

  // Stop playing when the page goes away.
  useEffect(() => () => audio.current?.pause(), []);

  const toggle = (track: MusicTrack) => {
    const el = audio.current;
    if (!el) return;
    if (playing === track.id) {
      el.pause();
      setPlaying(null);
      return;
    }
    el.src = musicTrackUrl(track.id);
    setPlaying(track.id);
    el.play().catch((error: unknown) => {
      setPlaying(null);
      showToast({ message: `Çalınamadı: ${describeError(error)}`, tone: "danger" });
    });
  };

  const confirmDelete = async () => {
    if (!deleting) return;
    setDeleteBusy(true);
    try {
      if (playing === deleting.id) {
        audio.current?.pause();
        setPlaying(null);
      }
      await removeTrack(deleting.id);
      showToast({ message: `“${deleting.title}” müzik kütüphanesinden kaldırıldı.` });
      setDeleting(null);
    } catch (error) {
      showToast({ message: describeError(error), tone: "danger" });
    } finally {
      setDeleteBusy(false);
    }
  };

  return (
    <div className="flex flex-col gap-4" data-testid="music-library">
      {/* biome-ignore lint/a11y/useMediaCaption: music beds have no words to caption */}
      <audio ref={audio} preload="none" onEnded={() => setPlaying(null)} />
      <div className="flex flex-wrap items-center gap-3">
        <Button
          icon={<IconUpload size={14} strokeWidth={1.75} />}
          onClick={() => fileInput.current?.click()}
        >
          Parça yükle
        </Button>
        <span
          title={
            data && !data.generationEnabled
              ? "Ayarlar → Yapay zekâ → “Reels için müzik üretimi”ni açınca kullanılabilir."
              : undefined
          }
        >
          <Button
            variant="primary"
            icon={<IconSparkles size={14} strokeWidth={1.75} />}
            disabled={!data?.generationEnabled}
            onClick={() => setGenerator(true)}
          >
            Müzik üret
          </Button>
        </span>
        {canGlobal && (
          <SegmentedControl<"brand" | "global">
            label="Yükleme yeri"
            value={global ? "global" : "brand"}
            onChange={(next) => onGlobal(next === "global")}
            options={[
              { value: "brand", label: "Bu marka" },
              { value: "global", label: "Genel (tüm markalar)" },
            ]}
          />
        )}
        <SearchField
          className="w-[240px]"
          placeholder="Müzikte ara (ad, ruh hali)"
          aria-label="Müzikte ara"
          value={query}
          onChange={(event) => setQuery(event.target.value)}
        />
        <input
          ref={fileInput}
          type="file"
          multiple
          hidden
          accept={MUSIC_UPLOAD_ACCEPT}
          onChange={(event) => {
            void uploads.upload([...(event.target.files ?? [])], global);
            event.target.value = "";
          }}
        />
      </div>
      <p className="text-footnote text-fg-3">
        Reels müziği buradan seçilir: önce markanın parçaları, sonra genel kütüphane. Yalnızca
        kullanım hakkın olan müziği yükle ve kaynağını lisans notuna yaz. Yüklenen parçanın temposu
        (BPM) ve süresi otomatik ölçülür.
        {uploads.uploading > 0 ? ` ${uploads.uploading} parça yükleniyor…` : ""}
      </p>

      {tracks.error ? (
        <p className="text-body text-danger">{describeError(tracks.error)}</p>
      ) : tracks.isLoading ? (
        <p className="text-body text-fg-3">Yükleniyor…</p>
      ) : shown.length === 0 ? (
        query.trim() ? (
          <p className="text-body text-fg-3">“{query.trim()}” ile eşleşen parça yok.</p>
        ) : (
          <PaneMessage
            icon={<IconAudio size={18} />}
            text={
              data?.generationEnabled
                ? "Müzik kütüphanen boş. Parça yükle ya da “Müzik üret” ile bir parça ürettir."
                : "Müzik kütüphanen boş: Reels müziksiz üretilir. Parça yükle ya da dosyaları buraya bırak."
            }
          />
        )
      ) : (
        <>
          <p className="text-footnote text-fg-2">
            {ownCount} marka parçası · {generalCount} genel parça
          </p>
          <ul className="m-0 flex list-none flex-col gap-2 p-0" aria-label="Müzik parçaları">
            {shown.map((track) => (
              <TrackRow
                key={track.id}
                track={track}
                playing={playing === track.id}
                onToggle={() => toggle(track)}
                onEdit={() => setEditing(track)}
                onDelete={() => setDeleting(track)}
              />
            ))}
          </ul>
        </>
      )}

      <TrackTagSheet brandId={brandId} track={editing} onClose={() => setEditing(null)} />
      <MusicGeneratorSheet
        open={generator}
        onClose={() => setGenerator(false)}
        brandId={brandId}
        canGlobal={canGlobal}
      />
      <ConfirmDialog
        open={deleting !== null}
        title="Parça kaldırılsın mı?"
        message={
          deleting
            ? `“${deleting.title}” müzik kütüphanesinden kalkar, dosyası medya çöpüne gider. Bu parçayı kullanan bir Reels yeniden oluşturulursa müziksiz olur.${deleting.brandId === null ? " Genel bir parça: tüm markalardan kalkar." : ""}`
            : ""
        }
        confirmLabel="Kaldır"
        destructive
        busy={deleteBusy}
        onConfirm={() => void confirmDelete()}
        onClose={() => setDeleting(null)}
      />
    </div>
  );
}

function TrackRow({
  track,
  playing,
  onToggle,
  onEdit,
  onDelete,
}: {
  track: MusicTrack;
  playing: boolean;
  onToggle(): void;
  onEdit(): void;
  onDelete(): void;
}) {
  const meta = trackMeta(track);
  return (
    <li className="flex items-center gap-3 rounded-[12px] px-3 py-2.5 shadow-[inset_0_0_0_1px_var(--border-hairline)]">
      <IconButton
        icon={
          playing ? (
            <IconSquare size={13} strokeWidth={1.75} />
          ) : (
            <IconPlay size={14} strokeWidth={1.75} />
          )
        }
        label={playing ? "Durdur" : "Dinle"}
        selected={playing}
        onClick={onToggle}
      />
      <div className="flex min-w-0 flex-1 flex-col gap-1">
        <div className="flex min-w-0 items-center gap-1.5">
          <span className="truncate text-body text-fg" title={track.originalFilename ?? undefined}>
            {track.title}
          </span>
          <TagPill tone={track.brandId === null ? "accent" : "neutral"}>
            {trackScopeLabel(track)}
          </TagPill>
          {track.origin === "generated" && <TagPill>{trackOriginLabel(track)}</TagPill>}
          {track.analysis.status === "failed" && (
            <span title={track.analysis.note ?? undefined}>
              <TagPill tone="warning">Ölçülemedi</TagPill>
            </span>
          )}
        </div>
        <div className="flex min-w-0 flex-wrap items-center gap-1.5 text-footnote text-fg-2">
          {meta && <span>{meta}</span>}
          {track.moods.map((mood) => (
            <TagPill key={mood}>{mood}</TagPill>
          ))}
        </div>
        {(track.license || track.analysis.note) && (
          <span className="truncate text-caption text-fg-3">
            {[track.license, track.analysis.status === "done" ? track.analysis.note : null]
              .filter(Boolean)
              .join(" · ")}
          </span>
        )}
      </div>
      {track.canManage && (
        <div className="flex shrink-0 items-center gap-1">
          <IconButton
            icon={<IconPencil size={14} strokeWidth={1.5} />}
            label="Etiketle"
            onClick={onEdit}
          />
          <IconButton
            icon={<IconTrash size={14} strokeWidth={1.5} />}
            label="Kaldır"
            onClick={onDelete}
          />
        </div>
      )}
    </li>
  );
}

function TrackTagSheet({
  brandId,
  track,
  onClose,
}: {
  brandId: string;
  track: MusicTrack | null;
  onClose(): void;
}) {
  const save = useUpdateTrack(brandId);
  const [form, setForm] = useState<TrackTagForm | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    setForm(track ? trackTagForm(track) : null);
    setError(null);
  }, [track]);
  if (!track || !form) return null;
  const submit = async () => {
    const result = trackTagPatch(track, form);
    if (!result.ok) {
      setError(result.reason);
      return;
    }
    if (!result.patch) {
      onClose();
      return;
    }
    setBusy(true);
    setError(null);
    try {
      await save(track.id, result.patch);
      onClose();
    } catch (e) {
      setError(describeError(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <Sheet
      open
      title="Parçayı etiketle"
      onClose={onClose}
      width={480}
      footer={
        <>
          <Button variant="secondary" onClick={onClose}>
            Vazgeç
          </Button>
          <Button variant="primary" disabled={busy} onClick={() => void submit()}>
            {busy ? "Kaydediliyor…" : "Kaydet"}
          </Button>
        </>
      }
    >
      <div className="flex flex-col gap-4">
        <div className="flex flex-col gap-1.5">
          <span className="text-footnote text-fg-2">Ad</span>
          <TextField
            aria-label="Ad"
            className="w-full"
            value={form.title}
            onChange={(e) => setForm({ ...form, title: e.target.value })}
          />
        </div>
        <div className="flex flex-col gap-1.5">
          <span className="text-footnote text-fg-2">Ruh hali (virgülle)</span>
          <TextField
            aria-label="Ruh hali"
            className="w-full"
            placeholder="Örn. sıcak, akustik, umutlu"
            value={form.moods}
            onChange={(e) => setForm({ ...form, moods: e.target.value })}
          />
        </div>
        <div className="flex flex-col gap-1.5">
          <span className="text-footnote text-fg-2">Tempo</span>
          <SegmentedControl<MusicTempo | "unknown">
            label="Tempo"
            value={form.tempo}
            onChange={(tempo) => setForm({ ...form, tempo })}
            options={[{ value: "unknown", label: "BPM'den" }, ...TEMPO_OPTIONS]}
          />
          {track.bpm && (
            <span className="text-caption text-fg-3">Ölçülen: {Math.round(track.bpm)} BPM</span>
          )}
        </div>
        <label className="flex flex-col gap-1.5">
          <span className="text-footnote text-fg-2">Lisans / kaynak notu</span>
          <textarea
            className={FIELD}
            rows={3}
            placeholder="Örn. Artlist lisansı, 2026 · kendi kaydımız"
            value={form.license}
            onChange={(e) => setForm({ ...form, license: e.target.value })}
          />
        </label>
        {error && (
          <p className="text-footnote text-danger" role="alert">
            {error}
          </p>
        )}
      </div>
    </Sheet>
  );
}

function MusicGeneratorSheet({
  open,
  onClose,
  brandId,
  canGlobal,
}: {
  open: boolean;
  onClose(): void;
  brandId: string;
  canGlobal: boolean;
}) {
  const generate = useGenerateMusic(brandId);
  const showToast = useAppStore((s) => s.showToast);
  const [form, setForm] = useState<MusicGenerateForm>({
    mood: "",
    tempo: "medium",
    durationSec: 30,
    global: false,
    title: "",
  });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // Every submit is a paid job: a second click before the first answered must not start another.
  const inFlight = useRef(false);
  const submit = async () => {
    if (inFlight.current || !form.mood.trim()) return;
    inFlight.current = true;
    setBusy(true);
    setError(null);
    try {
      await generate(form);
      showToast({ message: "Müzik üretiliyor; bitince kütüphanede görünecek." });
      setForm((f) => ({ ...f, mood: "", title: "" }));
      onClose();
    } catch (e) {
      setError(describeError(e));
    } finally {
      inFlight.current = false;
      setBusy(false);
    }
  };
  return (
    <Sheet
      open={open}
      title="Müzik üret"
      onClose={onClose}
      width={480}
      footer={
        <>
          <Button variant="secondary" onClick={onClose}>
            Vazgeç
          </Button>
          <Button
            variant="primary"
            disabled={busy || !form.mood.trim()}
            onClick={() => void submit()}
          >
            {busy ? "Gönderiliyor…" : "Üret"}
          </Button>
        </>
      }
    >
      <div className="flex flex-col gap-4">
        <label className="flex flex-col gap-1.5">
          <span className="text-footnote text-fg-2">Ruh hali</span>
          <textarea
            className={FIELD}
            rows={2}
            placeholder="Örn. sıcak, akustik, umutlu bir sabah"
            value={form.mood}
            onChange={(e) => setForm((f) => ({ ...f, mood: e.target.value }))}
          />
        </label>
        <div className="flex flex-wrap items-center gap-x-6 gap-y-3">
          <div className="flex flex-col gap-1.5">
            <span className="text-footnote text-fg-2">Tempo</span>
            <SegmentedControl<MusicTempo>
              label="Tempo"
              value={form.tempo}
              onChange={(tempo) => setForm((f) => ({ ...f, tempo }))}
              options={TEMPO_OPTIONS}
            />
          </div>
          <div className="flex flex-col gap-1.5">
            <span className="text-footnote text-fg-2">Süre</span>
            <SegmentedControl<string>
              label="Süre"
              value={String(form.durationSec)}
              onChange={(value) => setForm((f) => ({ ...f, durationSec: Number(value) }))}
              options={GENERATE_LENGTHS.map((l) => ({ value: l.value, label: l.label }))}
            />
          </div>
        </div>
        <div className="flex flex-col gap-1.5">
          <span className="text-footnote text-fg-2">Ad (isteğe bağlı)</span>
          <TextField
            aria-label="Parçanın adı"
            className="w-full"
            placeholder="Boş bırakılırsa ruh halinden"
            value={form.title}
            onChange={(e) => setForm((f) => ({ ...f, title: e.target.value }))}
          />
        </div>
        {canGlobal && (
          <Checkbox checked={form.global} onChange={(global) => setForm((f) => ({ ...f, global }))}>
            Genel kütüphaneye ekle (tüm markalar)
          </Checkbox>
        )}
        <p className="text-footnote text-fg-3">
          ElevenLabs Music ile sözsüz bir parça üretilir: ücretli (
          {generateCostText(form.durationSec)}
          ), aylık yapay zekâ bütçesi ve marka tavanı içinde. Temposu ölçülüp kütüphaneye eklenir.
        </p>
        {error && (
          <p className="text-footnote text-danger" role="alert">
            {error}
          </p>
        )}
      </div>
    </Sheet>
  );
}
