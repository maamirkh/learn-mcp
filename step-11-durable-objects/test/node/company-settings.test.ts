// Company settings on the real table (neon/migrations/0006) with forced
// row-level security, as the Worker's stockroom_app role, and the Workers KV
// cache under org:<orgId>:settings (a Map-backed fake of the KV API).
// Offline: PGlite only.
import { beforeAll, describe, expect, it } from "vitest";
import { createSettingsStore, SettingsNotSetUpError } from "../../src/data/settings";
import { withTenant } from "../../src/data/tenant-db";
import { tenantKey } from "../../src/tenant";
import { asRole, freshDatabase, ORG_A, ORG_B, PGLITE_SETUP_TIMEOUT_MS, prepareTemplate, type TestDb } from "./helpers/pglite-db";

beforeAll(prepareTemplate, PGLITE_SETUP_TIMEOUT_MS);

function fakeKv() {
  const data = new Map<string, string>();
  const kv = {
    data,
    async get(key: string, type?: string) {
      const v = data.get(key);
      if (v === undefined) return null;
      return type === "json" ? JSON.parse(v) : v;
    },
    async put(key: string, value: string) {
      data.set(key, value);
    },
    async delete(key: string) {
      data.delete(key);
    },
  };
  return kv as typeof kv & KVNamespace;
}

const ctxFor = (orgId: string) => ({ orgId, userId: `user-${orgId}` });
const storeFor = (db: TestDb, orgId: string, kv: KVNamespace) =>
  createSettingsStore({ db: asRole(db, "stockroom_app"), orgId, cache: kv, cacheKey: tenantKey(ctxFor(orgId), "settings") });

describe("company settings store", () => {
  let db: TestDb;
  beforeAll(async () => {
    db = await freshDatabase({ seed: false });
  }, PGLITE_SETUP_TIMEOUT_MS);

  it("has no shared default: a company without a row has no settings, and the first write needs every field", async () => {
    const kv = fakeKv();
    const a = storeFor(db, ORG_A, kv);
    expect(await a.get()).toBeNull();
    await expect(a.update({ currency: "USD" }, "user-a")).rejects.toBeInstanceOf(SettingsNotSetUpError);
    const set = await a.update({ currency: "USD", fiscalYearStartMonth: 4, salesThresholdCents: 1_000_000 }, "user-a");
    expect(set).toMatchObject({ currency: "USD", fiscalYearStartMonth: 4, salesThresholdCents: 1_000_000 });
    // B is untouched.
    expect(await storeFor(db, ORG_B, kv).get()).toBeNull();
  });

  it("caches reads under org:<orgId>:settings and clears the key on update", async () => {
    const kv = fakeKv();
    const a = storeFor(db, ORG_A, kv);
    const first = await a.get();
    expect([...kv.data.keys()]).toEqual([`org:${ORG_A}:settings`]);
    // A cached read does not touch the database: change the row behind the cache's back.
    await db.query("UPDATE stockroom.tenant_settings SET currency = 'GBP' WHERE org_id = $1", [ORG_A]);
    expect((await a.get())?.currency).toBe(first?.currency);
    // An update writes the database and clears the cache, so the next read is fresh.
    const updated = await a.update({ salesThresholdCents: 5_000 }, "user-a");
    expect(kv.data.size).toBe(0);
    expect(updated).toMatchObject({ currency: "GBP", fiscalYearStartMonth: 4, salesThresholdCents: 5_000 });
    expect(await a.get()).toMatchObject({ currency: "GBP", salesThresholdCents: 5_000 });
    const { rows } = await db.query<{ updated_by: string }>("SELECT updated_by FROM stockroom.tenant_settings WHERE org_id = $1", [ORG_A]);
    expect(rows[0]!.updated_by).toBe("user-a");
  });

  it("ignores a cache entry that names another company or is malformed", async () => {
    const kv = fakeKv();
    const key = `org:${ORG_A}:settings`;
    for (const poisoned of [
      { v: 1, orgId: ORG_B, currency: "EUR", fiscalYearStartMonth: 1, salesThresholdCents: 1, updatedAt: "2026-01-01T00:00:00.000Z" },
      { v: 1, orgId: ORG_A, currency: "euro", fiscalYearStartMonth: 1, salesThresholdCents: 1, updatedAt: "2026-01-01T00:00:00.000Z" },
      { v: 2, orgId: ORG_A, currency: "EUR", fiscalYearStartMonth: 1, salesThresholdCents: 1, updatedAt: "2026-01-01T00:00:00.000Z" },
    ]) {
      kv.data.set(key, JSON.stringify(poisoned));
      expect((await storeFor(db, ORG_A, kv).get())?.currency).toBe("GBP");
    }
  });

  it("refuses a cache key that is not the company's own", () => {
    const kv = fakeKv();
    for (const cacheKey of [`org:${ORG_B}:settings`, `org:${ORG_A}:other`, "settings"]) {
      expect(() => createSettingsStore({ db: asRole(db, "stockroom_app"), orgId: ORG_A, cache: kv, cacheKey })).toThrow(/does not belong/);
    }
  });

  it("rejects out-of-range values before they reach the database", async () => {
    const a = storeFor(db, ORG_A, fakeKv());
    for (const bad of [{ currency: "usd" }, { fiscalYearStartMonth: 0 }, { fiscalYearStartMonth: 13 }, { salesThresholdCents: -1 }, { salesThresholdCents: 0.5 }]) {
      await expect(a.update(bad, "user-a"), JSON.stringify(bad)).rejects.toThrow(RangeError);
    }
  });
});

