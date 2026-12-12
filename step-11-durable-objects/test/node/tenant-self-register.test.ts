// Migration 0009 and src/data/tenant-registration.ts on an offline Postgres
// (PGlite) with the real migrations and demo seed: the Worker's role can put
// the company set for its transaction on the shared tier, and nothing more.
// It still cannot write the catalog directly, cannot pick another company,
// and cannot change a company that is already there (enterprise or closed).
import { beforeAll, describe, expect, it } from "vitest";
import { TenantRequiredError, withTenant } from "../../src/data/tenant-db";
import { createTenantCatalog } from "../../src/data/tenants";
import { registerSharedTenant } from "../../src/data/tenant-registration";
import { asRole, freshDatabase, ORG_A, ORG_B, PGLITE_SETUP_TIMEOUT_MS, type TestDb } from "./helpers/pglite-db";

let db: TestDb;
beforeAll(async () => {
  db = await freshDatabase();
}, PGLITE_SETUP_TIMEOUT_MS);

/** The catalog row as the superuser sees it, outside row-level security. */
async function row(orgId: string) {
  const { rows } = await db.query<Record<string, unknown>>("SELECT org_id, tier, status, database_key FROM stockroom.tenants WHERE org_id = $1", [orgId]);
  return rows;
}

async function pgError(p: Promise<unknown>): Promise<{ code?: string; message: string }> {
  try {
    await p;
  } catch (e) {
    return e as { code?: string; message: string };
  }
  throw new Error("expected the database to refuse this");
}

