// The tenants catalog (neon/migrations/0004): the one trusted source of a
// company's tier and status. Read on every /mcp request, inside withTenant()
// so row-level security limits the read to the verified company's own row.
// The tier never comes from input or from a token claim.
import { DATABASE_KEY_SHAPE } from "./database-map";
import { type TransactionalDatabase, withTenant } from "./tenant-db";

export const TIERS = ["shared", "enterprise"] as const;
export type Tier = (typeof TIERS)[number];
export const TENANT_STATUSES = ["active", "closed"] as const;
export type TenantStatus = (typeof TENANT_STATUSES)[number];

/**
 * databaseKey: null for a shared company; for an enterprise company, the
 * fixed key of its dedicated database (null until it is provisioned, which
 * the router refuses). Routing is src/data/tenant-router.ts.
 */
export type TenantRecord = Readonly<{ tier: Tier; status: TenantStatus; databaseKey: string | null }>;

export interface TenantCatalog {
  /** The company's catalog row, or null when it has none (not set up). */
  lookup(orgId: string): Promise<TenantRecord | null>;
}

/** A catalog row this code does not understand. Treated as a refusal, never a default. */
export class TenantCatalogError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "TenantCatalogError";
  }
}

export function createTenantCatalog(db: TransactionalDatabase): TenantCatalog {
  return {
    lookup: (orgId) =>
      withTenant(
        db,
        orgId,
        async (query) => {
          // org_id = $1 as well as RLS, like every other query.
          const { rows } = await query<{ tier: unknown; status: unknown; database_key: unknown }>(
            "SELECT tier, status, database_key FROM stockroom.tenants WHERE org_id = $1",
            [orgId],
          );
          if (rows.length === 0) return null;
          const [row] = rows;
          const key = row!.database_key;
          if (
            rows.length > 1 ||
            !TIERS.includes(row!.tier as Tier) ||
            !TENANT_STATUSES.includes(row!.status as TenantStatus) ||
            !(key === null || (typeof key === "string" && DATABASE_KEY_SHAPE.test(key))) ||
            (row!.tier === "shared" && key !== null)
          ) {
            throw new TenantCatalogError("The tenants catalog row is not valid.");
          }
          return Object.freeze({ tier: row!.tier as Tier, status: row!.status as TenantStatus, databaseKey: key as string | null });
        },
        { readOnly: true },
      ),
  };
}
