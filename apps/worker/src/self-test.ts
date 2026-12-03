/**
 * The cloud worker's self-test (bulut worker'ı, 2026-12-04): run when the container starts, before
 * the worker connects to the Hub, so a broken image never takes a job it cannot finish. Also the
 * image's smoke test in CI (`node dist/main.js --self-test --full`).
 *
 * Checks (a critical one failing stops the worker with a clear error; the others are logged):
 * - state     the state folder (outbox, caches) is writable                      critical
 * - fonts     fontconfig knows fonts with Turkish letters (Linux)                  critical
 * - fonts-dir the brand font folder is writable (cloud-fonts.ts)                  warning
 * - chromium  headless Chromium starts and draws Turkish text with a real font    critical
 *             (and, with `expectFamily`, with exactly that installed family)
 * - ffmpeg    ffmpeg runs and encodes H.264 (Reels)                               critical
 * - gsap      GSAP's browser build is in the bundle (Reels compositions)          critical
 * - agent     the chat skills and the curated reference folder                    warning
 * - frames    Apple's device frames in the image                                  warning
 * - post / reel (`full` only): a 1080×1350 post through the renderer, a 1 s Reels MP4 through
 *             the frame capturer and the encoder (written to `outDir`).            critical
 */
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { generateBrandCss, parseBrandTokens } from "@studio/design-kit/brand";
import { DEVICE_FRAMES } from "@studio/design-kit/device-frames";
import {
  CHROMIUM_ARGS,
  createMemoryResolver,
  createRenderer,
  VIRTUAL_ORIGIN,
} from "@studio/design-kit/render";
import { chromium } from "playwright-core";
import { findSkillsDir } from "./chat/skills.ts";
import { deviceFrames } from "./device-frames.ts";
import {
  drawnWith,
  type PlatformFont,
  platformFontsOf,
  TURKISH_SAMPLE,
} from "./fonts/platform-fonts.ts";
import { NEUTRAL_TOKENS } from "./generate/brand.ts";
import { findRepoReferencesDir } from "./generate/craft/references.ts";
import { gsapSource } from "./video/compose/gsap-source.ts";
import {
  buildToolEnv,
  createNodeFfmpegRunner,
  encodeReel,
  findExecutable,
  probeMedia,
  resolveFfmpegBin,
} from "./video/ffmpeg.ts";
import { createPlaywrightReelFrameCapturer } from "./video/render-reel.ts";

export type SelfTestId =
  | "state"
  | "fonts"
  | "fonts-dir"
  | "chromium"
  | "ffmpeg"
  | "gsap"
  | "agent"
  | "frames"
  | "post"
  | "reel";

export interface SelfTestCheck {
  id: SelfTestId;
  ok: boolean;
  /** A failing critical check stops the worker before it takes a job. */
  critical: boolean;
  /** Turkish, one line. */
  detail: string;
  ms: number;
}

export interface SelfTestReport {
  ok: boolean;
  checks: SelfTestCheck[];
  /** Critical checks that failed. */
  failed: SelfTestId[];
  totalMs: number;
}

export interface SelfTestOptions {
  stateDir: string;
  /** The brand font folder fontconfig reads (cloud-fonts.ts). */
  fontsDir: string;
  env?: NodeJS.ProcessEnv;
  /** Linux (fontconfig) checks; default: on Linux. */
  linux?: boolean;
  /** An installed family that must draw the Turkish sample (the image's smoke test puts one in). */
  expectFamily?: string;
  /** Also a post and a short Reels video (the image's smoke test). */
  full?: boolean;
  /** Where `full` writes `post.jpg` and `reel.mp4` (default: a temporary folder, removed). */
  outDir?: string;
  /** Per-check limit (ms, default 60 000). */
  timeoutMs?: number;
}

class CheckFailed extends Error {}

const fail = (message: string): never => {
  throw new CheckFailed(message);
};

function withTimeout<T>(p: Promise<T>, ms: number, what: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(
      () => reject(new CheckFailed(`${what} ${Math.round(ms / 1000)} sn içinde bitmedi`)),
      ms,
    );
    timer.unref?.();
    p.then(
      (v) => {
        clearTimeout(timer);
        resolve(v);
      },
      (e) => {
        clearTimeout(timer);
        reject(e);
      },
    );
  });
}

