// Medya → Müzik and the Reels editor's "Müzik" (features/media/music-*.ts(x), reel-draft.ts): the
// pure model (lines, search, tags, generation request, a reel's current music), the draft patch
// that changes or switches off the music, and the library page against a fake API (what an admin
// may change, play, delete, the generation switch). No audio is played (jsdom).
import {
  type ApiClient,
  type MusicTrack,
  type MusicTrackList,
  ReelSpec,
  type ReelSpecInput,
  ReelSpecPatch,
} from "@studio/contract";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ReactNode } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { MusicLibrary } from "../../src/renderer/features/media/music-library.tsx";
import {
  audioUploadFile,
  currentTrackId,
  filterTracks,
  generateCostText,
  musicGenerateRequest,
  reelHasMusicControl,
  reelMusicOf,
  trackClock,
  trackMeta,
  trackTagForm,
  trackTagPatch,
} from "../../src/renderer/features/media/music-model.ts";
import {
  clearDraftMusic,
  draftPatch,
  reelDraft,
  setDraftMusic,
} from "../../src/renderer/features/post-detail/reel-draft.ts";
import { ApiContext } from "../../src/renderer/lib/api.ts";
import { useAppStore } from "../../src/renderer/state/app-store.ts";
import type { HostSnapshot } from "../../src/shared/ipc.ts";

const T = "2026-12-04T10:00:00.000Z";

vi.mock("../../src/renderer/state/studio.tsx", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../src/renderer/state/studio.tsx")>();
  return {
    ...actual,
    isHostUp: () => true,
    useHost: () => ({ status: { kind: "running" } }) as unknown as HostSnapshot,
    useJobs: () => ({ jobs: [], presence: null, status: "open" as const }),
  };
});

function track(id: string, over: Partial<MusicTrack> = {}): MusicTrack {
  return {
    id,
    brandId: "b1",
    assetId: `asset-${id}`,
    assetBrandId: "b1",
    title: `Parça ${id}`,
    moods: ["sıcak", "akustik"],
    tempo: "medium",
    bpm: 104.4,
    durationMs: 125_000,
    license: "Kendi kaydımız",
    origin: "upload",
    analysis: { status: "done", note: null, analyzedAt: T },
    mimeType: "audio/mpeg",
    bytes: 1_000,
    sha256: "a".repeat(64),
    originalFilename: `${id}.mp3`,
    canManage: true,
    createdAt: T,
    updatedAt: T,
    ...over,
  };
}

function reelSpec(over: Partial<ReelSpecInput> = {}): ReelSpec {
  return ReelSpec.parse({
    recipe: "motion_graphics",
    hook: "Toprak dinlenmeli",
    scenes: [{ headline: "Hasat bitti", durationMs: 2_500 }],
    durationMs: 4_300,
    ...over,
  });
}

