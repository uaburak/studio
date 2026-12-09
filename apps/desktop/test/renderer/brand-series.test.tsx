import {
  type ApiClient,
  type BrandSeriesProfile,
  buildSeriesProfile,
  DEFAULT_SERIES_SETTINGS,
  type SeriesPostFeatures,
  seriesCaptionVoice,
  seriesSlot,
} from "@studio/contract";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { DetailSlot } from "../../src/renderer/features/brand/detail-slot.tsx";
import { seriesKeys } from "../../src/renderer/features/brand/series-data.ts";
import {
  addCustomGround,
  profileSummary,
  removeCustomGround,
  setRhythmMode,
  slotSentence,
  toggleFamily,
  voiceView,
} from "../../src/renderer/features/brand/series-model.ts";
import { SeriesTab } from "../../src/renderer/features/brand/series-tab.tsx";
import { ApiContext } from "../../src/renderer/lib/api.ts";

// Marka → Seri (Faz S6): the next post, the rhythm, the families; the owner switches a family off
// or sets the rhythm.

vi.mock("../../src/renderer/state/studio.tsx", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../src/renderer/state/studio.tsx")>();
  return { ...actual, useJobs: () => ({ jobs: [], presence: null, controller: {} }) };
});

function feature(i: number): SeriesPostFeatures {
  const feature = i % 3 === 0;
  return {
    contentId: `c${String(i).padStart(2, "0")}`,
    version: 1,
    title: `${String(i + 3).padStart(2, "0")} · ${feature ? "Özellik" : "İpucu"} · Konu`,
    type: "post",
    status: "scheduled",
    at: new Date(Date.UTC(2026, 11, 1 + i, 17)).toISOString(),
    dated: true,
    source: "canvas",
    ground: i % 2 ? "dark" : "light",
    groundColor: i % 2 ? "#0A0A0A" : "#ECECEE",
    colors: [],
    device: { present: feature, model: feature ? "iPhone" : null },
    photo: false,
    textDensity: "low",
    textChars: 50,
    headline: { form: "stack", place: "top" },
    category: feature ? "Özellik" : "İpucu",
    categorySource: "title",
    archetype: null,
    slides: 1,
    thumbnailAssetId: `t${i}`,
    vision: false,
    family: null,
  };
}

const PROFILE = buildSeriesProfile(
  Array.from({ length: 12 }, (_, i) => feature(i)),
  { now: new Date("2026-11-25T10:00:00Z") },
);

const DATA: BrandSeriesProfile = {
  brandId: "b1",
  profile: PROFILE,
  settings: { ...DEFAULT_SERIES_SETTINGS },
  next: seriesSlot(PROFILE, { type: "post" }),
  updatedAt: "2026-11-25T10:00:00.000Z",
};

describe("series model", () => {
  it("says the next post and the profile in Turkish", () => {
    // Every third post is a feature in a phone: the family rhythm (a 3-cycle) expects one next.
    expect(slotSentence(DATA.next)).toBe(
      "Sıradaki post #13: açık zemin, “Telefon çerçeveli · Özellik” ailesi, telefon çerçeveli.",
    );
    expect(slotSentence(seriesSlot(PROFILE, { type: "post", category: "Özellik" }))).toBe(
      "Sıradaki post #13: açık zemin, “Telefon çerçeveli · Özellik” ailesi, telefon çerçeveli.",
    );
    expect(slotSentence(null)).toContain("serbest");
    expect(profileSummary(PROFILE)).toBe("12 post · 12 tanesi tasarımından ölçüldü");
  });

  it("edits the settings: families, rhythm mode, the owner's loop", () => {
    const s = { ...DEFAULT_SERIES_SETTINGS };
    expect(toggleFamily(toggleFamily(s, "device"), "device").disabledFamilies).toEqual([]);
    expect(toggleFamily(s, "device").disabledFamilies).toEqual(["device"]);
    const custom = setRhythmMode(s, "custom", PROFILE);
    expect(custom).toMatchObject({ rhythm: "custom", customGrounds: ["light", "dark"] });
    expect(addCustomGround(custom, "colour").customGrounds).toEqual(["light", "dark", "colour"]);
    expect(removeCustomGround(custom, 0)).toBe(custom); // at least two stay
    expect(setRhythmMode(custom, "off", PROFILE).rhythm).toBe("off");
  });
});

