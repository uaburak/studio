import { ImageGeneratePayload } from "@studio/contract";
import { describe, expect, it } from "vitest";
import {
  buildSpecialDayImagePrompt,
  knownDay,
  occasionRequest,
  occasionTone,
  SPECIAL_DAY_BASE,
} from "../src/image/special-day-prompt.ts";

describe("special-day story prompt", () => {
  it("uses the day's proven scene when the owner asked for nothing", () => {
    const prompt = buildSpecialDayImagePrompt({ occasion: "10 Kasım" });
    expect(prompt).toContain(SPECIAL_DAY_BASE);
    expect(prompt).toContain("THE DAY: 10 Kasım");
    expect(prompt).toContain("Remembrance day");
    expect(prompt).toContain("A proven direction for this day");
    expect(prompt).toContain("TOP ~40 %");
    expect(prompt).not.toContain("OWNER'S REQUEST");
  });

  it("lets the owner's request decide the scene, keeping the house format", () => {
    const prompt = buildSpecialDayImagePrompt({
      occasion: "Kurban Bayramı",
      request: "Gün batımında buğday tarlasında yürüyen bir koyun sürüsü, sıcak altın ışık",
      textArea: "bottom",
      brandWorld: "tarım ilaçları",
    });
    expect(prompt).toContain("OWNER'S REQUEST");
    expect(prompt).toContain("koyun sürüsü");
    expect(prompt).not.toContain("A proven direction");
    expect(prompt).toContain("Religious day");
    expect(prompt).toContain("BOTTOM ~35 %");
    expect(prompt).not.toContain("BRAND WORLD");
    expect(prompt).toContain("ABSOLUTELY NO TEXT");
  });

  it("infers the mood from the day's name", () => {
    expect(occasionTone("Mevlid Kandili")).toBe("dini");
    expect(occasionTone("29 Ekim Cumhuriyet Bayramı")).toBe("milli");
    expect(occasionTone("Sel felaketi geçmiş olsun")).toBe("yas");
    expect(occasionTone("Orman yangınları")).toBe("yas");
    expect(occasionTone("Anneler Günü")).toBe("kutlama");
    expect(occasionTone("Kişisel gelişim günü")).toBe("kutlama");
    expect(occasionTone("Herhangi", "anma")).toBe("anma");
    expect(knownDay("Atatürk'ü Anma, Gençlik ve Spor Bayramı")?.tone).toBe("milli");
  });

  it("treats a prompt that only names the day as no request", () => {
    expect(occasionRequest("10 Kasım", "10 Kasım")).toBe("");
    expect(occasionRequest("10 Kasım hikâyesi için görsel", "10 Kasım")).toBe("");
    expect(occasionRequest("Anıtkabir önünde sis", "10 Kasım")).toBe("Anıtkabir önünde sis");
  });

  it("is accepted on the image job payload", () => {
    const parsed = ImageGeneratePayload.parse({
      prompt: "10 Kasım",
      aspectRatio: "9:16",
      occasion: { name: "10 Kasım", tone: "anma", textArea: "top" },
    });
    expect(parsed.occasion?.name).toBe("10 Kasım");
    expect(() =>
      ImageGeneratePayload.parse({ prompt: "x", occasion: { name: "x", tone: "neşeli" } }),
    ).toThrow();
  });
});

describe("special-day pictures in a design's slot", () => {
  it("makes a story's picture 9:16, whatever area the design drew", async () => {
    const { slotAspectRatio } = await import("../src/generate/slot-images.ts");
    expect(slotAspectRatio({ w: 900, h: 900 }, "story")).toBe("9:16");
    expect(slotAspectRatio(null, "story")).toBe("9:16");
    expect(slotAspectRatio({ w: 1080, h: 1350 }, "post")).toBe("4:5");
  });

  it("recognises the day from the post's title, the owner's occasion first", async () => {
    const { slotOccasion } = await import("../src/generate/slot-images.ts");
    expect(
      slotOccasion({ request: { consented: true }, title: "Regaip Kandili", productCount: 0 }),
    ).toEqual({ name: "Regaip Kandili", tone: "dini" });
    expect(
      slotOccasion({
        request: { consented: true, occasion: { name: "Sel", tone: "yas" } },
        title: "x",
        productCount: 0,
      }),
    ).toEqual({ name: "Sel", tone: "yas" });
    expect(
      slotOccasion({ request: { consented: true }, title: "Regaip Kandili", productCount: 1 }),
    ).toBeNull();
    expect(
      slotOccasion({ request: { consented: true }, title: "Yeni ürün", productCount: 0 }),
    ).toBeNull();
  });
});

describe("the day's own symbol", () => {
  it("keeps the brand's world out of religious days and names the day's symbols", async () => {
    const { buildSpecialDayImagePrompt } = await import("../src/image/special-day-prompt.ts");
    const p = buildSpecialDayImagePrompt({
      occasion: "Regaip Kandili",
      request: "sade ve huzurlu olsun",
      brandWorld: "tarim, bereket",
    });
    expect(p).not.toContain("BRAND WORLD");
    expect(p).toContain("THE DAY'S OWN SYMBOL IS THE SUBJECT");
    expect(p).toContain("Ottoman lantern");
    // A celebration may echo the brand's world, quietly.
    expect(buildSpecialDayImagePrompt({ occasion: "Anneler Günü", brandWorld: "tarim" })).toContain(
      "BRAND WORLD: tarim",
    );
  });

  it("gives each alternative its own take", async () => {
    const { buildSpecialDayImagePrompt } = await import("../src/image/special-day-prompt.ts");
    const take = (index: number) =>
      buildSpecialDayImagePrompt({ occasion: "Regaip Kandili", variant: { index, count: 3 } })
        .split("\n")
        .find((l) => l.startsWith("ALTERNATIVE"));
    expect(take(1)).toContain("ALTERNATIVE 1 OF 3");
    expect(new Set([take(1), take(2), take(3)]).size).toBe(3);
    expect(buildSpecialDayImagePrompt({ occasion: "Regaip Kandili" })).not.toContain("ALTERNATIVE");
  });
});
