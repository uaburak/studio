import { describe, expect, it } from "vitest";
import {
  assignSeriesFamily,
  BrandSeriesProfile,
  buildSeriesProfile,
  detectCycle,
  guessSeriesCategory,
  JOB_TYPE_LANES,
  jobLane,
  type SeriesPostFeatures,
  SeriesProfileData,
  seriesSlot,
  seriesSlotBreaks,
} from "../src/index.ts";

let n = 0;
function post(over: Partial<SeriesPostFeatures> & { day: number }): SeriesPostFeatures {
  const { day, ...rest } = over;
  n++;
  return {
    contentId: `c-${String(day).padStart(3, "0")}-${n}`,
    version: 1,
    title: `Post ${day}`,
    type: "post",
    status: "scheduled",
    at: new Date(Date.UTC(2026, 10, 1 + day, 17)).toISOString(),
    dated: true,
    source: "canvas",
    ground: "dark",
    groundColor: "#0A0A0A",
    colors: [],
    device: { present: false, model: null },
    photo: false,
    textDensity: "medium",
    textChars: 120,
    headline: { form: "stack", place: "top" },
    category: null,
    categorySource: null,
    archetype: null,
    slides: 1,
    thumbnailAssetId: null,
    vision: false,
    family: null,
    ...rest,
  };
}

/** A Gituar-like feed: dark / light alternating, feature posts in a phone, song cards. */
function gituarLike(): SeriesPostFeatures[] {
  const cats = ["Topluluk", "İlham", "Özellik", "İpucu", "Bu haftanın şarkısı", "Pro"];
  return Array.from({ length: 24 }, (_, i) => {
    const category = cats[i % cats.length] as string;
    const feature = category === "Özellik";
    const song = category === "Bu haftanın şarkısı";
    return post({
      day: i,
      title: `${String(i + 3).padStart(2, "0")} · ${category} · Konu ${i}`,
      ground: i % 2 === 0 ? "light" : "dark",
      groundColor: i % 2 === 0 ? "#ECECEE" : "#0A0A0A",
      device: { present: feature, model: feature ? "iPhone" : null },
      headline: song ? { form: "single", place: "top" } : { form: "stack", place: "top" },
      category,
      categorySource: "title",
    });
  });
}

