#!/usr/bin/env node
// Wecra araçları: post karelerini düzenlenebilir Wecra belgelerine (`.wecra`) çevirir (cekirdek.ts).
// Wecra'nın kodu vendored olmalı (`node apps/desktop/scripts/vendor-wecra.mjs`); dönüştürme
// vitest altında, Wecra motoruyla çalışır (vitest.config.ts, donustur.arac.ts).
//
//   # Sahibin Wecra dosyasındaki kareler (Wecra'nın dosyası yalnızca okunur, önce kopyalanır):
//   node apps/desktop/scripts/wecra-araclari/run.mjs dosya --file <fileKey> --sayfa "<sayfa adı>" \
//        --kareler 39=<kare id>,38=<kare id> --out <marka-paketi>/<marka>/wecra
//
//   # Pano izleyici: Figma'da kareyi seç, ⌘C; araç panoyu görür, belgeye çevirir, sıradakine geç.
//   node apps/desktop/scripts/wecra-araclari/run.mjs pano --marka "<etiket>" --out <marka-paketi>/<marka>/wecra \
//        --gorseller <marka-paketi>/<marka>/figma-gorseller [--beklenen 12,11,10]
//
//   # Kaydedilmiş bir pano içeriğini yeniden çevir:
//   node apps/desktop/scripts/wecra-araclari/run.mjs pano-donustur --html <dosya.html> --out … --gorseller …
//
//   # Pano yokken: Figma MCP tasarım bağlamından yazılmış kare tarifleri (kareler.json; SVG'ler yanında):
//   node apps/desktop/scripts/wecra-araclari/run.mjs tarif --kaynak <…>/wecra-kaynak/kareler.json \
//        --out <marka-paketi>/<marka>/wecra --gorseller <marka-paketi>/<marka>/figma-gorseller [--kareler 12,11]
//
// Pano yalnızca okunur (macOS NSPasteboard, `osascript`): saniyede iki kez `changeCount`a bakılır,
// içerik yalnızca değiştiğinde ve içinde Figma katmanı (`(figma)…(/figma)`) varsa okunur. Görsel
// baytları panoda yoktur: `--gorseller` klasöründe SHA-1 adıyla bulunmalıdır (Figma MCP
// `download_assets` rawImages; imageHash = SHA-1). Eksik görsel raporlanır, belge yine yazılır.
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const desktop = resolve(here, "../..");

function arg(name, fallback) {
  const i = process.argv.indexOf(name);
  return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : fallback;
}

/** `39=6291513:312,38=…` → [{ ad, id }]. */
export function karelerOku(text) {
  return String(text ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean)
    .map((s) => {
      const [ad, id] = s.includes("=") ? s.split("=") : [undefined, s];
      return { ...(ad ? { ad: ad.trim() } : {}), id: id.trim() };
    });
}

/** Panoda Figma (ya da Wecra) katmanı var mı. */
export function figmaPanosuMu(html) {
  return !!html && /\(figma\)[A-Za-z0-9+/=]{16,}\(\/figma\)/.test(html);
}

/** İşi vitest altında (Wecra motoru) çalıştırır, sonuç listesini döndürür. */
function calistir(is) {
  if (!existsSync(join(desktop, "src/renderer/vendor/wecra-editor/VERSION.json"))) {
    throw new Error(
      "Wecra kodu yok: önce `node apps/desktop/scripts/vendor-wecra.mjs` çalıştır (DesignerV2'den kopyalar).",
    );
  }
  mkdirSync(is.out, { recursive: true });
  const isYolu = join(tmpdir(), `wecra-arac-${process.pid}-${Date.now()}.json`);
  writeFileSync(isYolu, JSON.stringify(is));
  const r = spawnSync(
    "npx",
    ["vitest", "run", "--config", "scripts/wecra-araclari/vitest.config.ts"],
    { cwd: desktop, env: { ...process.env, WECRA_ARAC_IS: isYolu }, encoding: "utf8" },
  );
  const sonuc = join(is.out, "_sonuc.json");
  if (r.status !== 0 || !existsSync(sonuc)) {
    throw new Error(
      `Dönüştürme başarısız:\n${(r.stdout ?? "").slice(-2000)}${(r.stderr ?? "").slice(-2000)}`,
    );
  }
  return JSON.parse(readFileSync(sonuc, "utf8"));
}

