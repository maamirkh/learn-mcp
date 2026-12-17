// This step's Cloudflare configuration, read by the Cloudflare CLI (cf), by
// `cf workers types` and by the tests (vitest.config.ts).
import { bindings, defineConfig, exports, triggers } from "cf/config";
import type { ImportMessage } from "./src/imports/message.ts";
// The "cf-worker" attribute takes only the module's path and types (nothing in
// it runs here), so the tests' `exports.default` is typed from the real Worker.
import * as entrypoint from "./src/index.ts" with { type: "cf-worker" };

export default defineConfig({
  worker: {
    // A new Worker for this step, so earlier steps stay live while they are graded.
    name: "learn-mcp-step-12",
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
    // Step 12: this Worker consumes the order-import queue and its dead-letter
    // queue (its queue() handler, src/worker.ts). A queue has ONE consumer, so
    // both names carry this step's number: a later step that copies this file
    // must rename them, or it would take this step's messages.
    triggers: [
      triggers.queue({
        name: "learn-mcp-step-12-order-imports",
        // Up to 10 messages (500 CSV rows) per call of queue(), or whatever
        // has arrived after 5 seconds, so a small import doesn't wait.
        maxBatchSize: 10,
        maxBatchTimeout: 5,
        // At most 2 consumer calls at once, so a big import can't flood Neon
        // with connections; Hyperdrive pools them as well.
        maxConcurrency: 2,
        // A message that keeps failing (Neon down) is tried 1 + 3 times, the
        // consumer itself spacing retries 30, 60 and 120 seconds apart
        // (src/imports/consumer.ts); retryDelay is the delay for a message
        // the consumer didn't get to settle (for example, the call crashed).
        maxRetries: 3,
        retryDelay: 30,
        // Then it moves here instead of being lost.
        deadLetterQueue: "learn-mcp-step-12-order-imports-dlq",
      }),
      triggers.queue({
        // The dead-letter queue's own consumer marks the rows of each message
        // failed, so the import still finishes. Without a consumer, messages
        // would sit in this queue until they expire.
        name: "learn-mcp-step-12-order-imports-dlq",
        maxBatchSize: 10,
        maxBatchTimeout: 5,
        maxRetries: 3,
        retryDelay: 60,
      }),
    ],
    env: {
      // Step 12: the producer side of the order-import queue. bulk_import_orders
      // sends each import's rows here, 50 rows per message, each message with
      // the request's tenant envelope (src/imports/service.ts). Create the
      // queues once with cf (see NOTES.md). `cf dev` and the tests use a local
      // queue instead.
      ORDER_IMPORTS: bindings.queue<ImportMessage>({ name: "learn-mcp-step-12-order-imports" }),

      // One object per signed-in person per company: their draft order and
      // write-tool rate limit. Get one only through userStateFor()
      // (src/state/user-state-client.ts), which names it from the verified
      // tenant context. "worker" is this Worker's own name, above.
      USER_STATE: bindings.durableObject({ worker: "learn-mcp-step-12", exportName: "UserState" }),

      // Auth data only (Better Auth). The deployed Worker uses this database;
      // `cf dev` and the tests use a local D1 file instead. In your own
      // account, replace the ID with your database's, here and in
      // package.json's db:migrate:local and db:migrate:remote scripts. The
      // migrations folder isn't set here: pass it to the command, `cf d1
      // migrations apply <database-id> --dir migrations`, which is REMOTE
      // unless you add --local.
      AUTH_DB: bindings.d1({
        name: "learn-mcp-step-12-auth",
        id: "d2b2ee5d-5c83-40eb-be17-6623bca6647d",
      }),

      // The shared business database (Neon), reached through Hyperdrive: Neon
      // branch step-12, Hyperdrive config learn-mcp-step-12-shared. In your own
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
        id: "18e6fb7b2a0246d386a1ea1eb6be5d22",
        dev: {
          connectionString: "postgres://stockroom_app:local-placeholder-not-a-secret@localhost:5432/stockroom",
        },
      }),

      // The dedicated database for database key enterprise_1
      // (src/data/database-map.ts): Neon branch step-12-enterprise (made from step-10-enterprise),
      // Hyperdrive config learn-mcp-step-12-enterprise-1. Same rules as above: query
      // caching OFF, connects as stockroom_app, never an owner. Locally,
      // override it with CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE_ENTERPRISE_1.
      // The local connection below names a different database from the shared one,
      // because the router refuses a dedicated binding that reaches the shared
      // database. The password is a local placeholder, never a real credential.
      HYPERDRIVE_ENTERPRISE_1: bindings.hyperdrive({
        id: "5727d24d7a804c2a9e098cf6675ffaa7",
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
      // learn-mcp-step-12-settings; `cf dev` and the tests use a local copy.
      // In your own account, create one (cf kv namespaces create) and put its
      // ID here.
      SETTINGS_CACHE: bindings.kv({
        id: "fbf4c70577e5474799bd1d66f26f2299",
      }),

      // Limits open OAuth client registration (POST /api/auth/oauth2/register)
      // to 10 per client IP per 60 seconds, per Cloudflare location. See
      // src/auth/rate-limit.ts. "period" may only be 10 or 60 and must match
      // REGISTRATION_PERIOD_SECONDS there.
      // namespace is a number you choose, as a string, unique within your
      // Cloudflare account; nothing is created in the dashboard. Workers that
      // share a namespace share counters, so pick one no other Worker uses
      // (no other Worker in this repository uses 8012).
      DCR_RATE_LIMITER: bindings.rateLimit({
        namespace: "8012",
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
