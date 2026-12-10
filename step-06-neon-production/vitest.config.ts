import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";
import { configDefaults, defineConfig } from "vitest/config";

// Runs the tests inside the real Workers runtime (workerd), using the same
// wrangler.jsonc as `wrangler dev` and `wrangler deploy`.
// The tests never reach Neon. The HYPERDRIVE binding still needs a local
// connection string to start, so point it at an address nothing listens on,
// overriding any real one in .env, so a test can never touch a real branch.
process.env.CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE =
  "postgresql://tests-never-connect:unused@127.0.0.1:9/none";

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
      // The data matrix reaches the step-06-dev branch, so it only runs through
      // npm run test:matrix (vitest.matrix.config.ts), never in npm test.
      exclude: [...configDefaults.exclude, "test/matrix/**"],
      // The first request starts the local Workers runtime, which can take longer
      // than Vitest's 5-second default on a cold start.
      testTimeout: 30000,
    },
  };
});
