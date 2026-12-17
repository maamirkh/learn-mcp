// The Neon schema, roles and row-level security, on an offline Postgres
// (PGlite) with the real migrations and demo seed. Each test is something the
// database itself must refuse or hide, no matter what the Worker's code does.
import { beforeAll, describe, expect, it } from "vitest";
import { TenantRequiredError, withTenant } from "../../src/data/tenant-db";
import { asRole, freshDatabase, PGLITE_SETUP_TIMEOUT_MS, ORG_A, ORG_B, TABLES, type TestDb } from "./helpers/pglite-db";

let db: TestDb;
beforeAll(async () => {
  db = await freshDatabase();
}, PGLITE_SETUP_TIMEOUT_MS);

/** Row counts per company, read as the superuser (outside row-level security). */
async function truth(table: string) {
  const { rows } = await db.query<{ org_id: string; n: number }>(`SELECT org_id, count(*)::int AS n FROM sales.${table} GROUP BY org_id`);
  return Object.fromEntries(rows.map((r) => [r.org_id, r.n])) as Record<string, number>;
}

async function pgError(p: Promise<unknown>): Promise<{ code?: string; message: string }> {
  try {
    await p;
  } catch (e) {
    return e as { code?: string; message: string };
  }
  throw new Error("expected the database to refuse this");
}

