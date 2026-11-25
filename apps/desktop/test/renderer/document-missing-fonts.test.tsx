// HTML / SVG versions' missing-font warning (E14): which families a slide names that the HTML
// renderer does not have (brand.css faces, the slide's own faces, the Mac's fonts, generics).
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it } from "vitest";
import {
  documentMissingFontMessage,
  documentMissingFonts,
  installedFontNames,
  missingFontMessage,
  parseFamilies,
} from "../../src/renderer/features/post-editor/adapter/missing-fonts.ts";
import {
  MissingFontsNotice,
  useDocumentMissingFonts,
} from "../../src/renderer/features/post-editor/adapter/missing-fonts-notice.tsx";
import { HtmlDocument } from "../../src/renderer/features/post-editor/html/model.ts";
import { missingFontMessage as wecraMessage } from "../../src/renderer/features/post-editor/wecra/missing-fonts.ts";
import { fontKeys } from "../../src/renderer/lib/fonts.ts";
import type { InstalledFonts } from "../../src/shared/fonts.ts";

const MAC: InstalledFonts = {
  source: "appkit",
  scannedAt: "2026-11-25T00:00:00.000Z",
  families: [
    {
      family: "Avenir Next",
      styles: [
        { name: "Regular", postscriptName: "AvenirNext-Regular", weight: 400, italic: false },
        { name: "Demi Bold", postscriptName: "AvenirNext-DemiBold", weight: 600, italic: false },
      ],
    },
    {
      family: "Helvetica Neue",
      styles: [{ name: "Regular", postscriptName: "HelveticaNeue", weight: 400, italic: false }],
    },
  ],
};
const installed = installedFontNames(MAC);

const BRAND_CSS = `
@font-face {
  font-family: 'Gituar Sans';
  src: url("/api/assets/a1/content") format("woff2");
  font-weight: 400;
}
@font-face {
  font-family: 'Canela Fallback';
  src: url("/api/assets/a2/content") format("woff2");
}
:root {
  --font-display: 'Gituar Sans', sans-serif;
  --font-serif: 'Canela', 'Canela Fallback', serif;
  --font-text: 'Gituar Sans', sans-serif;
}
body {
  font-family: var(--font-text);
}
.type-h1 { font-family: 'Not Used Anywhere', serif; }
`;

const run = (slides: string[], brandCss = BRAND_CSS) =>
  documentMissingFonts({ slides, brandCss, installed });

