import { createHash } from "node:crypto";
import { mkdtempSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  ApiError,
  MUSIC_LIBRARY_EMPTY_NOTE,
  type MusicTrack,
  readReelVersionInfo,
  type WorkerMusicAnalysisPut,
  type WorkerMusicTrackCreate,
} from "@studio/contract";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type AgentDeps, loadAgentSettings } from "../src/agent.ts";
import { AiPolicy, BrandBudgetExceededError } from "../src/ai/policy.ts";
import { AiUsageRecorder } from "../src/ai/usage-recorder.ts";
import type { StudioApi } from "../src/api.ts";
import { silentLogger } from "../src/log.ts";
import type { JobContext } from "../src/registry.ts";
import type { FfmpegRunner } from "../src/video/ffmpeg.ts";
import {
  type MusicTrack as Candidate,
  cachedTrackFile,
  chooseTrack,
  libraryCandidate,
  measureTrack,
  mergeCandidates,
} from "../src/video/music.ts";
import {
  generateElevenLabsMusic,
  MusicGenerationError,
  musicPrompt,
} from "../src/video/music-generate.ts";
import {
  createMusicAnalyzeHandler,
  createMusicGenerateHandler,
  type MusicJobDeps,
  NO_ELEVENLABS_KEY,
} from "../src/video/music-library.ts";
import {
  generateAndRenderReel,
  type ReelEngineTestSeams,
  renderExistingReelVersion,
} from "../src/video/render-reel.ts";
import { createFakeApi, fakeBrand, NOW } from "./fake-api.ts";
import {
  type FakeSessionLog,
  fakeCompositionSessions,
  motionStoryboard,
  reelContent,
  scriptedDeps,
  scriptedModel,
  twoToneJpeg,
} from "./reel-fixtures.ts";

/*
 * The cloud music library on the worker (video/music.ts, music-library.ts, music-generate.ts):
 * choosing among general / brand / Mac-folder / named tracks, the SHA-256 file cache, measuring
 * BPM and length with the reels' beat code, ElevenLabs Music against a local fake server (never
 * the real API), its budget and brand cap, and reels that use, change or switch off a track.
 * No music anywhere: the audio is clicks made here.
 */

const RATE = 22_050;

/** Mono float PCM: a short 2 kHz click every beat (no music). */
function clickPcm(seconds: number, bpm: number): Float32Array {
  const out = new Float32Array(Math.round(seconds * RATE));
  const every = (60 / bpm) * RATE;
  for (let beat = 0; beat * every < out.length; beat++) {
    const start = Math.round(beat * every);
    for (let i = 0; i < 400 && start + i < out.length; i++) {
      out[start + i] = Math.sin((i / RATE) * 2 * Math.PI * 2_000) * Math.exp(-i / 80) * 0.8;
    }
  }
  return out;
}

/**
 * Fake ffmpeg: a probe (`-hide_banner -i file`) answers the length, a decode to `pipe:1`
 * answers the clicks, the reel's encodes write stubs and read their frames.
 */
function musicFfmpeg(calls: string[][], seconds = 12, bpm = 120): FfmpegRunner {
  const pcm = clickPcm(seconds, bpm);
  const bytes = new Uint8Array(pcm.buffer.slice(0));
  return async (args, opts) => {
    calls.push([...args]);
    if (args.includes("pipe:1")) return { stdout: bytes, stderr: "" };
    if (args.length === 3 && args[1] === "-i") {
      return {
        stdout: new Uint8Array(),
        stderr: `Duration: 00:00:${String(seconds).padStart(2, "0")}.00, start: 0\n  Stream #0:0: Audio: mp3, 44100 Hz`,
      };
    }
    const out = args.at(-1) ?? "";
    if (/\.(m4a|wav)$/.test(out) && args.includes("-i")) writeFileSync(out, "AUDIO");
    if (opts?.stdin && typeof opts.stdin === "object" && Symbol.asyncIterator in opts.stdin) {
      for await (const _frame of opts.stdin as AsyncIterable<Uint8Array>) {
        // read like ffmpeg reading the pipe
      }
    }
    return { stdout: new Uint8Array(), stderr: "" };
  };
}

/** An MP3-looking file (ID3 header + bytes); never real music. */
const FAKE_MP3 = new Uint8Array([0x49, 0x44, 0x33, 4, 0, 0, 0, 0, 0, 0, ...new Array(200).fill(7)]);
const sha = (b: Uint8Array) => createHash("sha256").update(b).digest("hex");

