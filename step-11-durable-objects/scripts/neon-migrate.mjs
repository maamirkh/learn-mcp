#!/usr/bin/env node
// Applies neon/migrations to a Neon (or local Postgres) database as the
// project owner role, over a direct connection. Never through Hyperdrive and
// never as stockroom_app.
//
//   npm run neon:status [-- --db shared|enterprise_1|all]
//       what is applied, pending or changed, plus checks on the connected
//       role (read-only)
//   npm run neon:migrate [-- --db shared|enterprise_1|all]
//       apply pending migrations in order
//
// --db picks the database (default: shared). "all" runs the shared database
// and then every dedicated database in src/data/database-map.ts, one after
// another, each with its own ledger, lock and recorded target; it stops at the
// first failure. The same numbered files go to every database.
//
// Each database's owner connection string comes from its own environment
// variable (NEON_OWNER_DATABASE_URL for shared, NEON_OWNER_DATABASE_URL_<KEY>
// for a dedicated one), or else from .env.neon-owner in this step folder
// (git-ignored by the repo's ".env.*" rule; see neon/owner.env.example).
// Two targets whose strings name the same database are refused.
// It is never accepted as a command-line argument (shell history) and never
// printed. The demo seed in neon/seed is never applied by this script.
import { readdir, readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  apply,
  checkOwnerConnectionString,
  MigrationError,
  planFiles,
  preflight,
  redact,
  safeFields,
  status,
} from "./lib/neon-migrator.ts";
import { readOwnerUrl, secretsOf } from "./lib/owner-env.ts";
import { migrationTargets, ownerEnvNameFor } from "../src/data/database-map.ts";

const STEP_DIR = join(dirname(fileURLToPath(import.meta.url)), "..");
async function readMigrations() {
  const dir = join(STEP_DIR, "neon", "migrations");
  const names = (await readdir(dir)).sort();
  return planFiles(await Promise.all(names.map(async (fileName) => ({ fileName, sql: await readFile(join(dir, fileName), "utf8") }))));
}

function printError(err, secrets) {
  if (err instanceof MigrationError) {
    console.error(redact(`Error: ${err.message}`, secrets));
    if (err.file) console.error(`  file: ${err.file}`);
    for (const [k, v] of Object.entries(err.fields)) console.error(redact(`  ${k}: ${v}`, secrets));
  } else {
    // Driver and network errors can name the host; show only safe fields.
    console.error("Error: could not complete the migration command.");
    for (const [k, v] of Object.entries(safeFields(err))) console.error(redact(`  ${k}: ${v}`, secrets));
  }
}

const USAGE = `Usage: node scripts/neon-migrate.mjs status|apply [--db ${[...migrationTargets(), "all"].join("|")}]`;

function parseArgs(argv) {
  const [mode, ...rest] = argv;
  if (mode !== "status" && mode !== "apply") return null;
  let db = "shared";
  for (let i = 0; i < rest.length; i++) {
    const arg = rest[i];
    if (arg === "--db" && i + 1 < rest.length) db = rest[++i];
    else if (arg.startsWith("--db=")) db = arg.slice(5);
    else return null;
  }
  if (db !== "all" && !migrationTargets().includes(db)) return null;
  return { mode, targets: db === "all" ? migrationTargets() : [db] };
}

/** host:port/database, for spotting two targets that name the same database. Never printed. */
function databaseIdentity(url) {
  try {
    const u = new URL(url);
    return `${u.hostname.toLowerCase()}:${u.port || "5432"}/${decodeURIComponent(u.pathname.slice(1))}`;
  } catch {
    return null;
  }
}

async function runOne(mode, target, url, files) {
  checkOwnerConnectionString(url);
  // Loaded only when a database is about to be contacted: usage errors, a
  // missing variable and two targets naming one database are reported without
  // it. Loading pg takes seconds on some machines (as in scripts/neon-tenant.mjs).
  const { default: pg } = await import("pg");
  const client = new pg.Client({ connectionString: url, application_name: "stockroom-neon-migrate", connectionTimeoutMillis: 15_000 });
  try {
    await client.connect();
    // Fail instead of waiting forever on a table another session holds.
    await client.query("SET lock_timeout = '10s'");
    if (mode === "status") {
      const facts = await preflight(client);
      console.log(`Connected as ${facts.sessionUser} (PostgreSQL ${facts.serverVersion}).`);
      console.log(`  CREATEROLE: ${facts.createRole}  BYPASSRLS: ${facts.bypassRls}  can create schemas: ${facts.canCreateSchema}`);
      console.log(`  stockroom_owner exists: ${facts.ownerRoleExists}  stockroom_app exists: ${facts.appRoleExists}  can SET ROLE stockroom_owner: ${facts.canSetOwnerRole ?? "n/a"}`);
      for (const n of facts.notes) console.log(`  note: ${n}`);
      const report = await status(client, files, target);
      console.log(`  recorded target: ${report.recordedTarget ?? "none yet"}`);
      for (const m of report.migrations) console.log(`${m.state.padEnd(12)} ${m.name}${m.state === "applied" ? `  (${m.appliedAt})` : ""}`);
      for (const p of report.problems) console.log(`problem: ${p}`);
      return report.ok ? 0 : 2;
    }
    const result = await apply(client, files, (line) => console.log(line), target);
    console.log(result.applied.length ? `Applied ${result.applied.length} migration(s).` : `Nothing to apply (${result.alreadyApplied} already applied).`);
    return 0;
  } finally {
    await client.end().catch(() => {});
  }
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (!args) {
    console.error(USAGE);
    return 64;
  }
  const urls = new Map();
  for (const target of args.targets) urls.set(target, await readOwnerUrl(STEP_DIR, ownerEnvNameFor(target)));
  const secrets = [...urls.values()].flatMap((u) => secretsOf(u));
  try {
    for (const [target, url] of urls) {
      if (!url) throw new MigrationError(`No owner connection string for the ${target} database. Set ${ownerEnvNameFor(target)} (see neon/owner.env.example).`);
    }
    const seen = new Map();
    for (const [target, url] of urls) {
      const id = databaseIdentity(url);
      if (id && seen.has(id)) throw new MigrationError(`The owner connection strings for ${seen.get(id)} and ${target} name the same database. Each target needs its own database.`);
      if (id) seen.set(id, target);
    }
    const files = await readMigrations();
    let worst = 0;
    for (const [target, url] of urls) {
      console.log(`== ${target} database`);
      const code = await runOne(args.mode, target, url, files);
      worst = Math.max(worst, code);
    }
    return worst;
  } catch (err) {
    printError(err, secrets);
    return 1;
  }
}

process.exitCode = await main();
