import { ContentGeneratePayload } from "@studio/contract";
import { describe, expect, it } from "vitest";
import { AI_PICTURE_LAYER } from "../src/generate/wecra/prompt.ts";
import {
  readStoryCopy,
  STORY_LAYER,
  STORY_TEMPLATE_IDS,
  STORY_TEMPLATES,
  storyLayerNodes,
  storyTemplateFor,
  storyTemplateJob,
} from "../src/generate/wecra/story-template.ts";

const ID = (n: number) => `01a25f00-0000-7000-8000-00000000000${n}`;
const story = (over: Record<string, unknown> = {}) =>
  ContentGeneratePayload.parse({
    brandId: ID(1),
    contentId: ID(2),
    title: "Regaip Kandili",
    brief: "Kandil tebrik story'si",
    type: "story",
    imageSlot: "ai_generate",
    slotImage: { consented: true },
    ...over,
  }) as never;
const facts = { contentType: "story", imageSlot: "ai_generate", productCount: 0 };

describe("special-day story templates", () => {
  it("has the four layouts of the agency's stories, each inside the frame", () => {
    expect(STORY_TEMPLATE_IDS).toHaveLength(4);
    for (const id of STORY_TEMPLATE_IDS) {
      const t = STORY_TEMPLATES[id];
      const at = t.place({ headline: 140, message: 100 });
      for (const y of [at.headline, at.message, t.logo.y]) {
        expect(y).toBeGreaterThanOrEqual(90);
        expect(y).toBeLessThanOrEqual(1830);
      }
      // The headline and the message never overlap, and never sit on the logo.
      const blocks = [
        [at.headline, at.headline + 140],
        [at.message, at.message + 100],
        [t.logo.y, t.logo.y + t.logo.height],
      ].sort((a, b) => (a[0] as number) - (b[0] as number));
      for (let i = 1; i < blocks.length; i++)
        expect(blocks[i]?.[0] as number).toBeGreaterThanOrEqual(blocks[i - 1]?.[1] as number);
    }
  });

  it("gives each alternative its own template, starting from the asked text area", () => {
    expect(storyTemplateFor("top").id).toBe("ust-orta");
    expect(storyTemplateFor("bottom").id).toBe("alt-mesaj");
    expect(storyTemplateFor("center").id).toBe("orta-baslik");
    expect([1, 2, 3, 4].map((i) => storyTemplateFor("top", i).id)).toEqual([...STORY_TEMPLATE_IDS]);
  });

  it("takes a special-day story with its AI photo, and asks the photo for the template's text area", () => {
    const job = storyTemplateJob(story({ variants: 3, variantIndex: 2 }), facts);
    expect(job?.template.id).toBe("alt-mesaj");
    expect(job?.payload.slotImage?.occasion).toEqual({
      name: "Regaip Kandili",
      tone: "dini",
      textArea: "bottom",
    });
    // Not a special day, a post, a product, a revision, no consent: designed the usual way.
    expect(storyTemplateJob(story({ title: "Yeni sezon" }), facts)).toBeNull();
    expect(storyTemplateJob(story(), { ...facts, contentType: "post" })).toBeNull();
    expect(storyTemplateJob(story(), { ...facts, productCount: 1 })).toBeNull();
    expect(storyTemplateJob(story({ baseVersion: 1 }), facts)).toBeNull();
    expect(storyTemplateJob(story({ slotImage: undefined }), facts)).toBeNull();
  });

  it("builds only the photo's area, the logo and white type: nothing else over the photo", () => {
    const nodes = storyLayerNodes(
      STORY_TEMPLATES["ust-orta"],
      { headline: "Regaip Kandiliniz Mübarek Olsun", message: "Huzur ve bereket dileriz." },
      { fontFamily: "Matter", logoAssetId: ID(9) },
    );
    expect(nodes.map((n) => n.name)).toEqual([
      AI_PICTURE_LAYER,
      STORY_LAYER.logo,
      STORY_LAYER.headline,
      STORY_LAYER.message,
    ]);
    expect(nodes[0]).toMatchObject({ x: 0, y: 0, width: 1080, height: 1920 });
    expect(nodes.filter((n) => n.type === "TEXT").every((n) => n.fills === "#FFFFFF")).toBe(true);
    // No message: no empty layer.
    expect(
      storyLayerNodes(
        STORY_TEMPLATES["alt-imza"],
        { headline: "x", message: "" },
        {
          fontFamily: "Matter",
          logoAssetId: null,
        },
      ).map((n) => n.name),
    ).toEqual([AI_PICTURE_LAYER, STORY_LAYER.headline]);
  });

  it("takes a story with a photo the owner chose: the photo is placed, nothing is generated", () => {
    const job = storyTemplateJob(
      story({
        title: "Yeni sezon",
        imageSlot: "user_upload",
        slotImage: undefined,
        picture: { assetId: ID(7), occasion: { name: "Regaip Kandili", textArea: "bottom" } },
      }),
      { ...facts, imageSlot: "user_upload" },
    );
    expect(job?.pictureAssetId).toBe(ID(7));
    expect(job?.template.id).toBe("alt-mesaj");
    const nodes = storyLayerNodes(
      STORY_TEMPLATES["alt-mesaj"],
      { headline: "x", message: "y" },
      { fontFamily: "Matter", logoAssetId: null, pictureAssetId: ID(7) },
    );
    expect(nodes[0]).toMatchObject({
      name: STORY_LAYER.picture,
      image: { assetId: ID(7), scaleMode: "FILL" },
    });
    expect(nodes.some((n) => n.name === AI_PICTURE_LAYER)).toBe(false);
  });

  it("keeps the copy inside the template's limits", () => {
    const copy = readStoryCopy(
      { headline: "unutmadık.", message: "x", caption: "c", hashtags: ["#a"] },
      STORY_TEMPLATES["orta-baslik"],
      "6 Şubat",
    );
    expect(copy.headline).toBe("UNUTMADIK");
    expect(readStoryCopy({}, STORY_TEMPLATES["ust-orta"], "Regaip Kandili").headline).toBe(
      "Regaip Kandili",
    );
  });
});
