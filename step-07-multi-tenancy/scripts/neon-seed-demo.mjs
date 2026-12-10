#!/usr/bin/env node
// Seeds one fictional demo company's sales data into a real Better Auth
// organization on the step-07-dev Neon branch. Owner connection only.
//
//   npm run neon:seed-demo -- --org <organizationId> [--dataset harbor|ridgeline] --branch step-07-dev
//       dry run: shows what would happen, changes nothing
//   npm run neon:seed-demo -- --org <organizationId> [--dataset harbor|ridgeline] --branch step-07-dev --yes
//       writes, in one transaction
//
// --branch step-07-dev is the operator's own confirmation. This script cannot
// check the Neon branch name: a Postgres connection does not report it, and
// the endpoint host in the connection string is never printed here. Make
// sure .env.neon-owner holds the step-07-dev branch's direct owner
// connection string before you add --yes.
import { readdir, readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { checkTargetOrgId, DEMO_DATASETS, formatDiffs, seedDemo, SeedRefused } from "./lib/demo-seed.ts";
import { checkOwnerConnectionString, MigrationError, planFiles, redact, safeFields, status } from "./lib/neon-migrator.ts";
import { readOwnerUrl, secretsOf } from "./lib/owner-env.ts";

const STEP_DIR = join(dirname(fileURLToPath(import.meta.url)), "..");
const REQUIRED_BRANCH = "step-07-dev";
const USAGE = `Usage: npm run neon:seed-demo -- --org <organizationId> [--dataset harbor|ridgeline] --branch ${REQUIRED_BRANCH} [--yes]`;

function parseArgs(argv) {
  const out = { org: undefined, dataset: "harbor", branch: undefined, yes: false };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const [flag, inline] = arg.includes("=") ? [arg.slice(0, arg.indexOf("=")), arg.slice(arg.indexOf("=") + 1)] : [arg, undefined];
    const value = () => inline ?? argv[++i];
    if (flag === "--org") out.org = value();
    else if (flag === "--dataset") out.dataset = value();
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
  if (!Object.hasOwn(DEMO_DATASETS, args.dataset)) {
    console.error("Unknown dataset. Use harbor or ridgeline.");
    return 64;
  }

  const url = await readOwnerUrl(STEP_DIR);
  const secrets = secretsOf(url);
  let client;
  try {
    const orgId = checkTargetOrgId(args.org);
    checkOwnerConnectionString(url);
    client = new pg.Client({ connectionString: url, application_name: "stockroom-seed-demo", connectionTimeoutMillis: 15_000 });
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

    console.log(`Target: organization ${orgId}, dataset "${args.dataset}" (${DEMO_DATASETS[args.dataset].label}), branch confirmed by operator: ${REQUIRED_BRANCH}.`);
    const result = await seedDemo(client, { orgId, dataset: args.dataset, write: args.yes });
    const counts = Object.entries(result.counts).map(([t, n]) => `${t} ${n}`).join(", ");
    if (result.outcome === "already_seeded") console.log(`Already seeded: this organization holds exactly the demo data (${counts}). Nothing changed.`);
    else if (result.outcome === "would_seed") console.log(`Dry run: would insert ${counts}. Nothing changed. Add --yes to write.`);
    else console.log(`Seeded: inserted ${counts} in one transaction.`);
    return 0;
  } catch (err) {
    if (err instanceof SeedRefused) {
      console.error(`Refused: ${err.message}`);
      for (const line of formatDiffs(err.diffs)) console.error(`  ${line}`);
    } else if (err instanceof MigrationError) {
      console.error(redact(`Error: ${err.message}`, secrets));
    } else {
      console.error("Error: could not complete the seed command.");
      for (const [k, v] of Object.entries(safeFields(err))) console.error(redact(`  ${k}: ${v}`, secrets));
    }
    return 1;
  } finally {
    await client?.end().catch(() => {});
  }
}

process.exitCode = await main();
