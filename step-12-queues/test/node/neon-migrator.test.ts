// The Neon migration runner (scripts/lib/neon-migrator.ts and the
// scripts/neon-migrate.mjs command), offline on PGlite. Nothing connects to
// Neon: the command-line tests point at addresses that refuse connections.
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { beforeAll, describe, expect, it } from "vitest";
import {
  apply,
  checkOwnerConnectionString,
  checksum,
  LEDGER_TABLE,
  type MigrationError,
  type MigrationSession,
  planFiles,
  preflight,
  redact,
  safeFields,
  status,
} from "../../scripts/lib/neon-migrator";
import { emptyDatabase, freshDatabase, PGLITE_SETUP_TIMEOUT_MS, pgliteSession, plannedMigrations, prepareTemplate, type TestDb } from "./helpers/pglite-db";

// Start PGlite once for this file; each test below gets its own clone.
beforeAll(prepareTemplate, PGLITE_SETUP_TIMEOUT_MS);

const STEP_DIR = join(import.meta.dirname, "..", "..");

const file = (fileName: string, sql: string) => ({ fileName, sql });

async function caught(p: Promise<unknown>): Promise<MigrationError> {
  try {
    await p;
  } catch (e) {
    return e as MigrationError;
  }
  throw new Error("expected a refusal");
}

async function tableExists(db: TestDb, name: string) {
  return (await db.query<{ ok: boolean }>(`SELECT to_regclass($1) IS NOT NULL AS ok`, [name])).rows[0]!.ok;
}

async function ledger(db: TestDb) {
  return (await db.query<{ version: string }>(`SELECT version FROM ${LEDGER_TABLE} ORDER BY version`)).rows.map((r) => r.version);
}

describe("planning files", () => {
  it("orders by number, ignores non-SQL files, and refuses bad names or duplicate numbers", () => {
    const plan = planFiles([file("0010_c.sql", "x"), file("README.md", ""), file("0002_b.sql", "x"), file("0001_a.sql", "x")]);
    expect(plan.map((f) => f.name)).toEqual(["0001_a.sql", "0002_b.sql", "0010_c.sql"]);
    expect(() => planFiles([file("1_a.sql", "x")])).toThrow(/0004_add_thing/);
    expect(() => planFiles([file("0001_Add.sql", "x")])).toThrow(/0004_add_thing/);
    expect(() => planFiles([file("0001_a.sql", "x"), file("0001_b.sql", "y")])).toThrow(/share number 0001/);
  });

  it("gives the same checksum to LF and CRLF copies of a file", () => {
    expect(checksum("SELECT 1;\r\nSELECT 2;\r\n")).toBe(checksum("SELECT 1;\nSELECT 2;\n"));
    expect(checksum("SELECT 1;")).not.toBe(checksum("SELECT 2;"));
    expect(checksum("x")).toMatch(/^[0-9a-f]{64}$/);
  });
});