describe("music model", () => {
  it("names audio files the way the API takes them and refuses the rest", () => {
    const wav = audioUploadFile(new File(["x"], "Sabah.WAV", { type: "audio/x-wav" }));
    expect(wav?.type).toBe("audio/wav");
    expect(wav?.name).toBe("Sabah.WAV");
    const mp3 = new File(["x"], "a.mp3", { type: "audio/mpeg" });
    expect(audioUploadFile(mp3)).toBe(mp3);
    expect(audioUploadFile(new File(["x"], "a.m4a", { type: "" }))?.type).toBe("audio/mp4");
    expect(audioUploadFile(new File(["x"], "a.flac", { type: "audio/flac" }))).toBeNull();
    expect(audioUploadFile(new File(["x"], "foto.png", { type: "image/png" }))).toBeNull();
  });

  it("describes a track in Turkish and searches it (Turkish-insensitive)", () => {
    expect(trackClock(125_000)).toBe("2:05");
    expect(trackClock(null)).toBeNull();
    expect(trackMeta(track("1"))).toBe("2:05 · 104 BPM · Orta tempo");
    expect(
      trackMeta(
        track("2", {
          bpm: null,
          durationMs: null,
          tempo: null,
          analysis: { status: "pending", note: null, analyzedAt: null },
        }),
      ),
    ).toBe("ölçülüyor…");
    const list = [
      track("1", { title: "Sabah kahvesi" }),
      track("2", { title: "Gece", moods: ["Enerjik"], brandId: null }),
    ];
    expect(filterTracks(list, "SABAH").map((t) => t.id)).toEqual(["1"]);
    expect(filterTracks(list, "enerjik genel").map((t) => t.id)).toEqual(["2"]);
    expect(filterTracks(list, " ").map((t) => t.id)).toEqual(["1", "2"]);
  });

  it("sends only the tags that changed", () => {
    const t = track("1");
    expect(trackTagPatch(t, trackTagForm(t))).toEqual({ ok: true, patch: null });
    expect(
      trackTagPatch(t, {
        title: " Yeni ad ",
        moods: "Neşeli, neşeli, yaz",
        tempo: "unknown",
        license: "Artlist, 2026",
      }),
    ).toEqual({
      ok: true,
      patch: { title: "Yeni ad", moods: ["neşeli", "yaz"], tempo: null, license: "Artlist, 2026" },
    });
    expect(trackTagPatch(t, { ...trackTagForm(t), title: "  " })).toEqual({
      ok: false,
      reason: "Parçanın bir adı olmalı.",
    });
  });

  it("builds the generation request and its price", () => {
    expect(
      musicGenerateRequest("b1", {
        mood: " sıcak, akustik ",
        tempo: "slow",
        durationSec: 30,
        global: true,
        title: "",
      }),
    ).toEqual({
      ok: true,
      request: {
        brandId: "b1",
        scope: "global",
        mood: "sıcak, akustik",
        tempo: "slow",
        durationSec: 30,
      },
    });
    expect(
      musicGenerateRequest("b1", {
        mood: "",
        tempo: "slow",
        durationSec: 30,
        global: false,
        title: "",
      }),
    ).toMatchObject({ ok: false });
    expect(
      musicGenerateRequest("b1", {
        mood: "x",
        tempo: "slow",
        durationSec: 900,
        global: false,
        title: "",
      }),
    ).toMatchObject({ ok: false, reason: "Süre 5–180 sn olmalı." });
    expect(generateCostText(30)).toBe("≈ 0,08 $");
  });

  it("knows a reel's music and which recipes may change it", () => {
    const music = {
      source: "asset" as const,
      name: "Sabah",
      assetId: "asset-1",
      trackId: "1",
      sha256: null,
      startMs: 0,
      bpm: 104,
    };
    const composed = reelSpec({
      composition: {
        engine: "gsap",
        css: "",
        markup: "",
        timeline: "",
        sceneCount: 1,
        music,
      },
    });
    expect(reelMusicOf(composed)).toEqual({ name: "Sabah", trackId: "1", assetId: "asset-1" });
    expect(currentTrackId(composed, [track("1")])).toBe("1");
    // An older reel (no track id) is matched by its file.
    const older = reelSpec({ audioAssetId: "asset-7" });
    expect(reelMusicOf(older)).toEqual({ name: "Seçilen ses", trackId: null, assetId: "asset-7" });
    expect(currentTrackId(older, [track("7")])).toBe("7");
    expect(reelMusicOf(reelSpec())).toBeNull();
    expect(reelHasMusicControl(reelSpec())).toBe(true);
    expect(reelHasMusicControl({ recipe: "footage_edit" })).toBe(false);
  });
});

describe("reel draft: Müziği değiştir / kapat", () => {
  it("adds the music change to the patch; choosing what is there is no change", () => {
    const base = reelSpec({ audioAssetId: "asset-1" });
    const current = { trackId: "1", hasMusic: true };
    const d = reelDraft(base);
    expect(draftPatch(d)).toBeNull();
    const changed = setDraftMusic(d, "2", current);
    expect(draftPatch(changed)).toEqual({ music: { trackId: "2" } });
    expect(ReelSpecPatch.parse(draftPatch(changed))).toEqual({ music: { trackId: "2" } });
    expect(draftPatch(setDraftMusic(changed, "1", current))).toBeNull();
    expect(draftPatch(setDraftMusic(d, null, current))).toEqual({ music: { trackId: null } });
    expect(draftPatch(clearDraftMusic(setDraftMusic(d, null, current)))).toBeNull();
    // A silent reel: "Müziği kapat" changes nothing.
    expect(
      draftPatch(setDraftMusic(reelDraft(reelSpec()), null, { trackId: null, hasMusic: false })),
    ).toBeNull();
  });
});

// --- the page ---------------------------------------------------------------------------------

function wrap(ui: ReactNode, api: unknown) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={qc}>
      <ApiContext.Provider value={api as ApiClient}>{ui}</ApiContext.Provider>
    </QueryClientProvider>,
  );
}

beforeEach(() => {
  useAppStore.setState({ currentBrandId: "b1", toasts: [] });
});

