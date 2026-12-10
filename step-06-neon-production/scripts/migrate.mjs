// Applies the numbered SQL files in db/migrations/ to one Neon branch, in
// order, and records each one in public.schema_migrations so it never runs twice.
//
//   npm run db:migrate          step-06-dev branch  (owner DATABASE_URL in .env.owner.dev)
//   npm run db:migrate:stable   step-06 branch      (owner DATABASE_URL in .env.owner.stable)
//   npm run db:status           list applied and pending files on dev, change nothing
//   npm run db:status:stable    the same for step-06
//
// The script reads the selected file itself instead of using `node --env-file`,
// because --env-file never overrides a DATABASE_URL that is already set in the
// shell, so an old value could silently send a migration to the wrong branch.
// Here, an inherited DATABASE_URL that points anywhere else stops the run.
// Nothing here ever prints a connection string or password: only the Neon
// endpoint id and database name, which identify the branch but are not secret.
// Choosing and checking the branch lives in lib/target.mjs, shared with seed-company.mjs.
import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { neonConfig, Pool } from "@neondatabase/serverless";
import { fail, redact, TARGETS, loadTarget } from "./lib/target.mjs";

// Every run takes this same lock inside each transaction, so two runs against
// one branch wait for each other instead of applying a file twice. It is a
// transaction-level lock because Neon's pooler (the -pooler host) may hand each
// transaction to a different server connection, so a session lock isn't reliable.
const LOCK_ID = 5_000_005;
// 0001_create_staging.sql: four digits, an underscore, then a lowercase name.
const FILE_PATTERN = /^(\d{4})_[a-z0-9_]+\.sql$/;
// Statements that start, end or undo a transaction. The runner already wraps
// each file in one transaction, so any of these would commit half a file, or
// run the rest outside the lock and outside the schema_migrations record.
// (SAVEPOINT and RELEASE stay inside the transaction, so they are allowed.)
const TRANSACTION_CONTROL = /^(begin|start\s+transaction|commit|end|rollback|abort|prepare\s+transaction)\b/i;
// A dollar-quote opener: $$ or $tag$, as used for function bodies and DO blocks.
const DOLLAR_QUOTE = /\$([A-Za-z_]\w*)?\$/y;

const projectDir = join(dirname(fileURLToPath(import.meta.url)), "..");
const migrationsDir = join(projectDir, "db", "migrations");

// Node 22+ has a built-in WebSocket, which the driver uses to talk to Neon.
neonConfig.webSocketConstructor = globalThis.WebSocket;

function parseArgs(argv) {
  let target;
  let status = false;
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--target") target = argv[++i];
    else if (argv[i] === "--status") status = true;
    else fail(`Unknown argument: ${argv[i]}`);
  }
  if (!target || !Object.hasOwn(TARGETS, target)) fail("Choose --target dev or --target stable.");
  return { target, status };
}

// Splits a file into its top-level statements, with comments, quoted strings
// and dollar-quoted bodies blanked out, so a COMMIT inside a comment, a string
// or a function body is never mistaken for a real one. A small scanner for
// Postgres's quoting rules, not a full SQL parser.
function topLevelStatements(sql, name) {
  const unterminated = (what) => fail(`${name} has an unterminated ${what}.`);
  let out = "";
  let i = 0;
  while (i < sql.length) {
    const c = sql[i];
    let end;
    if (c === "-" && sql[i + 1] === "-") {
      end = sql.indexOf("\n", i);
      if (end === -1) end = sql.length;
    } else if (c === "/" && sql[i + 1] === "*") {
      let depth = 1; // Postgres block comments nest
      for (end = i + 2; depth > 0; ) {
        if (end >= sql.length) unterminated("/* comment");
        if (sql.startsWith("/*", end)) (depth++, (end += 2));
        else if (sql.startsWith("*/", end)) (depth--, (end += 2));
        else end++;
      }
    } else if (c === "'" || c === '"') {
      // '' or "" inside means a literal quote. E'...' strings also allow \' escapes.
      const backslashes = c === "'" && /[eE]/.test(sql[i - 1] ?? "") && !/[\w$]/.test(sql[i - 2] ?? "");
      for (end = i + 1; ; end++) {
        if (end >= sql.length) unterminated(c === "'" ? "string" : "quoted identifier");
        if (backslashes && sql[end] === "\\") end++;
        else if (sql[end] === c && sql[end + 1] === c) end++;
        else if (sql[end] === c) break;
      }
      end++;
    } else if (c === "$" && !/[\w$]/.test(sql[i - 1] ?? "") && ((DOLLAR_QUOTE.lastIndex = i), DOLLAR_QUOTE.test(sql))) {
      const tag = sql.slice(i, DOLLAR_QUOTE.lastIndex);
      const close = sql.indexOf(tag, DOLLAR_QUOTE.lastIndex);
      if (close === -1) unterminated(`${tag} quote`);
      end = close + tag.length;
    } else {
      out += c;
      i++;
      continue;
    }
    out += " "; // keeps the words on either side apart
    i = end;
  }
  return out.split(";").map((s) => s.trim()).filter(Boolean);
}

// Refuses a file that would escape the runner's transaction (see TRANSACTION_CONTROL).
function checkNoTransactionControl(sql, name) {
  for (const statement of topLevelStatements(sql, name)) {
    const match = TRANSACTION_CONTROL.exec(statement);
    if (match) {
      fail(
        `${name} contains a ${match[1].replace(/\s+/g, " ").toUpperCase()} statement. The runner already runs\n` +
          `  each file in one transaction, so remove BEGIN, COMMIT, ROLLBACK and similar statements.`,
      );
    }
  }
}

