import { describe, expect, it } from "vitest";
import {
  analyzeCaption,
  buildCaptionVoice,
  type CaptionVoicePost,
  CaptionVoiceProfile,
  captionToneIssues,
  captionVoiceBlock,
  captionVoiceLines,
  captionVoiceStats,
  captionVoiceTarget,
  pickCaptionExemplars,
  type SeriesFamily,
  type SeriesPostFeatures,
  SeriesProfileData,
  seriesCaptionVoice,
  splitCaptionHashtags,
  stripEmoji,
} from "../src/index.ts";

let n = 0;
function post(over: Partial<CaptionVoicePost> & { caption: string | null }): CaptionVoicePost {
  n++;
  return {
    contentId: `c-${String(n).padStart(4, "0")}`,
    title: `Post ${n}`,
    at: new Date(Date.UTC(2026, 9, 1 + n)).toISOString(),
    familyId: null,
    category: null,
    ...over,
  };
}

const SEN = [
  "Akorları ezberlemeden çalabilirsin 🎸\n\nUygulamayı indir, ilk şarkını bugün çal.\n\n#gitar #gituar #akor",
  "Bu hafta hangi şarkıyı çalıyorsun? 🎶\n\nYorumlara yaz, bir sonraki listeye ekleyelim.\n\n#gitar #gituar #müzik",
  "Ritim tutmakta zorlanıyorsan metronomu dene 🥁\n\nHer gün 10 dakika yeter.\n\n#gitar #gituar #ritim",
  "Barre akoru korkutmasın 💪\n\nParmağını biraz kaydır, sesi dinle, tekrar dene.\n\n#gitar #gituar #barre",
];
const SIZ = [
  "Yeni ürünlerimizi keşfedin.\n\nDetaylar için profilimizdeki bağlantıya bakın.",
  "Siparişleriniz aynı gün kargoda.\n\nSorularınız için bize yazın.",
  "Hafta sonu indirimini kaçırmayın.\n\nMağazamıza bekliyoruz.",
];

describe("analyzeCaption", () => {
  it("reads the body, emoji, hashtags, address and opening of one caption", () => {
    const f = analyzeCaption(SEN[1] as string);
    expect(f.body.endsWith("ekleyelim.")).toBe(true);
    expect(f.hashtags).toEqual(["#gitar", "#gituar", "#müzik"]);
    expect(f.hashtagPlacement).toBe("end");
    expect(f.emojis).toEqual(["🎶"]);
    expect(f.emojiLineEnd).toBe(true);
    expect(f.opening).toBe("question");
    expect(f.address).toBe("sen");
    expect(f.language).toBe("tr");
    expect(f.ctas).toContain("yorum yaz");
    expect(f.paragraphs).toBe(2);
  });

  it("tells siz from sen and finds lists, mentions and inline hashtags", () => {
    expect(analyzeCaption(SIZ[0] as string).address).toBe("siz");
    expect(analyzeCaption("Bunu kaydet, sonra dene.").address).toBe("sen");
    const list = analyzeCaption(
      "Bugünün üç ipucu:\n- Tel değiştir\n- Akort et\n- Yavaş çal\n@gituar ile #gitar çal",
    );
    expect(list.list).toBe(true);
    expect(list.mentions).toBe(1);
    expect(list.hashtagPlacement).toBe("inline");
    expect(analyzeCaption("Learn your first song with the app and play it today").language).toBe(
      "en",
    );
  });

  it("splits a trailing hashtag block, also on the last sentence's line", () => {
    expect(splitCaptionHashtags("Merhaba dünya.\n\n#a #b").body).toBe("Merhaba dünya.");
    expect(splitCaptionHashtags("Merhaba dünya. #a #b #c").body).toBe("Merhaba dünya.");
    expect(splitCaptionHashtags("Bir #etiket içeride kalır.").body).toBe(
      "Bir #etiket içeride kalır.",
    );
    expect(stripEmoji("Çal 🎸 bugün 🎶")).toBe("Çal bugün");
  });
});

