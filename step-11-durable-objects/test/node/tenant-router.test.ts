// The tenant router (src/data/tenant-router.ts) with two offline Postgres
// databases (PGlite), both built by the real migration runner from the same
// neon/migrations: a SHARED database (catalog + demo seed for both demo
// companies) and a DEDICATED database for demo-org-b, holding different rows
// (order SO-9001). The shared database's demo-org-b rows are a decoy: if
// anything ever read them for the enterprise company, the tests would see it.
// The dedicated database is recorded as enterprise_1 by the runner, as
// `npm run neon:migrate -- --db enterprise_1` records a real branch; the
// router reads that record back inside every dedicated transaction.
import { beforeAll, describe, expect, it } from "vitest";
import { createSalesReader } from "../../src/data/sales";
import { DEDICATED_DATABASES, SHARED_BINDING } from "../../src/data/database-map";
import { type TransactionalDatabase, withTenant } from "../../src/data/tenant-db";
import { createTenantCatalog, type TenantRecord } from "../../src/data/tenants";
import { DATABASE_IDENTITY_QUERY, databaseFor, storageFor, type TenantStorage, TenantRoutingError } from "../../src/data/tenant-router";
import { asRole, freshDatabase, ORG_A, ORG_B, PGLITE_SETUP_TIMEOUT_MS, plannedMigrations, type TestDb } from "./helpers/pglite-db";

const SHARED_CS = "postgres://stockroom_app:x@shared.hyperdrive.local:5432/stockroom";
const DEDICATED_CS = "postgres://stockroom_app:x@enterprise-1.hyperdrive.local:5432/stockroom";

let shared: TestDb;
let dedicated: TestDb;
// Wrong databases for the identity check: recorded as shared, recorded as
// another enterprise database, and migrated without migration 0007 (so the
// Worker's role cannot read the record at all).
let recordedShared: TestDb;
let recordedOther: TestDb;
let without0007: TestDb;

beforeAll(async () => {
  shared = await freshDatabase();
  dedicated = await freshDatabase({ seed: false, target: "enterprise_1" });
  recordedShared = await freshDatabase({ target: "shared" });
  recordedOther = await freshDatabase({ seed: false, target: "enterprise_9" });
  without0007 = await freshDatabase({ seed: false, target: "enterprise_1" }, (await plannedMigrations()).filter((f) => f.version !== "0007"));
  // demo-org-b's own rows in its dedicated database, written as the owner
  // with the company set, like any seed.
  await withTenant(asRole(dedicated, "stockroom_owner"), ORG_B, async (q) => {
    await q(`INSERT INTO sales.customers (org_id, id, name, city) VALUES ($1, 'd1000000-0000-4000-8000-000000000001', 'Dedicated Customer (demo)', 'Silo City')`, [ORG_B]);
    await q(`INSERT INTO sales.products (org_id, id, sku, name, unit_price_cents) VALUES ($1, 'd2000000-0000-4000-8000-000000000001', 'DED-1', 'Dedicated product', 1000)`, [ORG_B]);
    await q(
      `INSERT INTO sales.orders (org_id, id, order_number, customer_id, status, ordered_at) VALUES ($1, 'd3000000-0000-4000-8000-000000000001', 'SO-9001', 'd1000000-0000-4000-8000-000000000001', 'paid', '2026-12-02T10:00:00Z')`,
      [ORG_B],
    );
    await q(
      `INSERT INTO sales.order_items (org_id, order_id, line_no, product_id, quantity, unit_price_cents) VALUES ($1, 'd3000000-0000-4000-8000-000000000001', 1, 'd2000000-0000-4000-8000-000000000001', 2, 1000)`,
      [ORG_B],
    );
  });
}, PGLITE_SETUP_TIMEOUT_MS);

/** A Worker env with Hyperdrive-shaped bindings (only connectionString is read). */
const envWith = (bindings: Record<string, unknown>) => bindings as unknown as Env;
const fullEnv = () => envWith({ HYPERDRIVE_SHARED: { connectionString: SHARED_CS }, HYPERDRIVE_ENTERPRISE_1: { connectionString: DEDICATED_CS } });

/**
 * Opens the PGlite database a connection string names, as the Worker's role;
 * records every open and every statement. behindDedicated stands in for a
 * Hyperdrive binding whose configuration reaches another database than the
 * one it should: its connection string still differs from the shared one.
 */
