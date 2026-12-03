import { z } from "zod";
import { EntityId, Timestamp } from "./common.ts";

/*
 * MÜZİK KÜTÜPHANESİ (Reels müzik yatağı, 2026-12-04). Parçalar bulutta durur: dosya sıradan bir
 * medya kaydıdır (`assets`, R2 medya kovası; ses türü), `music_tracks` satırı onu kütüphaneye
 * bağlar ve etiketlerini taşır (ruh hali, tempo, BPM, süre, lisans / kaynak notu).
 *
 * - Kapsam: `brandId` null = GENEL kütüphane (tüm markalar seçebilir, yalnızca sahip yönetir);
 *   dolu = o markanın parçası (sahip ve o markanın admini yönetir). Müşteri hiçbirini görmez.
 * - Dosyanın kendisi her zaman bir markanın medyasıdır (`assets.brand_id` zorunlu): genel bir
 *   parça, yüklendiği markanın medyası olarak durur ama o markanın medya listesinde görünmez
 *   (`library=true` müzik parçalarını dışarıda bırakır) ve medya silmesi onu kullanılıyor diye
 *   reddeder (`AssetUsageKind` `music`). Silmek, etiketlemek, dinlemek /api/music/* üzerinden.
 * - BPM ve süre yüklemeden sonra worker'da ölçülür (`music.analyze`: ffmpeg ile çözülen PCM,
 *   worker'ın vuruş kodu `analyzeBeats`); ölçülene kadar `analysis.status` `pending`.
 * - Üretim (isteğe bağlı): ElevenLabs anahtarı tanımlıysa ve sahip Ayarlar → Yapay zekâ'da
 *   "Müzik üretimi"ni açtıysa (`AiPreferences.musicGeneration`, varsayılan kapalı) ruh hali,
 *   tempo ve süreden parça üretilir (`music.generate`), bütçeye ve marka tavanına bağlı.
 */

export const MusicTempo = z.enum(["slow", "medium", "fast"]).meta({ id: "MusicTempo" });
export type MusicTempo = z.infer<typeof MusicTempo>;

/** BPM'den tempo sınıfı (yavaş < 92 ≤ orta < 118 ≤ hızlı). */
export function tempoFromBpm(bpm: number | null | undefined): MusicTempo | null {
  if (typeof bpm !== "number" || !Number.isFinite(bpm) || bpm <= 0) return null;
  if (bpm < 92) return "slow";
  if (bpm < 118) return "medium";
  return "fast";
}

export const MUSIC_TEMPO_LABEL: Record<MusicTempo, string> = {
  slow: "Yavaş",
  medium: "Orta",
  fast: "Hızlı",
};

/** Where a track came from: an upload, or ElevenLabs Music. */
export const MusicTrackOrigin = z.enum(["upload", "generated"]).meta({ id: "MusicTrackOrigin" });
export type MusicTrackOrigin = z.infer<typeof MusicTrackOrigin>;

export const MusicAnalysisStatus = z
  .enum(["pending", "done", "failed"])
  .meta({ id: "MusicAnalysisStatus" });
export type MusicAnalysisStatus = z.infer<typeof MusicAnalysisStatus>;

/** Ruh hali etiketleri: kısa Türkçe sözcükler ("sıcak", "akustik", "enerjik"). */
export const MusicMoods = z.array(z.string().trim().min(1).max(40)).max(12);

export const MusicTrack = z
  .object({
    id: EntityId,
    /** null = genel kütüphane (tüm markalar). */
    brandId: EntityId.nullable(),
    /** The audio file (an asset of `assetBrandId`). */
    assetId: EntityId,
    /** The brand whose media holds the file (for a brand track: `brandId`). */
    assetBrandId: EntityId,
    title: z.string(),
    moods: z.array(z.string()),
    tempo: MusicTempo.nullable(),
    /** Measured (or typed) beats per minute; null until measured or without a steady beat. */
    bpm: z.number().min(30).max(300).nullable(),
    durationMs: z.number().int().positive().nullable(),
    /** Lisans / kaynak notu ("Artlist lisansı, 2026", "ElevenLabs Music ile üretildi"). */
    license: z.string(),
    origin: MusicTrackOrigin,
    analysis: z.object({
      status: MusicAnalysisStatus,
      /** Turkish, when the measurement failed or found no steady beat. */
      note: z.string().nullable(),
      analyzedAt: Timestamp.nullable(),
    }),
    mimeType: z.string(),
    bytes: z.number().int().min(0),
    sha256: z.string(),
    originalFilename: z.string().nullable(),
    /** The caller may change or delete it (owner: every track; admin: its brands' tracks). */
    canManage: z.boolean(),
    createdAt: Timestamp,
    updatedAt: Timestamp,
  })
  .meta({ id: "MusicTrack" });
