// Açılış ölçümünün Electron girişi (run.mjs başlatır): Studio'nun derlenmiş ana sürecini
// (out/main/index.js) olduğu gibi yükler — bulut kipi, `studio://` protokolü, sayfa — ve
// penceresini sürer: panodaki postun "Düzenle"sine basar, `studio:open:*` ölçümlerini
// (open-timing.ts) ve sahte bulutun saydığı istekleri toplar, postu kapatır, sıradaki adıma geçer.
//
// Uygulamanın verisi sürücünün verdiği HOME altındadır (gerçek Studio'ya ve verisine dokunulmaz);
// anahtar zinciri sahtedir (`use-mock-keychain`). Pencere görünmez (saydam, odak almaz) ama
// arka plan kısıtlaması kapalıdır: ölçüm görünür bir pencereninki gibidir.
//
//   ACILIS_UYGULAMA   out/main/index.js
//   ACILIS_BULUT      sahte bulutun adresi (sayaçlar için)
//   ACILIS_ADIMLAR    ["ac", "kapat", "ac"] (`sec`: postu seç ve 2 sn bekle, sonra "Düzenle")
//   ACILIS_SONUC      sonuç dosyası (JSON)
//   ACILIS_MUHURLE    "1": yalnızca bulut oturumunu sahte anahtar zinciriyle mühürle, çık
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { app, BrowserWindow, safeStorage } from "electron";

app.commandLine.appendSwitch("use-mock-keychain");
app.commandLine.appendSwitch("disable-renderer-backgrounding");
app.commandLine.appendSwitch("disable-background-timer-throttling");
app.commandLine.appendSwitch("disable-backgrounding-occluded-windows");

const stateDir = join(homedir(), "Library", "Application Support", "Studio");

// (No top-level wait for `ready`: Electron emits it only after this module has evaluated.)
if (process.env.ACILIS_MUHURLE === "1") {
  app.setPath("userData", join(stateDir, "desktop"));
  void app.whenReady().then(async () => {
    const sealed = await safeStorage.encryptStringAsync(`sus_${"o".repeat(43)}`);
    mkdirSync(stateDir, { recursive: true });
    writeFileSync(
      join(stateDir, "desktop-secrets.json"),
      `${JSON.stringify({ "cloud-session": Buffer.from(sealed).toString("base64") }, null, 2)}\n`,
      { mode: 0o600 },
    );
    app.exit(0);
  });
} else {
  // The app's main module evaluates now, before `ready` (it registers the scheme).
  await run();
}

