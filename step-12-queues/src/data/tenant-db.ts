// The only way Stockroom code reaches the business database: withTenant().
//
// withTenant(db, orgId, fn) opens one transaction, sets the company for that
// transaction only (set_config('app.tenant_id', orgId, true), the "true"
// meaning transaction-local), runs fn, and commits or rolls back. When the
// transaction ends the setting is gone, so a pooled connection (Hyperdrive)
// can never carry one company's setting into another request (book 19.9).
// Row-level security (neon/migrations/0003) does the filtering; queries also
// say "org_id = $1" as a second guard.
//
// Tools never see a database client. They get a store bound to the verified
// company (src/data/sales.ts), and the store calls withTenant.
import { Client } from "pg";

/** One statement runner inside one transaction. */
export type TxQuery = <Row = Record<string, unknown>>(text: string, params?: unknown[]) => Promise<{ rows: Row[] }>;

/**
 * A database that can run a function inside one transaction. Implemented for
 * node-postgres (pgDatabase, used by the Worker through Hyperdrive) and, in
 * tests, for an in-process Postgres.
 */
export interface TransactionalDatabase {
  transaction<T>(fn: (query: TxQuery) => Promise<T>): Promise<T>;
}

export type WithTenantOptions = { readOnly?: boolean };

// Better Auth organization IDs are short random strings; refuse anything
// else before it reaches the database.
const ORG_ID_SHAPE = /^[A-Za-z0-9_-]{1,128}$/;

export class TenantRequiredError extends Error {
  constructor() {
    super("No company is set for this request.");
    this.name = "TenantRequiredError";
  }
}

/**
 * Runs fn in one transaction with the company set for that transaction only.
 * The query function given to fn stops working when the transaction ends, so
 * it cannot be kept and used later without the company set.
 */
export async function withTenant<T>(
  db: TransactionalDatabase,
  orgId: string,
  fn: (query: TxQuery) => Promise<T>,
  options: WithTenantOptions = {},
): Promise<T> {
  if (typeof orgId !== "string" || !ORG_ID_SHAPE.test(orgId)) throw new TenantRequiredError();
  return db.transaction(async (query) => {
    // Must come first: SET TRANSACTION only works before any other statement.
    if (options.readOnly) await query("SET TRANSACTION READ ONLY");
    await query("SELECT set_config('app.tenant_id', $1, true)", [orgId]);
    let open = true;
    const scoped: TxQuery = (text, params) => {
      if (!open) return Promise.reject(new Error("This transaction has ended."));
      return query(text, params);
    };
    try {
      return await fn(scoped);
    } finally {
      open = false;
    }
  });
}

/** The parts of a node-postgres Client that pgDatabase uses (lets tests pass a fake). */
export type PgClientLike = {
  connect(): Promise<unknown>;
  query(text: string, params?: unknown[]): Promise<{ rows: unknown[] }>;
  end(): Promise<void>;
};

/**
 * node-postgres, one client per transaction, as Cloudflare recommends with
 * Hyperdrive (Hyperdrive keeps the real connection pool). The connection
 * string comes from the Hyperdrive binding, never from input.
 */
export function pgDatabase(connectionString: string, makeClient: (cs: string) => PgClientLike = (cs) => new Client({ connectionString: cs })): TransactionalDatabase {
  return {
    async transaction<T>(fn: (query: TxQuery) => Promise<T>): Promise<T> {
      const client = makeClient(connectionString);
      await client.connect();
      try {
        await client.query("BEGIN");
        try {
          const result = await fn(async (text, params) => {
            const res = await client.query(text, params);
            return { rows: res.rows as never[] };
          });
          await client.query("COMMIT");
          return result;
        } catch (err) {
          await client.query("ROLLBACK").catch(() => {});
          throw err;
        }
      } finally {
        await client.end().catch(() => {});
      }
    },
  };
}