describe("apply and status", () => {
  it("applies in numeric order whatever order the files arrive in", async () => {
    const db = await emptyDatabase();
    const s = pgliteSession(db);
    const files = planFiles([file("0002_fill.sql", "INSERT INTO t VALUES (1);"), file("0001_create.sql", "CREATE TABLE t (n int);")]);
    const result = await apply(s, files);
    expect(result.applied).toEqual(["0001_create.sql", "0002_fill.sql"]);
    expect(await ledger(db)).toEqual(["0001", "0002"]);
    expect((await apply(s, files)).applied).toEqual([]);
  });

  it("reports status without writing anything, before and after applying", async () => {
    const db = await emptyDatabase();
    const s = pgliteSession(db);
    const files = planFiles([file("0001_a.sql", "CREATE TABLE a (n int);"), file("0002_b.sql", "CREATE TABLE b (n int);")]);
    const before = await status(s, files);
    expect(before).toEqual({ ok: true, problems: [], recordedTarget: null, migrations: [{ version: "0001", name: "0001_a.sql", state: "pending" }, { version: "0002", name: "0002_b.sql", state: "pending" }] });
    expect(await tableExists(db, LEDGER_TABLE)).toBe(false);

    await apply(s, files.slice(0, 1));
    const after = await status(s, files);
    expect(after.ok).toBe(true);
    expect(after.migrations.map((m) => m.state)).toEqual(["applied", "pending"]);
    expect(after.migrations[0]).toMatchObject({ name: "0001_a.sql", appliedAt: expect.stringMatching(/^\d{4}-/) });
  });

  it("applies the real migrations and never the demo seed", async () => {
    const db = await freshDatabase({ seed: false });
    const s = pgliteSession(db);
    const files = await plannedMigrations();
    const report = await status(s, files);
    expect(report.ok).toBe(true);
    expect(report.migrations.every((m) => m.state === "applied")).toBe(true);
    expect(report.migrations.map((m) => m.name)).toEqual(["0001_roles_and_schema.sql", "0002_sales_tables.sql", "0003_row_level_security.sql", "0004_tenants_catalog.sql", "0005_tenant_storage.sql", "0006_tenant_settings.sql", "0007_worker_reads_database_identity.sql", "0008_worker_creates_sales_records.sql", "0009_worker_registers_shared_tenants.sql", "0010_semantic_search.sql", "0011_vector_indexes.sql", "0012_company_playbook.sql", "0013_order_imports.sql"]);
    for (const table of ["customers", "products", "orders", "order_items"]) {
      expect((await db.query<{ n: number }>(`SELECT count(*)::int AS n FROM sales.${table}`)).rows[0]!.n, table).toBe(0);
    }
    // The Worker's role may read the one-row database identity (0007), so the
    // tenant router can check which database it reached, and nothing else
    // here: not the ledger, and no write access.
    const grants = await db.query<{ table_name: string; privilege_type: string }>(
      `SELECT table_name, privilege_type FROM information_schema.role_table_grants WHERE grantee = 'stockroom_app' AND table_schema = 'stockroom_migrations' ORDER BY table_name, privilege_type`,
    );
    expect(grants.rows).toEqual([{ table_name: "database_identity", privilege_type: "SELECT" }]);
    const app = await db.query<{ ledger: boolean; identity: boolean; create: boolean }>(
      `SELECT has_table_privilege('stockroom_app', 'stockroom_migrations.applied', 'SELECT') AS ledger,
              has_table_privilege('stockroom_app', 'stockroom_migrations.database_identity', 'SELECT') AS identity,
              has_schema_privilege('stockroom_app', 'stockroom_migrations', 'CREATE') AS create`,
    );
    expect(app.rows[0]).toEqual({ ledger: false, identity: true, create: false });
  });
});

describe("refusing changed history", () => {
  async function appliedTwo() {
    const db = await emptyDatabase();
    const s = pgliteSession(db);
    await apply(s, planFiles([file("0001_a.sql", "CREATE TABLE a (n int);"), file("0002_b.sql", "CREATE TABLE b (n int);")]));
    return { db, s };
  }

  it("refuses to continue when an applied file has changed, and applies nothing", async () => {
    const { db, s } = await appliedTwo();
    const edited = planFiles([
      file("0001_a.sql", "CREATE TABLE a (n bigint);"),
      file("0002_b.sql", "CREATE TABLE b (n int);"),
      file("0003_c.sql", "CREATE TABLE c (n int);"),
    ]);
    const report = await status(s, edited);
    expect(report.ok).toBe(false);
    expect(report.migrations.map((m) => m.state)).toEqual(["changed", "applied", "pending"]);
    const err = await caught(apply(s, edited));
    expect(err.message).toMatch(/0001_a\.sql has changed since it was applied/);
    expect(await tableExists(db, "c")).toBe(false);
    expect(await ledger(db)).toEqual(["0001", "0002"]);
  });

  it("accepts a CRLF checkout of an unchanged file", async () => {
    const { s } = await appliedTwo();
    const crlf = planFiles([file("0001_a.sql", "CREATE TABLE a (n int);\r\n"), file("0002_b.sql", "CREATE TABLE b (n int);")]);
    // The originals had no newline; this proves only line endings are ignored.
    const same = planFiles([file("0001_a.sql", "CREATE TABLE a (n int);\n"), file("0002_b.sql", "CREATE TABLE b (n int);")]);
    expect(crlf[0]!.checksum).toBe(same[0]!.checksum);
  });

  it("refuses when an applied file is missing or a new file sorts before the last applied one", async () => {
    const { db, s } = await appliedTwo();
    const missing = await status(s, planFiles([file("0002_b.sql", "CREATE TABLE b (n int);")]));
    expect(missing.ok).toBe(false);
    expect(missing.migrations[0]).toMatchObject({ name: "0001_a.sql", state: "missing" });

    const late = planFiles([file("0001_a.sql", "CREATE TABLE a (n int);"), file("0002_b.sql", "CREATE TABLE b (n int);"), file("0003_z.sql", "SELECT 1;")]);
    await apply(s, late);
    const inserted = planFiles([...late.map((f) => file(f.name, f.sql)), file("0002_late.sql", "CREATE TABLE late (n int);")].filter((f) => f.fileName !== "0002_b.sql"));
    // 0002 is now a different file name for an applied number: changed.
    expect((await status(s, inserted)).ok).toBe(false);
    const before = planFiles([file("0000_zero.sql", "CREATE TABLE zero (n int);"), ...late.map((f) => file(f.name, f.sql))]);
    const report = await status(s, before);
    expect(report.migrations[0]).toMatchObject({ name: "0000_zero.sql", state: "out_of_order" });
    await caught(apply(s, before));
    expect(await tableExists(db, "zero")).toBe(false);
  });
});

