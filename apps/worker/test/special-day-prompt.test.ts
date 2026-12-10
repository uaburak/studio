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
    expect(prompt).toContain("BRAND WORLD: tarım ilaçları");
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
