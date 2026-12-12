// This step's Cloudflare configuration, read by the Cloudflare CLI (cf), by
// `cf workers types` and by the tests (vitest.config.ts).
import { bindings, defineConfig } from "cf/config";
// The "cf-worker" attribute takes only the module's path and types (nothing in
// it runs here), so the tests' `exports.default` is typed from the real Worker.
import * as entrypoint from "./src/index.ts" with { type: "cf-worker" };

export default defineConfig({
  worker: {
    // A new Worker for this step, so earlier steps stay live while they are graded.
    name: "learn-mcp-step-10",
    entrypoint,
    // The day this step was created. Node.js compatibility is on by default from
    // 2026-08-04, so no nodejs_compat flag is needed.
    compatibilityDate: "2026-12-12",
    observability: {
      enabled: true,
    },
    env: {
      // Auth data only (Better Auth). The deployed Worker uses this database;
      // `cf dev` and the tests use a local D1 file instead. In your own
      // account, replace the ID with your database's, here and in
      // package.json's db:migrate:local and db:migrate:remote scripts. The
      // migrations folder isn't set here: pass it to the command, `cf d1
      // migrations apply <database-id> --dir migrations`, which is REMOTE
      // unless you add --local.
      AUTH_DB: bindings.d1({
        name: "learn-mcp-step-10-auth",
        id: "564cd9a2-4f66-4b77-a826-37a951a3bb48",
      }),

      // The shared business database (Neon), reached through Hyperdrive: Neon
      // branch step-10, Hyperdrive config learn-mcp-step-10-shared. In your own
      // account, create the config by hand (see
      // docs/cloudflare-cli-with-your-agent.md) and put its ID here. Create it
      // with query caching OFF, because a cache keys on the SQL text and never
      // sees the company set for the transaction.
      // dev.connectionString is used by `cf dev` and the tests and is only
      // contacted when a sales tool actually runs. Point it at a local Postgres
      // with the neon/migrations applied, or override it with the
      // CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE_SHARED
      // environment variable. It connects as stockroom_app, never an owner.
      // The password here is a local placeholder, never a real credential.
      HYPERDRIVE_SHARED: bindings.hyperdrive({
        id: "93d7dced86c54b3ab018a493851800b1",
        dev: {
          connectionString: "postgres://stockroom_app:local-placeholder-not-a-secret@localhost:5432/stockroom",
        },
      }),

      // The dedicated database for database key enterprise_1
      // (src/data/database-map.ts): Neon branch step-10-enterprise,
      // Hyperdrive config learn-mcp-step-10-enterprise-1. Same rules as above: query
      // caching OFF, connects as stockroom_app, never an owner. Locally,
      // override it with CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE_ENTERPRISE_1.
      // The local connection below names a different database from the shared one,
      // because the router refuses a dedicated binding that reaches the shared
      // database. The password is a local placeholder, never a real credential.
      HYPERDRIVE_ENTERPRISE_1: bindings.hyperdrive({
        id: "5f3b4d0ffc574b0d923073ed5a02ab59",
        dev: {
          connectionString: "postgres://stockroom_app:local-placeholder-not-a-secret@localhost:5432/stockroom_enterprise_1",
        },
      }),

      // Workers AI, for embeddings (bge-m3, src/ai/embedder.ts). Always runs on
      // Cloudflare, even under `cf dev`, so local runs that embed need a
      // Cloudflare sign-in. Tests never reach it: vitest.config.ts turns remote
      // bindings off and sets EMBEDDER=test, which uses the offline test embedder.
      AI: bindings.ai({}),

      // Company settings cache only (src/data/settings.ts), keys built by
      // tenantKey(): org:<orgId>:settings. Neon holds the settings; this
      // cache can be emptied at any time. This is the namespace
      // learn-mcp-step-10-settings; `cf dev` and the tests use a local copy.
      // In your own account, create one (cf kv namespaces create) and put its
      // ID here.
      SETTINGS_CACHE: bindings.kv({
        id: "56c2ec8117e64bc3b39f0a6dd487f732",
      }),

      // Limits open OAuth client registration (POST /api/auth/oauth2/register)
      // to 10 per client IP per 60 seconds, per Cloudflare location. See
      // src/auth/rate-limit.ts. "period" may only be 10 or 60 and must match
      // REGISTRATION_PERIOD_SECONDS there.
      // namespace is a number you choose, as a string, unique within your
      // Cloudflare account; nothing is created in the dashboard. Workers that
      // share a namespace share counters, so pick one no other Worker uses
      // (no other Worker in this repository uses 8010).
      DCR_RATE_LIMITER: bindings.rateLimit({
        namespace: "8010",
        simple: {
          limit: 10,
          period: 60,
        },
      }),

      // Values come from .dev.vars locally (see .dev.vars.example) and from
      // `cf workers secrets update <NAME>` when deployed. Never put one here.
      BETTER_AUTH_SECRET: bindings.secret(),
      BETTER_AUTH_URL: bindings.secret(),
    },
  },
});
