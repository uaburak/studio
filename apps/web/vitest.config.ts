import { defineConfig } from "vitest/config";

// The Worker and the headers, in Node (its Request / Response are the platform's); the web
// renderer's own tests run with apps/desktop's renderer tests (test/renderer/web-*.test.tsx).
export default defineConfig({
  test: {
    environment: "node",
    include: ["test/**/*.test.ts"],
  },
});
