// The music library (Medya → Müzik) as plain values, tested without views: track lines in
// Turkish, the search, audio files named by their extension (the API's allow-list), the
// "Müzik üret" request, and what a reel's music is ("Müzik" in the Reels editor).
import {
  MUSIC_GENERATE_MAX_SEC,
  MUSIC_GENERATE_MIN_SEC,
  MUSIC_TEMPO_LABEL,
  type MusicGenerateRequest,
  type MusicTempo,
  type MusicTrack,
  type MusicTrackUpdate,
  parseMoods,
  type ReelSpec,
} from "@studio/contract";
import { fold, searchTokens } from "./media-model.ts";

/** Files the music upload takes (the API's audio allow-list). */
export const MUSIC_UPLOAD_ACCEPT =
  "audio/mpeg,audio/mp4,audio/x-m4a,audio/aac,audio/wav,.mp3,.m4a,.aac,.wav";

const AUDIO_TYPES: Record<string, string> = {
  ".mp3": "audio/mpeg",
  ".m4a": "audio/mp4",
  ".aac": "audio/aac",
  ".wav": "audio/wav",
};

/**
 * The file with the mime type the API knows (browsers name WAV `audio/x-wav` or `audio/wave`,
 * MP3 sometimes `audio/mp3`), or null when it is not an audio file the library takes.
 */
export function audioUploadFile(file: File): File | null {
  const ext = /\.[a-z0-9]+$/i.exec(file.name)?.[0]?.toLowerCase() ?? "";
  const type = AUDIO_TYPES[ext];
  if (!type) return null;
  return file.type === type ? file : new File([file], file.name, { type });
}

