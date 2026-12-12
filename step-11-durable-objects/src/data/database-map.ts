// The fixed map from a tenant's storage to a Worker Hyperdrive binding.
// Shared by the Worker (src/data/tenant-router.ts) and the Neon scripts
// (scripts/neon-migrate.mjs), so both agree on which databases exist.
//
// A database key is a short fixed name stored in the tenants catalog
// (neon/migrations/0005). It is never a host, a connection string or a
// binding name, and it is only ever looked up in this map: a key that is not
// listed here routes nowhere. Adding a dedicated database means adding one
// line here, its Hyperdrive binding in cloudflare.config.ts, and its owner
// connection string for migrations (see neon/owner.env.example).
//
// Erasable TypeScript only, so Node runs this file directly.

/** Every shared-tier company uses this binding, and only this one. */
export const SHARED_BINDING = "HYPERDRIVE_SHARED";

/** Dedicated databases: database key -> Hyperdrive binding. Fixed in code. */
export const DEDICATED_DATABASES: Readonly<Record<string, string>> = Object.freeze({
  enterprise_1: "HYPERDRIVE_ENTERPRISE_1",
});

/** The shape a database key must have in the catalog (also a CHECK in 0005). */
export const DATABASE_KEY_SHAPE = /^[a-z][a-z0-9_]{0,31}$/;

/** True only for a key listed in DEDICATED_DATABASES (own keys, never inherited ones). */
export function isDedicatedKey(key: unknown): key is string {
  return typeof key === "string" && DATABASE_KEY_SHAPE.test(key) && Object.hasOwn(DEDICATED_DATABASES, key);
}

/** A database the migration scripts can target: the shared one or a dedicated key. */
export const SHARED_TARGET = "shared";

export function migrationTargets(): string[] {
  return [SHARED_TARGET, ...Object.keys(DEDICATED_DATABASES)];
}

/**
 * The environment variable holding a target's OWNER connection string, for
 * migrations only: NEON_OWNER_DATABASE_URL for the shared database and
 * NEON_OWNER_DATABASE_URL_<KEY> for a dedicated one.
 */
export function ownerEnvNameFor(target: string): string {
  if (target === SHARED_TARGET) return "NEON_OWNER_DATABASE_URL";
  if (!isDedicatedKey(target)) throw new Error("Unknown database target.");
  return `NEON_OWNER_DATABASE_URL_${target.toUpperCase()}`;
}
