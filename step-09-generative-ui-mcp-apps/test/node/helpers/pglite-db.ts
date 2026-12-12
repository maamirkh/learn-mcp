// An offline Postgres for tests: PGlite (Postgres compiled to WebAssembly,
// running in this process). Each call to freshDatabase() starts an empty
// in-memory database, applies neon/migrations in order and loads the demo
// seed, exactly the files a real Neon branch would get. Nothing connects to
// Neon or to the network.
//
// Starting a PGlite instance runs initdb inside WebAssembly: measured at
// 1.3 to 1.8 s each in the Linux container (and several times that on
// Windows), while applying all migrations takes about 20 ms. So each test
// file starts PGlite once (prepareTemplate() in a beforeAll hook) and every
// database after that is a clone of that empty instance (about 0.2 s).
//
// The PGlite session itself is a superuser, standing in for the migration
// runner (neondb_owner on Neon). Superusers bypass row-level security, so the
// tests use it only to set up and to check data from outside. Everything the
// Worker would do runs through asRole(db, "stockroom_app").
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { PGlite, type PGliteInterface } from "@electric-sql/pglite";
// pgvector for PGlite (migration 0010). Its version is pinned to match the
// pinned PGlite version, which it lists as a peer dependency.
import { vector } from "@electric-sql/pglite-pgvector";

/** A test database: a clone of the file's template. */
export type TestDb = PGliteInterface;
import type { TransactionalDatabase } from "../../../src/data/tenant-db";
import { apply, type MigrationFile, type MigrationSession, planFiles } from "../../../scripts/lib/neon-migrator";

const NEON_DIR = join(import.meta.dirname, "..", "..", "..", "neon");

export async function migrationFiles(): Promise<string[]> {
  const dir = join(NEON_DIR, "migrations");
  return (await readdir(dir)).filter((f) => /^\d{4}_[a-z0-9_]+\.sql$/.test(f)).sort().map((f) => join(dir, f));
}

/** The real neon/migrations files, as the runner plans them. */
export async function plannedMigrations(): Promise<MigrationFile[]> {
  return planFiles(await Promise.all((await migrationFiles()).map(async (f) => ({ fileName: f.split(/[\\/]/).pop()!, sql: await readFile(f, "utf8") }))));
}

/**
 * The PGlite session as the runner sees a node-postgres client: statements
 * without parameters may hold several commands (simple query protocol).
 */
export function pgliteSession(db: TestDb): MigrationSession {
  return {
    query: async (text, params) => {
      if (params) return { rows: (await db.query(text, params)).rows as Record<string, unknown>[] };
      const results = await db.exec(text);
      return { rows: (results.at(-1)?.rows ?? []) as Record<string, unknown>[] };
    },
  };
}

// One empty, never-used instance per test file (Vitest isolates modules per file).
let template: Promise<PGlite> | undefined;

/** Starts the file's empty template. Call it from beforeAll, which has its own time limit. */
export function prepareTemplate(): Promise<PGlite> {
  template ??= (async () => {
    const db = new PGlite({ extensions: { vector } });
    await db.waitReady;
    return db;
  })();
  return template;
}

/** A new, independent, empty database: a clone of the template, never shared. */
export async function emptyDatabase(): Promise<TestDb> {
  return (await prepareTemplate()).clone();
}

/**
 * Clones made ahead of time, in a beforeAll hook, for tests that need several
 * empty databases each. A clone is a new PGlite instance (a WebAssembly start,
 * measured at about 0.23 s in the Linux container and 0.6 to 0.75 s on a
 * Windows laptop's Linux VM, more with the rest of the suite running), while
 * the work these tests check (migrations, ledger and target checks) takes
 * tens of milliseconds. Making the clones in the hook, which has its own time
 * limit, keeps that start-up cost out of each test's 5 s limit.
 *
 * take() hands out each clone once, so no two tests share a database. It
 * throws when the pool runs out: raise the count instead of reusing a clone.
 */
export async function clonePool(count: number): Promise<{ take(): TestDb }> {
  const template = await prepareTemplate();
  const free: TestDb[] = [];
  for (let i = 0; i < count; i++) free.push(await template.clone());
  return {
    take() {
      const db = free.shift();
      if (!db) throw new Error(`clonePool(${count}) is empty: raise its count.`);
      return db;
    },
  };
}

/** Time limit for the beforeAll hook that starts PGlite once per file. */
export const PGLITE_SETUP_TIMEOUT_MS = 60_000;

/**
 * seed: load the demo seed (default true). target: the database identity the
 * runner records, as `npm run neon:migrate -- --db <key>` does; the
 * tenant router reads it back before it serves a dedicated database.
 */
export type FreshOptions = { seed?: boolean; target?: string };

export async function freshDatabase(options: FreshOptions = {}, planned?: MigrationFile[]): Promise<TestDb> {
  const db = await emptyDatabase();
  // The same runner and checks as `npm run neon:migrate`.
  await apply(pgliteSession(db), planned ?? (await plannedMigrations()), undefined, options.target);
  if (options.seed !== false) await db.exec(await readFile(join(NEON_DIR, "seed", "demo.sql"), "utf8"));
  return db;
}

/**
 * Like clonePool, but each database is already a freshDatabase(options): its
 * own clone of the template, with the real migrations applied by the real
 * runner (and the demo seed loaded unless seed is false). For test files
 * whose tests each need one or more such databases: on a Windows laptop's
 * Linux VM a clone takes 0.7 to 0.9 s and applying the migrations 0.1 to
 * 0.3 s, so a test that made two of them itself could pass its 5 s limit
 * with the rest of the suite running. Made here, in a beforeAll hook with its
 * own limit, the tests' time is only the work they check. The migration
 * files are read and planned once per pool.
 */
export async function freshPool(count: number, options: FreshOptions = {}): Promise<{ take(): TestDb }> {
  const planned = await plannedMigrations();
  const free: TestDb[] = [];
  for (let i = 0; i < count; i++) free.push(await freshDatabase(options, planned));
  return {
    take() {
      const db = free.shift();
      if (!db) throw new Error(`freshPool(${count}) is empty: raise its count.`);
      return db;
    },
  };
}

/**
 * A TransactionalDatabase that runs every transaction as `role`, the way the
 * Worker's connection runs as stockroom_app. SET LOCAL ROLE ends with the
 * transaction, like the company setting.
 */
export function asRole(db: TestDb, role: "stockroom_app" | "stockroom_owner"): TransactionalDatabase {
  return {
    transaction: (fn) =>
      db.transaction(async (tx) => {
        await tx.query(`SET LOCAL ROLE ${role}`);
        return fn(async (text, params) => {
          const res = await tx.query(text, params);
          return { rows: res.rows as never[] };
        });
      }),
  };
}

export const ORG_A = "demo-org-a";
export const ORG_B = "demo-org-b";
export const TABLES = ["customers", "products", "orders", "order_items"] as const;