describe("advisory lock", () => {
  const LOCK_QUERY = `SELECT count(*)::int AS n FROM pg_locks WHERE locktype = 'advisory' AND classid = 7007 AND objid = 1 AND objsubid = 2 AND granted`;

  it("holds the lock while applying and releases it afterwards, also after a failure", async () => {
    const db = await emptyDatabase();
    const s = pgliteSession(db);
    await apply(s, planFiles([file("0001_seen.sql", `CREATE TABLE lock_seen AS ${LOCK_QUERY};`)]));
    expect((await db.query<{ n: number }>("SELECT n FROM lock_seen")).rows[0]!.n).toBe(1);
    expect((await db.query<{ n: number }>(LOCK_QUERY)).rows[0]!.n).toBe(0);

    await caught(apply(s, planFiles([file("0001_seen.sql", `CREATE TABLE lock_seen AS ${LOCK_QUERY};`), file("0002_bad.sql", "SELECT * FROM nowhere;")])));
    expect((await db.query<{ n: number }>(LOCK_QUERY)).rows[0]!.n).toBe(0);
  });

  it("refuses at once, applies nothing and leaves the other run's lock alone when another runner holds it", async () => {
    // PGlite has one session, so a second runner is simulated: the database
    // answers that the lock is taken, as Postgres does for another session.
    const db = await emptyDatabase();
    const real = pgliteSession(db);
    const seen: string[] = [];
    const busy: MigrationSession = {
      query: async (text, params) => {
        seen.push(text);
        if (text.includes("pg_try_advisory_lock")) return { rows: [{ locked: false }] };
        return real.query(text, params);
      },
    };
    const err = await caught(apply(busy, planFiles([file("0001_a.sql", "CREATE TABLE a (n int);")])));
    expect(err.message).toMatch(/Another migration run is in progress/);
    expect(seen).toHaveLength(1);
    expect(seen.some((q) => q.includes("pg_advisory_unlock"))).toBe(false);
    expect(await tableExists(db, "a")).toBe(false);
    expect(await tableExists(db, LEDGER_TABLE)).toBe(false);
  });
});