function readMigrationFiles() {
  if (!existsSync(migrationsDir)) return [];
  const files = [];
  const seen = new Map();
  for (const name of readdirSync(migrationsDir).sort()) {
    if (!name.endsWith(".sql")) continue;
    const match = FILE_PATTERN.exec(name);
    if (!match) fail(`${name} doesn't match NNNN_name.sql (lowercase), so it would be skipped. Rename it.`);
    const version = match[1];
    if (seen.has(version)) fail(`${name} and ${seen.get(version)} share the number ${version}.`);
    seen.set(version, name);
    const sql = readFileSync(join(migrationsDir, name), "utf8");
    checkNoTransactionControl(sql, name);
    const checksum = createHash("sha256").update(sql).digest("hex");
    files.push({ version, name, sql, checksum });
  }
  return files;
}

async function appliedMigrations(client) {
  const { rows: exists } = await client.query("select to_regclass('public.schema_migrations') is not null as ok");
  if (!exists[0].ok) return new Map();
  const { rows } = await client.query(
    "select version, name, checksum, applied_at from public.schema_migrations order by version",
  );
  return new Map(rows.map((row) => [row.version, row]));
}

// A file that already ran must never change, or two branches could end up
// with different schemas under the same version. Add a new file instead.
function checkHistory(files, applied) {
  const byVersion = new Map(files.map((f) => [f.version, f]));
  for (const row of applied.values()) {
    const file = byVersion.get(row.version);
    if (!file) fail(`${row.name} is recorded as applied, but the file is missing from db/migrations/.`);
    if (file.checksum !== row.checksum) {
      fail(`${file.name} was edited after it was applied. Revert it and put the change in a new numbered file.`);
    }
  }
}

async function inTransaction(client, work) {
  await client.query("begin");
  try {
    await client.query("select pg_advisory_xact_lock($1)", [LOCK_ID]);
    const result = await work();
    await client.query("commit");
    return result;
  } catch (error) {
    await client.query("rollback").catch(() => {});
    throw error;
  }
}

// Says which role these scripts connect as, and whether row-level security
// applies to it. PostgreSQL never applies RLS policies to a superuser or a role
// with BYPASSRLS, even with FORCE ROW LEVEL SECURITY, so the owner role is kept
// away from the Worker. Prints the role name and two yes/no facts, nothing secret.
async function reportRole(client) {
  const { rows } = await client.query(
    "select current_user as role, rolsuper, rolbypassrls from pg_roles where rolname = current_user",
  );
  const r = rows[0];
  const bypass = r.rolsuper || r.rolbypassrls;
  console.log(`        Role ${r.role}: superuser ${r.rolsuper ? "yes" : "no"}, BYPASSRLS ${r.rolbypassrls ? "yes" : "no"}.`);
  console.log(
    bypass
      ? "        Row-level security policies do not apply to this role. Keep it for migrations and seeding only."
      : "        Row-level security policies apply to this role: business queries must set app.tenant_id first.",
  );
}

async function main() {
  const { target, status } = parseArgs(process.argv.slice(2));
  const selected = loadTarget(target); // prints the branch and endpoint, never the connection string
  const files = readMigrationFiles();

  const pool = new Pool({ connectionString: selected.connectionString });
  const client = await pool.connect();
  try {
    await reportRole(client);
    const applied = await appliedMigrations(client);
    checkHistory(files, applied);

    if (status) {
      if (files.length === 0) console.log("\nNo migration files in db/migrations/ yet.");
      for (const file of files) {
        const row = applied.get(file.version);
        console.log(row ? `  ✅ ${file.name}  (applied ${row.applied_at.toISOString()})` : `  🕒 ${file.name}  (pending)`);
      }
      const pending = files.filter((f) => !applied.has(f.version)).length;
      console.log(`\n${applied.size} applied, ${pending} pending. Nothing was changed.`);
      return;
    }

    const pending = files.filter((f) => !applied.has(f.version));
    if (pending.length === 0) {
      console.log("\nNothing to apply: every migration file has already run on this branch.");
      return;
    }

    await inTransaction(client, () =>
      client.query(`create table if not exists public.schema_migrations (
        version    text primary key,
        name       text not null,
        checksum   text not null,
        applied_at timestamptz not null default now()
      )`),
    );

    for (const file of pending) {
      const ran = await inTransaction(client, async () => {
        // Check again under the lock: another run may have applied it meanwhile.
        const { rows } = await client.query("select 1 from public.schema_migrations where version = $1", [
          file.version,
        ]);
        if (rows.length > 0) return false;
        // No parameters, so the whole file is sent as one simple query and may
        // hold several statements. It runs inside this transaction, so a failing
        // statement undoes the whole file.
        await client.query(file.sql);
        await client.query("insert into public.schema_migrations (version, name, checksum) values ($1, $2, $3)", [
          file.version,
          file.name,
          file.checksum,
        ]);
        return true;
      });
      console.log(ran ? `  ✅ applied ${file.name}` : `  ⏭  ${file.name} was applied by another run`);
    }
    console.log(`\nDone. ${selected.label} is up to date.`);
  } finally {
    client.release();
    await pool.end();
  }
}

main().catch((error) => fail(redact(error?.message ?? error)));
