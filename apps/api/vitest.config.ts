import path from "node:path";
import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

/** A throwaway P-256 key that signs pairing tickets in tests only (DIRECTORY_TICKET_KEY). */
const TEST_TICKET_KEY = JSON.stringify({
  kid: "test-key-1",
  kty: "EC",
  crv: "P-256",
  x: "TbR3qlearjo1ygOqaDw1k9C-dxjTHbfhley1iD-dywo",
  y: "0rtPGJkwToSzGXU7wkdIvm3mx6hVnYMG0zWiutftXQ4",
  d: "fcoHgELORfTik8uBi4xt-RAXrIxhARDn2HJiRUx6TI8",
});

export default defineConfig(async () => {
  // Read D1 migrations in Node and hand them to the test runtime as a binding;
  // test/apply-migrations.ts applies them before tests run.
  const migrations = await readD1Migrations(path.join(import.meta.dirname, "migrations"));

  // WORKER_TOKEN: test-only value for the /api/hub shared-secret check.
  // TOKEN_ENCRYPTION_KEY: test-only token vault key (32+ characters).
  const bindings = {
    TEST_MIGRATIONS: migrations,
    WORKER_TOKEN: "test-worker-token",
    TOKEN_ENCRYPTION_KEY: "test-vault-key-0123456789abcdef0123456789",
    // The desktop app's owner secret (the `local` principal); test/helpers.ts sends it.
    STUDIO_OWNER_SECRET: "test-owner-secret",
    // Route tests schedule Instagram posts without a cloud publisher; the local-mode
    // refusal itself is tested on preflightTargets (test/publishing.test.ts).
    STUDIO_ALLOW_PRIVATE_MEDIA_URLS: "1",
  };

  return {
    test: {
      projects: [
        {
          // Today's mode: the API on the owner's Mac (STUDIO_MODE unset = "local").
          plugins: [
            cloudflareTest({
              wrangler: { configPath: "./wrangler.jsonc" },
              miniflare: { bindings },
            }),
          ],
          test: {
            name: "local",
            include: ["test/**/*.test.ts"],
            exclude: ["test/cloud/**", "test/cloud-direct/**"],
            setupFiles: ["./test/apply-migrations.ts"],
          },
        },
        {
          // The same API as the cloud's single source of truth (src/lib/mode.ts). WORKER_TOKEN and
          // STUDIO_OWNER_SECRET stay set on purpose: cloud mode must ignore both.
          plugins: [
            cloudflareTest({
              wrangler: { configPath: "./wrangler.jsonc" },
              miniflare: {
                bindings: {
                  ...bindings,
                  STUDIO_MODE: "cloud",
                  STUDIO_BOOTSTRAP_TOKEN: "test-bootstrap-token-0123456789abcdef",
                  STUDIO_WEB_ORIGINS: "https://web.studio.test, https://app.studio.test",
                  STUDIO_RATE_LIMIT_PER_MINUTE: "60",
                  // The cloud's own app settings (test/cloud/oauth-flows.test.ts): a Meta App ID
                  // without its secret, a LinkedIn app with both (test-only values).
                  META_APP_ID: "1999000000000001",
                  LINKEDIN_CLIENT_ID: "cloud-li-client-id",
                  LINKEDIN_CLIENT_SECRET: "linkedin-client-secret-for-tests",
                  // The account directory (test/cloud/directory.test.ts), test-only values: a
                  // throwaway ticket key, two allowed people, a Cloudflare API that points nowhere
                  // (the tests answer it with a fake).
                  GOOGLE_CLIENT_SECRET: "google-client-secret-for-tests",
                  DIRECTORY_TICKET_KEY: TEST_TICKET_KEY,
                  DIRECTORY_ALLOWED_EMAILS: "ayse@studio.test, *@family.test",
                  CLOUDFLARE_API_TOKEN: "cloudflare-token-for-tests",
                  CLOUDFLARE_ACCOUNT_ID: "acc-test",
                  CLOUDFLARE_ZONE_ID: "zone-test",
                  DIRECTORY_TUNNEL_ZONE: "studio.test",
                  DIRECTORY_MAX_TUNNELS: "3",
                  CLOUDFLARE_API_BASE_URL: "https://cloudflare.invalid",
                },
              },
            }),
          ],
          test: {
            name: "cloud",
            include: ["test/cloud/**/*.test.ts"],
            setupFiles: ["./test/apply-migrations.ts"],
          },
        },
        {
          // Cloud mode with the API publishing itself (src/publisher, STUDIO_DIRECT_PUBLISH=1). The
          // Graph / LinkedIn origins point nowhere: the tests inject fake ones into the Publisher
          // object, and anything that slipped past them could not reach a real platform.
          plugins: [
            cloudflareTest({
              wrangler: { configPath: "./wrangler.jsonc" },
              miniflare: {
                bindings: {
                  ...bindings,
                  STUDIO_ALLOW_PRIVATE_MEDIA_URLS: "",
                  STUDIO_MODE: "cloud",
                  STUDIO_BOOTSTRAP_TOKEN: "test-bootstrap-token-0123456789abcdef",
                  STUDIO_WEB_ORIGINS: "https://web.studio.test",
                  STUDIO_RATE_LIMIT_PER_MINUTE: "1000",
                  STUDIO_DIRECT_PUBLISH: "1",
                  STUDIO_PUBLIC_URL: "https://api.studio.test",
                  META_GRAPH_BASE_URL: "https://graph.invalid",
                  LINKEDIN_API_BASE_URL: "https://linkedin.invalid",
                },
              },
            }),
          ],
          test: {
            name: "cloud-direct",
            include: ["test/cloud-direct/**/*.test.ts"],
            setupFiles: ["./test/apply-migrations.ts"],
          },
        },
      ],
    },
  };
});
