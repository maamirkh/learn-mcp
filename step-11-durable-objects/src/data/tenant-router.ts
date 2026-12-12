// The tenant router: the one place that turns a company's catalog row into a
// database connection (TENANCY.md section 5).
//
// - A shared-tier company uses HYPERDRIVE_SHARED, always.
// - An enterprise company uses ONLY the Hyperdrive binding that the fixed map
//   (src/data/database-map.ts) gives for its catalog database_key.
// - Fail closed: an enterprise company without a key, a key not in the map,
//   a binding missing from the Worker or not shaped like a Hyperdrive
//   binding, or a dedicated binding that points at the shared database, is an
//   error. Nothing ever falls back to the shared database.
// - The database itself must agree. Every transaction on a dedicated database
//   first reads which target that database is (the row the migration runner
//   records in stockroom_migrations.database_identity; readable by the
//   Worker since neon/migrations/0007) and stops unless it names the
//   company's key. Comparing connection strings can't catch a binding
//   pointed at the wrong Neon branch: every Hyperdrive binding gets its own
//   generated host, and both branches are called neondb.
//
// The catalog row is the only input. A host, connection string, binding name
// or database key never comes from a request, token, header or tool argument.
// Whatever database is chosen, tools still reach it only through withTenant()
// (src/data/tenant-db.ts), so the company is set for one transaction there.
import { DEDICATED_DATABASES, isDedicatedKey, SHARED_BINDING } from "./database-map";
import { pgDatabase, type TransactionalDatabase, type TxQuery } from "./tenant-db";
import type { TenantRecord } from "./tenants";

export type TenantStorage = Readonly<{ kind: "shared"; binding: string }> | Readonly<{ kind: "dedicated"; key: string; binding: string }>;

export class TenantRoutingError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "TenantRoutingError";
  }
}

/** Which binding a company's catalog row selects. Throws instead of guessing. */
export function storageFor(record: TenantRecord): TenantStorage {
  if (record.status !== "active") throw new TenantRoutingError("This company is not active.");
  if (record.tier === "shared") {
    if (record.databaseKey !== null) throw new TenantRoutingError("A shared company cannot have a dedicated database key.");
    return Object.freeze({ kind: "shared", binding: SHARED_BINDING });
  }
  if (record.tier === "enterprise") {
    if (record.databaseKey === null) throw new TenantRoutingError("This enterprise company has no dedicated database assigned yet.");
    if (!isDedicatedKey(record.databaseKey)) throw new TenantRoutingError("This company's database key is not one this Worker knows.");
    return Object.freeze({ kind: "dedicated", key: record.databaseKey, binding: DEDICATED_DATABASES[record.databaseKey]! });
  }
  throw new TenantRoutingError("Unknown tier.");
}

/** The connection string of a binding, only if it is shaped like Hyperdrive's. */
function hyperdriveConnectionString(env: Env, binding: string): string {
  const value = Object.hasOwn(env, binding) ? (env as unknown as Record<string, unknown>)[binding] : undefined;
  const cs = typeof value === "object" && value !== null ? (value as { connectionString?: unknown }).connectionString : undefined;
  if (typeof cs !== "string" || !/^postgres(ql)?:\/\//.test(cs)) {
    throw new TenantRoutingError(`The database binding ${binding} is missing or not a Hyperdrive binding.`);
  }
  return cs;
}

/**
 * The database for a company's storage. `open` makes the client (node-postgres
 * through Hyperdrive in the Worker; a fake or PGlite in tests).
 */
export function databaseFor(
  storage: TenantStorage,
  env: Env,
  open: (connectionString: string) => TransactionalDatabase = (cs) => pgDatabase(cs),
): TransactionalDatabase {
  const shared = hyperdriveConnectionString(env, SHARED_BINDING);
  if (storage.kind === "shared") {
    if (storage.binding !== SHARED_BINDING) throw new TenantRoutingError("A shared company must use the shared database.");
    return open(shared);
  }
  // Only the binding the fixed map names for this key.
  if (!isDedicatedKey(storage.key) || DEDICATED_DATABASES[storage.key] !== storage.binding) {
    throw new TenantRoutingError("This company's database key is not one this Worker knows.");
  }
  const dedicated = hyperdriveConnectionString(env, storage.binding);
  // A cheap first check; it only catches literally equal strings (see the header).
  if (dedicated === shared) throw new TenantRoutingError(`The database binding ${storage.binding} points at the shared database.`);
  return verifiedDatabase(open(dedicated), storage.key, storage.binding);
}

/** The statement that reads which database target a database is (one row, or none). */
export const DATABASE_IDENTITY_QUERY = "SELECT target FROM stockroom_migrations.database_identity";

// withTenant's read-only mode (src/data/tenant-db.ts) must be the first
// statement of a transaction, so this one statement, spelled exactly so and
// only as the first statement, may run before the identity is read. Any
// other statement, including any other SET TRANSACTION (READ WRITE, an
// isolation level, a second one), is preceded by the identity check; Postgres
// then rejects a late SET TRANSACTION itself.
const READ_ONLY_START = "SET TRANSACTION READ ONLY";

/**
 * Wraps a dedicated database so that every transaction proves it reached the
 * right database before doing anything else: every statement except a first
 * "SET TRANSACTION READ ONLY" is preceded, until the check passes, in the same
 * transaction and on the same connection, by DATABASE_IDENTITY_QUERY. Unless
 * that returns exactly one row naming `key`, the transaction stops with
 * TenantRoutingError: before
 * withTenant sets the company and before any business data is read or
 * written. A missing row, another target or an unreadable identity (for
 * example before migration 0007) all fail closed.
 */
function verifiedDatabase(db: TransactionalDatabase, key: string, binding: string): TransactionalDatabase {
  return {
    transaction: (fn) =>
      db.transaction(async (query) => {
        let verified = false;
        const verify = async () => {
          let rows: { target?: unknown }[];
          try {
            rows = (await query<{ target?: unknown }>(DATABASE_IDENTITY_QUERY)).rows;
          } catch (err) {
            console.error(JSON.stringify({ event: "tenant_routing_failed", binding, reason: "database_identity_unreadable", error: err instanceof Error ? err.name : "unknown" }));
            throw new TenantRoutingError(`The database behind ${binding} could not be identified.`);
          }
          if (rows.length !== 1 || rows[0]!.target !== key) {
            console.error(JSON.stringify({ event: "tenant_routing_failed", binding, reason: "database_identity_mismatch" }));
            throw new TenantRoutingError(`The database behind ${binding} is not the ${key} database.`);
          }
          verified = true;
        };
        let first = true;
        const checked: TxQuery = async (text, params) => {
          const readOnlyStart = first && text === READ_ONLY_START && params === undefined;
          first = false;
          if (!verified && !readOnlyStart) await verify();
          return query(text, params);
        };
        return fn(checked);
      }),
  };
}