describe("roles", () => {
  it("gives the Worker's role no way around row-level security", async () => {
    const { rows } = await db.query<Record<string, unknown>>(
      `SELECT rolsuper, rolbypassrls, rolcreaterole, rolcreatedb, rolinherit,
              pg_has_role('stockroom_app', 'stockroom_owner', 'MEMBER') AS member_of_owner
         FROM pg_roles WHERE rolname = 'stockroom_app'`,
    );
    expect(rows[0]).toEqual({ rolsuper: false, rolbypassrls: false, rolcreaterole: false, rolcreatedb: false, rolinherit: false, member_of_owner: false });

    const owner = await db.query<Record<string, unknown>>(`SELECT rolcanlogin, rolsuper, rolbypassrls FROM pg_roles WHERE rolname = 'stockroom_owner'`);
    expect(owner.rows[0]).toEqual({ rolcanlogin: false, rolsuper: false, rolbypassrls: false });

    // stockroom_app owns nothing in the sales schema.
    const owned = await db.query(
      `SELECT c.relname FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = 'sales' AND pg_get_userbyid(c.relowner) <> 'stockroom_owner'`,
    );
    expect(owned.rows).toEqual([]);
  });

  it("lets the Worker's role read, and insert only the columns migration 0008 grants: no update, no delete", async () => {
    // Table-wide, still SELECT only (0003): INSERT is granted column by column.
    for (const table of TABLES) {
      const { rows } = await db.query<{ privilege_type: string }>(
        `SELECT privilege_type FROM information_schema.role_table_grants
          WHERE grantee = 'stockroom_app' AND table_schema = 'sales' AND table_name = $1`,
        [table],
      );
      expect(rows.map((r) => r.privilege_type), table).toEqual(["SELECT"]);
    }
    const inserts = await db.query<{ table_name: string; column_name: string }>(
      `SELECT table_name, column_name FROM information_schema.column_privileges
        WHERE grantee = 'stockroom_app' AND table_schema = 'sales' AND privilege_type = 'INSERT'
        ORDER BY table_name, column_name`,
    );
    const byTable: Record<string, string[]> = {};
    for (const r of inserts.rows) (byTable[r.table_name] ??= []).push(r.column_name);
    for (const cols of Object.values(byTable)) cols.sort();
    expect(byTable).toEqual({
      customers: ["city", "name", "org_id"],
      // Step 12 (0013): the order-import records.
      import_rows: ["import_id", "order_id", "org_id", "outcome", "reason", "row_number"],
      imports: ["org_id", "request_id", "started_by", "total_rows"],
      order_items: ["line_no", "order_id", "org_id", "product_id", "quantity", "unit_price_cents"],
      orders: ["customer_id", "order_number", "ordered_at", "org_id", "status"],
      products: ["name", "org_id", "sku", "unit_price_cents"],
    });
    // No UPDATE, DELETE, TRUNCATE or other write privilege on any column or
    // table, except (Step 12, 0013) stopping an import: its status and reason.
    const other = await db.query(
      `SELECT table_name, privilege_type FROM information_schema.column_privileges
        WHERE grantee = 'stockroom_app' AND table_schema = 'sales' AND privilege_type NOT IN ('SELECT', 'INSERT')
       UNION ALL
       SELECT table_name, privilege_type FROM information_schema.role_table_grants
        WHERE grantee = 'stockroom_app' AND table_schema = 'sales' AND privilege_type <> 'SELECT'
       ORDER BY 1, 2`,
    );
    expect(other.rows).toEqual([
      { table_name: "imports", privilege_type: "UPDATE" },
      { table_name: "imports", privilege_type: "UPDATE" },
    ]);
    const updatable = await db.query<{ column_name: string }>(
      `SELECT column_name FROM information_schema.column_privileges
        WHERE grantee = 'stockroom_app' AND table_schema = 'sales' AND privilege_type = 'UPDATE' ORDER BY column_name`,
    );
    expect(updatable.rows.map((r) => r.column_name)).toEqual(["status", "stop_reason"]);

    const app = asRole(db, "stockroom_app");
    const denied = [
      // A key or timestamp the caller would choose: not granted.
      `INSERT INTO sales.customers (org_id, id, name) VALUES ($1, 'a1000000-0000-4000-8000-0000000000ff', 'x')`,
      `INSERT INTO sales.customers (org_id, name, created_at) VALUES ($1, 'x', now())`,
      `UPDATE sales.customers SET name = 'Changed' WHERE org_id = $1`,
      `UPDATE sales.orders SET status = 'cancelled' WHERE org_id = $1`,
      `DELETE FROM sales.order_items WHERE org_id = $1`,
      `DELETE FROM sales.orders WHERE org_id = $1`,
    ];
    for (const sql of denied) {
      const err = await pgError(withTenant(app, ORG_A, (q) => q(sql, [ORG_A])));
      expect(err.message, sql).toMatch(/permission denied/);
    }
    // The granted columns work, for the company set in the transaction only.
    const added = await withTenant(app, ORG_A, async (q) => (await q<{ org_id: string }>(`INSERT INTO sales.customers (org_id, name) VALUES ($1, 'Granted (demo)') RETURNING org_id`, [ORG_A])).rows);
    expect(added).toEqual([{ org_id: ORG_A }]);
    const smuggled = await pgError(withTenant(app, ORG_A, (q) => q(`INSERT INTO sales.customers (org_id, name) VALUES ($1, 'Smuggled (demo)')`, [ORG_B])));
    expect(smuggled.message).toMatch(/row-level security/);
    await db.query(`DELETE FROM sales.customers WHERE org_id = $1 AND name = 'Granted (demo)'`, [ORG_A]);
  });

  it("has one SECURITY DEFINER function in the sales schema: 0010's replace_policy_document", async () => {
    const { rows } = await db.query(
      `SELECT p.proname FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace WHERE n.nspname = 'sales' AND p.prosecdef`,
    );
    expect(rows).toEqual([{ proname: "replace_policy_document" }]);
  });
});

