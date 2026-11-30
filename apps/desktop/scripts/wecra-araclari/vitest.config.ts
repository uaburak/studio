// Wecra araçlarının vitest ortamı: Wecra motoru (vendored Wasm) başsız, jsdom içinde — testlerin
// "engine" projesiyle aynı takma adlar ve kurulum, yalnızca `*.arac.ts` dosyaları.
import { resolve } from "node:path";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vitest/config";
import { wecraAliases, wecraStubs } from "../../wecra.vite.ts";

const desktop = resolve(import.meta.dirname, "../..");

export default defineConfig({
  root: desktop,
  plugins: [wecraStubs(), react()],
  resolve: {
    alias: [
      { find: /^@renderer\//, replacement: `${resolve(desktop, "src/renderer")}/` },
      ...wecraAliases,
    ],
  },
  test: {
    environment: "jsdom",
    include: ["scripts/wecra-araclari/*.arac.ts"],
    setupFiles: ["./test/engine/setup.ts"],
    testTimeout: 300_000,
    hookTimeout: 120_000,
    reporters: ["dot"],
  },
});