function libraryApi(list: MusicTrackList) {
  const state = { list };
  const api = {
    music: {
      list: vi.fn(async () => state.list),
      update: vi.fn(async (id: string, patch: Partial<MusicTrack>) => ({
        ...(state.list.items.find((t) => t.id === id) as MusicTrack),
        ...patch,
      })),
      delete: vi.fn(async (id: string) => {
        state.list = { ...state.list, items: state.list.items.filter((t) => t.id !== id) };
      }),
      generate: vi.fn(async () => ({ id: "job-1", type: "music.generate" })),
      upload: vi.fn(),
    },
  };
  return { api, state };
}

describe("Medya → Müzik", () => {
  it("lists brand and general tracks; an admin manages only its brand's", async () => {
    const user = userEvent.setup();
    const { api } = libraryApi({
      items: [
        track("own", { title: "Marka parçası" }),
        track("gen", { title: "Genel parça", brandId: null, canManage: false }),
      ],
      generationEnabled: false,
      canManageGlobal: false,
    });
    wrap(
      <MusicLibrary
        brandId="b1"
        uploads={{ upload: async () => {}, uploading: 0 }}
        global={false}
        onGlobal={() => {}}
      />,
      api,
    );
    const list = await screen.findByRole("list", { name: "Müzik parçaları" });
    const rows = within(list).getAllByRole("listitem");
    expect(rows).toHaveLength(2);
    const own = rows.find((r) => within(r).queryByText("Marka parçası")) as HTMLElement;
    const general = rows.find((r) => within(r).queryByText("Genel parça")) as HTMLElement;
    expect(within(general).getByText("Genel")).toBeInTheDocument();
    expect(within(own).getByRole("button", { name: "Kaldır" })).toBeInTheDocument();
    expect(within(general).queryByRole("button", { name: "Kaldır" })).toBeNull();
    expect(within(general).getByRole("button", { name: "Dinle" })).toBeInTheDocument();
    // Not the owner: no "Genel" upload choice; generation off: the button waits for the switch.
    expect(screen.queryByRole("radio", { name: /Genel \(tüm markalar\)/ })).toBeNull();
    expect(screen.getByRole("button", { name: "Müzik üret" })).toBeDisabled();
    expect(screen.getByText(/1 marka parçası · 1 genel parça/)).toBeInTheDocument();

    // Remove asks first, then calls the API.
    await user.click(within(own).getByRole("button", { name: "Kaldır" }));
    const dialog = await screen.findByRole("dialog", { name: "Parça kaldırılsın mı?" });
    await user.click(within(dialog).getByRole("button", { name: "Kaldır" }));
    await waitFor(() => expect(api.music.delete).toHaveBeenCalledWith("own"));
    await waitFor(() => expect(screen.queryByText("Marka parçası")).toBeNull());
  });

  it("the owner tags a track and asks for a generated one", async () => {
    const user = userEvent.setup();
    const { api } = libraryApi({
      items: [track("1", { title: "Sabah" })],
      generationEnabled: true,
      canManageGlobal: true,
    });
    wrap(
      <MusicLibrary
        brandId="b1"
        uploads={{ upload: async () => {}, uploading: 0 }}
        global={false}
        onGlobal={() => {}}
      />,
      api,
    );
    expect(await screen.findByText("Sabah")).toBeInTheDocument();
    expect(screen.getByRole("radio", { name: "Genel (tüm markalar)" })).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "Etiketle" }));
    const sheet = await screen.findByRole("dialog", { name: "Parçayı etiketle" });
    const moods = within(sheet).getByRole("textbox", { name: "Ruh hali" });
    await user.clear(moods);
    await user.type(moods, "neşeli, yaz");
    await user.click(within(sheet).getByRole("button", { name: "Kaydet" }));
    await waitFor(() =>
      expect(api.music.update).toHaveBeenCalledWith("1", { moods: ["neşeli", "yaz"] }),
    );

    await user.click(screen.getByRole("button", { name: "Müzik üret" }));
    const gen = await screen.findByRole("dialog", { name: "Müzik üret" });
    await user.type(within(gen).getByRole("textbox", { name: "Ruh hali" }), "enerjik, modern");
    await user.click(within(gen).getByRole("radio", { name: "Hızlı" }));
    await user.click(within(gen).getByRole("button", { name: "Üret" }));
    await waitFor(() =>
      expect(api.music.generate).toHaveBeenCalledWith({
        brandId: "b1",
        scope: "brand",
        mood: "enerjik, modern",
        tempo: "fast",
        durationSec: 30,
      }),
    );
  });
});
