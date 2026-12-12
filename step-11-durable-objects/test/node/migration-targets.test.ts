// The same numbered migrations applied to the shared database and to each
// dedicated database, each tracked independently (its own ledger, checksums
// and recorded target), offline on PGlite. Nothing connects to Neon.
import { spawnSync } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeAll, describe, expect, it } from "vitest";
import { apply, IDENTITY_TABLE, LEDGER_TABLE, MigrationError, planFiles, status } from "../../scripts/lib/neon-migrator";
import { readOwnerUrl } from "../../scripts/lib/owner-env";
import { migrationTargets, ownerEnvNameFor } from "../../src/data/database-map";
import { clonePool, PGLITE_SETUP_TIMEOUT_MS, pgliteSession, plannedMigrations, prepareTemplate, type TestDb } from "./helpers/pglite-db";

beforeAll(prepareTemplate, PGLITE_SETUP_TIMEOUT_MS);

const STEP_DIR = join(import.meta.dirname, "..", "..");

const ledger = async (db: TestDb) => (await db.query<{ version: string; checksum: string }>(`SELECT version, checksum FROM ${LEDGER_TABLE} ORDER BY version`)).rows;
const identity = async (db: TestDb) => (await db.query<{ target: string }>(`SELECT target FROM ${IDENTITY_TABLE}`)).rows.map((r) => r.target);

async function refused(p: Promise<unknown>): Promise<string> {
  try {
    await p;
  } catch (e) {
    expect(e).toBeInstanceOf(MigrationError);
    return (e as Error).message;
  }
  throw new Error("expected a refusal");
}

describe("targets and their owner connection strings", () => {
  it("lists the shared database and every dedicated key, each with its own variable", () => {
    expect(migrationTargets()).toEqual(["shared", "enterprise_1"]);
    expect(ownerEnvNameFor("shared")).toBe("NEON_OWNER_DATABASE_URL");
    expect(ownerEnvNameFor("enterprise_1")).toBe("NEON_OWNER_DATABASE_URL_ENTERPRISE_1");
    for (const bad of ["enterprise_2", "ENTERPRISE_1", "", "constructor", "../x"]) expect(() => ownerEnvNameFor(bad)).toThrow();
  });
});

describe("independent migration histories", () => {
  // Every test here needs its own empty databases (ten in all). They are
  // cloned once, before the tests, so each test's time limit covers only the
  // migrations and the checks under test. See clonePool().
  let pool: Awaited<ReturnType<typeof clonePool>>;
  beforeAll(async () => {
    pool = await clonePool(10);
  }, PGLITE_SETUP_TIMEOUT_MS);
  const emptyDatabase = async () => pool.take();

  it("applies the same files to both databases, each with its own ledger, checksums and recorded target", async () => {
    const files = await plannedMigrations();
    const shared = await emptyDatabase();
    const dedicated = await emptyDatabase();
    expect((await apply(pgliteSession(shared), files, () => {}, "shared")).applied).toHaveLength(files.length);
    expect((await apply(pgliteSession(dedicated), files, () => {}, "enterprise_1")).applied).toHaveLength(files.length);
    const expected = files.map((f) => ({ version: f.version, checksum: f.checksum }));
    expect(await ledger(shared)).toEqual(expected);
    expect(await ledger(dedicated)).toEqual(expected);
    expect(await identity(shared)).toEqual(["shared"]);
    expect(await identity(dedicated)).toEqual(["enterprise_1"]);
    // Reruns change nothing.
    expect((await apply(pgliteSession(dedicated), files, () => {}, "enterprise_1")).applied).toEqual([]);
  });

  it("tracks each database's progress on its own", async () => {
    const files = await plannedMigrations();
    const shared = await emptyDatabase();
    const dedicated = await emptyDatabase();
    await apply(pgliteSession(shared), files, () => {}, "shared");
    await apply(pgliteSession(dedicated), files.slice(0, 3), () => {}, "enterprise_1");
    const s = await status(pgliteSession(shared), files, "shared");
    const d = await status(pgliteSession(dedicated), files, "enterprise_1");
    expect(s.migrations.every((m) => m.state === "applied")).toBe(true);
    expect(d.migrations.map((m) => m.state)).toEqual(["applied", "applied", "applied", ...files.slice(3).map(() => "pending")]);
    expect((await apply(pgliteSession(dedicated), files, () => {}, "enterprise_1")).applied).toEqual(files.slice(3).map((f) => f.name));
  });

  it("refuses to run one target's migrations against another target's database", async () => {
    const files = await plannedMigrations();
    const shared = await emptyDatabase();
    const dedicated = await emptyDatabase();
    await apply(pgliteSession(shared), files.slice(0, 2), () => {}, "shared");
    await apply(pgliteSession(dedicated), files.slice(0, 2), () => {}, "enterprise_1");
    const before = { s: await ledger(shared), d: await ledger(dedicated) };
    expect(await refused(apply(pgliteSession(shared), files, () => {}, "enterprise_1"))).toMatch(/recorded as the shared database, not enterprise_1/);
    expect(await refused(apply(pgliteSession(dedicated), files, () => {}, "shared"))).toMatch(/recorded as the enterprise_1 database, not shared/);
    expect((await status(pgliteSession(dedicated), files, "shared")).ok).toBe(false);
    // Nothing was applied by the refused runs.
    expect(await ledger(shared)).toEqual(before.s);
    expect(await ledger(dedicated)).toEqual(before.d);
  });

  it("refuses changed history in each database independently", async () => {
    const v1 = planFiles([
      { fileName: "0001_a.sql", sql: "CREATE TABLE a (n int);" },
      { fileName: "0002_b.sql", sql: "CREATE TABLE b (n int);" },
    ]);
    const edited = planFiles([
      { fileName: "0001_a.sql", sql: "CREATE TABLE a (n bigint);" },
      { fileName: "0002_b.sql", sql: "CREATE TABLE b (n int);" },
      { fileName: "0003_c.sql", sql: "CREATE TABLE c (n int);" },
    ]);
    const shared = await emptyDatabase();
    const dedicated = await emptyDatabase();
    await apply(pgliteSession(shared), v1, () => {}, "shared");
    await apply(pgliteSession(dedicated), v1.slice(0, 1), () => {}, "enterprise_1");
    for (const [db, target] of [[shared, "shared"], [dedicated, "enterprise_1"]] as const) {
      expect(await refused(apply(pgliteSession(db), edited, () => {}, target)), target).toMatch(/0001_a.sql has changed/);
      expect(await db.query("SELECT to_regclass('c') AS t").then((r) => r.rows[0])).toEqual({ t: null });
    }
  });

  it("adopts a shared database migrated before targets were recorded, but never as a dedicated one", async () => {
    const files = await plannedMigrations();
    const legacy = await emptyDatabase();
    await apply(pgliteSession(legacy), files.slice(0, 4)); // the old runner: no target
    expect(await identity(legacy)).toEqual([]);
    expect((await status(pgliteSession(legacy), files, "enterprise_1")).problems[0]).toMatch(/no recorded target, so it is the shared database/);
    expect(await refused(apply(pgliteSession(legacy), files, () => {}, "enterprise_1"))).toMatch(/shared database, not enterprise_1/);
    await apply(pgliteSession(legacy), files, () => {}, "shared");
    expect(await identity(legacy)).toEqual(["shared"]);
  });

  it("refuses a malformed target name", async () => {
    const db = await emptyDatabase();
    for (const t of ["Shared", "a b", "x;drop", ""]) await expect(status(pgliteSession(db), [], t)).rejects.toThrow(/Unknown database target/);
  });
});

