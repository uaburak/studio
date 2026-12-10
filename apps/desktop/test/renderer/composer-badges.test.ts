// The composer's badges (2026-12-10, Burak: "@görsel-1 kısımları badge şeklinde olsun") and
// "İsteme ekle": the names in the text that name something, and a name put in at the caret.
import { describe, expect, it } from "vitest";
import {
  insertAlias,
  type MentionCandidate,
  mentionPieces,
} from "../../src/renderer/lib/composer.ts";

const file = (alias: string): MentionCandidate => ({
  alias,
  assetId: `a-${alias}`,
  previewUrl: null,
  isDraft: false,
});

describe("the composer's mention badges", () => {
  const known = [file("gorsel-1"), file("gorsel-10"), file("image")];

  it("cuts the text at every known name, and only there", () => {
    expect(mentionPieces("@gorsel-1 ile story yap, @yok değil", known)).toEqual([
      { text: "@gorsel-1", candidate: known[0] },
      { text: " ile story yap, @yok değil", candidate: null },
    ]);
  });

  it("takes the whole name (@gorsel-10 is not @gorsel-1) and leaves punctuation outside", () => {
    const pieces = mentionPieces("bak: @gorsel-10. ve @image-", known);
    expect(pieces.filter((p) => p.candidate).map((p) => p.text)).toEqual(["@gorsel-10", "@image"]);
    expect(pieces.map((p) => p.text).join("")).toBe("bak: @gorsel-10. ve @image-");
  });

  it("is no badge inside an e-mail address", () => {
    expect(mentionPieces("a@image.com", known).every((p) => !p.candidate)).toBe(true);
  });

  it("puts a name in at the caret as if typed, spaced from the words around it", () => {
    expect(insertAlias("", 0, "gorsel-3")).toEqual({ text: "@gorsel-3 ", caret: 10 });
    expect(insertAlias("bununla story yap", 7, "gorsel-3")).toEqual({
      text: "bununla @gorsel-3 story yap",
      caret: 18,
    });
    expect(insertAlias("şunu kullan", 11, "gorsel-3").text).toBe("şunu kullan @gorsel-3 ");
  });
});

describe("when a reply was given", () => {
  it("says it in words, then by the clock", async () => {
    const { formatAgoLong } = await import("../../src/renderer/lib/format.ts");
    const now = new Date(2026, 11, 10, 15, 30);
    expect(formatAgoLong(new Date(2026, 11, 10, 15, 29, 40), now)).toBe("az önce");
    expect(formatAgoLong(new Date(2026, 11, 10, 15, 27), now)).toBe("3 dakika önce");
    expect(formatAgoLong(new Date(2026, 11, 10, 13, 10), now)).toBe("2 saat önce");
    expect(formatAgoLong(new Date(2026, 11, 9, 10, 0), now)).toBe("Dün 10:00");
  });
});
