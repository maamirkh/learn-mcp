import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";
import { resolveMatrixTargets } from "./scripts/lib/matrix-target.mjs";

// The data matrix's Workers-runtime tests (test/matrix/), run by
// `npm run test:matrix`. Unlike vitest.config.ts, these reach a real database:
// the step-06-dev branch, as stockroom_app, through the same local Hyperdrive
// string wrangler dev uses. resolveMatrixTargets() refuses the stable step-06
// branch and anything that isn't step-06-dev, before the runtime starts.
const target = resolveMatrixTargets();
process.env.CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE = target.appUrl;

export default defineConfig(async () => {
  const migrations = await readD1Migrations("./migrations");
  return {
    plugins: [
      cloudflareTest({
        wrangler: { configPath: "./wrangler.jsonc" },
        miniflare: {
          bindings: {
            BETTER_AUTH_URL: "http://localhost:8787",
            BETTER_AUTH_SECRET: "test-only-secret-not-used-anywhere-else-0123456789",
            TEST_MIGRATIONS: migrations,
          },
        },
      }),
    ],
    test: {
      include: ["test/matrix/**/*.test.ts"],
      setupFiles: ["./test/apply-migrations.ts"],
      testTimeout: 60000,
      hookTimeout: 60000,
      // One file at a time: both files use the same branch.
      fileParallelism: false,
    },
  };
});