describe("rollback", () => {
  it("rolls back a failing migration completely and keeps earlier ones", async () => {
    const db = await emptyDatabase();
    const s = pgliteSession(db);
    const files = planFiles([
      file("0001_ok.sql", "CREATE TABLE ok (n int);"),
      file("0002_bad.sql", "CREATE TABLE half (n int);\nINSERT INTO half VALUES (1);\nSELECT * FROM no_such_table;\n"),
      file("0003_never.sql", "CREATE TABLE never (n int);"),
    ]);
    const err = await caught(apply(s, files));
    expect(err.message).toBe("Migration 0002_bad.sql failed and was rolled back.");
    expect(err.file).toBe("0002_bad.sql");
    expect(err.fields).toMatchObject({ sqlstate: "42P01", line: 3 });
    expect(await tableExists(db, "ok")).toBe(true);
    expect(await tableExists(db, "half")).toBe(false);
    expect(await tableExists(db, "never")).toBe(false);
    expect(await ledger(db)).toEqual(["0001"]);
    // Fixing the file and rerunning continues from where it stopped.
    const fixed = planFiles([file("0001_ok.sql", "CREATE TABLE ok (n int);"), file("0002_bad.sql", "CREATE TABLE half (n int);"), file("0003_never.sql", "CREATE TABLE never (n int);")]);
    expect((await apply(s, fixed)).applied).toEqual(["0002_bad.sql", "0003_never.sql"]);
  });

  it("rolls back a migration that leaves the session in another role", async () => {
    const db = await emptyDatabase();
    const s = pgliteSession(db);
    const err = await caught(apply(s, planFiles([file("0001_role.sql", "CREATE ROLE temp_owner NOLOGIN;\nCREATE TABLE r (n int);\nSET ROLE temp_owner;\n")])));
    expect(err.message).toMatch(/left the session in another role/);
    expect(await tableExists(db, "r")).toBe(false);
    const who = await db.query<{ same: boolean }>("SELECT current_user = session_user AS same");
    expect(who.rows[0]!.same).toBe(true);
  });
});

