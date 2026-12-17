// Puts a new company on the shared tier in the tenants catalog, so /mcp can
// serve it without an operator adding the row by hand.
//
// The only write the Worker can make to the catalog is through the database
// function stockroom.register_shared_tenant() (neon/migrations/0009). It takes
// no arguments: the company is the one withTenant() sets for the transaction,
// and the function can only add a shared, active row. A company already in
// the catalog (enterprise or closed) is never changed.
//
// Called from the account pages (src/auth/pages.ts) right after an owner
// creates a company, and when an owner chooses a company while connecting an
// app. /mcp itself still only reads the catalog: no row is still 403.
import { type TransactionalDatabase, withTenant } from "./tenant-db";

/** Registers orgId on the shared tier. True if the row was added, false if it was already there. */
export async function registerSharedTenant(db: TransactionalDatabase, orgId: string): Promise<boolean> {
  return withTenant(db, orgId, async (q) => {
    const { rows } = await q<{ created: boolean }>("SELECT stockroom.register_shared_tenant() AS created");
    return rows[0]?.created === true;
  });
}
