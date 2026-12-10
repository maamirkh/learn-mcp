// Shared by migrate.mjs and seed-company.mjs: picks the Neon branch to work on
// (step-06-dev from .env.owner.dev, or step-06 from .env.owner.stable), checks
// that the shell has no DATABASE_URL for a different branch, and prints which
// branch it is.
//
// These scripts connect as the owner role, which runs migrations and seeding.
// Its connection strings live in .env.owner.* files (never committed), not in
// .dev.vars, because `wrangler dev` loads everything in .dev.vars into the
// Worker, and the Worker must only ever have the stockroom_app connector role
// (through Hyperdrive).
//
// The script reads the selected file itself instead of using `node --env-file`,
// because --env-file never overrides a DATABASE_URL that is already set in the
// shell, so an old value could silently send work to the wrong branch.
// Nothing here ever prints a connection string or password: only the Neon
// endpoint id and database name, which identify the branch but are not secret.
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseEnv } from "node:util";

export const TARGETS = {
  dev: { file: ".env.owner.dev", label: "step-06-dev branch (owner role)" },
  stable: { file: ".env.owner.stable", label: "step-06 branch (stable, owner role)" },
};

// The step folder (this file lives in scripts/lib/).
const projectDir = join(dirname(fileURLToPath(import.meta.url)), "..", "..");

let secretToHide = "";

export function fail(message) {
  console.error(`\n✖ ${message}`);
  process.exit(1);
}

// Removes anything that looks like a connection string, and the password
// itself, from text before it is printed (driver errors can echo parts of it).
export function redact(text) {
  let out = String(text).replace(/postgres(?:ql)?:\/\/[^\s'"]+/gi, "postgresql://***");
  if (secretToHide) out = out.split(secretToHide).join("***");
  return out;
}

// Which branch a connection string points at, without the secret parts:
// the Neon endpoint id (one per branch) and the database name.
export function describe(connectionString, source) {
  let url;
  try {
    url = new URL(connectionString);
  } catch {
    fail(`DATABASE_URL in ${source} is not a valid URL. (Its value is not shown.)`);
  }
  if (url.protocol !== "postgresql:" && url.protocol !== "postgres:") {
    fail(`DATABASE_URL in ${source} must start with postgresql://. (Its value is not shown.)`);
  }
  const endpoint = url.hostname.split(".")[0].replace(/-pooler$/, "");
  const database = decodeURIComponent(url.pathname.replace(/^\//, ""));
  return { endpoint, database, key: `${endpoint}/${database}` };
}

export function readTarget(target) {
  const { file, label } = TARGETS[target];
  const path = join(projectDir, file);
  if (!existsSync(path)) fail(`${file} not found in ${projectDir}. Create it with one line, DATABASE_URL=<the owner role's connection string for the ${label}>.`);
  const value = parseEnv(readFileSync(path, "utf8")).DATABASE_URL;
  if (!value) fail(`${file} has no DATABASE_URL line.`);
  const branch = describe(value, file); // validates the URL before anything else reads it
  // The owner scripts create, copy and update rows, which the connector role may
  // not do (migration 0005 grants it SELECT, plus INSERT on orders and order_items).
  if (decodeURIComponent(new URL(value).username) === "stockroom_app") {
    fail(
      `${file} holds the stockroom_app connection string (the Worker's role, used by Hyperdrive).\n` +
        `  The owner scripts need the owner role's string for the ${label}: the role that ran the\n` +
        `  migrations and owns the tables (on Neon usually neondb_owner). Copy that one from the Neon\n` +
        `  console (Connect, pick the branch, role neondb_owner) into ${file}. Nothing was run.`,
    );
  }
  secretToHide = decodeURIComponent(new URL(value).password);
  return { file, label, connectionString: value, branch };
}

// Stop if the shell already has a DATABASE_URL for a different branch.
export function checkInherited(selected) {
  const inherited = process.env.DATABASE_URL;
  if (!inherited) return;
  const other = describe(inherited, "the shell environment");
  if (other.key !== selected.branch.key) {
    fail(
      `DATABASE_URL is already set in this shell and points at ${other.key},\n` +
        `  but ${selected.file} selects ${selected.branch.key}. Nothing was run.\n` +
        `  Clear it and try again (PowerShell: Remove-Item Env:DATABASE_URL).`,
    );
  }
}

// Reads the chosen target, checks the shell, prints the branch (never the
// connection string) and returns what a script needs to connect.
export function loadTarget(name) {
  if (!Object.hasOwn(TARGETS, name)) fail(`Unknown target "${name}". Choose dev or stable.`);
  const selected = readTarget(name);
  checkInherited(selected);

  console.log(`Target: ${selected.label}, from ${selected.file}`);
  console.log(`        Neon endpoint ${selected.branch.endpoint}, database ${selected.branch.database}`);

  return {
    connectionString: selected.connectionString,
    label: selected.label,
    file: selected.file,
    endpoint: selected.branch.endpoint,
    database: selected.branch.database,
  };
}