/** "2:05" (a track's length). */
export function trackClock(ms: number | null): string | null {
  if (ms === null || !Number.isFinite(ms) || ms <= 0) return null;
  const total = Math.round(ms / 1000);
  return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, "0")}`;
}

/** "2:05 · 104 BPM · Orta tempo" (what is known so far). */
export function trackMeta(track: MusicTrack): string {
  const parts: string[] = [];
  const clock = trackClock(track.durationMs);
  if (clock) parts.push(clock);
  if (track.bpm) parts.push(`${Math.round(track.bpm)} BPM`);
  if (track.tempo) parts.push(`${MUSIC_TEMPO_LABEL[track.tempo]} tempo`);
  if (track.analysis.status === "pending") parts.push("ölçülüyor…");
  return parts.join(" · ");
}

/** Where the track belongs: "Genel" (every brand) or "Marka". */
export function trackScopeLabel(track: Pick<MusicTrack, "brandId">): string {
  return track.brandId === null ? "Genel" : "Marka";
}

/** Where it came from: "Yüklendi" / "ElevenLabs ile üretildi". */
export function trackOriginLabel(track: Pick<MusicTrack, "origin">): string {
  return track.origin === "generated" ? "ElevenLabs ile üretildi" : "Yüklendi";
}

export function trackSearchText(track: MusicTrack): string {
  return fold(
    [
      track.title,
      track.originalFilename ?? "",
      track.moods.join(" "),
      track.tempo ? MUSIC_TEMPO_LABEL[track.tempo] : "",
      track.license,
      trackScopeLabel(track),
      track.origin === "generated" ? "üretilen elevenlabs" : "",
    ].join(" "),
  );
}

/** Newest first (the server's order), every search word somewhere in the track's text. */
export function filterTracks(tracks: readonly MusicTrack[], query: string): MusicTrack[] {
  const tokens = searchTokens(query);
  if (tokens.length === 0) return [...tracks];
  return tracks.filter((t) => {
    const text = trackSearchText(t);
    return tokens.every((token) => text.includes(token));
  });
}

// --- tags ---------------------------------------------------------------------------------------

export interface TrackTagForm {
  title: string;
  /** Comma separated. */
  moods: string;
  tempo: MusicTempo | "unknown";
  license: string;
}

export function trackTagForm(track: MusicTrack): TrackTagForm {
  return {
    title: track.title,
    moods: track.moods.join(", "),
    tempo: track.tempo ?? "unknown",
    license: track.license,
  };
}

/** Only what changed, or a Turkish reason it cannot be saved; null: nothing changed. */
export function trackTagPatch(
  track: MusicTrack,
  form: TrackTagForm,
): { ok: true; patch: MusicTrackUpdate | null } | { ok: false; reason: string } {
  const title = form.title.trim();
  if (!title) return { ok: false, reason: "Parçanın bir adı olmalı." };
  if (title.length > 120) return { ok: false, reason: "Ad en fazla 120 karakter olabilir." };
  if (form.license.trim().length > 500) {
    return { ok: false, reason: "Lisans notu en fazla 500 karakter olabilir." };
  }
  const patch: MusicTrackUpdate = {};
  if (title !== track.title) patch.title = title;
  const moods = parseMoods(form.moods);
  if (moods.join(",") !== track.moods.join(",")) patch.moods = moods;
  const tempo = form.tempo === "unknown" ? null : form.tempo;
  if (tempo !== track.tempo) patch.tempo = tempo;
  if (form.license.trim() !== track.license) patch.license = form.license.trim();
  return { ok: true, patch: Object.keys(patch).length > 0 ? patch : null };
}

// --- generation ---------------------------------------------------------------------------------

export const GENERATE_LENGTHS = [
  { value: "15", label: "15 sn" },
  { value: "30", label: "30 sn" },
  { value: "60", label: "60 sn" },
] as const;

export interface MusicGenerateForm {
  mood: string;
  tempo: MusicTempo;
  durationSec: number;
  global: boolean;
  title: string;
}

export function musicGenerateRequest(
  brandId: string,
  form: MusicGenerateForm,
): { ok: true; request: MusicGenerateRequest } | { ok: false; reason: string } {
  const mood = form.mood.trim();
  if (!mood) return { ok: false, reason: "Parçanın ruh halini yaz (örn. sıcak, akustik)." };
  if (mood.length > 200) return { ok: false, reason: "Ruh hali en fazla 200 karakter olabilir." };
  const seconds = Math.round(form.durationSec);
  if (seconds < MUSIC_GENERATE_MIN_SEC || seconds > MUSIC_GENERATE_MAX_SEC) {
    return {
      ok: false,
      reason: `Süre ${MUSIC_GENERATE_MIN_SEC}–${MUSIC_GENERATE_MAX_SEC} sn olmalı.`,
    };
  }
  const title = form.title.trim();
  return {
    ok: true,
    request: {
      brandId,
      scope: form.global ? "global" : "brand",
      mood,
      tempo: form.tempo,
      durationSec: seconds,
      ...(title ? { title: title.slice(0, 120) } : {}),
    },
  };
}

/** "≈ 0,08 $" for `seconds` of ElevenLabs Music ($0.15 a minute; rounded up to the cent). */
export function generateCostText(seconds: number): string {
  const cents = Math.ceil(Math.round((Math.max(0, seconds) / 60) * 15 * 1000) / 1000);
  return `≈ ${(cents / 100).toFixed(2).replace(".", ",")} $`;
}

// --- a reel's music ---------------------------------------------------------------------------

/** Recipes whose music the Reels editor changes (footage keeps its own sound). */
export function reelHasMusicControl(spec: Pick<ReelSpec, "recipe">): boolean {
  return spec.recipe === "motion_graphics" || spec.recipe === "narration";
}

/**
 * The reel's music as stored: the AI composition's bed (with its library track), else the
 * owner's audio track; null = none.
 */
export function reelMusicOf(
  spec: Pick<ReelSpec, "composition" | "audioAssetId">,
): { name: string; trackId: string | null; assetId: string | null } | null {
  const music = spec.composition?.music;
  if (music) {
    return { name: music.name, trackId: music.trackId ?? null, assetId: music.assetId ?? null };
  }
  if (spec.audioAssetId) return { name: "Seçilen ses", trackId: null, assetId: spec.audioAssetId };
  return null;
}

/** The track a reel's music is (by library id, else by file), if it is in the list. */
export function currentTrackId(
  spec: Pick<ReelSpec, "composition" | "audioAssetId">,
  tracks: readonly Pick<MusicTrack, "id" | "assetId">[],
): string | null {
  const music = reelMusicOf(spec);
  if (!music) return null;
  if (music.trackId && tracks.some((t) => t.id === music.trackId)) return music.trackId;
  return tracks.find((t) => music.assetId && t.assetId === music.assetId)?.id ?? null;
}
