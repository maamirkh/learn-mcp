// The retrieval question set (book lesson 19.16): does search by meaning
// find the right rule, and does it abstain when the policies have no answer?
//
// Runs the real search code (src/data/policies.ts) against an offline
// Postgres with pgvector (PGlite), loaded with the demo companies' sample
// policies by the same code as npm run embed. Two ways to run it:
//
// - npm test / CI: with the offline test embedder. Fails if found-in-top-3
//   or abstention drops below evals/baseline.json for that model.
// - npm run eval:retrieval: with the real model, bge-m3 on Workers AI
//   (credentials from .env.workers-ai). Writes evals/results/<model>.md and
//   .json with every question, a threshold sweep and the product-code check,
//   for NOTES.md. Fails if the result drops below the bge-m3 baseline once
//   one is recorded.
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { beforeAll, describe, expect, it } from "vitest";
import { type Embedder, testEmbedder, workersAiEmbedder } from "../src/ai/embedder";
import { createPolicySearch, POLICY_THRESHOLDS, PRODUCT_THRESHOLDS, thresholdFor } from "../src/data/policies";
import { withTenant } from "../src/data/tenant-db";
import { embedCompany, loadPolicyFiles, readWorkersAiEnv, workersAiRest } from "../scripts/lib/embed-policies";
import { asRole, freshDatabase, ORG_A, ORG_B, PGLITE_SETUP_TIMEOUT_MS, pgliteSession, type TestDb } from "../test/node/helpers/pglite-db";

const STEP_DIR = join(import.meta.dirname, "..");
const ORG = { harbor: ORG_A, ridgeline: ORG_B } as const;
type Company = keyof typeof ORG;
type Expect = { document: string; line: number } | "abstain";
type Question = { id: string; company: Company; question: string; expect: Expect };
type ProductCode = { company: Company; query: string; expectSku: string };
type Metrics = { foundInTop3: number; answerable: number; abstainedCorrectly: number; offTopic: number; falseAbstentions: number };

const REAL = process.env.EVAL_EMBEDDER === "workers-ai";
let embedder: Embedder;
let db: TestDb;
let set: { questions: Question[]; productCodes: ProductCode[] };

beforeAll(async () => {
  set = JSON.parse(await readFile(join(STEP_DIR, "evals", "retrieval.json"), "utf8"));
  if (REAL) {
    const { accountId, token } = await readWorkersAiEnv(STEP_DIR);
    embedder = workersAiEmbedder(workersAiRest(accountId, token));
  } else {
    embedder = testEmbedder();
  }
  db = await freshDatabase({ target: "shared" });
  for (const company of Object.keys(ORG) as Company[]) {
    await embedCompany(pgliteSession(db), { orgId: ORG[company], target: "shared", documents: await loadPolicyFiles(STEP_DIR, company), embedder, write: true });
  }
}, REAL ? 180_000 : PGLITE_SETUP_TIMEOUT_MS);

/** Top three passages for every question with no threshold, so any threshold can be scored. */
async function rawResults() {
  return Promise.all(
    set.questions.map(async (q) => {
      const search = createPolicySearch(asRole(db, "stockroom_app"), ORG[q.company], embedder, { policyThreshold: -2 });
      return { q, passages: (await search.searchPolicies(q.question)).passages };
    }),
  );
}

function score(results: Awaited<ReturnType<typeof rawResults>>, threshold: number): Metrics {
  const m: Metrics = { foundInTop3: 0, answerable: 0, abstainedCorrectly: 0, offTopic: 0, falseAbstentions: 0 };
  for (const { q, passages } of results) {
    const kept = passages.filter((p) => p.similarity >= threshold);
    if (q.expect === "abstain") {
      m.offTopic++;
      if (kept.length === 0) m.abstainedCorrectly++;
    } else {
      m.answerable++;
      const e = q.expect;
      if (kept.some((p) => p.document === e.document && p.line === e.line)) m.foundInTop3++;
      if (kept.length === 0) m.falseAbstentions++;
    }
  }
  return m;
}

const fmt = (m: Metrics) => `found in top 3: ${m.foundInTop3}/${m.answerable}, abstained correctly: ${m.abstainedCorrectly}/${m.offTopic}, false abstentions: ${m.falseAbstentions}`;
const safeName = (model: string) => model.replace(/[^a-z0-9]+/gi, "-").replace(/^-|-$/g, "");

