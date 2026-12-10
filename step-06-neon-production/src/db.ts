import postgres from "postgres";
import { env } from "cloudflare:workers";

// Neon Postgres is the business database from step 5 on. D1 still holds the
// auth data only (users, sessions, companies), and the two never mix.
//
// From step 6 the Worker reaches Neon through Cloudflare Hyperdrive, which keeps
// a warm pool of connections close to the database, so each request skips the
// slow TCP, TLS and login handshake. The Worker opens a short-lived client per
// call; Hyperdrive does the pooling (book lesson 19.17, field guide F3).
//
// The connection string comes only from the HYPERDRIVE binding:
//   * deployed: the Hyperdrive config for the step-06 branch, as stockroom_app;
//   * `wrangler dev`: CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE
//     from .env, pointing at the step-06-dev branch, as stockroom_app.
// The Worker never sees the owner role's credentials.
//
// forTenant() is the ONLY way into Neon. The raw client is not exported, so a
// query that skips the company setting would have to change this file.

/** A transaction handle. Every query a tool runs is built on one of these. */
export type Tx = postgres.TransactionSql;

/** Reads use "read only", so even a mistaken write is refused by Postgres. */
export type TenantMode = "read only" | "read write";

function connect() {
  return postgres(env.HYPERDRIVE.connectionString, {
    // A handful of connections per call is plenty; Hyperdrive pools behind them.
    max: 5,
    // Keep array type parsing (describe_schema returns text[] key columns).
    fetch_types: true,
  });
}

/**
 * Runs `fn` in one transaction for one company (book lessons 19.8 and 19.9):
 *
 *   1. opens the transaction (read only or read write);
 *   2. sets app.tenant_id with set_config(..., true): the `true` makes it LOCAL
 *      to this transaction, so it ends at COMMIT or ROLLBACK and a pooled
 *      Hyperdrive connection never carries it into another request;
 *   3. runs the tool's queries; row-level security (migration 0007) then lets
 *      them see and write only rows whose org_id equals that company;
 *   4. commits, or rolls back if anything threw, and closes the client.
 *
 * `orgId` must be the company from the verified token (getIdentity(ctx).orgId),
 * never tool input. It travels as a parameter, never as SQL text. The queries
 * still filter on org_id themselves, as a second guard behind the policies.
 */
export async function forTenant<T>(orgId: string, mode: TenantMode, fn: (tx: Tx) => Promise<T>): Promise<T> {
  // Fail before connecting: with no company the policies would hide every row
  // anyway, but an empty answer would look like "no data" instead of a bug.
  if (typeof orgId !== "string" || orgId.length === 0) {
    throw new Error("forTenant needs the verified company id.");
  }
  const sql = connect();
  try {
    const result = await sql.begin(mode, async (tx) => {
      await tx`select set_config('app.tenant_id', ${orgId}, true)`;
      return fn(tx);
    });
    return result as T;
  } finally {
    await sql.end({ timeout: 5 });
  }
}