function execText(bin: string, args: string[], env: NodeJS.ProcessEnv): Promise<string> {
  return new Promise<string>((resolve, reject) => {
    execFile(
      bin,
      args,
      { timeout: 20_000, maxBuffer: 4 * 1024 * 1024, env: buildToolEnv(env) },
      (error, stdout) => (error ? reject(error) : resolve(String(stdout))),
    );
  });
}

/** Families the glyph counts came from, most glyphs first: `DejaVu Sans (38)`. */
export function describeFonts(fonts: readonly PlatformFont[]): string {
  return [...fonts]
    .sort((a, b) => b.glyphCount - a.glyphCount)
    .map((f) => `${f.familyName} (${f.glyphCount})`)
    .join(", ");
}

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

async function checkChromium(o: SelfTestOptions): Promise<string> {
  const browser = await chromium.launch({ headless: true, args: [...CHROMIUM_ARGS] });
  try {
    const context = await browser.newContext({ javaScriptEnabled: false, locale: "tr-TR" });
    await context.route("**/*", (route) =>
      route.request().url().startsWith(VIRTUAL_ORIGIN)
        ? route.fulfill({
            status: 200,
            headers: { "content-type": "text/html; charset=utf-8" },
            body: `<!doctype html><meta charset="utf-8"><body style="margin:0">
<p id="tr" style="font:48px sans-serif">${esc(TURKISH_SAMPLE)}</p>
<p id="helv" style="font:48px 'Helvetica Neue', sans-serif">${esc(TURKISH_SAMPLE)}</p>
${o.expectFamily ? `<p id="brand" style="font:48px '${esc(o.expectFamily)}', monospace">${esc(TURKISH_SAMPLE)}</p>` : ""}
</body>`,
          })
        : route.abort("blockedbyclient"),
    );
    const page = await context.newPage();
    await page.goto(`${VIRTUAL_ORIGIN}/self-test.html`, { waitUntil: "load" });
    const base = await platformFontsOf(page, "#tr");
    if (base.length === 0 || base.every((f) => f.glyphCount === 0))
      fail("Türkçe metin hiçbir fontla çizilmedi");
    if (base.some((f) => /last ?resort/i.test(f.familyName)))
      fail(`Türkçe harfler için font yok: ${describeFonts(base)}`);
    const helv = await platformFontsOf(page, "#helv");
    let detail = `${browser.version()}; Türkçe metin: ${describeFonts(base)}; Helvetica Neue yerine: ${describeFonts(helv)}`;
    if (o.expectFamily) {
      const brand = await platformFontsOf(page, "#brand");
      if (!drawnWith(brand, o.expectFamily))
        fail(`"${o.expectFamily}" ile çizilmesi gereken Türkçe metin: ${describeFonts(brand)}`);
      detail += `; "${o.expectFamily}": ${describeFonts(brand)}`;
    }
    await context.close();
    return detail;
  } finally {
    await browser.close().catch(() => undefined);
  }
}

async function checkFfmpeg(env: NodeJS.ProcessEnv): Promise<string> {
  const bin = resolveFfmpegBin(env) ?? fail("ffmpeg bulunamadı (STUDIO_FFMPEG_BIN / PATH)");
  const run = createNodeFfmpegRunner(bin, buildToolEnv(env));
  const version = await run(["-hide_banner", "-version"]);
  await run([
    "-hide_banner",
    "-v",
    "error",
    "-f",
    "lavfi",
    "-i",
    "color=c=white:s=64x64:d=0.2",
    "-c:v",
    "libx264",
    "-pix_fmt",
    "yuv420p",
    "-f",
    "null",
    "-",
  ]);
  const first = new TextDecoder().decode(version.stdout).split("\n")[0]?.trim();
  return `${first || bin}; H.264 kodlama çalışıyor`;
}