describe(`retrieval question set (${REAL ? "bge-m3 on Workers AI" : "offline test embedder"})`, () => {
  it("finds the expected rule in the top three and abstains on off-topic questions, at or above the baseline", async () => {
    const results = await rawResults();
    const threshold = thresholdFor(POLICY_THRESHOLDS, embedder.model);
    const metrics = score(results, threshold);

    // Product codes: search by meaning versus search by words (exact code).
    const codes = await Promise.all(
      set.productCodes.map(async (c) => {
        const meaning = await createPolicySearch(asRole(db, "stockroom_app"), ORG[c.company], embedder, { productThreshold: -2 }).findProducts(c.query, 1);
        const tokens = c.query.match(/[A-Za-z0-9]+(?:-[A-Za-z0-9]+)+/g) ?? [];
        const words = await withTenant(asRole(db, "stockroom_app"), ORG[c.company], async (q) =>
          (await q<{ sku: string }>("SELECT sku FROM sales.products WHERE org_id = $1 AND upper(sku) = ANY($2::text[]) ORDER BY sku LIMIT 1", [ORG[c.company], tokens.map((t) => t.toUpperCase())])).rows,
        );
        return {
          ...c,
          byMeaning: meaning.products[0]?.sku ?? null,
          byMeaningSimilarity: meaning.products[0]?.similarity ?? null,
          byMeaningPasses: (meaning.products[0]?.similarity ?? -1) >= thresholdFor(PRODUCT_THRESHOLDS, embedder.model),
          byWords: words[0]?.sku ?? null,
        };
      }),
    );

    // A sweep, to choose the threshold from evidence rather than by feel.
    const sweep: { threshold: number; metrics: Metrics }[] = [];
    for (let t = 0.05; t <= 0.851; t += 0.05) sweep.push({ threshold: Math.round(t * 100) / 100, metrics: score(results, t) });

    const report = [
      `# Retrieval eval: ${embedder.model}`,
      "",
      `Run ${new Date().toISOString()}. Threshold in use: ${threshold}.`,
      "",
      `**${fmt(metrics)}**`,
      "",
      "| id | company | expected | top 3 (document, line, similarity) | result |",
      "| --- | --- | --- | --- | --- |",
      ...results.map(({ q, passages }) => {
        const kept = passages.filter((p) => p.similarity >= threshold);
        const exp = q.expect === "abstain" ? "abstain" : `${q.expect.document} ${q.expect.line}`;
        const ok =
          q.expect === "abstain" ? kept.length === 0 : kept.some((p) => q.expect !== "abstain" && p.document === q.expect.document && p.line === q.expect.line);
        return `| ${q.id} | ${q.company} | ${exp} | ${passages.map((p) => `${p.document} ${p.line} (${p.similarity.toFixed(3)})`).join("; ")} | ${ok ? "ok" : "MISS"} |`;
      }),
      "",
      "## Threshold sweep",
      "",
      "| threshold | found in top 3 | abstained correctly | false abstentions |",
      "| --- | --- | --- | --- |",
      ...sweep.map((s) => `| ${s.threshold.toFixed(2)} | ${s.metrics.foundInTop3}/${s.metrics.answerable} | ${s.metrics.abstainedCorrectly}/${s.metrics.offTopic} | ${s.metrics.falseAbstentions} |`),
      "",
      "## Product codes: by meaning versus by words",
      "",
      "| company | query | expected | by meaning (top 1, similarity, passes threshold) | by words (exact code) |",
      "| --- | --- | --- | --- | --- |",
      ...codes.map((c) => `| ${c.company} | ${c.query} | ${c.expectSku} | ${c.byMeaning ?? "none"} (${c.byMeaningSimilarity?.toFixed(3) ?? "-"}, ${c.byMeaningPasses ? "yes" : "no"}) | ${c.byWords ?? "none"} |`),
      "",
    ].join("\n");

    console.log(report);

    if (REAL) {
      const dir = join(STEP_DIR, "evals", "results");
      await mkdir(dir, { recursive: true });
      await writeFile(join(dir, `${safeName(embedder.model)}.md`), report);
      await writeFile(join(dir, `${safeName(embedder.model)}.json`), JSON.stringify({ model: embedder.model, threshold, metrics, results, sweep, codes }, null, 2) + "\n");
    }

    // Never below the recorded baseline for this model.
    const baseline = JSON.parse(await readFile(join(STEP_DIR, "evals", "baseline.json"), "utf8")) as Record<string, { foundInTop3: number; abstainedCorrectly: number } | undefined>;
    const floor = baseline[embedder.model];
    if (floor) {
      expect(metrics.foundInTop3, `${fmt(metrics)}\n\n${report}`).toBeGreaterThanOrEqual(floor.foundInTop3);
      expect(metrics.abstainedCorrectly, `${fmt(metrics)}\n\n${report}`).toBeGreaterThanOrEqual(floor.abstainedCorrectly);
    } else {
      expect(REAL, `No baseline for ${embedder.model} in evals/baseline.json`).toBe(true);
    }
  }, REAL ? 180_000 : 60_000);
});