function libraryTrack(over: Partial<MusicTrack> = {}): MusicTrack {
  return {
    id: "trk_1",
    brandId: "brand_1",
    assetId: "asset_music_1",
    assetBrandId: "brand_1",
    title: "Sabah",
    moods: ["sıcak", "akustik"],
    tempo: "medium",
    bpm: 104,
    durationMs: 30_000,
    license: "",
    origin: "upload",
    analysis: { status: "done", note: null, analyzedAt: NOW },
    mimeType: "audio/mpeg",
    bytes: FAKE_MP3.byteLength,
    sha256: sha(FAKE_MP3),
    originalFilename: "sabah.mp3",
    canManage: false,
    createdAt: NOW,
    updatedAt: NOW,
    ...over,
  };
}

interface MusicState {
  tracks: MusicTrack[];
  generationEnabled: boolean;
  noticeShown: Set<string>;
  notices: string[];
  creates: WorkerMusicTrackCreate[];
  analyses: { id: string; input: WorkerMusicAnalysisPut }[];
  gets: string[];
}

/** Adds the worker's music routes to a fake API (an in-memory library). */
function withMusic(api: StudioApi, init: Partial<MusicState> = {}): MusicState {
  const state: MusicState = {
    tracks: [],
    generationEnabled: false,
    noticeShown: new Set(),
    notices: [],
    creates: [],
    analyses: [],
    gets: [],
    ...init,
  };
  (api.client as unknown as Record<string, unknown>).workerMusic = {
    library: async (q?: { brandId?: string }) => ({
      items: state.tracks.filter((t) => t.brandId === null || t.brandId === q?.brandId),
      generationEnabled: state.generationEnabled,
      emptyNoticeShown: q?.brandId ? state.noticeShown.has(q.brandId) : false,
    }),
    get: async (id: string) => {
      state.gets.push(id);
      const t = state.tracks.find((x) => x.id === id);
      if (!t) throw new ApiError("Müzik parçası bulunamadı.", 404, "not_found");
      return t;
    },
    create: async (input: WorkerMusicTrackCreate) => {
      state.creates.push(input);
      const t = libraryTrack({
        id: `trk_gen_${state.creates.length}`,
        brandId: input.brandId,
        assetId: input.assetId,
        title: input.title,
        moods: input.moods ?? [],
        tempo: input.tempo ?? null,
        bpm: input.bpm ?? null,
        durationMs: input.durationMs ?? null,
        license: input.license ?? "",
        origin: "generated",
        sha256: "",
      });
      state.tracks.push(t);
      return t;
    },
    putAnalysis: async (id: string, input: WorkerMusicAnalysisPut) => {
      state.analyses.push({ id, input });
      const t = state.tracks.find((x) => x.id === id);
      if (!t) throw new ApiError("yok", 404, "not_found");
      return { ...t, bpm: input.bpm, durationMs: input.durationMs ?? t.durationMs };
    },
    emptyNotice: async (input: { brandId: string }) => {
      state.notices.push(input.brandId);
      const first = !state.noticeShown.has(input.brandId);
      state.noticeShown.add(input.brandId);
      return { first };
    },
  };
  return state;
}

function jobCtx(jobId: string, brandId: string | null, payload: Record<string, unknown>) {
  const progress: string[] = [];
  const ctx: JobContext = {
    jobId,
    job: {
      id: jobId,
      type: "music.generate",
      status: "running",
      payload,
      ...(brandId ? { brandId } : {}),
      createdAt: NOW,
      updatedAt: NOW,
    },
    attempt: 1,
    workerId: "w1",
    signal: new AbortController().signal,
    progress: (_v, m) => progress.push(m ?? ""),
    log: () => {},
  };
  return { ctx, progress };
}

// --- a fake ElevenLabs server (never the real API) ----------------------------------------------

interface FakeEleven {
  server: Server;
  url: string;
  requests: { path: string; key: string | undefined; body: Record<string, unknown> }[];
  reply: { status: number; body: Uint8Array | string };
}

