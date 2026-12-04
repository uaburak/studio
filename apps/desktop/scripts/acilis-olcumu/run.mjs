#!/usr/bin/env node
// Postu "Düzenle"den tuvalin etkileşime hazır olmasına kadar ölçer: Studio'nun derlenmiş hâli
// (önce `pnpm --filter @studio/desktop build`) bulut kipinde, sahte bir bulutun karşısında
// (sahte-bulut.mjs: gecikme + bant genişliği), gerçek boyutlarda bir Wecra postuyla
// (fikstur.arac.ts: 4 × ~2 MB PNG, ~1 MB paket). Gerçek Studio'ya, verisine ve gerçek buluta
// dokunmaz: her koşu kendi geçici HOME'unda, sahte anahtar zinciriyle çalışır.
//
//   node apps/desktop/scripts/acilis-olcumu/run.mjs [--rtt 60] [--mbit 50] [--sunucu 30] \
//     [--tekrar 3] [--uygulama <out>] [--cikti once.json] [--karsilastir once.json]
//
// Senaryolar: (1) temiz profil, ilk açılış ("soğuk"), aynı oturumda kapatıp ikinci açılış;
// (2) uygulama ikinci kez yeniden başlatılınca ilk açılış (profil ve önbellekler aynı); (3) temiz profil, post
// önce seçilir (önizleme), 2 sn sonra "Düzenle".
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { startFakeCloud } from "./sahte-bulut.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const desktop = resolve(here, "../..");
const electron = createRequire(join(desktop, "package.json"))("electron");

function arg(name, fallback) {
  const i = process.argv.indexOf(name);
  return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : fallback;
}

const root = process.env.ACILIS_KOK ?? join(tmpdir(), "studio-acilis-olcumu");
const fixture = join(root, "fikstur");
/** The build measured (`--uygulama <out klasörü>`: a copy kept for a before / after). */
const outDir = resolve(arg("--uygulama", join(desktop, "out")));
const port = Number(arg("--port", "47990"));
const net = {
  rttMs: Number(arg("--rtt", "60")),
  mbit: Number(arg("--mbit", "50")),
  serverMs: Number(arg("--sunucu", "30")),
};

function makeFixture() {
  if (existsSync(join(fixture, "routes.json"))) return;
  mkdirSync(fixture, { recursive: true });
  console.log("fikstür yazılıyor (Wecra motoru)…");
  const out = spawnSync(
    "pnpm",
    ["exec", "vitest", "run", "--config", "scripts/acilis-olcumu/vitest.config.ts"],
    { cwd: desktop, env: { ...process.env, ACILIS_FIKSTUR: fixture }, stdio: "inherit" },
  );
  if (out.status !== 0) throw new Error("fikstür yazılamadı");
}

