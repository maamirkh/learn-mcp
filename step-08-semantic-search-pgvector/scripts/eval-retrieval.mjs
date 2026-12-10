// npm run eval:retrieval
//
// Runs the retrieval question set (evals/retrieval.eval.ts) with the real
// model, bge-m3 on Workers AI, instead of the offline test embedder.
// Needs .env.workers-ai (copy workers-ai.env.example and fill it in).
// Writes evals/results/<model>.md and .json; nothing is written to Neon.
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

const stepDir = join(import.meta.dirname, "..");
const vitest = join(stepDir, "node_modules", "vitest", "vitest.mjs");
if (!existsSync(vitest)) {
  console.error("vitest is not installed here. Run npm install in this step's folder first.");
  process.exit(1);
}

const run = spawnSync(process.execPath, [vitest, "run", "--project", "eval"], {
  cwd: stepDir,
  stdio: "inherit",
  env: { ...process.env, EVAL_EMBEDDER: "workers-ai" },
});

const report = join(stepDir, "evals", "results", "cf-baai-bge-m3.md");
if (existsSync(report)) {
  console.log(`\nReport: ${report}\n`);
  console.log(readFileSync(report, "utf8").split("\n").slice(0, 6).join("\n"));
}
process.exit(run.status ?? 1);
