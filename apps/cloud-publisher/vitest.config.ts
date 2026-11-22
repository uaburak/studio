import path from "node:path";
import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

export default defineConfig(async () => {
  // Customer portal D1 migrations, read in Node and applied by test/apply-portal-migrations.ts.
  const portalMigrations = await readD1Migrations(
    path.join(import.meta.dirname, "portal-migrations"),
  );

  return {
    plugins: [
      cloudflareTest({
        wrangler: { configPath: "./wrangler.jsonc" },
        miniflare: {
          // Test-only secret values.
          bindings: {
            PUBLISHER_TOKEN: "test-publisher-token",
            TOKEN_ENCRYPTION_KEY: "MDEyMzQ1Njc4OWFiY2RlZjAxMjM0NTY3ODlhYmNkZWY=",
            MEDIA_URL_SECRET: "test-media-url-secret",
            PUBLIC_BASE_URL: "https://publisher.test",
            TEST_PORTAL_MIGRATIONS: portalMigrations,
            PORTAL_BOOTSTRAP_TOKEN: "test-portal-bootstrap-token",
            TURNSTILE_SECRET_KEY: "test-turnstile-secret",
            TURNSTILE_SITE_KEY: "test-turnstile-site-key",
          },
        },
      }),
    ],
    test: {
      setupFiles: ["./test/apply-portal-migrations.ts"],
    },
  };
});
