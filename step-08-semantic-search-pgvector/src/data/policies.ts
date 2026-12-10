// Search by meaning for one company: its sales policy passages and its
// products (book lessons 19.13 to 19.15). Created per request from the
// verified tenant context (src/worker.ts), like the SalesReader, so the
// company is fixed before any tool runs and no method takes a company.
//
// How a search works:
// 1. Embed the question with the Worker's embedder, before any database
//    work, so no connection waits on the model.
// 2. In one read-only transaction with the company set (withTenant), find
//    the nearest passages by cosine distance (pgvector's <=>). Row-level
//    security limits the rows to the company; "org_id = $1" says it again.
//    Only vectors made by the same model are compared. The SQL is in
//    search-sql.ts, shaped so an HNSW index (migration 0011) can serve it.
// 3. Keep the passages whose similarity (1 - distance) reaches the
//    threshold. If none does, abstain: say the policies don't cover it,
//    rather than hand the model a loosely related rule to build an answer on.
import { type Embedder, TEST_EMBEDDING_MODEL, vectorLiteral } from "../ai/embedder";
import { ITERATIVE_SCAN_SQL, POLICY_SEARCH_SQL, PRODUCT_SEARCH_SQL } from "./search-sql";
import { type TransactionalDatabase, withTenant } from "./tenant-db";

/** How many passages a policy search returns at most. */
export const POLICY_TOP_K = 3;

/**
 * Lowest similarity that counts as an answer, per embedding model. Each model
 * spreads similarities differently, so each needs its own number, chosen by
 * measuring the retrieval question set (npm run eval:retrieval, NOTES.md).
 *
 * bge-m3, measured 2026-12-10 (evals/results/cf-baai-bge-m3.md): every
 * expected rule scored 0.651 or more, and the best match for an off-topic
 * question scored at most 0.510. Every threshold from 0.55 to 0.65 found
 * 10/10 and abstained on 2/2; 0.58 sits in the middle of that gap.
 */
export const POLICY_THRESHOLDS: Readonly<Record<string, number>> = Object.freeze({
  "@cf/baai/bge-m3": 0.58,
  [TEST_EMBEDDING_MODEL]: 0.2,
});
export const PRODUCT_THRESHOLDS: Readonly<Record<string, number>> = Object.freeze({
  "@cf/baai/bge-m3": 0.45,
  [TEST_EMBEDDING_MODEL]: 0.15,
});

export const QUESTION_MAX = 500;
export const PRODUCT_QUERY_MAX = 300;
export const PRODUCTS_MAX = 10;

export type PolicyCitation = { document: string; title: string; line: number; text: string; similarity: number };
export type PolicySearchResult = { abstained: boolean; passages: PolicyCitation[]; threshold: number; model: string };

export type ProductMatch = { sku: string; name: string; description: string; unitPriceCents: number; similarity: number };
export type ProductSearchResult = { abstained: boolean; products: ProductMatch[]; threshold: number; model: string };

export interface PolicySearch {
  searchPolicies(question: string): Promise<PolicySearchResult>;
  findProducts(description: string, limit: number): Promise<ProductSearchResult>;
}

/** The threshold for a model; a model without one can't be searched safely. */
export function thresholdFor(table: Readonly<Record<string, number>>, model: string): number {
  const t = Object.hasOwn(table, model) ? table[model] : undefined;
  if (t === undefined) throw new Error(`No similarity threshold is set for the embedding model ${model}.`);
  return t;
}

/** Similarity rounded for display and comparison in tests. */
const round = (x: unknown) => Math.round(Number(x) * 1000) / 1000;

/**
 * options: thresholds that replace the per-model ones. Only the retrieval
 * eval uses them (a threshold below -1 keeps every result, so it can measure
 * the raw similarities and try thresholds); the Worker never passes any.
 */
export function createPolicySearch(
  db: TransactionalDatabase,
  orgId: string,
  embedder: Embedder,
  options: { policyThreshold?: number; productThreshold?: number } = {},
): PolicySearch {
  const read = <T>(fn: Parameters<typeof withTenant<T>>[2]) =>
    withTenant(
      db,
      orgId,
      async (q) => {
        await q(ITERATIVE_SCAN_SQL);
        return fn(q);
      },
      { readOnly: true },
    );

  return {
    async searchPolicies(question) {
      const threshold = options.policyThreshold ?? thresholdFor(POLICY_THRESHOLDS, embedder.model);
      const [vector] = await embedder.embed([question]);
      const rows = await read(async (q) =>
        (
          await q<{ slug: string; title: string; line: number; content: string; similarity: number }>(
            POLICY_SEARCH_SQL,
            [orgId, vectorLiteral(vector!), embedder.model, POLICY_TOP_K],
          )
        ).rows,
      );
      const passages = rows
        .map((r) => ({ document: String(r.slug), title: String(r.title), line: Number(r.line), text: String(r.content), similarity: round(r.similarity) }))
        .filter((p) => p.similarity >= threshold);
      return { abstained: passages.length === 0, passages, threshold, model: embedder.model };
    },

    async findProducts(description, limit) {
      const threshold = options.productThreshold ?? thresholdFor(PRODUCT_THRESHOLDS, embedder.model);
      const [vector] = await embedder.embed([description]);
      const rows = await read(async (q) =>
        (
          await q<{ sku: string; name: string; description: string; unit_price_cents: number; similarity: number }>(
            PRODUCT_SEARCH_SQL,
            [orgId, vectorLiteral(vector!), embedder.model, Math.min(Math.max(limit, 1), PRODUCTS_MAX)],
          )
        ).rows,
      );
      const products = rows
        .map((r) => ({ sku: String(r.sku), name: String(r.name), description: String(r.description), unitPriceCents: Number(r.unit_price_cents), similarity: round(r.similarity) }))
        .filter((p) => p.similarity >= threshold);
      return { abstained: products.length === 0, products, threshold, model: embedder.model };
    },
  };
}
