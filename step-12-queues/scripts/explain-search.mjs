#!/usr/bin/env node
// Shows with EXPLAIN ANALYZE whether the Worker's policy search uses the
// HNSW vector index (migration 0011) for one company, on its own database.
//
//   npm run explain:search -- --org <organizationId>
//
// Read-only: one transaction, rolled back, with the company set and the
// Worker's exact SQL, as stockroom_owner (forced row-level security, so the
// same rows and plan as the Worker's stockroom_app). Needs .env.neon-owner (the owner connection
// only opens the session and reads table sizes). Nothing secret is printed.
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { ownerEnvNameFor } from "../src/data/database-map.ts";
import { checkTargetOrgId } from "./lib/demo-seed.ts";
import { catalogTarget } from "./lib/embed-policies.ts";
import { explainSearch, INDEX_NAME } from "./lib/explain-search.ts";
import { checkOwnerConnectionString, MigrationError, redact, safeFields } from "./lib/neon-migrator.ts";
import { readOwnerUrl, secretsOf } from "./lib/owner-env.ts";

const STEP_DIR = join(dirname(fileURLToPath(import.meta.url)), "..");
const USAGE = "Usage: npm run explain:search -- --org <organizationId>";

async function connect(url) {
  checkOwnerConnectionString(url);
  const { default: pg } = await import("pg");
  const client = new pg.Client({ connectionString: url, application_name: "stockroom-explain", connectionTimeoutMillis: 15_000 });
  await client.connect();
  return client;
}

const kb = (n) => `${(n / 1024).toFixed(0)} kB`;

async function main() {
  const argv = process.argv.slice(2);
  const i = argv.indexOf("--org");
  const orgArg = i >= 0 ? argv[i + 1] : argv.find((a) => a.startsWith("--org="))?.slice(6);
  if (!orgArg || argv.some((a) => a.startsWith("--") && !a.startsWith("--org"))) {
    console.error(USAGE);
    return 64;
  }
  const secrets = [];
  const clients = [];
  try {
    const orgId = checkTargetOrgId(orgArg);
    const sharedUrl = await readOwnerUrl(STEP_DIR);
    secrets.push(...secretsOf(sharedUrl));
    const shared = await connect(sharedUrl);
    clients.push(shared);
    const target = await catalogTarget(shared, orgId);
    let db = shared;
    if (target !== "shared") {
      const url = await readOwnerUrl(STEP_DIR, ownerEnvNameFor(target));
      secrets.push(...secretsOf(url));
      db = await connect(url);
      clients.push(db);
    }

    const r = await explainSearch(db, orgId);
    console.log(`Organization ${orgId}, ${target} database: ${r.passages} passage(s) for this company, model ${r.model}.`);
    console.log(`Table sales.policy_passages: ${kb(r.sizes.tableBytes)} with its vectors; index ${INDEX_NAME}: ${kb(r.sizes.indexBytes)}.\n`);
    console.log("1. The planner's own choice (what the Worker gets today):\n");
    console.log(r.plannerPlan);
    console.log("\n2. With a scan and the primary key ruled out (what the index does on a large table):\n");
    console.log(r.forcedPlan);
    console.log(
      r.plannerUsesIndex
        ? `\nThe planner uses ${INDEX_NAME}.`
        : `\nThe planner does not use ${INDEX_NAME} at this size: reading this company's rows and sorting them is cheaper, and exact.`,
    );
    return 0;
  } catch (err) {
    if (err instanceof MigrationError || /no policy passages/.test(String(err?.message))) {
      console.error(redact(`Error: ${err.message}`, secrets));
    } else {
      console.error("Error: could not complete the explain command.");
      for (const [k, v] of Object.entries(safeFields(err))) console.error(redact(`  ${k}: ${v}`, secrets));
    }
    return 1;
  } finally {
    for (const c of clients) await c.end().catch(() => {});
  }
}

process.exitCode = await main();