async function checkPost(outDir: string): Promise<string> {
  const tokens = parseBrandTokens(NEUTRAL_TOKENS);
  const { css } = generateBrandCss(tokens);
  const renderer = createRenderer({ resolver: createMemoryResolver({ "/brand/brand.css": css }) });
  try {
    const html = `<!doctype html><html lang="tr"><head><meta charset="utf-8"><link rel="stylesheet" href="/brand/brand.css"></head>
<body><div data-artboard style="width:1080px;height:1350px;padding:96px">
<h1 class="ts-headline">${esc(TURKISH_SAMPLE)}</h1>
<p class="ts-body" style="margin-top:48px">Bulut worker'ı öz sınaması · ğüşıöç ĞÜŞİÖÇ</p>
</div></body></html>`;
    const res = await renderer.render({ html, width: 1080, height: 1350, formats: ["jpeg"] });
    if (!res.jpeg || res.jpeg.byteLength < 5_000) fail("post render edilemedi (boş JPEG)");
    if (res.network.missing.length > 0) fail(`eksik dosya: ${res.network.missing.join(", ")}`);
    await writeFile(path.join(outDir, "post.jpg"), res.jpeg as Uint8Array);
    return `1080×1350 JPEG, ${Math.round((res.jpeg as Uint8Array).byteLength / 1024)} KB, ${res.timings.totalMs} ms`;
  } finally {
    await renderer.close();
  }
}

async function checkReel(outDir: string, env: NodeJS.ProcessEnv): Promise<string> {
  const bin = resolveFfmpegBin(env) ?? fail("ffmpeg bulunamadı");
  const gsap = await gsapSource();
  const html = `<!doctype html><html lang="tr"><head><meta charset="utf-8">
<style>html,body{margin:0;width:1080px;height:1920px;background:#2F5D50;color:#fff;font-family:sans-serif}
#t{position:absolute;left:96px;top:820px;font-size:96px;font-weight:700}</style>
<script>${gsap.replace(/<\/script/gi, "<\\/script")}</script></head>
<body><div id="t">${esc("Çağrı İşığı Öğün")}</div>
<script>
const tl = gsap.timeline({ paused: true });
tl.from("#t", { y: 120, opacity: 0, duration: 0.6, ease: "power3.out" });
window.__seek = (s) => tl.seek(s, false);
</script></body></html>`;
  const capture = createPlaywrightReelFrameCapturer();
  const outPath = path.join(outDir, "reel.mp4");
  const ffmpeg = createNodeFfmpegRunner(bin, buildToolEnv(env));
  const controller = new AbortController();
  await encodeReel({
    frames: capture({
      html,
      width: 1080,
      height: 1920,
      fps: 30,
      durationMs: 1_000,
      transparent: false,
      resolver: { resolve: async () => null },
      signal: controller.signal,
    }),
    frameFormat: "jpeg",
    durationMs: 1_000,
    outPath,
    ffmpeg,
  });
  const probe = await probeMedia(ffmpeg, outPath);
  if (!probe.hasVideo || probe.width !== 1080 || probe.height !== 1920)
    fail(`Reels videosu beklenen 1080×1920 değil (${probe.width}×${probe.height})`);
  if (probe.durationMs === null || Math.abs(probe.durationMs - 1_000) > 150)
    fail(`Reels süresi ${probe.durationMs} ms (beklenen ~1000)`);
  return `1080×1920 MP4, ${probe.durationMs} ms, ses: ${probe.hasAudio ? "var" : "yok"}`;
}