function satir(etiket, r) {
  if (r.hata) return `${etiket} ✗ ${r.hata}`;
  const eksik = r.eksikGorseller?.length ? `, ${r.eksikGorseller.length} eksik görsel` : "";
  return `${etiket} ${r.ad} ✓ (${r.katman} katman${eksik}) → ${r.dosya}`;
}

/** macOS panosu: değişim sayacı ve (varsa) HTML içeriği. Yalnızca okur. */
function pano(icerikDe) {
  const js = icerikDe
    ? 'ObjC.import("AppKit");var pb=$.NSPasteboard.generalPasteboard;var h=pb.stringForType("public.html");JSON.stringify({c:Number(pb.changeCount),html:h.isNil()?null:h.js})'
    : 'ObjC.import("AppKit");JSON.stringify({c:Number($.NSPasteboard.generalPasteboard.changeCount)})';
  const out = execFileSync("osascript", ["-l", "JavaScript", "-e", js], {
    encoding: "utf8",
    maxBuffer: 256 * 1024 * 1024,
  });
  return JSON.parse(out);
}

async function izle() {
  const marka = arg("--marka", "Kare");
  const out = resolve(arg("--out", "."));
  const gorseller = resolve(arg("--gorseller", join(out, "../figma-gorseller")));
  const beklenen = new Set(
    String(arg("--beklenen", ""))
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean),
  );
  const ham = join(out, "../figma-pano");
  mkdirSync(ham, { recursive: true });
  console.log(`Pano izleniyor (${marka}). Figma'da bir kare seç, ⌘C. Bitirmek için Ctrl+C.`);
  if (beklenen.size) console.log(`Beklenen kareler: ${[...beklenen].join(", ")}`);
  let son = pano(false).c;
  let sira = 0;
  for (;;) {
    await new Promise((r) => setTimeout(r, 500));
    let c;
    try {
      c = pano(false).c;
    } catch {
      continue;
    }
    if (c === son) continue;
    son = c;
    const { html } = pano(true);
    if (!figmaPanosuMu(html)) continue;
    const dosya = join(ham, `pano-${Date.now()}-${++sira}.html`);
    writeFileSync(dosya, html);
    process.stdout.write(`${marka}: pano alındı, çevriliyor… `);
    try {
      const [r] = calistir({ mod: "pano", html: dosya, gorseller, out });
      console.log(satir(marka, r));
      if (r?.ad) beklenen.delete(r.ad);
      if (beklenen.size) console.log(`  Kalan: ${[...beklenen].join(", ")}`);
      else if (process.argv.includes("--beklenen")) console.log("  Hepsi tamam.");
    } catch (e) {
      console.log(`✗ ${e.message}`);
    }
  }
}

async function main() {
  const komut = process.argv[2];
  if (komut === "dosya") {
    const out = resolve(arg("--out", "."));
    const sonuc = calistir({
      mod: "dosya",
      fileKey: arg("--file", ""),
      sayfa: arg("--sayfa", ""),
      kareler: karelerOku(arg("--kareler", "")),
      out,
      ...(arg("--workspace") ? { workspace: arg("--workspace") } : {}),
    });
    for (const r of sonuc) console.log(satir(arg("--sayfa", ""), r));
    return;
  }
  if (komut === "tarif") {
    const out = resolve(arg("--out", "."));
    const only = arg("--kareler", "");
    const sonuc = calistir({
      mod: "tarif",
      kaynak: resolve(arg("--kaynak", "")),
      gorseller: resolve(arg("--gorseller", join(out, "../figma-gorseller"))),
      out,
      ...(only ? { kareler: only.split(",").map((s) => s.trim()) } : {}),
    });
    for (const r of sonuc) console.log(satir("Tarif", r));
    return;
  }
  if (komut === "pano-donustur") {
    const out = resolve(arg("--out", "."));
    const [r] = calistir({
      mod: "pano",
      html: resolve(arg("--html", "")),
      gorseller: resolve(arg("--gorseller", join(out, "../figma-gorseller"))),
      out,
      ...(arg("--ad") ? { ad: arg("--ad") } : {}),
    });
    console.log(satir("Pano", r));
    return;
  }
  if (komut === "pano") return izle();
  console.log("Kullanım: run.mjs dosya|pano|pano-donustur … (dosyanın başındaki açıklamaya bak)");
  process.exit(1);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((e) => {
    console.error(e instanceof Error ? e.message : String(e));
    process.exit(1);
  });
}