describe("captionVoiceStats", () => {
  it("measures length, emoji, hashtags, address and the sign-off of a group", () => {
    const posts = SEN.map((c) =>
      post({ caption: `${c.split("\n\n#")[0]}\n\nGituar ile çal.\n\n#${c.split("\n\n#")[1]}` }),
    );
    const v = captionVoiceStats(posts);
    expect(v).not.toBeNull();
    if (!v) return;
    expect(v.captioned).toBe(4);
    expect(v.emoji.share).toBe(1);
    expect(v.hashtags.share).toBe(1);
    expect(v.hashtags.count.median).toBe(3);
    expect(v.hashtags.placement).toBe("end");
    expect(v.hashtags.fixed).toEqual(expect.arrayContaining(["#gitar", "#gituar"]));
    expect(v.address.dominant).toBe("sen");
    expect(v.languages[0]).toEqual({ lang: "tr", share: 1 });
    expect(v.signoffs[0]).toEqual({ text: "Gituar ile çal.", count: 4 });
    expect(v.exemplars.length).toBe(4);
    const lines = captionVoiceLines(v).join("\n");
    expect(lines).toContain("Hitap: “sen”");
    expect(lines).toContain("Hashtag: postların %100'inde, genelde 3 tane");
  });

  it("returns null without a caption", () => {
    expect(captionVoiceStats([post({ caption: null }), post({ caption: "  " })])).toBeNull();
  });
});

describe("pickCaptionExemplars", () => {
  const feat = (p: CaptionVoicePost) => ({ ...p, features: analyzeCaption(p.caption ?? "") });

  it("ranks by engagement rate when statistics exist", () => {
    const a = post({
      caption: "Birinci açıklama, ortalama bir post.",
      metrics: { reach: 1000, likes: 10 },
    });
    const b = post({
      caption: "İkinci açıklama, en iyi giden post.",
      metrics: { reach: 1000, likes: 90, saves: 10 },
    });
    const c = post({
      caption: "Üçüncü açıklama, zayıf kalan post.",
      metrics: { reach: 1000, likes: 2 },
    });
    const ex = pickCaptionExemplars([a, b, c].map(feat), 2);
    expect(ex.map((e) => e.contentId)).toEqual([b.contentId, a.contentId]);
    expect(ex[0]?.metric).toBe("rate");
    expect(ex[0]?.score).toBe(0.1);
  });

  it("falls back to interactions without reach, and to the newest without statistics", () => {
    const a = post({ caption: "Az etkileşim alan bir açıklama.", metrics: { likes: 3 } });
    const b = post({
      caption: "Çok kaydedilen bir açıklama metni.",
      metrics: { likes: 5, saves: 20 },
    });
    expect(pickCaptionExemplars([a, b].map(feat), 1)[0]?.contentId).toBe(b.contentId);
    const old = post({ caption: "Eski ama düzgün bir açıklama." });
    const fresh = post({ caption: "Yeni ve düzgün bir açıklama." });
    const ex = pickCaptionExemplars([old, fresh].map(feat), 2);
    expect(ex.map((e) => e.contentId)).toEqual([fresh.contentId, old.contentId]);
    expect(ex[0]?.metric).toBeNull();
  });

  it("leaves out atypical lengths and duplicates", () => {
    const base = Array.from({ length: 5 }, (_, i) =>
      post({ caption: `Tipik uzunlukta bir açıklama numara ${i}, biraz daha metin.` }),
    );
    const dup = post({ caption: base[0]?.caption ?? "" });
    const huge = post({ caption: "Çok uzun ".repeat(200), metrics: { reach: 10, likes: 10 } });
    const ex = pickCaptionExemplars([...base, dup, huge].map(feat), 5);
    expect(ex.some((e) => e.contentId === huge.contentId)).toBe(false);
    expect(ex.filter((e) => e.caption === base[0]?.caption).length).toBe(1);
  });
});