describe("row-level security", () => {
  it("is enabled and forced on every sales table, with one policy checking the company both ways", async () => {
    const tables = await db.query<{ relname: string; relrowsecurity: boolean; relforcerowsecurity: boolean }>(
      `SELECT c.relname, c.relrowsecurity, c.relforcerowsecurity
         FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = 'sales' AND c.relkind = 'r' ORDER BY c.relname`,
    );
    // The four sales tables (0002), the two policy tables (0010) and the two
    // order-import tables (0013).
    const all = [...TABLES, "policy_documents", "policy_passages", "imports", "import_rows"];
    expect(tables.rows.map((t) => t.relname).sort()).toEqual(all.sort());
    for (const t of tables.rows) {
      expect(t.relrowsecurity, t.relname).toBe(true);
      expect(t.relforcerowsecurity, t.relname).toBe(true);
    }
    const policies = await db.query<{ tablename: string; cmd: string; qual: string; with_check: string; permissive: string }>(
      `SELECT tablename, cmd, qual, with_check, permissive FROM pg_policies WHERE schemaname = 'sales'`,
    );
    expect(policies.rows).toHaveLength(all.length);
    for (const p of policies.rows) {
      expect(p.cmd, p.tablename).toBe("ALL");
      expect(p.permissive, p.tablename).toBe("PERMISSIVE");
      for (const expr of [p.qual, p.with_check]) {
        expect(expr, p.tablename).toContain("current_setting('app.tenant_id'::text, true)");
        expect(expr, p.tablename).toContain("org_id");
      }
    }
  });

  it("shows nothing when no company is set", async () => {
    const app = asRole(db, "stockroom_app");
    for (const table of TABLES) {
      expect((await truth(table))[ORG_A], table).toBeGreaterThan(0);
      const unset = await app.transaction((q) => q(`SELECT * FROM sales.${table}`));
      expect(unset.rows, table).toEqual([]);
      // An empty setting, as left behind by an earlier transaction on the same connection.
      const empty = await app.transaction(async (q) => {
        await q("SELECT set_config('app.tenant_id', '', false)");
        return q(`SELECT * FROM sales.${table}`);
      });
      expect(empty.rows, table).toEqual([]);
    }
    await db.query("RESET app.tenant_id");
  });

  it("refuses a missing or malformed company before reaching the database", async () => {
    let touched = false;
    const spy = { transaction: async () => ((touched = true), undefined) } as never;
    for (const bad of ["", " ", "a b", "x".repeat(129), "demo-org-a'; --", undefined as unknown as string]) {
      await expect(withTenant(spy, bad, async () => 1)).rejects.toBeInstanceOf(TenantRequiredError);
    }
    expect(touched).toBe(false);
  });

  it("shows each company only its own rows, even with no WHERE clause", async () => {
    const app = asRole(db, "stockroom_app");
    for (const org of [ORG_A, ORG_B]) {
      for (const table of TABLES) {
        const { rows } = await withTenant(app, org, (q) => q<{ org_id: string }>(`SELECT org_id FROM sales.${table}`));
        expect(rows.length, `${org} ${table}`).toBe((await truth(table))[org]);
        expect(new Set(rows.map((r) => r.org_id)), `${org} ${table}`).toEqual(new Set([org]));
      }
    }
  });

  it("finds another company's row by its exact primary key as nothing at all", async () => {
    const app = asRole(db, "stockroom_app");
    const { rows } = await withTenant(app, ORG_A, (q) =>
      q(`SELECT * FROM sales.customers WHERE id = 'b1000000-0000-4000-8000-000000000001'`),
    );
    expect(rows).toEqual([]);
  });

  it("keeps the company to one transaction, so a reused connection never carries it over", async () => {
    const app = asRole(db, "stockroom_app");
    for (let i = 0; i < 50; i++) {
      const org = i % 2 === 0 ? ORG_A : ORG_B;
      const { rows } = await withTenant(app, org, (q) => q<{ org_id: string }>("SELECT DISTINCT org_id FROM sales.orders"));
      expect(rows.map((r) => r.org_id)).toEqual([org]);
      // Same single connection, next transaction, no company set.
      const after = await app.transaction((q) => q("SELECT current_setting('app.tenant_id', true) AS t, (SELECT count(*)::int FROM sales.orders) AS n"));
      expect(after.rows[0]).toEqual({ t: "", n: 0 });
    }
  });

  it("enforces the company on writes too (WITH CHECK), even for the table owner", async () => {
    // stockroom_owner can write, but FORCE puts it under the same policy.
    const owner = asRole(db, "stockroom_owner");
    const other = await pgError(
      withTenant(owner, ORG_A, (q) => q(`INSERT INTO sales.customers (org_id, name) VALUES ($1, 'Smuggled (demo)')`, [ORG_B])),
    );
    expect(other.message).toMatch(/row-level security/);
    const move = await pgError(
      withTenant(owner, ORG_A, (q) => q(`UPDATE sales.customers SET org_id = $1 WHERE id = 'a1000000-0000-4000-8000-000000000001'`, [ORG_B])),
    );
    expect(move.message).toMatch(/row-level security/);
    const unset = await pgError(owner.transaction((q) => q(`INSERT INTO sales.customers (org_id, name) VALUES ($1, 'No company (demo)')`, [ORG_A])));
    expect(unset.message).toMatch(/row-level security/);
    // Another company's rows cannot be changed or deleted: they are not visible.
    const touched = await withTenant(owner, ORG_A, async (q) => {
      const upd = await q(`UPDATE sales.customers SET name = 'Changed' WHERE org_id = $1 RETURNING id`, [ORG_B]);
      const del = await q(`DELETE FROM sales.orders WHERE org_id = $1 RETURNING id`, [ORG_B]);
      return upd.rows.length + del.rows.length;
    });
    expect(touched).toBe(0);
    expect((await truth("orders"))[ORG_B]).toBe(3);
  });

  it("runs read-only transactions read-only", async () => {
    const owner = asRole(db, "stockroom_owner");
    const err = await pgError(
      withTenant(owner, ORG_A, (q) => q(`INSERT INTO sales.customers (org_id, name) VALUES ($1, 'x')`, [ORG_A]), { readOnly: true }),
    );
    expect(err.message).toMatch(/read-only transaction/);
  });

  it("stops a kept query function from working after its transaction", async () => {
    let kept: Parameters<Parameters<typeof withTenant>[2]>[0] | undefined;
    await withTenant(asRole(db, "stockroom_app"), ORG_A, async (q) => {
      kept = q;
    });
    await expect(kept!("SELECT 1")).rejects.toThrow(/ended/);
  });
});