export type MusicTrack = z.infer<typeof MusicTrack>;

/** `GET /api/music/tracks`: newest first. */
export const MusicTrackList = z
  .object({
    items: z.array(MusicTrack),
    /** Music generation is switched on (Ayarlar → Yapay zekâ; needs an ElevenLabs key too). */
    generationEnabled: z.boolean(),
    /** The caller may add to the general library (the owner). */
    canManageGlobal: z.boolean(),
  })
  .meta({ id: "MusicTrackList" });
export type MusicTrackList = z.infer<typeof MusicTrackList>;

export const MusicTrackListQuery = z.object({
  /** A brand's tracks plus the general ones; absent: every brand the caller may see. */
  brandId: EntityId.optional(),
  /** `global`: the general library only; `brand`: the brand's own only; default both. */
  scope: z.enum(["all", "global", "brand"]).default("all"),
});
export type MusicTrackListQuery = z.input<typeof MusicTrackListQuery>;

/** Comma separated moods of a form field ("sıcak, akustik"). */
export function parseMoods(text: string | null | undefined): string[] {
  if (!text) return [];
  const out: string[] = [];
  for (const piece of text.split(/[,;\n]/)) {
    const m = piece.trim().toLocaleLowerCase("tr").slice(0, 40);
    if (m && !out.includes(m)) out.push(m);
  }
  return out.slice(0, 12);
}

/**
 * Non-file fields of `POST /api/music/tracks` (multipart/form-data; the file in `file`).
 * `brandId`: the brand whose media holds the file — for `scope: "brand"` also the track's brand.
 */
export const MusicTrackUploadFields = z.object({
  brandId: EntityId,
  scope: z.enum(["brand", "global"]).default("brand"),
  title: z.string().trim().max(120).optional(),
  /** Comma separated. */
  moods: z.string().max(600).optional(),
  tempo: MusicTempo.optional(),
  license: z.string().trim().max(500).optional(),
  /** Hint measured by the client (the worker measures again). */
  durationMs: z.coerce.number().int().positive().max(3_600_000).optional(),
});
export type MusicTrackUploadFields = z.input<typeof MusicTrackUploadFields>;

/** `PATCH /api/music/tracks/{id}`: only the fields sent change. */
export const MusicTrackUpdate = z
  .object({
    title: z.string().trim().min(1).max(120).optional(),
    moods: MusicMoods.optional(),
    tempo: MusicTempo.nullable().optional(),
    license: z.string().trim().max(500).optional(),
  })
  .meta({ id: "MusicTrackUpdate" });
export type MusicTrackUpdate = z.input<typeof MusicTrackUpdate>;

/** Shortest and longest generated track (ElevenLabs Music: 3 s – 5 min). */
export const MUSIC_GENERATE_MIN_SEC = 5;
export const MUSIC_GENERATE_MAX_SEC = 180;

/** `POST /api/music/generate`: a track from mood, tempo and length (ElevenLabs Music). */
export const MusicGenerateRequest = z
  .object({
    /** The brand whose media holds the file (and, for `scope: "brand"`, the track's brand). */
    brandId: EntityId,
    scope: z.enum(["brand", "global"]).default("brand"),
    mood: z.string().trim().min(1).max(200),
    tempo: MusicTempo.default("medium"),
    durationSec: z
      .number()
      .int()
      .min(MUSIC_GENERATE_MIN_SEC)
      .max(MUSIC_GENERATE_MAX_SEC)
      .default(30),
    title: z.string().trim().max(120).optional(),
  })
  .meta({ id: "MusicGenerateRequest" });
export type MusicGenerateRequest = z.input<typeof MusicGenerateRequest>;

// --- jobs ------------------------------------------------------------------------------------