describe("buildCaptionVoice and captionVoiceTarget", () => {
  const posts = [
    ...SEN.map((c) => post({ caption: c, familyId: "device", category: "Özellik" })),
    ...SIZ.map((c) => post({ caption: c, familyId: "graphic", category: "Kampanya" })),
    post({ caption: "Tek başına bir post.", familyId: "photo", category: "İlham" }),
  ];
  const voice = buildCaptionVoice(posts, {
    families: [
      { id: "device", name: "Telefon çerçeveli" },
      { id: "graphic", name: "Grafik" },
    ],
  });

  it("keeps a voice per family and per category with enough captions", () => {
    expect(voice).not.toBeNull();
    if (!voice) return;
    expect(CaptionVoiceProfile.parse(voice)).toEqual(voice);
    expect(voice.families.map((f) => f.key)).toEqual(["device", "graphic"]);
    expect(voice.families[0]?.label).toBe("Telefon çerçeveli");
    expect(voice.categories.map((c) => c.label)).toEqual(["Özellik", "Kampanya"]);
    expect(voice.overall?.captioned).toBe(8);
    expect(voice.hash).toMatch(/^[0-9a-f]{16}$/);
    expect(buildCaptionVoice(posts)?.hash).toBe(buildCaptionVoice(posts)?.hash);
  });

  it("targets the family first, then the category, then the brand", () => {
    const fam = captionVoiceTarget(voice, { familyId: "graphic", category: "Özellik" });
    expect(fam?.scope).toBe("family");
    expect(fam?.voice.address.dominant).toBe("siz");
    const cat = captionVoiceTarget(voice, { familyId: "photo", category: "Özellik" });
    expect(cat?.scope).toBe("category");
    expect(cat?.voice.address.dominant).toBe("sen");
    expect(captionVoiceTarget(voice, {})?.scope).toBe("overall");
    expect(captionVoiceTarget(null, {})).toBeNull();
  });

  it("never uses a turned-off family's voice or captions", () => {
    const t = captionVoiceTarget(
      voice,
      { familyId: "device", category: null },
      { disabledFamilies: ["device"] },
    );
    expect(t?.scope).toBe("overall");
    expect(t?.familyId).toBeNull();
    expect(t?.exemplars.length).toBeGreaterThan(0);
    expect(t?.exemplars.some((e) => e.familyId === "device")).toBe(false);
  });

  it("skips a category written mostly by a turned-off family", () => {
    const t = captionVoiceTarget(
      voice,
      { familyId: "photo", category: "Özellik" },
      { disabledFamilies: ["device"] },
    );
    expect(t?.scope).toBe("overall");
    expect(t?.category).toBe("Özellik");
    expect(voice?.categories.find((c) => c.label === "Özellik")?.voice.familyMix).toEqual([
      { key: "device", count: 4 },
    ]);
    // A brand voice mostly from a turned-off family: the largest family still on stands in.
    const mostlyDevice = buildCaptionVoice(
      [...SEN, ...SEN]
        .map((c) => post({ caption: c, familyId: "device" }))
        .concat(SIZ.map((c) => post({ caption: c, familyId: "graphic" }))),
    );
    const standIn = captionVoiceTarget(mostlyDevice, {}, { disabledFamilies: ["device"] });
    expect(standIn?.voice.address.dominant).toBe("siz");
    expect(standIn?.exemplars.every((e) => e.familyId === "graphic")).toBe(true);
  });

  it("uses the model's guidance only while the hash matches", () => {
    if (!voice) return;
    const summary = {
      hash: voice.hash,
      overall: "Samimi ve kısa yaz.",
      families: [{ key: "device", text: "Özelliği bir fayda cümlesiyle aç." }],
      categories: [],
      model: "test",
      at: "2026-11-25T10:00:00.000Z",
    };
    const t = captionVoiceTarget({ ...voice, summary }, { familyId: "device" });
    expect(t?.guidance).toEqual(["Samimi ve kısa yaz.", "Özelliği bir fayda cümlesiyle aç."]);
    expect(
      captionVoiceTarget({ ...voice, summary: { ...summary, hash: "x" } }, { familyId: "device" })
        ?.guidance,
    ).toEqual([]);
    const block = captionVoiceBlock(t as NonNullable<typeof t>);
    expect(block).toContain("<caption_voice>");
    expect(block).toContain('the series family "Telefon çerçeveli"');
    expect(block).toContain('Address the reader as "sen"');
    expect(block).toContain("Samimi ve kısa yaz.");
    expect(block).toContain('<exemplar n="1">');
  });
});

