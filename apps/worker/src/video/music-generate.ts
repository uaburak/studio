/**
 * Music generation (optional source of the music library): ElevenLabs Music, `POST /v1/music`
 * (checked 2026-12-04 at https://elevenlabs.io/docs/api-reference/music/compose):
 *
 *   POST https://api.elevenlabs.io/v1/music?output_format=mp3_44100_128
 *   xi-api-key: <key>
 *   { "prompt": "…", "music_length_ms": 3000…600000, "model_id": "music_v2_5",
 *     "force_instrumental": true }
 *   → 200 the audio file (MP3); 422 { detail: [{ msg, … }] } on a validation error.
 *
 * `music_v1` is deprecated (removed 2027-01-31); `music_v2_5` is the current model. The Music API
 * needs a paid ElevenLabs plan. Price: $0.15 per minute (contract ai-pricing.ts
 * `ELEVENLABS_MUSIC_PRICES`). Only ever called when the owner switched music generation on and a
 * key is set; the cost is reserved against the budget and the brand's cap first and recorded
 * after (`AiUsageRecorder.elevenLabsMusic`). Tests point `baseUrl` at a local fake server.
 */
import type { MusicTempo } from "@studio/contract";

export const ELEVENLABS_API_BASE = "https://api.elevenlabs.io";
export const ELEVENLABS_MUSIC_MODEL = "music_v2_5";
export const ELEVENLABS_MUSIC_FORMAT = "mp3_44100_128";

const TEMPO_TEXT: Record<MusicTempo, string> = {
  slow: "slow tempo, around 80 BPM",
  medium: "medium tempo, around 105 BPM",
  fast: "upbeat, fast tempo, around 128 BPM",
};

export interface MusicGenerationRequest {
  /** Turkish or English mood words ("sıcak, akustik"). */
  mood: string;
  tempo: MusicTempo;
  durationSec: number;
}

/** The prompt sent to ElevenLabs: an instrumental bed for a vertical social video. */
export function musicPrompt(input: MusicGenerationRequest): string {
  const mood = input.mood.replace(/\s+/g, " ").trim().slice(0, 200);
  return [
    "Instrumental background music for a short vertical social media video (Instagram Reels).",
    `Mood (the brand's words, may be Turkish): ${mood}.`,
    `${TEMPO_TEXT[input.tempo]}, a steady beat with clear four-beat bars.`,
    "No vocals, no lyrics, no spoken words. Modern, clean mix that sits under a voice-over;",
    "a strong first bar and an ending that can loop.",
  ].join(" ");
}

export interface GeneratedMusic {
  bytes: Uint8Array;
  mimeType: "audio/mpeg";
  model: string;
  /** What was asked for (the billed length). */
  durationMs: number;
  prompt: string;
  /** ElevenLabs' id of the song, when the response names it. */
  songId: string | null;
}

/** A failed ElevenLabs Music call, with a Turkish message. */
export class MusicGenerationError extends Error {
  override name = "MusicGenerationError";
  constructor(
    message: string,
    readonly status: number | null,
    /** Worth trying again later (rate limit, 5xx, network). */
    readonly transient: boolean,
  ) {
    super(message);
  }
}

function detailOf(body: unknown): string {
  if (!body || typeof body !== "object") return "";
  const detail = (body as { detail?: unknown }).detail;
  if (typeof detail === "string") return detail;
  if (Array.isArray(detail)) {
    return detail
      .map((d) => (d && typeof d === "object" ? String((d as { msg?: unknown }).msg ?? "") : ""))
      .filter(Boolean)
      .join("; ");
  }
  if (detail && typeof detail === "object") {
    const d = detail as { message?: unknown; status?: unknown };
    return String(d.message ?? d.status ?? "");
  }
  return "";
}

function looksLikeMp3(bytes: Uint8Array): boolean {
  if (bytes.length < 4) return false;
  // ID3 tag, or an MPEG audio frame sync.
  if (bytes[0] === 0x49 && bytes[1] === 0x44 && bytes[2] === 0x33) return true;
  return bytes[0] === 0xff && ((bytes[1] ?? 0) & 0xe0) === 0xe0;
}

/** One ElevenLabs Music call (paid: the caller reserved the budget). */
export async function generateElevenLabsMusic(input: {
  apiKey: string;
  request: MusicGenerationRequest;
  fetch?: typeof globalThis.fetch;
  baseUrl?: string;
  model?: string;
  signal?: AbortSignal;
}): Promise<GeneratedMusic> {
  const doFetch = input.fetch ?? globalThis.fetch.bind(globalThis);
  const base = (input.baseUrl ?? ELEVENLABS_API_BASE).replace(/\/$/, "");
  const model = input.model ?? ELEVENLABS_MUSIC_MODEL;
  const durationMs = Math.round(Math.min(600, Math.max(3, input.request.durationSec)) * 1000);
  const prompt = musicPrompt(input.request);
  let res: Response;
  try {
    res = await doFetch(`${base}/v1/music?output_format=${ELEVENLABS_MUSIC_FORMAT}`, {
      method: "POST",
      headers: {
        "xi-api-key": input.apiKey,
        "content-type": "application/json",
        accept: "audio/mpeg",
      },
      body: JSON.stringify({
        prompt,
        music_length_ms: durationMs,
        model_id: model,
        force_instrumental: true,
      }),
      ...(input.signal ? { signal: input.signal } : {}),
    });
  } catch (error) {
    input.signal?.throwIfAborted();
    throw new MusicGenerationError(
      `ElevenLabs Music'e ulaşılamadı (${(error as Error).message.slice(0, 160)}).`,
      null,
      true,
    );
  }
  if (!res.ok) {
    const body = await res
      .clone()
      .json()
      .catch(async () => ({ detail: (await res.text().catch(() => "")).slice(0, 300) }));
    const detail = detailOf(body).slice(0, 300);
    const status = res.status;
    const message =
      status === 401
        ? "ElevenLabs anahtarı geçersiz (401); müzik üretilmedi."
        : status === 402 || status === 403
          ? `ElevenLabs müzik üretimine izin vermedi (${status}): Music API ücretli planlarda açık ya da kredi bitti.${detail ? ` ${detail}` : ""}`
          : status === 422 || status === 400
            ? `ElevenLabs isteği reddetti (${status})${detail ? `: ${detail}` : ""}.`
            : status === 429
              ? "ElevenLabs hız sınırına takıldı (429); biraz sonra yeniden deneyin."
              : `ElevenLabs Music hata verdi (HTTP ${status})${detail ? `: ${detail}` : ""}.`;
    throw new MusicGenerationError(message, status, status === 429 || status >= 500);
  }
  const bytes = new Uint8Array(await res.arrayBuffer());
  if (bytes.byteLength === 0 || !looksLikeMp3(bytes)) {
    throw new MusicGenerationError(
      "ElevenLabs Music boş ya da MP3 olmayan bir yanıt döndürdü.",
      res.status,
      true,
    );
  }
  return {
    bytes,
    mimeType: "audio/mpeg",
    model,
    durationMs,
    prompt,
    songId: res.headers.get("song-id") ?? res.headers.get("x-song-id"),
  };
}