function opener(behindDedicated: () => TestDb = () => dedicated) {
  const opened: string[] = [];
  const statements: string[] = [];
  const recording = (db: TransactionalDatabase): TransactionalDatabase => ({
    transaction: (fn) => db.transaction((q) => fn((text, params) => (statements.push(text), q(text, params)))),
  });
  const open = (cs: string): TransactionalDatabase => {
    opened.push(cs);
    if (cs === SHARED_CS) return recording(asRole(shared, "stockroom_app"));
    if (cs === DEDICATED_CS) return recording(asRole(behindDedicated(), "stockroom_app"));
    throw new Error("unexpected connection string");
  };
  return { open, opened, statements };
}

const rec = (over: Partial<TenantRecord>): TenantRecord => ({ tier: "shared", status: "active", databaseKey: null, ...over });

describe("storageFor", () => {
  it("routes shared to HYPERDRIVE_SHARED and enterprise only to its own binding", () => {
    expect(SHARED_BINDING).toBe("HYPERDRIVE_SHARED");
    expect(DEDICATED_DATABASES).toEqual({ enterprise_1: "HYPERDRIVE_ENTERPRISE_1" });
    expect(Object.isFrozen(DEDICATED_DATABASES)).toBe(true);
    expect(storageFor(rec({}))).toEqual({ kind: "shared", binding: "HYPERDRIVE_SHARED" });
    expect(storageFor(rec({ tier: "enterprise", databaseKey: "enterprise_1" }))).toEqual({ kind: "dedicated", key: "enterprise_1", binding: "HYPERDRIVE_ENTERPRISE_1" });
  });

  it("refuses closed companies, unassigned or unknown keys, and a shared company with a key", () => {
    for (const r of [
      rec({ status: "closed" }),
      rec({ tier: "enterprise", status: "closed", databaseKey: "enterprise_1" }),
      rec({ tier: "enterprise", databaseKey: null }),
      rec({ tier: "enterprise", databaseKey: "enterprise_2" }),
      rec({ tier: "enterprise", databaseKey: "shared" }),
      rec({ tier: "enterprise", databaseKey: "constructor" }),
      rec({ tier: "enterprise", databaseKey: "__proto__" }),
      rec({ tier: "enterprise", databaseKey: "HYPERDRIVE_SHARED" }),
      rec({ tier: "shared", databaseKey: "enterprise_1" }),
      rec({ tier: "gold" as never }),
    ]) {
      expect(() => storageFor(r), JSON.stringify(r)).toThrow(TenantRoutingError);
    }
  });
});

describe("databaseFor", () => {
  it("opens exactly the selected binding's connection", () => {
    const a = opener();
    databaseFor(storageFor(rec({})), fullEnv(), a.open);
    expect(a.opened).toEqual([SHARED_CS]);
    const b = opener();
    databaseFor(storageFor(rec({ tier: "enterprise", databaseKey: "enterprise_1" })), fullEnv(), b.open);
    expect(b.opened).toEqual([DEDICATED_CS]);
  });

  it("fails closed when the dedicated binding is missing or misconfigured, and never opens the shared database instead", () => {
    const storage = storageFor(rec({ tier: "enterprise", databaseKey: "enterprise_1" }));
    const envs = [
      envWith({ HYPERDRIVE_SHARED: { connectionString: SHARED_CS } }),
      envWith({ HYPERDRIVE_SHARED: { connectionString: SHARED_CS }, HYPERDRIVE_ENTERPRISE_1: undefined }),
      envWith({ HYPERDRIVE_SHARED: { connectionString: SHARED_CS }, HYPERDRIVE_ENTERPRISE_1: "postgres://not-a-binding" }),
      envWith({ HYPERDRIVE_SHARED: { connectionString: SHARED_CS }, HYPERDRIVE_ENTERPRISE_1: { connectionString: "" } }),
      envWith({ HYPERDRIVE_SHARED: { connectionString: SHARED_CS }, HYPERDRIVE_ENTERPRISE_1: { connectionString: "mysql://x" } }),
      // A dedicated binding pointing at the shared database is a misconfiguration.
      envWith({ HYPERDRIVE_SHARED: { connectionString: SHARED_CS }, HYPERDRIVE_ENTERPRISE_1: { connectionString: SHARED_CS } }),
      // Inherited, not own, properties do not count.
      Object.assign(Object.create({ HYPERDRIVE_ENTERPRISE_1: { connectionString: DEDICATED_CS } }), { HYPERDRIVE_SHARED: { connectionString: SHARED_CS } }) as Env,
    ];
    for (const env of envs) {
      const o = opener();
      expect(() => databaseFor(storage, env, o.open)).toThrow(TenantRoutingError);
      expect(o.opened).toEqual([]);
    }
  });

  it("refuses a storage value that names a binding the fixed map does not give its key", () => {
    const forged: TenantStorage[] = [
      { kind: "dedicated", key: "enterprise_1", binding: "HYPERDRIVE_SHARED" },
      { kind: "dedicated", key: "enterprise_9", binding: "HYPERDRIVE_ENTERPRISE_9" },
      { kind: "shared", binding: "HYPERDRIVE_ENTERPRISE_1" },
    ];
    for (const s of forged) {
      const o = opener();
      expect(() => databaseFor(s, fullEnv(), o.open), JSON.stringify(s)).toThrow(TenantRoutingError);
      expect(o.opened).toEqual([]);
    }
  });

  it("refuses everything when the shared binding itself is missing", () => {
    const o = opener();
    expect(() => databaseFor(storageFor(rec({})), envWith({}), o.open)).toThrow(TenantRoutingError);
    expect(o.opened).toEqual([]);
  });
});

