// Açılış ölçümünün fikstürü vitest altında, Wecra'nın gerçek motoruyla (vendored Wasm, başsız,
// jsdom) yazılır — testlerin "engine" projesiyle aynı takma adlar ve kurulum, yalnızca
// `*.arac.ts` dosyaları (scripts/wecra-araclari ile aynı düzen).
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
    include: ["scripts/acilis-olcumu/*.arac.ts"],
    setupFiles: ["./test/engine/setup.ts"],
    testTimeout: 300_000,
    hookTimeout: 120_000,
    reporters: ["dot"],
  },
});
