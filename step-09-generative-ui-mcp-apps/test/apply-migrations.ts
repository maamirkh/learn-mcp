// Applies migrations/ to the test D1 before the worker tests run. Applying is
// idempotent (applied migrations are recorded), so running it per file is safe.
import { applyD1Migrations } from "cloudflare:test";
import { env } from "cloudflare:workers";

await applyD1Migrations(env.AUTH_DB, env.TEST_MIGRATIONS);