/** `music.analyze`: measure a track's length and BPM (the API queues it after an upload). */
export const MusicAnalyzePayload = z
  .object({ trackId: EntityId })
  .meta({ id: "MusicAnalyzePayload" });
export type MusicAnalyzePayload = z.infer<typeof MusicAnalyzePayload>;

/** `music.generate`: make a track with ElevenLabs Music and add it to the library. */
export const MusicGeneratePayload = z
  .object({
    /** null = the general library. */
    trackBrandId: EntityId.nullable(),
    /** The brand whose media holds the file. */
    assetBrandId: EntityId,
    mood: z.string().trim().min(1).max(200),
    tempo: MusicTempo,
    durationSec: z.number().int().min(MUSIC_GENERATE_MIN_SEC).max(MUSIC_GENERATE_MAX_SEC),
    title: z.string().trim().max(120).optional(),
  })
  .meta({ id: "MusicGeneratePayload" });
export type MusicGeneratePayload = z.infer<typeof MusicGeneratePayload>;

// --- worker side -------------------------------------------------------------------------------

/** `GET /api/worker/music/tracks?brandId=`: what a reel of the brand may use. */
export const WorkerMusicLibrary = z
  .object({
    items: z.array(MusicTrack),
    /** The owner switched music generation on. */
    generationEnabled: z.boolean(),
    /** The "müzik kütüphanen boş" note was already shown for this brand. */
    emptyNoticeShown: z.boolean(),
  })
  .meta({ id: "WorkerMusicLibrary" });
export type WorkerMusicLibrary = z.infer<typeof WorkerMusicLibrary>;

export const WorkerMusicLibraryQuery = z.object({ brandId: EntityId.optional() });
export type WorkerMusicLibraryQuery = z.input<typeof WorkerMusicLibraryQuery>;

/** `PUT /api/worker/music/tracks/{id}/analysis`. */
export const WorkerMusicAnalysisPut = z
  .object({
    status: z.enum(["done", "failed"]),
    bpm: z.number().min(30).max(300).nullable(),
    durationMs: z.number().int().positive().max(3_600_000).nullable(),
    note: z.string().max(500).nullable().default(null),
  })
  .meta({ id: "WorkerMusicAnalysisPut" });
export type WorkerMusicAnalysisPut = z.input<typeof WorkerMusicAnalysisPut>;

/** `POST /api/worker/music/tracks`: a generated file (already an asset) joins the library. */
export const WorkerMusicTrackCreate = z
  .object({
    assetId: EntityId,
    brandId: EntityId.nullable(),
    title: z.string().trim().min(1).max(120),
    moods: MusicMoods.default([]),
    tempo: MusicTempo.nullable().default(null),
    bpm: z.number().min(30).max(300).nullable().default(null),
    durationMs: z.number().int().positive().max(3_600_000).nullable().default(null),
    license: z.string().trim().max(500).default(""),
    origin: MusicTrackOrigin.default("generated"),
    /** Measured already (the worker made the file): no `music.analyze` job. */
    analyzed: z.boolean().default(false),
  })
  .meta({ id: "WorkerMusicTrackCreate" });
export type WorkerMusicTrackCreate = z.input<typeof WorkerMusicTrackCreate>;

/** `POST /api/worker/music/empty-notice`: records that the note was shown for the brand. */
export const WorkerMusicEmptyNotice = z
  .object({ brandId: EntityId })
  .meta({ id: "WorkerMusicEmptyNotice" });
export type WorkerMusicEmptyNotice = z.input<typeof WorkerMusicEmptyNotice>;

export const WorkerMusicEmptyNoticeResult = z
  .object({
    /** True only for the first call of the brand: show the note now. */
    first: z.boolean(),
  })
  .meta({ id: "WorkerMusicEmptyNoticeResult" });
export type WorkerMusicEmptyNoticeResult = z.infer<typeof WorkerMusicEmptyNoticeResult>;

/** The reel note shown once per brand when it gets no music (library empty, generation off). */
export const MUSIC_LIBRARY_EMPTY_NOTE =
  "Müzik kütüphanen boş: bu Reels müziksiz üretildi. Medya → Müzik'ten parça yükleyebilir ya da Ayarlar → Yapay zekâ'dan müzik üretimini (ElevenLabs) açabilirsin.";