describe("Seri tab", () => {
  function mount(api: unknown, data: BrandSeriesProfile = DATA) {
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    queryClient.setQueryData(seriesKeys.profile("b1"), data);
    return render(
      <QueryClientProvider client={queryClient}>
        <ApiContext.Provider value={api as ApiClient}>
          <SeriesTab brand={{ id: "b1" }} />
          <DetailSlot />
        </ApiContext.Provider>
      </QueryClientProvider>,
    );
  }

  /** A row opens its part in the right panel. */
  const openRow = (name: string) =>
    userEvent.click(screen.getByRole("button", { name: new RegExp(`^${name}`) }));

  it("shows the next post, the rhythm and the families; a family can be switched off", async () => {
    const putSettings = vi.fn(async (_id: string, settings: unknown) => ({ ...DATA, settings }));
    mount({ brandSeries: { putSettings, refresh: vi.fn(async () => ({})) } });
    await openRow("Sıradaki post");
    expect(screen.getByRole("region", { name: "Sıradaki post" })).toHaveTextContent(
      "Sıradaki post #13: açık zemin, “Telefon çerçeveli · Özellik” ailesi",
    );
    await openRow("Zemin sırası");
    const rhythm = screen.getByRole("region", { name: "Ritim" });
    expect(rhythm).toHaveTextContent("Zemin sırayla değişiyor: açık, koyu");
    expect(rhythm).toHaveTextContent("Tarz 3'lü döngüde");
    await openRow("Telefon çerçeveli · Özellik");
    const card = screen.getByRole("article", { name: "Telefon çerçeveli · Özellik" });
    expect(within(card).getAllByRole("img")).toHaveLength(4);
    // The family's switch is on its row.
    await userEvent.click(
      screen.getByRole("switch", { name: "Telefon çerçeveli · Özellik kullanılsın" }),
    );
    expect(putSettings).toHaveBeenCalledWith(
      "b1",
      expect.objectContaining({ disabledFamilies: ["device"] }),
    );
    expect(await within(card).findByText(/Kapalı: yeni postlar/)).toBeInTheDocument();
  });

  it("sets the rhythm off and asks for a recompute", async () => {
    const putSettings = vi.fn(async (_id: string, settings: unknown) => ({ ...DATA, settings }));
    const refresh = vi.fn(async () => ({}));
    mount({ brandSeries: { putSettings, refresh } });
    await openRow("Zemin sırası");
    await userEvent.click(screen.getByRole("radio", { name: "Kapalı" }));
    expect(putSettings).toHaveBeenCalledWith("b1", expect.objectContaining({ rhythm: "off" }));
    await userEvent.click(screen.getByRole("button", { name: "Yeniden hesapla" }));
    expect(refresh).toHaveBeenCalledWith("b1");
    expect(await screen.findByText("Yeniden hesaplanıyor…")).toBeInTheDocument();
  });

  it("shows the caption voice of the brand and of each family; a turned-off family's captions are no example", async () => {
    const captions = new Map(
      PROFILE.posts.map((p) => [
        p.contentId,
        p.category === "Özellik"
          ? "Akora dokun, sesini duy 🎸\n\nUygulamayı indir.\n\n#gitar #gituar"
          : "Yeni ipucumuzu kaydedin.\n\nDetaylar profilimizde.",
      ]),
    );
    const voice = seriesCaptionVoice(PROFILE, captions);
    if (!voice) throw new Error("no voice");
    const summary = {
      hash: voice.hash,
      overall: "Kısa, samimi yaz.",
      families: [{ key: "device", text: "Özelliği tek cümleyle söyle." }],
      categories: [],
      model: "test",
      at: "2026-11-25T10:00:00.000Z",
    };
    const profile = { ...PROFILE, voice: { ...voice, summary } };
    const brandView = voiceView(profile, { disabledFamilies: ["device"] });
    expect(brandView?.guidance).toBe("Kısa, samimi yaz.");
    expect(brandView?.exemplars.some((e) => e.caption.includes("🎸"))).toBe(false);
    expect(voiceView(profile, DEFAULT_SERIES_SETTINGS, "device")?.lines.join("\n")).toContain(
      "Emoji",
    );
    mount({}, { ...DATA, profile });
    await openRow("Öğrenilen ton");
    const section = screen.getByRole("region", { name: "Açıklama tonu" });
    expect(section).toHaveTextContent("12 açıklamadan öğrenildi");
    expect(section).toHaveTextContent("Kısa, samimi yaz.");
    await openRow("Telefon çerçeveli · Özellik");
    const card = screen.getByRole("article", { name: "Telefon çerçeveli · Özellik" });
    expect(
      within(card).getByLabelText("Telefon çerçeveli · Özellik açıklama tonu"),
    ).toHaveTextContent("Özelliği tek cümleyle söyle.");
    expect(within(card).getByText(/Bu ailenin açıklamaları/)).toBeInTheDocument();
  });

  it("says when the profile was never computed", () => {
    mount({}, { ...DATA, profile: null, next: null });
    expect(screen.getByText("Henüz öğrenilen bir şey yok.")).toBeInTheDocument();
  });
});