function electronRun(home, env) {
  return new Promise((resolveRun) => {
    const child = spawn(electron, [join(here, "electron-ana.mjs")], {
      cwd: desktop,
      env: { ...process.env, HOME: home, ...env },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let log = "";
    child.stdout.on("data", (d) => {
      log += d;
    });
    child.stderr.on("data", (d) => {
      log += d;
    });
    const timer = setTimeout(() => child.kill("SIGKILL"), 150_000);
    child.on("exit", (code) => {
      clearTimeout(timer);
      resolveRun({ code, log });
    });
  });
}

async function profile(cloudUrl) {
  const home = mkdtempSync(join(root, "home-"));
  const state = join(home, "Library", "Application Support", "Studio");
  mkdirSync(state, { recursive: true });
  writeFileSync(
    join(state, "cloud-account.json"),
    `${JSON.stringify({
      url: cloudUrl,
      email: "olcum@example.com",
      role: "member",
      userId: "olcum-kullanici",
      workerTokenId: null,
      canvasTokenId: null,
    })}\n`,
  );
  const sealed = await electronRun(home, { ACILIS_MUHURLE: "1" });
  if (sealed.code !== 0) throw new Error(`oturum mühürlenemedi:\n${sealed.log}`);
  return home;
}

async function scenario(home, cloudUrl, steps, label) {
  const result = join(home, `sonuc-${label}.json`);
  const run = await electronRun(home, {
    ACILIS_UYGULAMA: join(outDir, "main/index.js"),
    ACILIS_BULUT: cloudUrl,
    ACILIS_ADIMLAR: JSON.stringify(steps),
    ACILIS_SONUC: result,
    ACILIS_MARKA: "olcum-marka",
  });
  const data = existsSync(result) ? JSON.parse(readFileSync(result, "utf8")) : null;
  if (run.code !== 0 || !data || data.errors.length) {
    console.error(run.log.split("\n").slice(-40).join("\n"));
    throw new Error(`${label}: ${data?.errors?.join("; ") ?? `çıkış ${run.code}`}`);
  }
  return data.steps.filter((s) => s.step !== "kapat");
}

const STAGES = [
  "detail",
  "workspace",
  "open",
  "draft",
  "bundle",
  "images",
  "document",
  "engine",
  "import",
  "styles",
  "ready",
  "total",
  "images-in",
];

const LABEL = {
  detail: "post + sürüm",
  workspace: "düzenleyici kodu + çalışma alanı",
  open: "marka kiti",
  draft: "taslak okuma",
  bundle: ".wecra paketi indirme",
  images: "paket görselleri indirme",
  document: "belge hazır",
  engine: "Wecra motoru + belge yükleme",
  import: "HTML içe aktarma",
  styles: "marka stilleri",
  ready: "son adımlar (özet, salt okunur)",
  total: "TOPLAM: Düzenle → tuval hazır",
  "images-in": "tüm görseller tuvalde (Düzenle'den)",
};

/** The scenarios' opens, one list per column (each repetition adds one). */
function columns(results) {
  const runs = results.runs ?? [];
  return [
    { name: "soğuk ilk açılış", steps: runs.map((r) => r.cold[0]) },
    { name: "ikinci açılış", steps: runs.map((r) => r.cold[1]) },
    { name: "yeniden başlatınca", steps: runs.map((r) => r.restart[0]) },
    { name: "önizleme + Düzenle", steps: runs.map((r) => r.preview[0]) },
  ];
}

function median(values) {
  const v = values.filter((x) => typeof x === "number").sort((a, b) => a - b);
  if (v.length === 0) return undefined;
  const mid = Math.floor(v.length / 2);
  return v.length % 2 ? v[mid] : Math.round((v[mid - 1] + v[mid]) / 2);
}

/** A stage's median over a column's opens (undefined: never reached). */
const value = (col, stage) =>
  median((col?.steps ?? []).map((s) => s?.entries.find((e) => e.name === stage)?.ms));

function traffic(col) {
  const steps = (col?.steps ?? []).filter((s) => s?.network);
  if (steps.length === 0) return "–";
  const requests = median(steps.map((s) => s.network.requests));
  const mb = median(steps.map((s) => s.network.bytes)) / 1048576;
  return `${requests} istek, ${mb.toFixed(1)} MB`;
}

function table(results, before) {
  const cols = columns(results);
  const prev = before ? columns(before) : null;
  const cell = (v, b) => {
    if (!prev) return v === undefined ? "–" : `${v}`;
    if (v === undefined && b === undefined) return "–";
    return `${b ?? "–"} → ${v ?? "–"}`;
  };
  const lines = [`| aşama (ms, medyan) | ${cols.map((c) => c.name).join(" | ")} |`];
  lines.push(`|---|${cols.map(() => "---:").join("|")}|`);
  for (const stage of STAGES) {
    if (
      cols.every((c, i) => value(c, stage) === undefined && value(prev?.[i], stage) === undefined)
    )
      continue;
    lines.push(
      `| ${LABEL[stage]} | ${cols
        .map((c, i) => cell(value(c, stage), prev ? value(prev[i], stage) : undefined))
        .join(" | ")} |`,
    );
  }
  lines.push(
    `| bulut trafiği | ${cols
      .map((c, i) => (prev ? `${traffic(prev[i])} → ${traffic(c)}` : traffic(c)))
      .join(" | ")} |`,
  );
  return lines.join("\n");
}

async function main() {
  // `--tablo sonra.json [--karsilastir once.json]`: the table of runs already made, nothing run.
  const saved = arg("--tablo", null);
  if (saved) {
    const before = arg("--karsilastir", null);
    const load = (file) => JSON.parse(readFileSync(file, "utf8"));
    console.log(table(load(saved), before ? load(before) : null));
    return;
  }
  mkdirSync(root, { recursive: true });
  if (!existsSync(join(outDir, "main/index.js")))
    throw new Error("Önce derle: pnpm --filter @studio/desktop build");
  makeFixture();
  const cloud = await startFakeCloud({ fixture, port, ...net });
  console.log(
    `sahte bulut ${cloud.url} · RTT ${net.rttMs} ms · sunucu ${net.serverMs} ms · ${net.mbit} Mbit/s`,
  );
  const homes = [];
  const times = Number(arg("--tekrar", "1"));
  try {
    const runs = [];
    for (let i = 0; i < times; i++) {
      const home = await profile(cloud.url);
      homes.push(home);
      const cold = await scenario(home, cloud.url, ["ac", "kapat", "ac"], "soguk");
      // Two restarts: the second shows what is kept between starts (caches, compiled code).
      await scenario(home, cloud.url, ["ac"], "yeniden-1");
      const restart = await scenario(home, cloud.url, ["ac"], "yeniden-2");
      const home2 = await profile(cloud.url);
      homes.push(home2);
      const preview = await scenario(home2, cloud.url, ["sec"], "onizleme");
      runs.push({ cold, restart, preview });
      console.log(`koşu ${i + 1}/${times} bitti`);
    }
    const results = { net, runs };
    const before = arg("--karsilastir", null);
    console.log(`\n${table(results, before ? JSON.parse(readFileSync(before, "utf8")) : null)}\n`);
    const out = arg("--cikti", null);
    if (out) writeFileSync(out, `${JSON.stringify(results, null, 2)}\n`);
  } finally {
    await cloud.close();
    if (!process.argv.includes("--profili-tut"))
      for (const home of homes) rmSync(home, { recursive: true, force: true });
  }
}

await main();
