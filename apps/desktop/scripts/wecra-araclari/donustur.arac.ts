// run.mjs'nin vitest altında (Wecra motoru ortamında) çalıştırdığı iş: `WECRA_ARAC_IS` ortam
// değişkenindeki JSON dosyası işi tarif eder, sonuç `<out>/_sonuc.json`'a yazılır.
//
//   { "mod": "dosya", "fileKey": "...", "sayfa": "<sayfa adı>", "kareler": [{ "id": "1:2", "ad": "39" }], "out": "..." }
//   { "mod": "pano", "html": "<pano.html yolu>", "gorseller": "<sha1 klasörü>", "out": "..." }
//   { "mod": "tarif", "kaynak": "<kareler.json>", "gorseller": "<sha1 klasörü>", "out": "...", "kareler": ["44"] }
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { decodeMessage } from "@shared/schema/codec";
import { it } from "vitest";
import { BUNDLED_FACES, fonts } from "@/engine/fonts";
import { defaultWecraWorkspace, WecraFiles } from "../../src/main/wecra-files.ts";
import {
  figmaPanosundanKare,
  figmaTarifindenKare,
  type KareTarifi,
  type WecraBelgesi,
  wecraDosyasindanKare,
} from "./cekirdek.ts";

interface DosyaIsi {
  mod: "dosya";
  workspace?: string;
  fileKey: string;
  sayfa: string;
  kareler: { id: string; ad?: string }[];
  out: string;
}
interface PanoIsi {
  mod: "pano";
  html: string;
  gorseller: string;
  out: string;
  ad?: string;
}
interface TarifIsi {
  mod: "tarif";
  /** { kareler: { "<no>": KareTarifi (ad hariç) } } — SVG yolları bu dosyaya göre. */
  kaynak: string;
  gorseller: string;
  out: string;
  kareler?: string[];
}

const INTER = join(
  import.meta.dirname,
  "../../src/renderer/vendor/wecra-editor/src/renderer/src/engine/fonts/InterVariable.ttf",
);

function yaz(out: string, ad: string, b: WecraBelgesi) {
  const dosya = ad.replace(/[^\p{L}\p{N}_-]+/gu, "-");
  writeFileSync(join(out, `${dosya}.wecra`), b.paket);
  if (b.slaytHtml) writeFileSync(join(out, `${dosya}.slide.html`), b.slaytHtml);
  const { paket: _p, slaytHtml: _s, ...rapor } = b;
  writeFileSync(join(out, `${dosya}.katmanlar.json`), `${JSON.stringify(rapor, null, 1)}\n`);
  return { dosya: `${dosya}.wecra`, katman: b.katmanlar.length, ...rapor, katmanlar: undefined };
}

const isYolu = process.env.WECRA_ARAC_IS;

it.runIf(!!isYolu)(
  "wecra aracı",
  async () => {
    const is = JSON.parse(readFileSync(isYolu as string, "utf8")) as DosyaIsi | PanoIsi | TarifIsi;
    mkdirSync(is.out, { recursive: true });
    const ttf = new Uint8Array(readFileSync(INTER));
    fonts.setSource({ list: async () => BUNDLED_FACES, read: async () => ttf });
    const sonuc: unknown[] = [];
    if (is.mod === "dosya") {
      const files = new WecraFiles({
        workspace: is.workspace ?? defaultWecraWorkspace(),
        copies: join(is.out, ".kopyalar"),
      });
      const opened = await files.open(is.fileKey);
      try {
        const page = opened.pages.find((p) => p.id === is.sayfa || p.name === is.sayfa);
        if (!page) throw new Error(`Sayfa yok: ${is.sayfa}`);
        const document = await files.read(opened.copyId, "document");
        decodeMessage(document);
        for (const k of is.kareler) {
          try {
            const b = await wecraDosyasindanKare({
              document,
              pageId: page.id,
              frameId: k.id,
              gorsel: async (sha1) =>
                opened.images.includes(sha1) ? files.read(opened.copyId, `image:${sha1}`) : null,
            });
            sonuc.push({ kare: k.id, ...yaz(is.out, k.ad ?? b.ad, b) });
          } catch (e) {
            sonuc.push({ kare: k.id, hata: (e as Error).message });
          }
        }
      } finally {
        await files.close(opened.copyId);
      }
    } else if (is.mod === "tarif") {
      const kaynak = JSON.parse(readFileSync(is.kaynak, "utf8")) as {
        kareler: Record<string, Omit<KareTarifi, "ad">>;
      };
      for (const [no, t] of Object.entries(kaynak.kareler)) {
        if (is.kareler && !is.kareler.includes(no)) continue;
        try {
          const b = await figmaTarifindenKare({
            tarif: { ...t, ad: no },
            svgOku: (rel) => readFileSync(join(dirname(is.kaynak), rel), "utf8"),
            gorsel: async (sha1) => {
              const p = join(is.gorseller, sha1);
              return existsSync(p) ? new Uint8Array(readFileSync(p)) : null;
            },
          });
          sonuc.push({ kare: no, ...yaz(is.out, no, b) });
        } catch (e) {
          sonuc.push({ kare: no, hata: (e as Error).message });
        }
      }
    } else {
      const html = readFileSync(is.html, "utf8");
      const b = await figmaPanosundanKare({
        html,
        gorsel: async (sha1) => {
          const p = join(is.gorseller, sha1);
          return existsSync(p) ? new Uint8Array(readFileSync(p)) : null;
        },
      });
      sonuc.push(yaz(is.out, is.ad ?? b.ad, b));
    }
    writeFileSync(join(is.out, "_sonuc.json"), `${JSON.stringify(sonuc, null, 1)}\n`);
  },
  300_000,
);
