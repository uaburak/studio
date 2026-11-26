import { defineConfig } from "vitest/config";

// The wake / start rules (src/host.ts) are plain code: tested in Node, without the Workers runtime.
export default defineConfig({
  test: { include: ["test/**/*.test.ts"], environment: "node" },
});
