import { describe, expect, it } from "vitest";
import {
  aiCallCostUsd,
  ELEVENLABS_MUSIC_PRICING_CHECKED_AT,
  elevenLabsCostUsd,
  elevenLabsMusicCostUsd,
  JOB_PAYLOAD_SCHEMAS,
  JOB_TYPE_LANES,
  MusicGeneratePayload,
  MusicGenerateRequest,
  parseMoods,
  ReelMusic,
  ReelSpecPatch,
  tempoFromBpm,
} from "../src/index.ts";

describe("music library contract", () => {
  it("classes a BPM as a tempo and reads comma separated moods", () => {
    expect(tempoFromBpm(80)).toBe("slow");
    expect(tempoFromBpm(92)).toBe("medium");
    expect(tempoFromBpm(117.9)).toBe("medium");
    expect(tempoFromBpm(118)).toBe("fast");
    expect(tempoFromBpm(null)).toBeNull();
    expect(tempoFromBpm(0)).toBeNull();
    expect(parseMoods(" Sıcak, akustik;  SICAK\numutlu ,, ")).toEqual([
      "sıcak",
      "akustik",
      "umutlu",
    ]);
    expect(parseMoods(undefined)).toEqual([]);
  });

  it("prices ElevenLabs Music by the minute ($0.15) and keeps voice-overs per character", () => {
    expect(ELEVENLABS_MUSIC_PRICING_CHECKED_AT).toBe("2026-12-04");
    expect(elevenLabsMusicCostUsd("music_v2_5", 60)).toBeCloseTo(0.15, 9);
    expect(elevenLabsMusicCostUsd("music_v2_5", 30)).toBeCloseTo(0.075, 9);
    expect(elevenLabsMusicCostUsd("music_v9", 30)).toBeNull();
    // Usage records of music carry seconds as `inputTokens`.
    expect(
      aiCallCostUsd({ provider: "elevenlabs", model: "music_v2_5", inputTokens: 120 }),
    ).toBeCloseTo(0.3, 9);
    expect(
      aiCallCostUsd({ provider: "elevenlabs", model: "eleven_multilingual_v2", inputTokens: 1000 }),
    ).toBe(elevenLabsCostUsd("eleven_multilingual_v2", 1000));
  });

  it("validates the generation request and job, and the reel's music patch", () => {
    expect(MusicGenerateRequest.parse({ brandId: "b", mood: "sıcak" })).toEqual({
      brandId: "b",
      scope: "brand",
      mood: "sıcak",
      tempo: "medium",
      durationSec: 30,
    });
    expect(
      MusicGenerateRequest.safeParse({ brandId: "b", mood: "x", durationSec: 600 }).success,
    ).toBe(false);
    expect(JOB_PAYLOAD_SCHEMAS["music.generate"]).toBe(MusicGeneratePayload);
    expect(JOB_TYPE_LANES["music.analyze"]).toBe("light");
    expect(ReelSpecPatch.parse({ music: { trackId: null } })).toEqual({ music: { trackId: null } });
    // Older reels (no track id) still parse; new ones keep it.
    expect(ReelMusic.parse({ source: "asset", name: "x" }).trackId).toBeUndefined();
    expect(ReelMusic.parse({ source: "asset", name: "x", trackId: "t1" }).trackId).toBe("t1");
  });
});
