/**
 * The cloud worker as a process (`src/main.ts`, the container's command): what Cloudflare sees.
 * - Idle: with nothing to do for STUDIO_IDLE_EXIT_S the process exits by itself with code 0, so
 *   the container stops and billing stops (the 5-minute rule, here with 1 s).
 * - A broken image: the self-test fails and the process exits with code 1 BEFORE it connects to
 *   the Hub, so no job is taken.
 * Nothing listens on the API address: no request leaves the machine.
 */
import { spawn } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, inject, it } from "vitest";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const tsx = path.join(root, "node_modules", ".bin", "tsx");

function runWorker(
  env: Record<string, string>,
  timeoutMs: number,
): Promise<{ code: number | null; out: string; ms: number }> {
  return new Promise((resolve) => {
    const t0 = Date.now();
    const child = spawn(tsx, ["src/main.ts"], {
      cwd: root,
      env: {
        PATH: process.env.PATH ?? "",
        HOME: process.env.HOME ?? tmpdir(),
        STUDIO_WORKER_PROFILE: "cloud",
        STUDIO_WORKER_ID: "cloud-test",
        STUDIO_WORKER_TOKEN: "swt_test_only",
        // Port 9 (discard): nothing answers, nothing leaves the machine.
        STUDIO_API_URL: "http://127.0.0.1:9",
        STUDIO_STATE_DIR: mkdtempSync(path.join(tmpdir(), "cloud-proc-")),
        STUDIO_RECONNECT_BASE_MS: "200",
        STUDIO_RECONNECT_MAX_MS: "500",
        ...env,
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let out = "";
    child.stdout.on("data", (d) => {
      out += String(d);
    });
    child.stderr.on("data", (d) => {
      out += String(d);
    });
    const killer = setTimeout(() => child.kill("SIGKILL"), timeoutMs);
    child.on("exit", (code) => {
      clearTimeout(killer);
      resolve({ code, out, ms: Date.now() - t0 });
    });
  });
}

describe("cloud worker process", () => {
  it("exits by itself (code 0) after STUDIO_IDLE_EXIT_S without work: the container stops", async () => {
    const res = await runWorker({ STUDIO_IDLE_EXIT_S: "1", STUDIO_SELF_TEST: "0" }, 25_000);
    expect(res.out).toContain("idle exit after 1 s without work");
    expect(res.out).toMatch(/idle for \d+ s: handing back running jobs, then exiting/);
    expect(res.code).toBe(0);
  }, 30_000);

  it.runIf(inject("chromiumAvailable"))(
    "stops with code 1 before connecting when the self-test fails (no job is taken)",
    async () => {
      const res = await runWorker(
        { STUDIO_IDLE_EXIT_S: "300", STUDIO_FFMPEG_BIN: "/nonexistent/ffmpeg" },
        40_000,
      );
      expect(res.out).toContain("öz sınama ✗ ffmpeg");
      expect(res.out).toContain("öz sınama BAŞARISIZ (ffmpeg)");
      expect(res.code).toBe(1);
      // It never got as far as the Hub.
      expect(res.out).not.toMatch(/connecting|connected to the hub|hub connection/i);
      expect(res.out).not.toContain("idle exit after");
    },
    45_000,
  );
});