describe("migration command line with several databases", () => {
  const secret = "Sup3r-Secret-Pw-99";
  const run = (args: string[], env: Record<string, string>) =>
    spawnSync(process.execPath, ["scripts/neon-migrate.mjs", ...args], {
      cwd: STEP_DIR,
      // Only these variables: the step's own .env.neon-owner is never read here
      // because the variables take precedence and are always set.
      env: { ...process.env, NEON_OWNER_DATABASE_URL: "", NEON_OWNER_DATABASE_URL_ENTERPRISE_1: "", ...env },
      encoding: "utf8",
      timeout: 30_000,
    });
  // Nothing listens on port 1: no real database is reached.
  const url = (db: string) => `postgresql://owner:${secret}@127.0.0.1:1/${db}`;

  it("refuses unknown targets and flags", () => {
    for (const args of [["status", "--db", "enterprise_2"], ["status", "--db", "HYPERDRIVE_SHARED"], ["apply", "--host", "x"], ["status", "--db"]]) {
      expect(run(args, { NEON_OWNER_DATABASE_URL: url("a") }).status, args.join(" ")).toBe(64);
    }
  });

  it("treats a set but empty variable as none, and reads .env.neon-owner only when the variable is absent", async () => {
    const dir = await mkdtemp(join(tmpdir(), "owner-env-"));
    try {
      await writeFile(join(dir, ".env.neon-owner"), `NEON_OWNER_DATABASE_URL_ENTERPRISE_1=${url("from-file")}\n`);
      const name = "NEON_OWNER_DATABASE_URL_ENTERPRISE_1";
      const saved = process.env[name];
      try {
        delete process.env[name];
        expect(await readOwnerUrl(dir, name)).toBe(url("from-file"));
        process.env[name] = "";
        expect(await readOwnerUrl(dir, name)).toBeUndefined();
        process.env[name] = url("from-env");
        expect(await readOwnerUrl(dir, name)).toBe(url("from-env"));
      } finally {
        if (saved === undefined) delete process.env[name];
        else process.env[name] = saved;
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("names the missing variable for a dedicated database and never prints a connection string", () => {
    const res = run(["status", "--db", "all"], { NEON_OWNER_DATABASE_URL: url("shared") });
    expect(res.status).toBe(1);
    expect(res.stderr).toMatch(/NEON_OWNER_DATABASE_URL_ENTERPRISE_1/);
    expect(res.stdout + res.stderr).not.toContain(secret);
  });

  it("refuses two targets that name the same database", () => {
    const res = run(["apply", "--db", "all"], { NEON_OWNER_DATABASE_URL: url("same"), NEON_OWNER_DATABASE_URL_ENTERPRISE_1: url("same") });
    expect(res.status).toBe(1);
    expect(res.stderr).toMatch(/shared and enterprise_1 name the same database/);
    expect(res.stdout + res.stderr).not.toContain(secret);
    expect(res.stdout).not.toMatch(/==/); // refused before connecting to either
  });

  it("runs each database in turn and stops at the first failure", () => {
    const res = run(["status", "--db", "all"], { NEON_OWNER_DATABASE_URL: url("shared"), NEON_OWNER_DATABASE_URL_ENTERPRISE_1: url("dedicated") });
    expect(res.status).toBe(1);
    expect(res.stdout).toContain("== shared database");
    expect(res.stdout).not.toContain("== enterprise_1 database");
    expect(res.stdout + res.stderr).not.toContain(secret);
  });
});
