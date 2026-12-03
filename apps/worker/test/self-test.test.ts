import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, inject, it } from "vitest";
import { runSelfTest, type SelfTestReport, selfTestLines } from "../src/self-test.ts";

const tmp = () => mkdtempSync(path.join(tmpdir(), "self-test-"));
const chromiumOk = inject("chromiumAvailable") && process.env.STUDIO_SKIP_RENDER !== "1";

const check = (r: SelfTestReport, id: string) => r.checks.find((c) => c.id === id);

describe("selfTestLines", () => {
  it("logs every check and, when a critical one failed, why the worker stops", () => {
    const report: SelfTestReport = {
      ok: false,
      failed: ["ffmpeg"],
      totalMs: 1200,
      checks: [
        { id: "chromium", ok: true, critical: true, detail: "159; DejaVu Sans (31)", ms: 900 },
        { id: "ffmpeg", ok: false, critical: true, detail: "ffmpeg bulunamadı", ms: 1 },
        { id: "frames", ok: false, critical: false, detail: "cihaz çerçeveleri yok", ms: 1 },
      ],
    };
    const lines = selfTestLines(report);
    expect(lines.map((l) => l.level)).toEqual(["info", "error", "warn", "error"]);
    expect(lines.at(-1)?.line).toContain("BAŞARISIZ (ffmpeg)");
    expect(lines.at(-1)?.line).toContain("iş almadan kapanıyor");
  });
});

describe("runSelfTest", () => {
  it("fails, critically, when the state folder cannot be written", async () => {
    const file = path.join(tmp(), "not-a-folder");
    writeFileSync(file, "x");
    const report = await runSelfTest({
      stateDir: path.join(file, "state"),
      fontsDir: path.join(tmp(), "fonts"),
      linux: false,
      env: { STUDIO_FFMPEG_BIN: "/nonexistent/ffmpeg" },
      timeoutMs: 30_000,
    });
    expect(report.ok).toBe(false);
    expect(report.failed).toContain("state");
    // A missing ffmpeg is critical too: Reels could not be made.
    expect(report.failed).toContain("ffmpeg");
    expect(check(report, "ffmpeg")?.detail).toContain("ffmpeg bulunamadı");
    // GSAP is inside the worker bundle (or its package in development).
    expect(check(report, "gsap")?.ok).toBe(true);
  });

  it.runIf(chromiumOk)(
    "draws the Turkish sample with a real font and tells an installed family from a fallback",
    async () => {
      const ok = await runSelfTest({
        stateDir: tmp(),
        fontsDir: path.join(tmp(), "fonts"),
        linux: false,
        env: { STUDIO_FFMPEG_BIN: "/nonexistent/ffmpeg" },
        timeoutMs: 30_000,
      });
      expect(check(ok, "chromium")).toMatchObject({ ok: true, critical: true });
      expect(check(ok, "chromium")?.detail).toMatch(/Türkçe metin: .+\(\d+\)/);
      expect(check(ok, "fonts-dir")?.ok).toBe(true);

      const missing = await runSelfTest({
        stateDir: tmp(),
        fontsDir: path.join(tmp(), "fonts"),
        linux: false,
        expectFamily: "Studio Hiç Yüklenmemiş Font",
        env: { STUDIO_FFMPEG_BIN: "/nonexistent/ffmpeg" },
        timeoutMs: 30_000,
      });
      expect(missing.failed).toContain("chromium");
      expect(check(missing, "chromium")?.detail).toContain(
        '"Studio Hiç Yüklenmemiş Font" ile çizilmesi gereken Türkçe metin',
      );
    },
  );
});
