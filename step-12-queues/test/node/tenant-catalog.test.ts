// The tenants catalog (neon/migrations/0004, src/data/tenants.ts) on an
// offline Postgres (PGlite) with the real migrations and demo seed: the tier
// comes only from the company's own row, row-level security hides every other
// row, the Worker's role can only read, and anything unexpected fails closed.
import { beforeAll, describe, expect, it } from "vitest";
import { TenantRequiredError, type TransactionalDatabase, withTenant } from "../../src/data/tenant-db";
import { createTenantCatalog, TenantCatalogError } from "../../src/data/tenants";
import { asRole, freshDatabase, ORG_A, ORG_B, PGLITE_SETUP_TIMEOUT_MS, type TestDb } from "./helpers/pglite-db";

let db: TestDb;
beforeAll(async () => {
  db = await freshDatabase();
}, PGLITE_SETUP_TIMEOUT_MS);

async function pgError(p: Promise<unknown>): Promise<string> {
  try {
    await p;
  } catch (e) {
    return (e as { code?: string }).code ?? String(e);
  }
  throw new Error("expected the database to refuse");
}

describe("tenants catalog", () => {
  it("gives each seeded company its own tier, as the Worker's role", async () => {
    const catalog = createTenantCatalog(asRole(db, "stockroom_app"));
    expect(await catalog.lookup(ORG_A)).toEqual({ tier: "shared", status: "active", databaseKey: null });
    expect(await catalog.lookup(ORG_B)).toEqual({ tier: "enterprise", status: "active", databaseKey: "enterprise_1" });
  });

  it("returns null for a company with no row: there is no default tier", async () => {
    expect(await createTenantCatalog(asRole(db, "stockroom_app")).lookup("orgWithNoRow123")).toBeNull();
  });

  it("refuses a malformed company ID before it reaches the database", async () => {
    const catalog = createTenantCatalog(asRole(db, "stockroom_app"));
    for (const id of ["", "a:b", "x' OR '1'='1", "a".repeat(129)]) await expect(catalog.lookup(id)).rejects.toBeInstanceOf(TenantRequiredError);
  });

  it("row-level security shows a company only its own row, and nothing with no company set", async () => {
    const app = asRole(db, "stockroom_app");
    const all = (orgId: string) => withTenant(app, orgId, async (q) => (await q<{ org_id: string }>("SELECT org_id FROM stockroom.tenants")).rows, { readOnly: true });
    // A query without its WHERE clause still sees one row: the company's own.
    expect(await all(ORG_A)).toEqual([{ org_id: ORG_A }]);
    expect(await all(ORG_B)).toEqual([{ org_id: ORG_B }]);
    // Asking for B's row while acting as A finds nothing.
    const crossed = await withTenant(app, ORG_A, async (q) => (await q("SELECT tier FROM stockroom.tenants WHERE org_id = $1", [ORG_B])).rows);
    expect(crossed).toEqual([]);
    const none = await app.transaction(async (q) => (await q("SELECT org_id FROM stockroom.tenants")).rows);
    expect(none).toEqual([]);
  });

  it("the Worker's role cannot write the catalog, even for its own company", async () => {
    const app = asRole(db, "stockroom_app");
    expect(await pgError(withTenant(app, ORG_A, (q) => q("UPDATE stockroom.tenants SET tier = 'enterprise' WHERE org_id = $1", [ORG_A])))).toBe("42501");
    expect(await pgError(withTenant(app, "orgNew1", (q) => q("INSERT INTO stockroom.tenants (org_id, tier) VALUES ('orgNew1', 'enterprise')")))).toBe("42501");
    expect(await pgError(withTenant(app, ORG_A, (q) => q("DELETE FROM stockroom.tenants WHERE org_id = $1", [ORG_A])))).toBe("42501");
  });

  it("the owner can only write a company's row with that company set, and only valid values", async () => {
    const owner = asRole(db, "stockroom_owner");
    // RLS is forced on the owner too: writing B's row while acting as A is refused.
    expect(await pgError(withTenant(owner, ORG_A, (q) => q("INSERT INTO stockroom.tenants (org_id, tier) VALUES ('orgSneaky1', 'shared')")))).toBe("42501");
    expect(await pgError(withTenant(owner, "orgBad1", (q) => q("INSERT INTO stockroom.tenants (org_id, tier) VALUES ('orgBad1', 'gold')")))).toBe("23514");
    expect(await pgError(withTenant(owner, "orgBad2", (q) => q("INSERT INTO stockroom.tenants (org_id, tier, status) VALUES ('orgBad2', 'shared', 'paused')")))).toBe("23514");
  });

  it("has forced row-level security and gives the Worker's role SELECT only", async () => {
    const { rows } = await db.query<{ relrowsecurity: boolean; relforcerowsecurity: boolean }>(
      "SELECT relrowsecurity, relforcerowsecurity FROM pg_class WHERE oid = 'stockroom.tenants'::regclass",
    );
    expect(rows[0]).toEqual({ relrowsecurity: true, relforcerowsecurity: true });
    const grants = await db.query<{ privilege_type: string }>(
      "SELECT privilege_type FROM information_schema.role_table_grants WHERE grantee = 'stockroom_app' AND table_schema = 'stockroom' AND table_name = 'tenants'",
    );
    expect(grants.rows.map((g) => g.privilege_type)).toEqual(["SELECT"]);
  });

  it("reads a closed company's status", async () => {
    await withTenant(asRole(db, "stockroom_owner"), "orgClosed1", (q) => q("INSERT INTO stockroom.tenants (org_id, tier, status) VALUES ('orgClosed1', 'shared', 'closed')"));
    expect(await createTenantCatalog(asRole(db, "stockroom_app")).lookup("orgClosed1")).toEqual({ tier: "shared", status: "closed", databaseKey: null });
  });

  it("fails closed on a row this code does not understand", async () => {
    const fake = (rows: unknown[]): TransactionalDatabase => ({
      transaction: (fn) => fn(async (text) => ({ rows: (text.startsWith("SELECT tier") ? rows : []) as never[] })),
    });
    for (const rows of [[{ tier: "gold", status: "active" }], [{ tier: "shared", status: "paused" }], [{ tier: "shared", status: "active" }, { tier: "enterprise", status: "active" }]]) {
      await expect(createTenantCatalog(fake(rows)).lookup("orgX")).rejects.toBeInstanceOf(TenantCatalogError);
    }
  });
});
