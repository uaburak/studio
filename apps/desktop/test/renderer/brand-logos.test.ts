// Kimlik → logos as rows: one logo, a version for each background.
import { describe, expect, it } from "vitest";
import {
  logoRows,
  logosFromRows,
  nextLogoName,
} from "../../src/renderer/features/brand/brand-model.ts";

const names: Record<string, string> = {
  a: "mtm-agro.svg",
  b: "mtm-agro-beyaz.svg",
  c: "stoller.png",
};
const fileName = (id: string) => names[id] ?? "";

describe("logo rows", () => {
  it("pairs the versions of a logo by file name and tells the brand's logo from the others", () => {
    const rows = logoRows(
      [
        { assetId: "a", background: "any" },
        { assetId: "b", background: "dark" },
        { assetId: "c", background: "light" },
      ],
      "MTM Agro",
      fileName,
    );
    expect(rows).toHaveLength(2);
    expect(rows[0]).toMatchObject({
      group: "brand",
      light: { assetId: "a" },
      dark: { assetId: "b" },
    });
    expect(rows[1]).toMatchObject({ group: "other", light: { assetId: "c" }, dark: null });
  });

  it("writes the name and the group on every file, brand logos first", () => {
    const logos = logosFromRows([
      {
        key: "c",
        name: "Stoller",
        group: "other",
        light: { assetId: "c", background: "any" },
        dark: null,
      },
      {
        key: "a",
        name: "MTM Agro",
        group: "brand",
        light: { assetId: "a", background: "any" },
        dark: { assetId: "b", background: "dark" },
      },
    ]);
    expect(logos).toEqual([
      { assetId: "a", background: "light", label: "MTM Agro", group: "brand" },
      { assetId: "b", background: "dark", label: "MTM Agro", group: "brand" },
      // Alone in its row: still for every background.
      { assetId: "c", background: "any", label: "Stoller", group: "other" },
    ]);
    // What was saved reads back as the same rows.
    const back = logoRows(logos, "MTM Agro", fileName);
    expect(back.map((r) => [r.name, r.group])).toEqual([
      ["MTM Agro", "brand"],
      ["Stoller", "other"],
    ]);
  });

  it("names a new row with a name no row uses", () => {
    expect(nextLogoName([], "MTM Agro")).toBe("MTM Agro");
    expect(nextLogoName([{ name: "MTM Agro" }], "MTM Agro")).toBe("MTM Agro 2");
  });
});

describe("logo rows from older labels", () => {
  it("reads the logo's name out of a label that also names the version", () => {
    const rows = logoRows(
      [
        { assetId: "a", background: "light", label: "MTM Agro · siyah (açık zemin)" },
        { assetId: "b", background: "dark", label: "MTM Agro · altın/gümüş (koyu zemin)" },
        { assetId: "c", background: "dark", label: "Venta (MTM'nin markası) · beyaz+sarı" },
      ],
      "MTM Agro",
      fileName,
    );
    expect(
      rows.map((r) => [r.name, r.group, r.light?.assetId ?? null, r.dark?.assetId ?? null]),
    ).toEqual([
      ["MTM Agro", "brand", "a", "b"],
      ["Venta", "other", null, "c"],
    ]);
  });
});

describe("one font family", () => {
  it("reads the family from the profile, else the kit; writes it for headings and text", async () => {
    const { brandFontFamily, fontsForFamily, tokenRows, withFontFamily } = await import(
      "../../src/renderer/features/brand/brand-model.ts"
    );
    expect(brandFontFamily([], [])).toBeNull();
    const kit = fontsForFamily([], "Matter");
    expect(kit).toEqual([
      { source: "system", family: "Matter", role: "any", styles: [], licenseNote: "" },
    ]);
    expect(brandFontFamily([], kit)).toBe("Matter");
    const tokens = withFontFamily(
      {
        color: { ink: "#111111" },
        font: { display: { family: "Inter", files: ["fonts/i.woff2"] } },
      },
      "Matter",
    );
    expect(tokens).toEqual({
      color: { ink: "#111111" },
      font: {
        display: { family: "Matter", files: [], system: true },
        text: { family: "Matter", files: [], system: true },
      },
    });
    expect(brandFontFamily(tokenRows(tokens), [])).toBe("Matter");
  });
});