export async function runSelfTest(options: SelfTestOptions): Promise<SelfTestReport> {
  const env = options.env ?? process.env;
  const linux = options.linux ?? process.platform === "linux";
  const limit = options.timeoutMs ?? 60_000;
  const checks: SelfTestCheck[] = [];
  const t0 = Date.now();
  const run = async (
    id: SelfTestId,
    critical: boolean,
    fn: () => Promise<string>,
  ): Promise<boolean> => {
    const start = Date.now();
    try {
      const detail = await withTimeout(fn(), limit, id);
      checks.push({ id, ok: true, critical, detail, ms: Date.now() - start });
      return true;
    } catch (error) {
      const message = (error as Error).message.split("\n")[0]?.slice(0, 400) ?? String(error);
      checks.push({ id, ok: false, critical, detail: message, ms: Date.now() - start });
      return false;
    }
  };

  await run("state", true, async () => {
    await mkdir(options.stateDir, { recursive: true });
    const probe = path.join(options.stateDir, `.self-test-${randomUUID()}`);
    await writeFile(probe, "ok");
    await rm(probe, { force: true });
    return `${options.stateDir} yazılabilir`;
  });
  await run("fonts", linux, async () => {
    if (!linux) return "macOS: fontları CoreText bulur (fontconfig denetimi yalnızca Linux'ta)";
    const fcList =
      findExecutable(["fc-list"], env) ?? fail("fc-list yok (fontconfig kurulu değil)");
    // ğ ı İ ş: Latin Extended-A, the letters a Latin-only font lacks.
    const out = await execText(fcList, [":charset=11f 130 131 15f", "family"], env);
    const families = [...new Set(out.split("\n").map((l) => l.split(",")[0]?.trim()))].filter(
      Boolean,
    );
    if (families.length === 0) fail("Türkçe harfleri (ğ ı İ ş) içeren font yok");
    return `Türkçe harfli ${families.length} aile: ${families.slice(0, 6).join(", ")}`;
  });
  await run("fonts-dir", false, async () => {
    await mkdir(options.fontsDir, { recursive: true });
    const probe = path.join(options.fontsDir, `.self-test-${randomUUID()}`);
    await writeFile(probe, "ok");
    await rm(probe, { force: true });
    const files = await readdir(options.fontsDir, { recursive: true }).catch(() => []);
    return `${options.fontsDir} yazılabilir (${files.length} dosya)`;
  });
  await run("chromium", true, () => checkChromium(options));
  await run("ffmpeg", true, () => checkFfmpeg(env));
  await run("gsap", true, async () => {
    const source = await gsapSource();
    if (source.length < 10_000) fail("GSAP kaynağı eksik");
    return `GSAP ${Math.round(source.length / 1024)} KB (pakette)`;
  });
  await run("agent", false, async () => {
    const skills = findSkillsDir(undefined, env.STUDIO_SKILLS_DIR?.trim() || undefined);
    if (!skills) fail("agent/skills bulunamadı (sohbet becerileri yok)");
    const names = (await readdir(skills as string, { withFileTypes: true }))
      .filter((d) => d.isDirectory())
      .map((d) => d.name);
    const refs = findRepoReferencesDir();
    return `beceriler: ${names.join(", ") || "yok"}; referans klasörü: ${refs ?? "yok"}`;
  });
  await run("frames", false, async () => {
    const library = deviceFrames(env);
    if (library.available.length === 0)
      fail("cihaz çerçeveleri imajda yok (DEVICE_FRAMES_MISSING: çerçeveli tasarım yapılmaz)");
    return `${library.available.length}/${DEVICE_FRAMES.length} cihaz çerçevesi (${library.dir})`;
  });
  if (options.full) {
    const outDir =
      options.outDir ?? path.join(tmpdir(), `studio-self-test-${randomUUID().slice(0, 8)}`);
    await mkdir(outDir, { recursive: true });
    try {
      await run("post", true, () => checkPost(outDir));
      await run("reel", true, () => checkReel(outDir, env));
    } finally {
      if (!options.outDir && existsSync(outDir)) await rm(outDir, { recursive: true, force: true });
    }
  }
  const failed = checks.filter((c) => c.critical && !c.ok).map((c) => c.id);
  return { ok: failed.length === 0, checks, failed, totalMs: Date.now() - t0 };
}

/** One log line per check (Turkish), then the summary. */
export function selfTestLines(
  report: SelfTestReport,
): { level: "info" | "warn" | "error"; line: string }[] {
  const out = report.checks.map((c) => ({
    level: c.ok ? ("info" as const) : c.critical ? ("error" as const) : ("warn" as const),
    line: `öz sınama ${c.ok ? "✓" : "✗"} ${c.id} (${c.ms} ms): ${c.detail}`,
  }));
  out.push(
    report.ok
      ? { level: "info", line: `öz sınama geçti (${report.totalMs} ms)` }
      : {
          level: "error",
          line: `öz sınama BAŞARISIZ (${report.failed.join(", ")}): bulut worker'ı iş almadan kapanıyor. İmaj eksik kurulmuş; apps/cloud-worker/README.md → "Sorun giderme".`,
        },
  );
  return out;
}