describe("series profile (Faz S)", () => {
  it("finds the families, the ground alternation and the category → family rule", () => {
    const profile = buildSeriesProfile(gituarLike(), { now: new Date("2026-11-25T12:00:00Z") });
    expect(SeriesProfileData.safeParse(profile).success).toBe(true);
    const ids = profile.families.map((f) => f.id).sort();
    expect(ids).toEqual(["device", "graphic-single-top", "graphic-stack-top"]);
    const device = profile.families.find((f) => f.id === "device");
    expect(device?.name).toBe("Telefon çerçeveli · Özellik");
    expect(device?.count).toBe(4);
    const ground = profile.rhythm.find((r) => r.attribute === "ground");
    expect(ground).toMatchObject({ kind: "alternate", confidence: 1 });
    // The latest post (#24, index 23) is dark, so the sequence ends with dark.
    expect(ground?.sequence).toEqual(["light", "dark"]);
    const cat = profile.rhythm.find((r) => r.kind === "category" && r.category === "Özellik");
    expect(cat?.sequence).toEqual(["device"]);
    // Family order here is a 6-cycle, longer than the detector looks: no family rhythm.
    expect(profile.rhythm.some((r) => r.attribute === "family" && r.kind !== "category")).toBe(
      false,
    );
  });

  it("does not make a rule of an irregular or short history", () => {
    expect(detectCycle(["dark", "light", "dark", "light", "dark"])).toBeNull(); // 3 pairs
    expect(
      detectCycle(["dark", "dark", "light", "dark", "light", "light", "dark", "light", "dark"]),
    ).toBeNull();
    expect(detectCycle(Array(12).fill("dark"))).toBeNull(); // constant: no pattern
    const cycle = detectCycle(["a", "b", "c", "a", "b", "c", "a", "b", "c", "a", "b"]);
    expect(cycle).toMatchObject({ period: 3, sequence: ["c", "a", "b"] });
    // Unknown values neither follow nor break it.
    expect(
      detectCycle([
        "dark",
        null,
        "dark",
        "light",
        "dark",
        "light",
        "dark",
        "light",
        "dark",
        "light",
      ])?.sequence,
    ).toEqual(["dark", "light"]);
  });

  it("puts a new post after the last one, a batch on consecutive places, a dated one in between", () => {
    const profile = buildSeriesProfile(gituarLike(), { now: new Date() });
    // The last post is dark: the next is light, then dark.
    expect(seriesSlot(profile, { type: "post" })?.ground?.value).toBe("light");
    expect(seriesSlot(profile, { type: "post", before: 1 })?.ground?.value).toBe("dark");
    expect(seriesSlot(profile, { type: "post", before: 2 })?.position).toBe(27);
    // Dated between post 4 (index 4, light) and post 5: it follows post 4.
    const between = seriesSlot(profile, { type: "post", at: "2026-11-05" });
    expect(between?.previous?.title).toMatch(/^07 /);
    expect(between?.ground?.value).toBe("dark");
    expect(between?.next).not.toBeNull();
    // Stories and reels are not in the feed rhythm.
    expect(seriesSlot(profile, { type: "story" })).toBeNull();
    // An existing post being redesigned keeps its own place.
    const own = profile.posts[3] as SeriesPostFeatures;
    expect(
      seriesSlot(profile, { type: "post", contentId: own.contentId, at: own.at })?.ground?.value,
    ).toBe(own.ground);
  });

  it("expects the family of the post's category, and its device frame", () => {
    const profile = buildSeriesProfile(gituarLike(), { now: new Date() });
    const slot = seriesSlot(profile, { type: "post", category: "Özellik" });
    expect(slot?.family).toMatchObject({ id: "device", device: true });
    expect(slot?.category).toBe("Özellik");
    // A pillar that names a category among others.
    expect(seriesSlot(profile, { type: "post", category: "Özellik / Pro" })?.family?.id).toBe(
      "device",
    );
    // Guessed from the title when the plan has no pillar.
    expect(
      seriesSlot(profile, { type: "post", text: "Bu haftanın şarkısı: Duman" })?.category,
    ).toBe("Bu haftanın şarkısı");
    expect(
      seriesSlotBreaks(slot as NonNullable<typeof slot>, {
        ground: "dark",
        device: { present: false, model: null },
        family: null,
      }),
    ).toEqual(["zemin koyu, beklenen açık", "telefon çerçevesi yok, aile çerçeveli"]);
  });

  it("applies the owner's settings: families off, rhythm off or custom", () => {
    const profile = buildSeriesProfile(gituarLike(), { now: new Date() });
    const off = seriesSlot(
      profile,
      { type: "post", category: "Özellik" },
      { disabledFamilies: ["device"], rhythm: "auto", customGrounds: [] },
    );
    expect(off?.family).toBeNull();
    const noRhythm = seriesSlot(
      profile,
      { type: "post" },
      { disabledFamilies: [], rhythm: "off", customGrounds: [] },
    );
    expect(noRhythm?.ground).toBeNull();
    const custom = seriesSlot(
      profile,
      { type: "post" },
      { disabledFamilies: [], rhythm: "custom", customGrounds: ["dark", "light", "colour"] },
    );
    // The last post is dark → light next in the owner's loop.
    expect(custom?.ground?.value).toBe("light");
    expect(
      seriesSlot(
        profile,
        { type: "post", before: 1 },
        { disabledFamilies: [], rhythm: "custom", customGrounds: ["dark", "light", "colour"] },
      )?.ground?.value,
    ).toBe("colour");
  });

  it("assigns drafts to the nearest family of their kind and guesses categories", () => {
    const profile = buildSeriesProfile(gituarLike(), { now: new Date() });
    expect(
      assignSeriesFamily(
        {
          device: { present: false, model: null },
          photo: false,
          headline: { form: "single", place: "middle" },
        },
        profile.families,
      ),
    ).toBe("graphic-single-top");
    expect(
      assignSeriesFamily({ device: null, photo: null, headline: null }, profile.families),
    ).toBeNull();
    expect(guessSeriesCategory(profile.categories, { label: "ipucu" })).toBe("İpucu");
    expect(guessSeriesCategory(profile.categories, { text: "hiç alakasız bir başlık" })).toBeNull();
  });

  it("is a light job with a profile API shape", () => {
    expect(JOB_TYPE_LANES["brand.series_profile"]).toBe("light");
    expect(jobLane("brand.series_profile")).toBe("light");
    const parsed = BrandSeriesProfile.parse({
      brandId: "b1",
      profile: null,
      settings: {},
      next: null,
      updatedAt: null,
    });
    expect(parsed.settings).toEqual({ disabledFamilies: [], rhythm: "auto", customGrounds: [] });
  });
});
