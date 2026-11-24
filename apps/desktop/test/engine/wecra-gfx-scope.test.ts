// WebGPU's fallback count per window kind (the gfx.ts patch in scripts/vendor-wecra.mjs): the
// post editor and the hidden canvas runner share Studio's localStorage, and Wecra keeps WebGPU
// off after two fallbacks — one window's fallbacks must not turn it off in the other.
import "../../src/renderer/features/post-editor/wecra/embed.ts";
import { afterEach, describe, expect, it } from "vitest";
import { recordWebGPUFallback } from "@/engine/gfx";
import { setGfxScope } from "../../src/renderer/features/post-editor/wecra/embed.ts";

const BASE = "designer.gfx.webgpuFallbacks";

afterEach(() => {
  localStorage.clear();
  setGfxScope("editor");
});

describe("WebGPU fallbacks per window", () => {
  it("the post editor counts under its own key", () => {
    recordWebGPUFallback();
    recordWebGPUFallback();
    expect(localStorage.getItem(`${BASE}.editor`)).toBe("2");
    expect(localStorage.getItem(`${BASE}.canvas-runner`)).toBeNull();
    expect(localStorage.getItem(BASE)).toBeNull();
  });

  it("the hidden canvas runner's fallbacks leave the editor's count alone", () => {
    recordWebGPUFallback();
    setGfxScope("canvas-runner");
    recordWebGPUFallback();
    recordWebGPUFallback();
    expect(localStorage.getItem(`${BASE}.canvas-runner`)).toBe("2");
    expect(localStorage.getItem(`${BASE}.editor`)).toBe("1");
  });
});