describe("composite foreign keys", () => {
  // Run as the superuser, which bypasses row-level security entirely, to show
  // the keys refuse cross-company references on their own.
  it("refuses an order that points at another company's customer", async () => {
    const err = await pgError(
      db.query(
        `INSERT INTO sales.orders (org_id, order_number, customer_id, status, ordered_at)
         VALUES ($1, 'X-1', 'b1000000-0000-4000-8000-000000000001', 'pending', now())`,
        [ORG_A],
      ),
    );
    expect(err.message).toMatch(/foreign key/);
  });

  it("refuses an order line that points at another company's order or product", async () => {
    const product = await pgError(
      db.query(
        `INSERT INTO sales.order_items (org_id, order_id, line_no, product_id, quantity, unit_price_cents)
         VALUES ($1, 'a3000000-0000-4000-8000-000000000001', 9, 'b2000000-0000-4000-8000-000000000001', 1, 100)`,
        [ORG_A],
      ),
    );
    expect(product.message).toMatch(/foreign key/);
    const order = await pgError(
      db.query(
        `INSERT INTO sales.order_items (org_id, order_id, line_no, product_id, quantity, unit_price_cents)
         VALUES ($1, 'b3000000-0000-4000-8000-000000000001', 9, 'a2000000-0000-4000-8000-000000000001', 1, 100)`,
        [ORG_A],
      ),
    );
    expect(order.message).toMatch(/foreign key/);
  });

  it("refuses moving a row to another company while its children stay behind", async () => {
    const err = await pgError(db.query(`UPDATE sales.customers SET org_id = $1 WHERE id = 'a1000000-0000-4000-8000-000000000001'`, [ORG_B]));
    expect(err.message).toMatch(/foreign key/);
  });
});