describe("routing end to end, from the catalog to the sales tools' reader", () => {
  async function readerFor(orgId: string, behindDedicated?: () => TestDb) {
    const record = await createTenantCatalog(asRole(shared, "stockroom_app")).lookup(orgId);
    if (!record) throw new Error("no catalog row");
    const o = opener(behindDedicated);
    const db = databaseFor(storageFor(record), fullEnv(), o.open);
    return { reader: createSalesReader(db, orgId), opened: o.opened, statements: o.statements, db };
  }

  it("serves the shared company from the shared database", async () => {
    const { reader, opened } = await readerFor(ORG_A);
    expect(opened).toEqual([SHARED_CS]);
    expect((await reader.listOrders({ limit: 50 })).map((o) => o.orderNumber).sort()).toEqual(["SO-1001", "SO-1002", "SO-1003", "SO-1004"]);
  });

  it("serves the enterprise company only from its dedicated database, never the shared decoy rows", async () => {
    const { reader, opened } = await readerFor(ORG_B);
    expect(opened).toEqual([DEDICATED_CS]);
    expect((await reader.listOrders({ limit: 50 })).map((o) => o.orderNumber)).toEqual(["SO-9001"]);
    expect(await reader.getOrder("SO-1001")).toBeNull(); // exists for B only in the shared database
    expect((await reader.getOrder("SO-9001"))?.customer).toBe("Dedicated Customer (demo)");
  });

  it("checks the dedicated database's identity in every transaction, after SET TRANSACTION and before the company is set", async () => {
    const { reader, statements } = await readerFor(ORG_B);
    await reader.listOrders({ limit: 50 });
    await reader.getOrder("SO-9001");
    const transactions = statements.join("\n").split(/(?=SET TRANSACTION READ ONLY)/).map((t) => t.split("\n").filter(Boolean));
    expect(transactions.length).toBeGreaterThanOrEqual(2);
    for (const t of transactions) {
      expect(t[0]).toBe("SET TRANSACTION READ ONLY");
      expect(t[1]).toBe(DATABASE_IDENTITY_QUERY);
      expect(t[2]).toMatch(/set_config\('app\.tenant_id'/);
      expect(t.filter((s) => s === DATABASE_IDENTITY_QUERY)).toHaveLength(1);
    }
  });

  it("refuses the enterprise company when its binding reaches the shared database, and reads nothing there", async () => {
    // The live Step C case: a different connection string, the shared database behind it.
    const { reader, opened, statements } = await readerFor(ORG_B, () => shared);
    expect(opened).toEqual([DEDICATED_CS]);
    await expect(reader.listOrders({ limit: 50 })).rejects.toThrow(TenantRoutingError);
    await expect(reader.getOrder("SO-1001")).rejects.toThrow(TenantRoutingError);
    // Only the identity check ran: the company was never set, no sales table was touched.
    expect(statements.filter((s) => s !== "SET TRANSACTION READ ONLY" && s !== DATABASE_IDENTITY_QUERY)).toEqual([]);
    // The shared company is unaffected.
    expect((await (await readerFor(ORG_A)).reader.listOrders({ limit: 50 })).length).toBe(4);
  });

  it("lets only a first, exact SET TRANSACTION READ ONLY run before the identity check", async () => {
    const storage = storageFor(rec({ tier: "enterprise", databaseKey: "enterprise_1" }));
    const attempts: string[][] = [
      ["SET TRANSACTION READ WRITE"],
      ["SET TRANSACTION ISOLATION LEVEL SERIALIZABLE"],
      ["SET TRANSACTION READ ONLY, READ WRITE"],
      ["set transaction read only"],
      ["  SET TRANSACTION READ ONLY"],
      ["SET TRANSACTION READ ONLY; SELECT order_number FROM sales.orders"],
      ["SET SESSION CHARACTERISTICS AS TRANSACTION READ WRITE"],
      ["SET TRANSACTION READ ONLY", "SET TRANSACTION READ ONLY"],
    ];
    for (const attempt of attempts) {
      // Behind the binding is the shared database: every attempt must reach the
      // identity check, and stop there, before its own transaction-mode statement.
      const o = opener(() => shared);
      const run = databaseFor(storage, fullEnv(), o.open).transaction(async (q) => {
        for (const text of attempt) await q(text);
      });
      await expect(run, JSON.stringify(attempt)).rejects.toThrow(TenantRoutingError);
      const allowedFirst = attempt[0] === "SET TRANSACTION READ ONLY" ? 1 : 0;
      expect(o.statements, JSON.stringify(attempt)).toEqual([...attempt.slice(0, allowedFirst), DATABASE_IDENTITY_QUERY]);
    }
    // On the right database another transaction mode still waits for the
    // identity check; Postgres then refuses an isolation level set that late.
    const o = opener();
    await expect(databaseFor(storage, fullEnv(), o.open).transaction((q) => q("SET TRANSACTION ISOLATION LEVEL SERIALIZABLE"))).rejects.toMatchObject({ code: "25001" });
    expect(o.statements).toEqual([DATABASE_IDENTITY_QUERY, "SET TRANSACTION ISOLATION LEVEL SERIALIZABLE"]);
    const rw = opener();
    await databaseFor(storage, fullEnv(), rw.open).transaction((q) => q("SET TRANSACTION READ WRITE"));
    expect(rw.statements).toEqual([DATABASE_IDENTITY_QUERY, "SET TRANSACTION READ WRITE"]);
  });

  it("refuses a database recorded as shared, as another enterprise database, or not readable as one", async () => {
    for (const [name, db] of [["recorded shared", () => recordedShared], ["recorded enterprise_9", () => recordedOther], ["without 0007", () => without0007]] as const) {
      const { reader, statements } = await readerFor(ORG_B, db);
      await expect(reader.listOrders({ limit: 50 }), name).rejects.toThrow(TenantRoutingError);
      expect(statements.filter((s) => s !== "SET TRANSACTION READ ONLY" && s !== DATABASE_IDENTITY_QUERY), name).toEqual([]);
    }
  });

  it("keeps withTenant's transaction-local company on the dedicated database", async () => {
    const app = asRole(dedicated, "stockroom_app");
    // Another company on the dedicated database sees nothing, even unfiltered.
    const asA = await withTenant(app, ORG_A, async (q) => (await q("SELECT order_number FROM sales.orders")).rows);
    expect(asA).toEqual([]);
    // After a transaction, the company setting is gone: no rows, no setting.
    await withTenant(app, ORG_B, async (q) => q("SELECT 1"));
    const after = await app.transaction(async (q) => ({
      rows: (await q("SELECT order_number FROM sales.orders")).rows,
      setting: (await q<{ v: string | null }>("SELECT current_setting('app.tenant_id', true) AS v")).rows[0]!.v,
    }));
    expect(after.rows).toEqual([]);
    expect(after.setting === null || after.setting === "").toBe(true);
  });

  it("refuses unknown and closed companies before any database is chosen", async () => {
    const catalog = createTenantCatalog(asRole(shared, "stockroom_app"));
    expect(await catalog.lookup("orgUnknown123")).toBeNull();
    await withTenant(asRole(shared, "stockroom_owner"), "orgClosedEnt1", (q) =>
      q("INSERT INTO stockroom.tenants (org_id, tier, status, database_key) VALUES ('orgClosedEnt1', 'enterprise', 'closed', 'enterprise_1')"),
    );
    const closed = await catalog.lookup("orgClosedEnt1");
    expect(() => storageFor(closed!)).toThrow(TenantRoutingError);
  });

  it("the catalog refuses a shared row with a key, and the Worker's role cannot assign keys", async () => {
    const owner = asRole(shared, "stockroom_owner");
    await expect(withTenant(owner, "orgBadKey1", (q) => q("INSERT INTO stockroom.tenants (org_id, tier, database_key) VALUES ('orgBadKey1', 'shared', 'enterprise_1')"))).rejects.toMatchObject({ code: "23514" });
    await expect(withTenant(owner, "orgBadKey2", (q) => q("INSERT INTO stockroom.tenants (org_id, tier, database_key) VALUES ('orgBadKey2', 'enterprise', 'Bad Key')"))).rejects.toMatchObject({ code: "23514" });
    await expect(
      withTenant(asRole(shared, "stockroom_app"), ORG_B, (q) => q("UPDATE stockroom.tenants SET database_key = 'enterprise_2' WHERE org_id = $1", [ORG_B])),
    ).rejects.toMatchObject({ code: "42501" });
  });
});
