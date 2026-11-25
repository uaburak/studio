import { describe, expect, it } from "vitest";
import { CanvasRunnerJobError, isCanvasTimeout } from "../src/generate/wecra/runner.ts";

describe("a canvas job that did not end in time", () => {
  it("is told apart from other canvas failures (the job is retried, not failed)", () => {
    // The worker's own wait ran out (the Mac's canvas was busy with a long Wecra import).
    expect(
      isCanvasTimeout(
        new CanvasRunnerJobError(
          "Tuval işi (01a21311-2070) zamanında bitmedi; Mac'te sürüyor olabilir.",
          "j1",
        ),
      ),
    ).toBe(true);
    // The Mac app's own limit (main/canvas/runner-window.ts) came back as the job's error.
    expect(isCanvasTimeout(new CanvasRunnerJobError("Tuval işi zamanında bitmedi.", "j2"))).toBe(
      true,
    );
    expect(isCanvasTimeout(new CanvasRunnerJobError("Kare 2 bulunamadı.", "j3"))).toBe(false);
    expect(isCanvasTimeout(undefined)).toBe(false);
  });
});
