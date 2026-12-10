#!/usr/bin/env node
// Registers a real Better Auth organization in the tenants catalog with its
// tier, on the step-07-dev Neon branch. Owner connection only. The Worker
// refuses a company with no catalog row.
//
//   npm run neon:tenant -- --org <organizationId> --tier shared --branch step-07-dev
//       dry run: shows what would happen, changes nothing
//   npm run neon:tenant -- --org <organizationId> --tier shared --branch step-07-dev --yes
//       writes, in one transaction
//   npm run neon:tenant -- --org <organizationId> --tier enterprise --database enterprise_1 --branch step-07-dev [--yes]
//       an enterprise company also names its dedicated database key
//
// --branch step-07-dev is the operator's own confirmation. This script cannot
// check the Neon branch name: a Postgres connection does not report it, and
// the endpoint host in the connection string is never printed here. Make
// sure .env.neon-owner holds the step-07-dev branch's direct owner
// connection string before you add --yes.
import { readdir, readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { checkTargetOrgId } from "./lib/demo-seed.ts";
import { checkDatabaseKey, checkTier, registerTenant } from "./lib/tenant-register.ts";
import { checkOwnerConnectionString, MigrationError, planFiles, redact, safeFields, status } from "./lib/neon-migrator.ts";
import { readOwnerUrl, secretsOf } from "./lib/owner-env.ts";

const STEP_DIR = join(dirname(fileURLToPath(import.meta.url)), "..");
const REQUIRED_BRANCH = "step-07-dev";
const USAGE = `Usage: npm run neon:tenant -- --org <organizationId> --tier shared|enterprise [--database <key>] --branch ${REQUIRED_BRANCH} [--yes]`;

function parseArgs(argv) {
  const out = { org: undefined, tier: undefined, database: undefined, branch: undefined, yes: false };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const [flag, inline] = arg.includes("=") ? [arg.slice(0, arg.indexOf("=")), arg.slice(arg.indexOf("=") + 1)] : [arg, undefined];
    const value = () => inline ?? argv[++i];
    if (flag === "--org") out.org = value();
    else if (flag === "--tier") out.tier = value();
    else if (flag === "--database") out.database = value();
    else if (flag === "--branch") out.branch = value();
    else if (flag === "--yes" && inline === undefined) out.yes = true;
    else return { error: `Unknown argument: ${flag.replace(/[^\w-]/g, "").slice(0, 30)}` };
  }
  return out;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.error) {
    console.error(args.error);
    console.error(USAGE);
    return 64;
  }
  if (args.branch !== REQUIRED_BRANCH) {
    console.error(`Refusing: this command is only for the ${REQUIRED_BRANCH} Neon branch. Confirm with --branch ${REQUIRED_BRANCH}.`);
    console.error("The script cannot verify the branch name itself (a Postgres connection does not report it), so you are confirming that .env.neon-owner points at that branch.");
    console.error(USAGE);
    return 64;
  }

  const url = await readOwnerUrl(STEP_DIR);
  const secrets = secretsOf(url);
  let client;
  try {
    const orgId = checkTargetOrgId(args.org);
    const tier = checkTier(args.tier);
    const databaseKey = checkDatabaseKey(tier, args.database);
    checkOwnerConnectionString(url);
    // Loaded only when connecting: the pg driver is most of this script's
    // start-up time (about 0.9 s on a Windows laptop), and every refusal
    // above happens without it.
    const { default: pg } = await import("pg");
    client = new pg.Client({ connectionString: url, application_name: "stockroom-tenant", connectionTimeoutMillis: 15_000 });
    await client.connect();
    await client.query("SET lock_timeout = '10s'");

    // The schema must be exactly the committed migrations.
    const dir = join(STEP_DIR, "neon", "migrations");
    const files = planFiles(await Promise.all((await readdir(dir)).sort().map(async (fileName) => ({ fileName, sql: await readFile(join(dir, fileName), "utf8") }))));
    const report = await status(client, files, "shared");
    if (!report.ok || report.migrations.some((m) => m.state !== "applied")) {
      console.error("Refusing: the Neon migrations are not all applied and unchanged. Run npm run neon:status first.");
      return 1;
    }

    console.log(`Target: organization ${orgId}, tier "${tier}"${databaseKey ? `, database ${databaseKey}` : ""}, branch confirmed by operator: ${REQUIRED_BRANCH}.`);
    const result = await registerTenant(client, { orgId, tier, databaseKey: databaseKey ?? undefined, write: args.yes });
    if (result.outcome === "already_registered") console.log(`Already registered on the ${tier} tier. Nothing changed.`);
    else if (result.outcome === "would_register") console.log(`Dry run: would register this organization on the ${tier} tier. Nothing changed. Add --yes to write.`);
    else console.log(`Registered on the ${tier} tier, status active, in one transaction.`);
    return 0;
  } catch (err) {
    if (err instanceof MigrationError) {
      console.error(redact(`Error: ${err.message}`, secrets));
    } else {
      console.error("Error: could not complete the tenant command.");
      for (const [k, v] of Object.entries(safeFields(err))) console.error(redact(`  ${k}: ${v}`, secrets));
    }
    return 1;
  } finally {
    await client?.end().catch(() => {});
  }
}

process.exitCode = await main();
