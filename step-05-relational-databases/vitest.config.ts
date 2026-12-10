import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

// Runs the tests inside the real Workers runtime (workerd), using the same
// wrangler.jsonc as `wrangler dev` and `wrangler deploy`.
export default defineConfig(async () => {
  // Read the D1 migrations in Node, then apply them inside the test runtime
  // (test/apply-migrations.ts), so every test run starts from the real schema.
  const migrations = await readD1Migrations("./migrations");
  return {
    plugins: [
      cloudflareTest({
        wrangler: { configPath: "./wrangler.jsonc" },
        miniflare: {
          bindings: {
            // Tests act as a local server, so only the loopback dev rules apply.
            BETTER_AUTH_URL: "http://localhost:8787",
            // A throwaway value for tests only. Real secrets come from .dev.vars
            // locally and `wrangler secret put` in production.
            BETTER_AUTH_SECRET: "test-only-secret-not-used-anywhere-else-0123456789",
            TEST_MIGRATIONS: migrations,
          },
        },
      }),
    ],
    test: {
      setupFiles: ["./test/apply-migrations.ts"],
      // The first request starts the local Workers runtime, which can take longer
      // than Vitest's 5-second default on a cold start.
      testTimeout: 30000,
    },
  };
});
