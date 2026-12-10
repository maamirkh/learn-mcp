// Registers a REAL Better Auth organization in the tenants catalog
// (neon/migrations/0004) with its tier, so the Worker can serve it. Without a
// row the Worker refuses the company (fail closed, no default tier).
//
// Safety, as in scripts/lib/demo-seed.ts:
// - One transaction. SET LOCAL ROLE stockroom_owner first, so forced
//   row-level security applies even on an owner connection that bypasses it;
//   then app.tenant_id is set transaction-locally to this organization.
// - A transaction-level advisory lock, so two runs cannot interleave.
// - Dry run by default (a READ ONLY transaction that is rolled back).
// - An enterprise company must name one of the fixed dedicated database keys
//   (src/data/database-map.ts); a shared company must not name any.
// - No row: insert it (status active). The same tier and active already:
//   nothing to do. Any other row (another tier, or closed) is refused:
//   changing a tier moves the company's data and belongs to the tenant
//   router's own tooling, and reopening a closed company is a decision for
//   a person, not this command.
import { checkTargetOrgId } from "./demo-seed.ts";
import { DEDICATED_DATABASES, isDedicatedKey } from "../../src/data/database-map.ts";
import { MigrationError, type MigrationSession } from "./neon-migrator.ts";

/** Advisory-lock key for catalog changes (migrations use 7007, 1; demo seed 7007, 2). */
export const TENANT_LOCK_KEY: readonly [number, number] = [7007, 3];

export const REGISTRABLE_TIERS = ["shared", "enterprise"] as const;
export type RegistrableTier = (typeof REGISTRABLE_TIERS)[number];

export type RegisterOutcome = { outcome: "would_register" | "registered" | "already_registered"; orgId: string; tier: RegistrableTier; databaseKey: string | null };

export function checkTier(tier: string | undefined): RegistrableTier {
  if (!REGISTRABLE_TIERS.includes(tier as RegistrableTier)) throw new MigrationError("Give the tier with --tier shared or --tier enterprise.");
  return tier as RegistrableTier;
}

/**
 * A shared company has no database key. An enterprise company needs one of
 * the fixed keys in src/data/database-map.ts, so the Worker can route it.
 */
export function checkDatabaseKey(tier: RegistrableTier, key: string | undefined): string | null {
  if (tier === "shared") {
    if (key !== undefined) throw new MigrationError("A shared company has no dedicated database. Leave out --database.");
    return null;
  }
  if (!isDedicatedKey(key)) {
    throw new MigrationError(`An enterprise company needs --database with one of: ${Object.keys(DEDICATED_DATABASES).join(", ")}.`);
  }
  return key;
}

export async function registerTenant(
  db: MigrationSession,
  options: { orgId: string; tier: string; databaseKey?: string; write: boolean },
): Promise<RegisterOutcome> {
  const orgId = checkTargetOrgId(options.orgId);
  const tier = checkTier(options.tier);
  const databaseKey = checkDatabaseKey(tier, options.databaseKey);
  await db.query("BEGIN");
  try {
    if (!options.write) await db.query("SET TRANSACTION READ ONLY");
    await db.query("SET LOCAL ROLE stockroom_owner");
    await db.query("SELECT set_config('app.tenant_id', $1, true)", [orgId]);
    await db.query("SELECT pg_advisory_xact_lock($1, $2)", [...TENANT_LOCK_KEY]);

    const { rows } = await db.query(`SELECT tier, status, database_key FROM stockroom.tenants WHERE org_id = $1`, [orgId]);
    if (rows.length > 0) {
      const row = rows[0] as { tier: string; status: string; database_key: string | null };
      await db.query("ROLLBACK");
      if (row.tier === tier && row.status === "active" && row.database_key === databaseKey) return { outcome: "already_registered", orgId, tier, databaseKey };
      throw new MigrationError(
        row.status !== "active"
          ? "This organization is closed in the tenants catalog. Nothing was changed."
          : `This organization is already registered on the ${row.tier === "enterprise" ? "enterprise" : "shared"} tier${row.database_key && isDedicatedKey(row.database_key) ? ` (${row.database_key})` : ""}. Changing a tier or database is not done by this command. Nothing was changed.`,
      );
    }
    if (!options.write) {
      await db.query("ROLLBACK");
      return { outcome: "would_register", orgId, tier, databaseKey };
    }
    await db.query(`INSERT INTO stockroom.tenants (org_id, tier, database_key) VALUES ($1, $2, $3)`, [orgId, tier, databaseKey]);
    const check = await db.query(`SELECT tier, status, database_key FROM stockroom.tenants WHERE org_id = $1`, [orgId]);
    const row = check.rows[0] as { tier: string; status: string; database_key: string | null } | undefined;
    if (check.rows.length !== 1 || row?.tier !== tier || row?.status !== "active" || row?.database_key !== databaseKey) {
      throw new MigrationError("The catalog row did not read back as written. Rolled back.");
    }
    await db.query("COMMIT");
    return { outcome: "registered", orgId, tier, databaseKey };
  } catch (err) {
    await db.query("ROLLBACK").catch(() => {});
    throw err;
  }
}
