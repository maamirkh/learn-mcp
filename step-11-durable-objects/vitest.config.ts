// Test projects (the "eval" project is described below):
// - "worker": runs inside the Workers runtime (workerd) with this step's
//   cloudflare.config.ts, so it exercises the same code `cf dev` serves.
//   Each run gets a fresh local D1 with the migrations in migrations/ applied.
// - "node": plain Node checks about the source itself, such as which names the
//   Worker's entry module exports.
// - "widgets": the React widgets in widgets/, rendered in happy-dom (a fake
//   browser), with no host attached.
import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vitest/config";

const migrations = await readD1Migrations("./migrations");

export default defineConfig({
  test: {
    projects: [
      {
        plugins: [
          cloudflareTest({
            // Reads cloudflare.config.ts, the same file `cf dev` and `cf deploy` use.
            config: true,
            // No remote bindings (Workers AI): tests need no network and no
            // Cloudflare login, in CI or on your machine.
            remoteBindings: false,
            miniflare: {
              bindings: {
                // Test-only values. Not a real secret: it signs cookies for
                // throwaway users in a local, in-memory database.
                BETTER_AUTH_SECRET: "test-only-secret-not-for-any-deployed-worker",
                BETTER_AUTH_URL: "http://localhost",
                TEST_MIGRATIONS: migrations,
                // The deterministic, offline embedder (src/ai/embedder.ts).
                // Never set on a deployed Worker, which refuses it.
                EMBEDDER: "test",
              },
            },
          }),
        ],
        test: {
          name: "worker",
          include: ["test/*.test.ts"],
          setupFiles: ["./test/apply-migrations.ts"],
          // Some OAuth-flow tests can pass 5 s when the whole suite runs workers in parallel on a laptop; each passes alone well under that.
          testTimeout: 30_000,
          // The same for setup hooks, which sign several people up through the whole OAuth flow.
          hookTimeout: 30_000,
        },
      },
      {
        // tests/tenancy/ is README Prompt 7's cross-tenant suite (offline PGlite).
        test: {
          name: "node",
          environment: "node",
          include: ["test/node/**/*.test.ts", "tests/tenancy/**/*.test.ts"],
          // PGlite-backed tests (vector-index, neon-migrator) can pass 5 s when the whole suite runs workers in parallel on a laptop; each passes alone in under 15 s.
          testTimeout: 30_000,
        },
      },
      {
        // The retrieval question set (evals/retrieval.json). In npm test and CI
        // it uses the offline test embedder; npm run eval:retrieval runs the
        // same file with the real model (scripts/eval-retrieval.mjs).
        test: { name: "eval", environment: "node", include: ["evals/**/*.eval.ts"] },
      },
      {
        // The widgets' presentational components, rendered with sample props.
        plugins: [react()],
        test: { name: "widgets", environment: "happy-dom", include: ["widgets/test/**/*.test.{ts,tsx}"] },
      },
    ],
  },
});