describe("tenant_settings row-level security, as the Worker's role", () => {
  let db: TestDb;
  beforeAll(async () => {
    db = await freshDatabase({ seed: false });
    await storeFor(db, ORG_A, fakeKv()).update({ currency: "USD", fiscalYearStartMonth: 1, salesThresholdCents: 100 }, "user-a");
    await storeFor(db, ORG_B, fakeKv()).update({ currency: "EUR", fiscalYearStartMonth: 7, salesThresholdCents: 200 }, "user-b");
  }, PGLITE_SETUP_TIMEOUT_MS);

  const app = () => asRole(db, "stockroom_app");

  it("sees only the company it set, even with no WHERE clause, and nothing with no company set", async () => {
    const seen = await withTenant(app(), ORG_A, (q) => q<{ org_id: string }>("SELECT org_id FROM stockroom.tenant_settings"));
    expect(seen.rows.map((r) => r.org_id)).toEqual([ORG_A]);
    const none = await app().transaction((q) => q("SELECT * FROM stockroom.tenant_settings"));
    expect(none.rows).toEqual([]);
  });

  it("cannot write another company's row, insert one for it, or delete any row", async () => {
    await withTenant(app(), ORG_A, (q) => q("UPDATE stockroom.tenant_settings SET currency = 'JPY' WHERE org_id = $1", [ORG_B]));
    const { rows } = await db.query<{ currency: string }>("SELECT currency FROM stockroom.tenant_settings WHERE org_id = $1", [ORG_B]);
    expect(rows[0]!.currency).toBe("EUR");
    await expect(
      withTenant(app(), ORG_A, (q) =>
        q("INSERT INTO stockroom.tenant_settings (org_id, currency, fiscal_year_start_month, sales_threshold_cents, updated_by) VALUES ('someone-else', 'USD', 1, 1, 'x')"),
      ),
    ).rejects.toThrow(/row-level security/);
    await expect(withTenant(app(), ORG_A, (q) => q("DELETE FROM stockroom.tenant_settings"))).rejects.toThrow(/permission denied/);
    // Moving A's row to another company is refused by WITH CHECK.
    await expect(withTenant(app(), ORG_A, (q) => q("UPDATE stockroom.tenant_settings SET org_id = 'someone-else'"))).rejects.toThrow(/row-level security/);
  });

  it("forces row-level security, and the Worker's role may only read, insert and update this table", async () => {
    const rls = await db.query<{ relrowsecurity: boolean; relforcerowsecurity: boolean }>(
      "SELECT relrowsecurity, relforcerowsecurity FROM pg_class WHERE oid = 'stockroom.tenant_settings'::regclass",
    );
    expect(rls.rows[0]).toEqual({ relrowsecurity: true, relforcerowsecurity: true });
    const grants = await db.query<{ privilege_type: string }>(
      "SELECT privilege_type FROM information_schema.role_table_grants WHERE grantee = 'stockroom_app' AND table_schema = 'stockroom' AND table_name = 'tenant_settings' ORDER BY privilege_type",
    );
    expect(grants.rows.map((r) => r.privilege_type)).toEqual(["INSERT", "SELECT", "UPDATE"]);
    // Read-only everywhere else, except the company playbook (Step 10, 0012),
    // which may be inserted and updated, never deleted, under its own forced RLS.
    const elsewhere = await db.query<{ table_name: string; privilege_type: string }>(
      "SELECT table_name, privilege_type FROM information_schema.role_table_grants WHERE grantee = 'stockroom_app' AND privilege_type <> 'SELECT' AND table_name <> 'tenant_settings' ORDER BY table_name, privilege_type",
    );
    expect(elsewhere.rows).toEqual([
      { table_name: "company_playbook", privilege_type: "INSERT" },
      { table_name: "company_playbook", privilege_type: "UPDATE" },
    ]);
    const playbookRls = await db.query<{ relrowsecurity: boolean; relforcerowsecurity: boolean }>(
      "SELECT relrowsecurity, relforcerowsecurity FROM pg_class WHERE oid = 'stockroom.company_playbook'::regclass",
    );
    expect(playbookRls.rows[0]).toEqual({ relrowsecurity: true, relforcerowsecurity: true });
  });

  it("works the same on a dedicated database, which keeps its own settings", async () => {
    const dedicated = await freshDatabase({ seed: false });
    const kv = fakeKv();
    const b = storeFor(dedicated, ORG_B, kv);
    expect(await b.get()).toBeNull();
    await b.update({ currency: "CHF", fiscalYearStartMonth: 10, salesThresholdCents: 9 }, "user-b");
    expect((await b.get())?.currency).toBe("CHF");
    // The shared database's row for B is a different database's row.
    const { rows } = await db.query<{ currency: string }>("SELECT currency FROM stockroom.tenant_settings WHERE org_id = $1", [ORG_B]);
    expect(rows[0]!.currency).toBe("EUR");
  });
});
