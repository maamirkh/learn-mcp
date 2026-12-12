// This step's Cloudflare configuration, read by the Cloudflare CLI (cf), by
// `cf workers types` and by the tests (vitest.config.ts).
import { bindings, defineConfig, exports } from "cf/config";
// The "cf-worker" attribute takes only the module's path and types (nothing in
// it runs here), so the tests' `exports.default` is typed from the real Worker.
import * as entrypoint from "./src/index.ts" with { type: "cf-worker" };

export default defineConfig({
  worker: {
    // A new Worker for this step, so earlier steps stay live while they are graded.
    name: "learn-mcp-step-11",
    entrypoint,
    // The day this step was created. Node.js compatibility is on by default from
    // 2026-08-04, so no nodejs_compat flag is needed.
    compatibilityDate: "2026-12-12",
    observability: {
      enabled: true,
    },
    // Tells Cloudflare that src/index.ts exports a Durable Object class. The
    // first deploy with this entry creates its namespace, with SQLite storage
    // (which the synchronous storage.kv in src/state/user-state.ts needs).
    // Don't rename or remove the entry later without a "renamed" or "deleted"
    // state: this namespace holds every user's drafts.
    exports: {
      UserState: exports.durableObject({ storage: "sqlite" }),
    },
    env: {
      // One object per signed-in person per company: their draft order and
      // write-tool rate limit. Get one only through userStateFor()
      // (src/state/user-state-client.ts), which names it from the verified
      // tenant context. "worker" is this Worker's own name, above.
      USER_STATE: bindings.durableObject({ worker: "learn-mcp-step-11", exportName: "UserState" }),

      // Auth data only (Better Auth). The deployed Worker uses this database;
      // `cf dev` and the tests use a local D1 file instead. In your own
      // account, replace the ID with your database's, here and in
      // package.json's db:migrate:local and db:migrate:remote scripts. The
      // migrations folder isn't set here: pass it to the command, `cf d1
      // migrations apply <database-id> --dir migrations`, which is REMOTE
      // unless you add --local.
      AUTH_DB: bindings.d1({
        name: "learn-mcp-step-11-auth",
        id: "fcf07780-bf3e-46ca-9e50-2e45df986f43",
      }),

      // The shared business database (Neon), reached through Hyperdrive: Neon
      // branch step-11, Hyperdrive config learn-mcp-step-11-shared. In your own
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
        id: "7c968c12fab54851a43b20fe03289bfa",
        dev: {
          connectionString: "postgres://stockroom_app:local-placeholder-not-a-secret@localhost:5432/stockroom",
        },
      }),

      // The dedicated database for database key enterprise_1
      // (src/data/database-map.ts): Neon branch step-11-enterprise,
      // Hyperdrive config learn-mcp-step-11-enterprise-1. Same rules as above: query
      // caching OFF, connects as stockroom_app, never an owner. Locally,
      // override it with CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE_ENTERPRISE_1.
      // The local connection below names a different database from the shared one,
      // because the router refuses a dedicated binding that reaches the shared
      // database. The password is a local placeholder, never a real credential.
      HYPERDRIVE_ENTERPRISE_1: bindings.hyperdrive({
        id: "0cbe52ad0ab34f109d801207e287520b",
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
      // learn-mcp-step-11-settings; `cf dev` and the tests use a local copy.
      // In your own account, create one (cf kv namespaces create) and put its
      // ID here.
      SETTINGS_CACHE: bindings.kv({
        id: "13a913b9a44b4430951afab7857b0ad9",
      }),

      // Limits open OAuth client registration (POST /api/auth/oauth2/register)
      // to 10 per client IP per 60 seconds, per Cloudflare location. See
      // src/auth/rate-limit.ts. "period" may only be 10 or 60 and must match
      // REGISTRATION_PERIOD_SECONDS there.
      // namespace is a number you choose, as a string, unique within your
      // Cloudflare account; nothing is created in the dashboard. Workers that
      // share a namespace share counters, so pick one no other Worker uses
      // (no other Worker in this repository uses 8011).
      DCR_RATE_LIMITER: bindings.rateLimit({
        namespace: "8011",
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