describe("captionToneIssues", () => {
  const senVoice = buildCaptionVoice(SEN.map((c) => post({ caption: c })));
  const target = captionVoiceTarget(senVoice, {});
  if (!target) throw new Error("no target");

  it("passes a caption in the brand's voice", () => {
    expect(
      captionToneIssues(
        "Yeni akor kitaplığını dene 🎸\n\nŞarkını seç, hemen çalmaya başla.\n\n#gitar #gituar #akor",
        target,
      ),
    ).toEqual([]);
  });

  it("flags the wrong address, hashtags far off, missing emoji and a length far off", () => {
    const issues = captionToneIssues(
      `${"Yeni akor kitaplığını keşfedin ve şarkılarınızı çalın. ".repeat(12)}\n\n#a #b #c #d #e #f #g #h #i #j #k #l`,
      target,
    );
    const kinds = issues.map((i) => i.kind);
    expect(kinds).toEqual(expect.arrayContaining(["address", "hashtags", "emoji", "length"]));
    expect(issues.find((i) => i.kind === "address")?.en).toContain('use "sen"');
    expect(issues.find((i) => i.kind === "hashtags")?.tr).toContain("12 hashtag");
  });

  it("flags emoji where the brand uses none", () => {
    const plain = captionVoiceTarget(buildCaptionVoice(SIZ.map((c) => post({ caption: c }))), {});
    if (!plain) throw new Error("no target");
    expect(
      captionToneIssues("Yeni ürünlerimizi keşfedin 🎉🎉\n\nMağazamızda.", plain).map(
        (i) => i.kind,
      ),
    ).toContain("emoji");
  });
});

describe("the series profile carries the voice", () => {
  it("builds it from the profile's posts with their family and category", () => {
    const features = (i: number, family: string): SeriesPostFeatures => ({
      contentId: `p-${i}`,
      version: 1,
      title: `Post ${i}`,
      type: "post",
      status: "published",
      at: new Date(Date.UTC(2026, 9, i + 1)).toISOString(),
      dated: true,
      source: "image",
      ground: "photo",
      groundColor: null,
      colors: [],
      device: { present: false, model: null },
      photo: true,
      textDensity: "low",
      textChars: 0,
      headline: null,
      category: "İlham",
      categorySource: "caption",
      archetype: null,
      slides: 1,
      thumbnailAssetId: null,
      vision: true,
      family,
    });
    const family = { id: "photo", name: "Fotoğraflı" } as SeriesFamily;
    const posts = [0, 1, 2, 3].map((i) => features(i, "photo"));
    const captions = new Map(posts.map((p, i) => [p.contentId, SEN[i] as string]));
    const voice = seriesCaptionVoice(
      { posts, families: [family] },
      captions,
      new Map([
        ["p-2", { reach: 100, likes: 50 }],
        ["p-1", { reach: 100, likes: 5 }],
        ["p-0", { reach: 100, likes: 1 }],
      ]),
    );
    expect(voice?.families[0]?.key).toBe("photo");
    expect(voice?.families[0]?.voice.exemplars[0]?.contentId).toBe("p-2");
    const parsed = SeriesProfileData.shape.voice.safeParse(voice);
    expect(parsed.success).toBe(true);
  });
});

describe("calls to action", () => {
  it("does not take a chord name for a DM call", () => {
    expect(analyzeCaption("Ton Dm; Dm, Gm ve A. Üç akor, bir şarkı.").ctas).toEqual([]);
    expect(analyzeCaption("Em'den Ebm'ye, oradan Dm'ye geç.").ctas).toEqual([]);
    expect(analyzeCaption("Akorlar için bağlantı profilde: gituar.com").ctas).toEqual([
      "bio / profildeki bağlantı",
    ]);
    expect(analyzeCaption("Sorularını DM'den yaz.").ctas).toContain("dm / mesaj");
    expect(analyzeCaption("Bize dm at, cevaplayalım.").ctas).toContain("dm / mesaj");
  });
});