describe("register_shared_tenant (migration 0009)", () => {
  it("is the Worker role's only new right: EXECUTE on one function, still SELECT only on the catalog", async () => {
    const grants = await db.query<{ privilege_type: string }>(
      "SELECT privilege_type FROM information_schema.role_table_grants WHERE grantee = 'stockroom_app' AND table_schema = 'stockroom' AND table_name = 'tenants'",
    );
    expect(grants.rows.map((r) => r.privilege_type)).toEqual(["SELECT"]);
    const columns = await db.query(
      "SELECT column_name, privilege_type FROM information_schema.column_privileges WHERE grantee = 'stockroom_app' AND table_schema = 'stockroom' AND table_name = 'tenants' AND privilege_type <> 'SELECT'",
    );
    expect(columns.rows).toEqual([]);

    const fn = await db.query<Record<string, unknown>>(
      `SELECT p.prosecdef, pg_get_userbyid(p.proowner) AS owner, p.pronargs, p.proconfig,
              has_function_privilege('stockroom_app', p.oid, 'EXECUTE') AS app_can_run,
              has_function_privilege('stockroom_owner', p.oid, 'EXECUTE') AS owner_can_run,
              p.proacl::text AS acl
         FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
        WHERE n.nspname = 'stockroom' AND p.proname = 'register_shared_tenant'`,
    );
    expect(fn.rows).toHaveLength(1);
    const f = fn.rows[0]!;
    expect(f.prosecdef).toBe(true);
    expect(f.owner).toBe("stockroom_owner");
    expect(f.pronargs).toBe(0);
    expect(f.proconfig).toEqual(["search_path=pg_catalog, pg_temp"]);
    expect(f.app_can_run).toBe(true);
    // PUBLIC has no grant: the ACL names only the owner and stockroom_app.
    expect(String(f.acl)).not.toMatch(/(^|[{,])=X/);

    // The only SECURITY DEFINER functions in the Stockroom schemas: this one
    // and 0010's replace_policy_document (test/node/policy-store.test.ts).
    const definers = await db.query<{ proname: string }>(
      "SELECT p.proname FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace WHERE n.nspname IN ('stockroom', 'sales', 'stockroom_migrations') AND p.prosecdef",
    );
    expect(definers.rows.map((r) => r.proname)).toEqual(["register_shared_tenant", "replace_policy_document"]);
  });

  it("refuses with no company set for the transaction", async () => {
    const app = asRole(db, "stockroom_app");
    const err = await pgError(app.transaction((q) => q("SELECT stockroom.register_shared_tenant()")));
    expect(err.code).toBe("42501");
    const blank = await pgError(app.transaction(async (q) => {
      await q("SELECT set_config('app.tenant_id', '', true)");
      return q("SELECT stockroom.register_shared_tenant()");
    }));
    expect(blank.code).toBe("42501");
  });

  it("adds the set company as shared, active, with no database, once", async () => {
    const app = asRole(db, "stockroom_app");
    const org = "orgSelfRegister1";
    expect(await row(org)).toEqual([]);
    expect(await registerSharedTenant(app, org)).toBe(true);
    expect(await row(org)).toEqual([{ org_id: org, tier: "shared", status: "active", database_key: null }]);
    // The catalog /mcp reads now serves it.
    expect(await createTenantCatalog(app).lookup(org)).toEqual({ tier: "shared", status: "active", databaseKey: null });
    // A second call changes nothing.
    expect(await registerSharedTenant(app, org)).toBe(false);
    expect(await row(org)).toEqual([{ org_id: org, tier: "shared", status: "active", database_key: null }]);
  });

  it("never changes a company already in the catalog: enterprise stays enterprise, closed stays closed", async () => {
    const app = asRole(db, "stockroom_app");
    const enterpriseBefore = await row(ORG_B);
    expect(enterpriseBefore[0]).toMatchObject({ tier: "enterprise", database_key: "enterprise_1" });
    expect(await registerSharedTenant(app, ORG_B)).toBe(false);
    expect(await row(ORG_B)).toEqual(enterpriseBefore);

    await withTenant(asRole(db, "stockroom_owner"), "orgClosedSelf1", (q) => q("INSERT INTO stockroom.tenants (org_id, tier, status) VALUES ('orgClosedSelf1', 'shared', 'closed')"));
    expect(await registerSharedTenant(app, "orgClosedSelf1")).toBe(false);
    expect(await row("orgClosedSelf1")).toEqual([{ org_id: "orgClosedSelf1", tier: "shared", status: "closed", database_key: null }]);

    expect(await registerSharedTenant(app, ORG_A)).toBe(false);
  });

  it("registers only the company set for the transaction, never another one", async () => {
    const app = asRole(db, "stockroom_app");
    // The function takes no arguments, so there is nothing to pass another company in.
    const withArg = await pgError(withTenant(app, "orgSetHere1", (q) => q("SELECT stockroom.register_shared_tenant($1)", ["orgSomeoneElse1"])));
    expect(withArg.code).toBe("42883");
    expect(await row("orgSomeoneElse1")).toEqual([]);
    // Direct writes to the catalog are still refused.
    const direct = await pgError(withTenant(app, "orgSetHere1", (q) => q("INSERT INTO stockroom.tenants (org_id, tier) VALUES ('orgSetHere1', 'shared')")));
    expect(direct.code).toBe("42501");
    expect(await row("orgSetHere1")).toEqual([]);
  });

  it("refuses a malformed company ID before it reaches the database", async () => {
    const app = asRole(db, "stockroom_app");
    for (const id of ["", "a:b", "x' OR '1'='1", "a".repeat(129)]) await expect(registerSharedTenant(app, id)).rejects.toBeInstanceOf(TenantRequiredError);
  });

  it("cannot be run by PUBLIC", async () => {
    await db.exec("CREATE ROLE stockroom_test_nobody NOLOGIN");
    try {
      const err = await pgError(
        db.transaction(async (tx) => {
          await tx.query("SET LOCAL ROLE stockroom_test_nobody");
          await tx.query("SELECT set_config('app.tenant_id', 'orgNobody1', true)");
          return tx.query("SELECT stockroom.register_shared_tenant()");
        }),
      );
      expect(err.code).toBe("42501");
      expect(await row("orgNobody1")).toEqual([]);
    } finally {
      await db.exec("DROP ROLE stockroom_test_nobody");
    }
  });
});
