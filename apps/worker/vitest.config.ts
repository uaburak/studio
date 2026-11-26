import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    // Whether Chromium launches here is checked once for the whole run (test/chromium-setup.ts),
    // not by every file that renders (each check launched and closed a browser of its own).
    globalSetup: ["./test/chromium-setup.ts"],
    // Hooks that start or close a real browser (the renderer suites) take seconds on a busy Mac.
    hookTimeout: 60_000,
    // The full `pnpm test` round runs every package at once; under that load a test that takes
    // a second alone has crossed the 5 s default more than once (never a real failure).
    testTimeout: 20_000,
  },
});