async function run() {
  const steps = JSON.parse(process.env.ACILIS_ADIMLAR ?? '["ac","kapat","ac"]');
  const cloud = process.env.ACILIS_BULUT ?? "";
  const resultFile = process.env.ACILIS_SONUC ?? join(stateDir, "acilis-sonuc.json");
  const results = { steps: [], errors: [] };
  const finish = (code) => {
    writeFileSync(resultFile, `${JSON.stringify(results, null, 2)}\n`);
    app.exit(code);
  };

  // The app's window comes up without taking focus or covering anything.
  const show = BrowserWindow.prototype.show;
  BrowserWindow.prototype.show = function showQuietly() {
    if (this.webContents.getURL().includes("canvas-runner")) return show.call(this);
    this.setOpacity(0);
    this.showInactive();
  };
  app.on("browser-window-created", (_event, window) => {
    window.webContents.setBackgroundThrottling(false);
    window.webContents.once("did-finish-load", () => {
      const url = window.webContents.getURL();
      if (!url.endsWith("/index.html")) return;
      void drive(window).then(
        () => finish(0),
        (error) => {
          results.errors.push(String(error?.stack ?? error));
          finish(1);
        },
      );
    });
  });
  setTimeout(() => {
    results.errors.push("süre doldu (120 sn)");
    finish(1);
  }, 120_000).unref();

  const stats = async (reset) => {
    if (!cloud) return null;
    const res = await fetch(`${cloud}/__istatistik${reset ? "/sifirla" : ""}`);
    return res.json();
  };

  async function drive(window) {
    const js = (code) => window.webContents.executeJavaScript(code, true);
    const until = async (what, code, ms = 30_000) => {
      const deadline = Date.now() + ms;
      for (;;) {
        const value = await js(code);
        if (value) return value;
        if (Date.now() > deadline) throw new Error(`${what}: ${ms} ms içinde olmadı`);
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
    };
    const editButton = `document.querySelector('[aria-label="Post işlemleri"] button[aria-label="Düzenle"]')`;
    await until("pano", `!!${editButton}`, 60_000);
    // The board settles (thumbnails, lists) before the first open.
    await new Promise((resolve) => setTimeout(resolve, 1500));
    let opens = 0;
    for (const step of steps) {
      if (step === "kapat") {
        window.webContents.send("menu:command", "back");
        await until("kapanış", `!document.querySelector('[data-post-workspace]')`, 10_000);
        await new Promise((resolve) => setTimeout(resolve, 1000));
        continue;
      }
      await stats(true);
      if (step === "sec") {
        // The tile is clicked (the preview opens and the post is selected), Düzenle 2 s later.
        await js(
          `document.querySelector('[aria-label="Post işlemleri"]').closest("li").querySelector("[data-media]").click()`,
        );
        await new Promise((resolve) => setTimeout(resolve, 2000));
        await js(
          `document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }))`,
        );
      }
      const clicked = Date.now();
      // The editor warmed while idle (prefetch.ts): when, how long — before this click or not.
      const warm = await js(
        `(() => { const e = performance.getEntriesByName("studio:warm")[0]; return e ? { start: Math.round(e.startTime), ms: Math.round(e.duration), click: Math.round(performance.now()) } : { click: Math.round(performance.now()) }; })()`,
      );
      await js(`${editButton}.click()`);
      opens++;
      await until(
        "tuval hazır",
        `performance.getEntriesByName("studio:open:total", "measure").length > 0`,
        60_000,
      );
      const readyAfter = Date.now() - clicked;
      await until(
        "görseller",
        `performance.getEntriesByName("studio:open:images-in", "measure").length > 0`,
        30_000,
      ).catch(() => null);
      const entries = await js(
        `performance.getEntriesByType("measure").filter((e) => e.name.startsWith("studio:open:")).map((e) => ({ name: e.name.slice(12), ms: Math.round(e.duration) }))`,
      );
      // The marks themselves (page time, ms), for a closer look at one open.
      const marks = await js(
        `performance.getEntriesByType("mark").filter((e) => /^(studio|tmp):/.test(e.name)).map((e) => ({ name: e.name, at: Math.round(e.startTime) }))`,
      );
      const memory = await js(
        "performance.memory ? Math.round(performance.memory.usedJSHeapSize / 1048576) : null",
      );
      results.steps.push({
        step,
        open: opens,
        readyAfter,
        entries,
        network: await stats(false),
        jsHeapMb: memory,
        warm,
        marks,
      });
    }
  }

  const main = process.env.ACILIS_UYGULAMA;
  if (!main) throw new Error("ACILIS_UYGULAMA gerekli");
  // The settings: posts screen, the bench brand, no onboarding (written before the app reads them).
  const settingsFile = join(stateDir, "desktop-settings.json");
  try {
    readFileSync(settingsFile);
  } catch {
    mkdirSync(stateDir, { recursive: true });
    writeFileSync(
      settingsFile,
      `${JSON.stringify(
        {
          hostEnabled: false,
          session: { route: "posts", currentBrandId: process.env.ACILIS_MARKA ?? null },
          onboarding: { completed: true, skipped: false, step: "done" },
        },
        null,
        2,
      )}\n`,
    );
  }
  await import(pathToFileURL(main).href);
}