async function startFakeEleven(): Promise<FakeEleven> {
  const fake = { requests: [], reply: { status: 200, body: FAKE_MP3 } } as unknown as FakeEleven;
  const server = createServer((req: IncomingMessage, res) => {
    let raw = "";
    req.on("data", (c) => {
      raw += c;
    });
    req.on("end", () => {
      fake.requests.push({
        path: req.url ?? "",
        key: req.headers["xi-api-key"] as string | undefined,
        body: raw ? (JSON.parse(raw) as Record<string, unknown>) : {},
      });
      const { status, body } = fake.reply;
      res.writeHead(status, {
        "content-type": typeof body === "string" ? "application/json" : "audio/mpeg",
        "song-id": "song_fake_1",
      });
      res.end(typeof body === "string" ? body : Buffer.from(body));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  fake.server = server;
  fake.url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return fake;
}

let eleven: FakeEleven;
beforeAll(async () => {
  eleven = await startFakeEleven();
});
afterAll(() => {
  eleven.server.close();
});

function resetEleven(reply: FakeEleven["reply"] = { status: 200, body: FAKE_MP3 }) {
  eleven.requests.length = 0;
  eleven.reply = reply;
}

// --- choosing ---------------------------------------------------------------------------------

describe("music library: choosing a track", () => {
  const general = libraryCandidate(libraryTrack({ id: "g", brandId: null, assetId: "a_g" }));
  const own = libraryCandidate(libraryTrack({ id: "b", assetId: "a_b" }));
  const folder: Candidate = {
    source: "library",
    name: "sabah.mp3",
    path: "/x/sabah.mp3",
    sha256: null,
    tags: ["sıcak", "akustik", "sabah"],
    tempo: "medium",
    bpm: 104,
    durationMs: null,
  };

  it("prefers the brand's own track, then the general one, then the Mac folder", () => {
    const want = { mood: "sıcak akustik", tempo: "medium" as const, seed: "c1", needSec: 12 };
    expect(chooseTrack([folder, general, own], want)?.trackId).toBe("b");
    expect(chooseTrack([folder, general], want)?.trackId).toBe("g");
    // A better mood match wins over who chose it.
    const rock = libraryCandidate(
      libraryTrack({ id: "r", assetId: "a_r", moods: ["sert", "rock"], tempo: "fast", bpm: 140 }),
    );
    expect(chooseTrack([rock, general], want)?.trackId).toBe("g");
    expect(chooseTrack([], want)).toBeNull();
  });

  it("lists a named upload that is also a library track once", () => {
    const named: Candidate = {
      source: "asset",
      name: "müzik.mp3",
      assetId: "a_b",
      sha256: null,
      tags: [],
      tempo: null,
      bpm: null,
      durationMs: null,
    };
    const merged = mergeCandidates([own], [folder], [named]);
    expect(merged.map((t) => t.trackId ?? t.name)).toEqual(["b", "sabah.mp3"]);
  });
});

describe("music library: the file cache", () => {
  it("downloads a track once and keeps it by SHA-256; a wrong file is refused", async () => {
    const { api, state } = createFakeApi();
    state.assets.set("asset_music_1", { bytes: FAKE_MP3, contentType: "audio/mpeg" });
    let downloads = 0;
    const counting: StudioApi = {
      ...api,
      downloadAsset: async (id, o) => {
        downloads++;
        return api.downloadAsset(id, o);
      },
    };
    const stateDir = mkdtempSync(path.join(tmpdir(), "music-cache-"));
    const track = libraryCandidate(libraryTrack());
    const first = await cachedTrackFile({ api: counting, stateDir, track });
    const second = await cachedTrackFile({ api: counting, stateDir, track });
    expect(first).toMatchObject({ cached: false, sha256: sha(FAKE_MP3) });
    expect(first.path.endsWith(`${sha(FAKE_MP3)}.mp3`)).toBe(true);
    expect(second).toMatchObject({ cached: true, path: first.path });
    expect(downloads).toBe(1);
    await expect(
      cachedTrackFile({
        api: counting,
        stateDir: mkdtempSync(path.join(tmpdir(), "music-cache-")),
        track: { ...track, sha256: "f".repeat(64) },
      }),
    ).rejects.toThrow(/bozuk/);
  });
});

// --- measuring --------------------------------------------------------------------------------

describe("music library: BPM and length", () => {
  it("measures clicks at 120 BPM with the reels' beat code, the length from ffmpeg", async () => {
    const calls: string[][] = [];
    const m = await measureTrack(musicFfmpeg(calls, 12, 120), "/tmp/x.mp3");
    expect(m.durationMs).toBe(12_000);
    expect(m.bpm).not.toBeNull();
    expect(Math.abs((m.bpm ?? 0) - 120)).toBeLessThan(3);
    expect(m.note).toBeNull();
  });

  it("music.analyze stores the measurement; a missing track is not an error", async () => {
    const { api, state: fakeState } = createFakeApi();
    fakeState.assets.set("asset_music_1", { bytes: FAKE_MP3, contentType: "audio/mpeg" });
    const music = withMusic(api, { tracks: [libraryTrack({ bpm: null, durationMs: null })] });
    const deps: MusicJobDeps = {
      ...baseDeps(api),
      reelSeams: { ffmpeg: musicFfmpeg([], 20, 96) },
    };
    const handler = createMusicAnalyzeHandler(deps);
    const out = await handler.run({ trackId: "trk_1" }, jobCtx("j1", "brand_1", {}).ctx);
    expect(out).toMatchObject({ trackId: "trk_1", status: "done" });
    expect(music.analyses[0]?.input).toMatchObject({ status: "done", durationMs: 20_000 });
    expect(Math.abs((music.analyses[0]?.input.bpm ?? 0) - 96)).toBeLessThan(3);
    const gone = await handler.run({ trackId: "nope" }, jobCtx("j2", "brand_1", {}).ctx);
    expect(gone).toEqual({ trackId: "nope", status: "gone" });
  });
});

// --- ElevenLabs Music -----------------------------------------------------------------------------

function baseDeps(api: StudioApi, env: Record<string, string> = {}): AgentDeps {
  const settings = loadAgentSettings(env);
  return {
    api,
    gate: undefined as unknown as AgentDeps["gate"],
    settings,
    logger: silentLogger,
    health: () => ({ state: "ok", message: "ok", checkedAt: NOW }),
    stateDir: mkdtempSync(path.join(tmpdir(), "music-state-")),
  };
}

function budget(opts: { monthlyUsd?: number | null; brandCap?: { brandId: string; usd: number } }) {
  const policy = new AiPolicy();
  policy.apply({
    claudeLimit: "ask",
    limitDecision: null,
    budget: {
      monthlyUsd: opts.monthlyUsd ?? null,
      stopAtBudget: opts.monthlyUsd !== undefined && opts.monthlyUsd !== null,
      spentUsd: 0,
      monthStart: new Date(2026, 11, 1).toISOString(),
    },
    ...(opts.brandCap
      ? {
          brandBudgets: [
            { brandId: opts.brandCap.brandId, monthlyUsd: opts.brandCap.usd, spentUsd: 0 },
          ],
        }
      : {}),
  });
  return policy;
}

describe("ElevenLabs Music (a local fake server)", () => {
  it("sends the documented request and returns the MP3", async () => {
    resetEleven();
    const out = await generateElevenLabsMusic({
      apiKey: "test-key",
      request: { mood: "sıcak, akustik", tempo: "slow", durationSec: 25 },
      baseUrl: eleven.url,
    });
    expect(eleven.requests).toHaveLength(1);
    expect(eleven.requests[0]).toMatchObject({
      path: "/v1/music?output_format=mp3_44100_128",
      key: "test-key",
      body: { model_id: "music_v2_5", music_length_ms: 25_000, force_instrumental: true },
    });
    expect(String(eleven.requests[0]?.body.prompt)).toContain("sıcak, akustik");
    expect(String(eleven.requests[0]?.body.prompt)).toMatch(/no vocals/i);
    expect(out).toMatchObject({
      mimeType: "audio/mpeg",
      durationMs: 25_000,
      songId: "song_fake_1",
    });
    expect(out.bytes).toEqual(FAKE_MP3);
    expect(musicPrompt({ mood: "x", tempo: "fast", durationSec: 10 })).toContain("128 BPM");
  });

  it("turns a refusal into a Turkish error", async () => {
    resetEleven({
      status: 422,
      body: JSON.stringify({ detail: [{ msg: "prompt is too long", loc: ["body"], type: "x" }] }),
    });
    const err = await generateElevenLabsMusic({
      apiKey: "k",
      request: { mood: "x", tempo: "medium", durationSec: 10 },
      baseUrl: eleven.url,
    }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(MusicGenerationError);
    expect((err as Error).message).toContain(
      "ElevenLabs isteği reddetti (422): prompt is too long",
    );
    resetEleven({ status: 401, body: JSON.stringify({ detail: { status: "invalid_api_key" } }) });
    await expect(
      generateElevenLabsMusic({
        apiKey: "k",
        request: { mood: "x", tempo: "medium", durationSec: 10 },
        baseUrl: eleven.url,
      }),
    ).rejects.toThrow("ElevenLabs anahtarı geçersiz");
  });

  it("music.generate: reserves the budget, records the spend, stores and measures the track", async () => {
    resetEleven();
    const { api, state } = createFakeApi({ brands: [fakeBrand()] });
    const music = withMusic(api, { generationEnabled: true });
    const policy = budget({ monthlyUsd: 10 });
    const recorder = new AiUsageRecorder({
      api,
      logger: silentLogger,
      policy,
      flushDelayMs: 60_000,
    });
    const deps: MusicJobDeps = {
      ...baseDeps(api, { ELEVENLABS_API_KEY: "test-key" }),
      aiUsage: recorder,
      aiPolicy: policy,
      reelSeams: { ffmpeg: musicFfmpeg([], 30, 128), elevenLabsBaseUrl: eleven.url },
    };
    policy.trackJob("job_gen", "brand_1");
    const payload = {
      trackBrandId: "brand_1",
      assetBrandId: "brand_1",
      mood: "enerjik, modern",
      tempo: "fast" as const,
      durationSec: 30,
    };
    const out = await createMusicGenerateHandler(deps).run(
      payload,
      jobCtx("job_gen", "brand_1", payload).ctx,
    );
    // $0.15 per minute: 30 s = $0.075, recorded as one ElevenLabs music call.
    expect(recorder.pendingCostUsd()).toBeCloseTo(0.075, 6);
    expect(policy.spentUsd()).toBeCloseTo(0.075, 6);
    expect(state.uploads.at(-1)).toMatchObject({
      brandId: "brand_1",
      kind: "audio",
      source: "generated",
    });
    expect(music.creates[0]).toMatchObject({
      brandId: "brand_1",
      title: "Enerjik, modern (hızlı tempo)",
      moods: ["enerjik", "modern"],
      tempo: "fast",
      durationMs: 30_000,
      origin: "generated",
      analyzed: true,
    });
    expect(Math.abs((music.creates[0]?.bpm ?? 0) - 128)).toBeLessThan(3);
    expect(music.creates[0]?.license).toContain("ElevenLabs Music");
    expect(out).toMatchObject({ trackId: "trk_gen_1", model: "music_v2_5" });
    await recorder.stop();
  });

  it("music.generate: the brand's cap and a missing key stop it before any request", async () => {
    resetEleven();
    const { api } = createFakeApi({ brands: [fakeBrand()] });
    withMusic(api, { generationEnabled: true });
    const policy = budget({ brandCap: { brandId: "brand_1", usd: 0.01 } });
    const recorder = new AiUsageRecorder({
      api,
      logger: silentLogger,
      policy,
      flushDelayMs: 60_000,
    });
    policy.trackJob("job_cap", "brand_1");
    const payload = {
      trackBrandId: "brand_1",
      assetBrandId: "brand_1",
      mood: "sakin",
      tempo: "slow" as const,
      durationSec: 30,
    };
    const capped: MusicJobDeps = {
      ...baseDeps(api, { ELEVENLABS_API_KEY: "test-key" }),
      aiUsage: recorder,
      aiPolicy: policy,
      reelSeams: { elevenLabsBaseUrl: eleven.url },
    };
    await expect(
      createMusicGenerateHandler(capped).run(payload, jobCtx("job_cap", "brand_1", payload).ctx),
    ).rejects.toBeInstanceOf(BrandBudgetExceededError);
    const keyless: MusicJobDeps = {
      ...baseDeps(api),
      reelSeams: { elevenLabsBaseUrl: eleven.url },
    };
    await expect(
      createMusicGenerateHandler(keyless).run(payload, jobCtx("job_k", "brand_1", payload).ctx),
    ).rejects.toThrow(NO_ELEVENLABS_KEY);
    expect(eleven.requests).toHaveLength(0);
    await recorder.stop();
  });
});

// --- reels ------------------------------------------------------------------------------------

function musicStoryboard() {
  return { ...motionStoryboard(), music: { use: true, mood: "sıcak akustik", tempo: "medium" } };
}

async function reel(input: {
  api: StudioApi;
  deps: AgentDeps;
  contentId: string;
  seams: ReelEngineTestSeams;
}) {
  const { api } = input;
  const content = reelContent(input.contentId);
  const model = scriptedModel({
    storyboard: musicStoryboard,
    review: () => ({ notes: [], bannedSeen: [] }),
  });
  const deps = { ...input.deps, gate: scriptedDeps(api, model).gate };
  return {
    content,
    out: await generateAndRenderReel({
      deps,
      seams: input.seams,
      jobId: `job_${input.contentId}`,
      brandId: "brand_1",
      content,
      title: content.title,
      brief: content.brief,
      options: { recipe: "motion_graphics" },
      signal: new AbortController().signal,
      progress: () => {},
    }),
  };
}

describe("reels with the cloud music library", { timeout: 60_000 }, () => {
  it("uses a library track (downloaded once), changes it and switches it off on a re-render", async () => {
    const { api, state } = createFakeApi({ brands: [fakeBrand()] });
    state.assets.set("asset_music_1", { bytes: FAKE_MP3, contentType: "audio/mpeg" });
    const other = libraryTrack({
      id: "trk_general",
      brandId: null,
      assetId: "asset_music_2",
      assetBrandId: "brand_9",
      title: "Genel neşeli",
      moods: ["neşeli"],
      sha256: sha(FAKE_MP3),
    });
    state.assets.set("asset_music_2", { bytes: FAKE_MP3, contentType: "audio/mpeg" });
    const foreign = libraryTrack({ id: "trk_foreign", brandId: "brand_9", assetId: "asset_x" });
    const music = withMusic(api, { tracks: [libraryTrack(), other, foreign] });
    let downloads = 0;
    const counting: StudioApi = {
      ...api,
      downloadAsset: async (id, o) => {
        if (id.startsWith("asset_music")) downloads++;
        return api.downloadAsset(id, o);
      },
    };
    const deps = {
      ...baseDeps(counting),
      stateDir: mkdtempSync(path.join(tmpdir(), "reel-music-")),
    };
    const log: FakeSessionLog = { opened: 0, closed: 0, html: [], framesStreamed: 0 };
    const seams: ReelEngineTestSeams = {
      ffmpeg: musicFfmpeg([], 30, 104),
      compositionSessions: fakeCompositionSessions(log, await twoToneJpeg()),
    };
    const first = await reel({ api: counting, deps, contentId: "cnt_m1", seams });
    const info = readReelVersionInfo(state.versionCreates.at(-1)?.slides[0]?.html ?? "");
    expect(info.spec?.composition?.music).toMatchObject({
      source: "asset",
      name: "Sabah",
      assetId: "asset_music_1",
      trackId: "trk_1",
      sha256: sha(FAKE_MP3),
    });
    expect(first.out.warnings).not.toContain(MUSIC_LIBRARY_EMPTY_NOTE);
    // A second reel finds the file in the cache.
    await reel({ api: counting, deps, contentId: "cnt_m2", seams });
    expect(downloads).toBe(1);
    expect(music.notices).toEqual([]);

    // "Müziği değiştir": the general track; another brand's track is refused.
    state.contents.set(first.content.id, first.content);
    const version = state.versions.find((v) => v.contentId === "cnt_m1");
    if (!version) throw new Error("no version");
    await renderExistingReelVersion({
      deps,
      seams,
      jobId: "job_change",
      brandId: "brand_1",
      content: first.content,
      version,
      patch: { music: { trackId: "trk_general" } },
      signal: new AbortController().signal,
      progress: () => {},
    });
    const changed = readReelVersionInfo(state.versionCreates.at(-1)?.slides[0]?.html ?? "");
    expect(changed.spec?.composition?.music).toMatchObject({
      trackId: "trk_general",
      name: "Genel neşeli",
    });
    expect(changed.spec?.audioAssetId).toBe("asset_music_2");
    expect(state.versionCreates.at(-1)?.note).toContain("müzik değişti");
    await expect(
      renderExistingReelVersion({
        deps,
        seams,
        jobId: "job_foreign",
        brandId: "brand_1",
        content: first.content,
        version,
        patch: { music: { trackId: "trk_foreign" } },
        signal: new AbortController().signal,
        progress: () => {},
      }),
    ).rejects.toThrow("başka bir markanın");

    // "Müziği kapat".
    const latest = state.versions.filter((v) => v.contentId === "cnt_m1").at(-1);
    if (!latest) throw new Error("no version");
    await renderExistingReelVersion({
      deps,
      seams,
      jobId: "job_off",
      brandId: "brand_1",
      content: first.content,
      version: latest,
      patch: { music: { trackId: null } },
      signal: new AbortController().signal,
      progress: () => {},
    });
    const off = readReelVersionInfo(state.versionCreates.at(-1)?.slides[0]?.html ?? "");
    expect(off.spec?.composition?.music ?? null).toBeNull();
    expect(off.spec?.audioAssetId ?? null).toBeNull();
    expect(state.versionCreates.at(-1)?.note).toContain("müzik kapalı");

    // A track removed from the library is gone from a re-render too.
    music.tracks = music.tracks.filter((t) => t.id !== "trk_general");
    const withGeneral = state.versions.filter((v) => v.contentId === "cnt_m1")[1];
    if (!withGeneral) throw new Error("no version");
    const again = await renderExistingReelVersion({
      deps,
      seams,
      jobId: "job_gone",
      brandId: "brand_1",
      content: first.content,
      version: withGeneral,
      signal: new AbortController().signal,
      progress: () => {},
    });
    expect((again.warnings as string[]).join(" ")).toContain("müzik kütüphanesinden kaldırılmış");
  });

  it("an empty library: the reel is silent and the note comes once per brand", async () => {
    const { api } = createFakeApi({ brands: [fakeBrand()] });
    const music = withMusic(api, { generationEnabled: false });
    const deps = baseDeps(api);
    const log: FakeSessionLog = { opened: 0, closed: 0, html: [], framesStreamed: 0 };
    const seams: ReelEngineTestSeams = {
      ffmpeg: musicFfmpeg([]),
      compositionSessions: fakeCompositionSessions(log, await twoToneJpeg()),
    };
    const first = await reel({ api, deps, contentId: "cnt_e1", seams });
    expect(first.out.warnings).toContain(MUSIC_LIBRARY_EMPTY_NOTE);
    const second = await reel({ api, deps, contentId: "cnt_e2", seams });
    expect(second.out.warnings).not.toContain(MUSIC_LIBRARY_EMPTY_NOTE);
    expect(music.notices).toEqual(["brand_1"]);
    expect(eleven.requests).toHaveLength(0);
  });

  it("an empty library with generation on: one track is made for the brand and used", async () => {
    resetEleven();
    const { api, state } = createFakeApi({ brands: [fakeBrand()] });
    const music = withMusic(api, { generationEnabled: true });
    const policy = budget({ monthlyUsd: 5 });
    const recorder = new AiUsageRecorder({
      api,
      logger: silentLogger,
      policy,
      flushDelayMs: 60_000,
    });
    const deps: AgentDeps = {
      ...baseDeps(api, { ELEVENLABS_API_KEY: "test-key" }),
      aiUsage: recorder,
      aiPolicy: policy,
    };
    const log: FakeSessionLog = { opened: 0, closed: 0, html: [], framesStreamed: 0 };
    const seams: ReelEngineTestSeams = {
      ffmpeg: musicFfmpeg([], 18, 104),
      compositionSessions: fakeCompositionSessions(log, await twoToneJpeg()),
      elevenLabsBaseUrl: eleven.url,
    };
    const { out } = await reel({ api, deps, contentId: "cnt_g1", seams });
    expect(eleven.requests).toHaveLength(1);
    expect(eleven.requests[0]?.body).toMatchObject({
      model_id: "music_v2_5",
      force_instrumental: true,
    });
    expect(music.creates[0]).toMatchObject({ brandId: "brand_1", origin: "generated" });
    expect(out.warnings.join(" ")).toContain("ElevenLabs Music ile");
    const info = readReelVersionInfo(state.versionCreates.at(-1)?.slides[0]?.html ?? "");
    expect(info.spec?.composition?.music?.trackId).toBe("trk_gen_1");
    expect(music.notices).toEqual([]);
    expect(recorder.pendingCostUsd()).toBeGreaterThan(0);
    await recorder.stop();
  });
});
