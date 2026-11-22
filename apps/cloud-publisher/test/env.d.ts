import type { D1Migration } from "cloudflare:test";

declare global {
  namespace Cloudflare {
    interface Env {
      /** Test-only binding provided by vitest.config.ts. */
      TEST_PORTAL_MIGRATIONS: D1Migration[];
    }
  }
}