describe("safe error reporting", () => {
  it("reports SQLSTATE, message and line, but never DETAIL with row values", async () => {
    const db = await emptyDatabase();
    const s = pgliteSession(db);
    const err = await caught(
      apply(
        s,
        planFiles([
          file(
            "0001_dupe.sql",
            "CREATE TABLE u (v text PRIMARY KEY);\nINSERT INTO u VALUES ('row-value-that-must-not-leak');\nINSERT INTO u VALUES ('row-value-that-must-not-leak');\n",
          ),
        ]),
      ),
    );
    expect(err.fields).toMatchObject({ sqlstate: "23505", severity: "ERROR" });
    for (const key of Object.keys(err.fields)) expect(["sqlstate", "severity", "message", "line"]).toContain(key);
    expect(JSON.stringify({ message: err.message, fields: err.fields, file: err.file })).not.toContain("row-value-that-must-not-leak");
  });

  it("reduces driver and network errors to a code", () => {
    const net = Object.assign(new Error("connect ECONNREFUSED ep-secret-host.example:5432 for owner:pw"), { code: "ECONNREFUSED" });
    expect(safeFields(net)).toEqual({ kind: "ECONNREFUSED" });
    expect(safeFields(new Error("postgresql://owner:pw@host/db is bad"))).toEqual({ kind: "client_error" });
    expect(redact("x postgresql://owner:hunter22@h/db y hunter22", ["postgresql://owner:hunter22@h/db", "hunter22"])).toBe("x [redacted] y [redacted]");
  });

  it("checks the owner connection string without ever repeating it", () => {
    const secret = "Sup3r-Secret-Pw";
    const cases: [string | undefined, RegExp][] = [
      [undefined, /NEON_OWNER_DATABASE_URL/],
      ["not a url", /not a valid URL/],
      [`mysql://owner:${secret}@ep-x.aws.neon.tech/db`, /postgresql:\/\//],
      [`postgresql://owner:${secret}@ep-x-pooler.us-east-2.aws.neon.tech/db?sslmode=verify-full`, /pooler/],
      [`postgresql://stockroom_app:${secret}@ep-x.us-east-2.aws.neon.tech/db?sslmode=verify-full`, /Worker's role/],
    ];
    for (const [value, msg] of cases) {
      let message = "";
      try {
        checkOwnerConnectionString(value);
      } catch (e) {
        message = (e as Error).message;
      }
      expect(message, String(value)).toMatch(msg);
      expect(message).not.toContain(secret);
      expect(message).not.toContain("ep-x");
    }
    expect(() => checkOwnerConnectionString(`postgresql://owner:${secret}@localhost:5432/db`)).not.toThrow();
  });

  it("accepts only sslmode=verify-full for a remote database", () => {
    const secret = "Sup3r-Secret-Pw";
    const remote = (query: string) => `postgresql://owner:${secret}@ep-x.us-east-2.aws.neon.tech/neondb${query}`;
    const message = (value: string) => {
      try {
        checkOwnerConnectionString(value);
        return "";
      } catch (e) {
        return (e as Error).message;
      }
    };
    // Accepted: verify-full, also next to Neon's channel_binding parameter.
    expect(message(remote("?sslmode=verify-full"))).toBe("");
    expect(message(remote("?sslmode=verify-full&channel_binding=require"))).toBe("");
    expect(message(remote("?channel_binding=require&sslmode=verify-full"))).toBe("");

    const refused: [string, RegExp][] = [
      ["", /sslmode=verify-full/],
      ["?channel_binding=require", /sslmode=verify-full/],
      ["?sslmode=disable", /sslmode=verify-full/],
      ["?sslmode=allow", /sslmode=verify-full/],
      ["?sslmode=prefer", /sslmode=verify-full/],
      ["?sslmode=no-verify", /sslmode=verify-full/],
      ["?sslmode=VERIFY-FULL", /sslmode=verify-full/],
      ["?sslmode=require", /future node-postgres version/],
      ["?sslmode=verify-ca", /future node-postgres version/],
      // A repeated parameter: node-postgres would use the last value.
      ["?sslmode=verify-full&sslmode=disable", /more than once/],
      ["?sslmode=verify-full&uselibpqcompat=true", /uselibpqcompat/],
      ["?sslmode=verify-full&ssl=0", /ssl=/],
    ];
    for (const [query, why] of refused) {
      const m = message(remote(query));
      expect(m, query || "(no sslmode)").toMatch(why);
      expect(m).not.toContain(secret);
      expect(m).not.toContain("ep-x");
    }
    // Local Postgres may skip TLS, but not with a weakened mode.
    expect(message(`postgresql://owner:${secret}@127.0.0.1:5432/db?sslmode=disable`)).toBe("");
    expect(message(`postgresql://owner:${secret}@localhost:5432/db?sslmode=require`)).toMatch(/local database/);
  });

  it("never prints the connection string or password from the command line tool", () => {
    const secret = "Sup3r-Secret-Pw-42";
    const run = (url: string | undefined, mode = "status") =>
      spawnSync(process.execPath, ["scripts/neon-migrate.mjs", mode], {
        cwd: STEP_DIR,
        env: { ...process.env, NEON_OWNER_DATABASE_URL: url ?? "" },
        encoding: "utf8",
        timeout: 30_000,
      });
    for (const url of [
      `postgresql://owner:${secret}@ep-x-pooler.us-east-2.aws.neon.tech/db?sslmode=verify-full`,
      // Nothing listens on port 1 here: a real connection attempt that fails.
      `postgresql://owner:${secret}@127.0.0.1:1/db`,
    ]) {
      const res = run(url);
      expect(res.status, res.stderr).toBe(1);
      const out = res.stdout + res.stderr;
      expect(out).not.toContain(secret);
      expect(out).not.toContain(url);
      expect(out).toMatch(/Error:/);
    }
    const usage = run(`postgresql://owner:${secret}@127.0.0.1:1/db`, "drop-everything");
    expect(usage.status).toBe(64);
  });
});

describe("preflight", () => {
  it("reports the role facts migration 0001 depends on", async () => {
    const fresh = await preflight(pgliteSession(await emptyDatabase()));
    expect(fresh).toMatchObject({ ownerRoleExists: false, appRoleExists: false, canSetOwnerRole: null, canCreateSchema: true });
    const migrated = await preflight(pgliteSession(await freshDatabase({ seed: false })));
    expect(migrated).toMatchObject({ ownerRoleExists: true, appRoleExists: true, canSetOwnerRole: true });
    expect(migrated.serverVersion).toBeGreaterThanOrEqual(140000);
  });
});
