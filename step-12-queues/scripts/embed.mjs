#!/usr/bin/env node
// Loads one company's sample sales policies (policies/<dataset>/*.md) and
// embeds them, plus its product descriptions, with bge-m3 on Workers AI.
// Owner connection, one company per run, company set for the transaction.
//
//   npm run embed -- --org <organizationId> --dataset harbor|ridgeline
//       dry run: shows what would be embedded, calls nothing, changes nothing
//   npm run embed -- --org <organizationId> --dataset harbor|ridgeline --yes
//       embeds and writes, in one transaction
//
// The company's database comes from the tenants catalog: an enterprise
// company is written only to its own database (its owner connection string
// must be in .env.neon-owner). Workers AI credentials come from
// .env.workers-ai (see workers-ai.env.example). Nothing secret is printed.
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { workersAiEmbedder } from "../src/ai/embedder.ts";
import { ownerEnvNameFor } from "../src/data/database-map.ts";
import { checkTargetOrgId } from "./lib/demo-seed.ts";
import { catalogTarget, checkDataset, embedCompany, loadPolicyFiles, readWorkersAiEnv, workersAiRest } from "./lib/embed-policies.ts";
import { checkOwnerConnectionString, MigrationError, planFiles, redact, safeFields, status } from "./lib/neon-migrator.ts";
import { readOwnerUrl, secretsOf } from "./lib/owner-env.ts";
import { readdir, readFile } from "node:fs/promises";

const STEP_DIR = join(dirname(fileURLToPath(import.meta.url)), "..");
const USAGE = "Usage: npm run embed -- --org <organizationId> --dataset harbor|ridgeline [--yes]";

function parseArgs(argv) {
  const out = { org: undefined, dataset: undefined, yes: false };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const [flag, inline] = arg.includes("=") ? [arg.slice(0, arg.indexOf("=")), arg.slice(arg.indexOf("=") + 1)] : [arg, undefined];
    const value = () => inline ?? argv[++i];
    if (flag === "--org") out.org = value();
    else if (flag === "--dataset") out.dataset = value();
    else if (flag === "--yes" && inline === undefined) out.yes = true;
    else return { error: `Unknown argument: ${flag.replace(/[^\w-]/g, "").slice(0, 30)}` };
  }
  return out;
}

async function connect(url) {
  checkOwnerConnectionString(url);
  const { default: pg } = await import("pg");
  const client = new pg.Client({ connectionString: url, application_name: "stockroom-embed", connectionTimeoutMillis: 15_000 });
  await client.connect();
  await client.query("SET lock_timeout = '10s'");
  return client;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.error) {
    console.error(args.error);
    console.error(USAGE);
    return 64;
  }
  const secrets = [];
  const clients = [];
  try {
    const orgId = checkTargetOrgId(args.org);
    const dataset = checkDataset(args.dataset);
    const documents = await loadPolicyFiles(STEP_DIR, dataset);
    const ai = args.yes ? await readWorkersAiEnv(STEP_DIR) : undefined;
    if (ai) secrets.push(ai.token);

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

    // The target's schema must be exactly the committed migrations.
    const dir = join(STEP_DIR, "neon", "migrations");
    const files = planFiles(await Promise.all((await readdir(dir)).sort().map(async (fileName) => ({ fileName, sql: await readFile(join(dir, fileName), "utf8") }))));
    const report = await status(db, files, target);
    if (!report.ok || report.migrations.some((m) => m.state !== "applied")) {
      console.error(`Refusing: the ${target} database's migrations are not all applied. Run npm run neon:status -- --db all first.`);
      return 1;
    }

    const embedder = ai ? workersAiEmbedder(workersAiRest(ai.accountId, ai.token)) : undefined;
    const result = await embedCompany(db, { orgId, target, documents, embedder: embedder ?? { model: "none", embed: async () => [] }, write: args.yes });
    console.log(`Organization ${orgId}, dataset ${dataset}, ${target} database.`);
    for (const d of result.plan.documents) console.log(`  ${d.slug}: "${d.title}", ${d.rules} rule(s)${result.versions ? `, now version ${result.versions[d.slug]}` : ""}`);
    console.log(`  products with a description: ${result.plan.products}`);
    if (result.outcome === "would_embed") console.log("Dry run: nothing was embedded or written. Add --yes to embed with Workers AI and write.");
    else console.log(`Embedded with ${result.model} and written in one transaction.`);
    return 0;
  } catch (err) {
    if (err instanceof MigrationError || err?.name === "PolicyFormatError" || err?.name === "EmbeddingError") {
      console.error(redact(`Error: ${err.message}`, secrets));
    } else {
      console.error("Error: could not complete the embed command.");
      for (const [k, v] of Object.entries(safeFields(err))) console.error(redact(`  ${k}: ${v}`, secrets));
    }
    return 1;
  } finally {
    for (const c of clients) await c.end().catch(() => {});
  }
}

process.exitCode = await main();