describe("documentMissingFonts", () => {
  it("passes brand faces, installed fonts, generics and brand variables", () => {
    const slide = `<!doctype html><html><head><style>
      h1 { font-family: var(--font-display); }
      p { font-family: "Avenir Next", sans-serif; }
      .x { font-family: system-ui; }
      .y { font-family: AvenirNext-DemiBold; }
    </style></head><body><h1>Başlık</h1>
    <p style="font-family: &quot;Helvetica Neue&quot;, Arial">Metin</p>
    <span style="font-family: var(--font-serif)">Serif</span></body></html>`;
    expect(run([slide])).toEqual([]);
  });

  it("reports the first family of a stack the renderer lacks, once, in slide order", () => {
    const one = `<html><head><style>h1 { font-family: 'Playfair Display', serif; }</style></head>
      <body><h1>A</h1><p style="font-family: Inter, 'Avenir Next', sans-serif">b</p></body></html>`;
    const two = `<html><body><p style="font-family: 'playfair display'">c</p>
      <p style="font: italic 700 48px/1.1 'Space Grotesk', sans-serif">d</p></body></html>`;
    expect(run([one, two])).toEqual(["Playfair Display", "Inter", "Space Grotesk"]);
  });

  it("follows var() fallbacks and the slide's own custom properties", () => {
    const slide = `<html><head><style>
      :root { --title: 'Bebas Neue', sans-serif; }
      h1 { font-family: var(--title); }
      h2 { font-family: var(--nowhere, 'Oswald', sans-serif); }
      h3 { font-family: var(--unknown); }
    </style></head><body></body></html>`;
    expect(run([slide])).toEqual(["Bebas Neue", "Oswald"]);
  });

  it("counts the slide's @font-face only when its file loads in the renderer", () => {
    const slide = `<html><head><style>
      @font-face { font-family: 'Local Brand'; src: url(/brand/fonts/local.woff2); }
      @font-face { font-family: 'Remote Font'; src: url(https://fonts.gstatic.com/x.woff2); }
      @font-face { font-family: 'Via Local'; src: local('Avenir Next'); }
      .a { font-family: 'Local Brand'; }
      .b { font-family: 'Remote Font', serif; }
      .c { font-family: 'Via Local'; }
    </style></head><body></body></html>`;
    expect(run([slide])).toEqual(["Remote Font"]);
  });

  it("reports a brand role that is neither a brand file nor installed (brand.css body)", () => {
    const brand = BRAND_CSS.replace("--font-text: 'Gituar Sans'", "--font-text: 'Graphik'");
    expect(run(["<html><body><p>metin</p></body></html>"], brand)).toEqual(["Graphik"]);
  });

  it("a system role's own Fallback faces stand in for it", () => {
    const brand = `@font-face { font-family: 'Canela Fallback'; src: url(/api/assets/a/content); }
      :root { --font-display: 'Canela', 'Canela Fallback', serif; }`;
    expect(
      run([`<html><body><h1 style="font-family: var(--font-display)">x</h1></body></html>`], brand),
    ).toEqual([]);
    // without the fallback's files it is missing
    expect(
      run(
        [`<html><body><h1 style="font-family: var(--font-display)">x</h1></body></html>`],
        ":root { --font-display: 'Canela', 'Canela Fallback', serif; }",
      ),
    ).toEqual(["Canela"]);
  });

  it("reads SVG font-family attributes and <style> in CDATA", () => {
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="1080" height="1080">
      <style><![CDATA[ .t { font-family: 'Druk Wide', sans-serif; } ]]></style>
      <text class="t">A</text>
      <text font-family="'Avenir Next', sans-serif">B</text>
      <text font-family="Monument Extended">C</text>
    </svg>`;
    expect(run([svg])).toEqual(["Druk Wide", "Monument Extended"]);
  });

  it("reports nothing when this Mac's font list is unknown", () => {
    const slide = `<html><body><p style="font-family: Inter">x</p></body></html>`;
    expect(documentMissingFonts({ slides: [slide], brandCss: "", installed: null })).toEqual([]);
    expect(installedFontNames({ ...MAC, source: "sample" })).toBeNull();
    expect(installedFontNames(undefined)).toBeNull();
  });

  it("splits a family list on top-level commas only", () => {
    expect(parseFamilies(`"A, B", 'C' ,  D  E , serif`)).toEqual(["A, B", "C", "D E", "serif"]);
  });
});

describe("the warning", () => {
  it("is Wecra's message, with what happens to the texts", () => {
    expect(missingFontMessage([])).toBeNull();
    expect(wecraMessage(["X"])).toBe(missingFontMessage(["X"]));
    expect(documentMissingFontMessage(["Inter", "Oswald"])).toBe(
      "Eksik font: Inter, Oswald. Mac'e yükleyin ya da marka kitine ekleyin. Bu yazılar yedek yazı tipiyle çizilir.",
    );
  });

  it("shows over the canvas until Tamam", async () => {
    const message = documentMissingFontMessage(["Inter"]);
    const { rerender } = render(
      <MissingFontsNotice message={message} closeKey="post-1\u0000Inter" />,
    );
    expect(screen.getByRole("status", { name: "Eksik font" }).textContent).toContain(
      "Eksik font: Inter",
    );
    await userEvent.click(screen.getByRole("button", { name: "Tamam" }));
    expect(screen.queryByRole("status", { name: "Eksik font" })).toBeNull();
    rerender(<MissingFontsNotice message={message} closeKey="post-1\u0000Inter" />);
    expect(screen.queryByRole("status", { name: "Eksik font" })).toBeNull();
    // other fonts: shown again
    rerender(
      <MissingFontsNotice
        message={documentMissingFontMessage(["Oswald"])}
        closeKey="post-1\u0000Oswald"
      />,
    );
    expect(screen.getByRole("status", { name: "Eksik font" })).toBeTruthy();
  });
});

describe("an HTML document being edited", () => {
  it("is read again after an edit", async () => {
    const doc = new HtmlDocument([
      {
        width: 1080,
        height: 1350,
        html: `<!doctype html><html><head><link rel="stylesheet" href="/brand/brand.css"></head>
<body><h1 style="position:absolute; left:80px; top:80px; font-family: var(--font-display)">Hasat</h1></body></html>`,
      },
    ]);
    const source = {
      subscribe: doc.subscribe,
      slides: () => Array.from({ length: doc.slideCount }, (_, i) => doc.html(i)),
    };
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    queryClient.setQueryData(fontKeys.installed, MAC);
    function Probe() {
      const families = useDocumentMissingFonts(source, BRAND_CSS);
      return <output>{families.join(",") || "yok"}</output>;
    }
    render(
      <QueryClientProvider client={queryClient}>
        <Probe />
      </QueryClientProvider>,
    );
    expect(screen.getByRole("status").textContent).toBe("yok");
    const key = doc.getSnapshot().slides[0]?.layers[0]?.key as string;
    doc.set([key], { fontFamily: "Oswald" });
    await waitFor(() => expect(screen.getByRole("status").textContent).toBe("Oswald"));
    doc.undo();
    await waitFor(() => expect(screen.getByRole("status").textContent).toBe("yok"));
  });
});
