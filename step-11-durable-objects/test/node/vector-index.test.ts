// Migration 0011 (HNSW vector indexes) and the shape of the search SQL
// (src/data/search-sql.ts), on an offline Postgres with pgvector 0.8.
//
// What must hold:
// - Both indexes exist, with the cosine operator class the search uses.
// - At Step 08's size the planner scans (exact, fast), and the query is
//   still shaped so that the index can serve it once the table grows.
// - When the index is used, a company with few passages beside a company
//   with many still gets its full top results, and only its own rows
//   (row-level security plus the iterative scan).
import { beforeAll, describe, expect, it } from "vitest";
import type { Embedder } from "../../src/ai/embedder";
import { createPolicySearch } from "../../src/data/policies";
import { ITERATIVE_SCAN_SQL, POLICY_SEARCH_SQL, PRODUCT_SEARCH_SQL } from "../../src/data/search-sql";
import { withTenant } from "../../src/data/tenant-db";
import { asRole, freshPool, ORG_A, ORG_B, PGLITE_SETUP_TIMEOUT_MS, type TestDb } from "./helpers/pglite-db";

const MODEL = "test-model";

/** A 1,024-number vector near one axis, slightly tilted, so every row has a distinct distance. */
function vec(axis: number, tilt = 0): number[] {
  const v = new Array<number>(1024).fill(0.001);
  v[axis % 1024] = 1;
  v[(axis + 1) % 1024] = tilt;
  return v;
}
const literal = (v: number[]) => `[${v.join(",")}]`;
const fixed = (v: number[]): Embedder => ({ model: MODEL, embed: async (texts) => texts.map(() => v) });

function loadDocument(db: TestDb, orgId: string, slug: string, axes: number[]) {
  const passages = axes.map((axis, i) => ({ line: i + 1, content: `${slug} rule ${i + 1}`, embedding: vec(axis, (i % 7) / 10) }));
  return withTenant(asRole(db, "stockroom_app"), orgId, (q) => q("SELECT sales.replace_policy_document($1, $2, $3, $4::jsonb)", [slug, slug, MODEL, JSON.stringify(passages)]));
}

/** The plan for one search as the Worker runs it: stockroom_app, company set, iterative scan on. */
function plan(db: TestDb, orgId: string, sql: string, query: number[], noSeqScan: boolean) {
  return withTenant(
    asRole(db, "stockroom_app"),
    orgId,
    async (q) => {
      await q(ITERATIVE_SCAN_SQL);
      if (noSeqScan) for (const off of FORCE_HNSW) await q(off);
      const { rows } = await q<{ "QUERY PLAN": string }>(`EXPLAIN (COSTS OFF) ${sql}`, [orgId, literal(query), MODEL, 3]);
      return rows.map((r) => r["QUERY PLAN"]).join("\n");
    },
    { readOnly: true },
  );
}

/**
 * Rules out every other plan, as a test-only stand-in for a big table: a
 * sequential scan, and the primary key (org_id first), which the planner
 * otherwise prefers so it can sort one company's rows exactly.
 */
const FORCE_HNSW = ["SET LOCAL enable_seqscan = off", "SET LOCAL enable_bitmapscan = off", "SET LOCAL enable_sort = off"];

let pool: { take(): TestDb };
beforeAll(async () => {
  pool = await freshPool(4);
}, PGLITE_SETUP_TIMEOUT_MS);

describe("migration 0011: vector indexes", () => {
  it("creates HNSW indexes with cosine distance on passages and product descriptions", async () => {
    const db = pool.take();
    const { rows } = await db.query<{ indexname: string; indexdef: string }>(
      "SELECT indexname, indexdef FROM pg_indexes WHERE schemaname = 'sales' AND indexdef LIKE '%USING hnsw%' ORDER BY indexname",
    );
    expect(rows.map((r) => r.indexname)).toEqual(["policy_passages_embedding_hnsw", "products_description_embedding_hnsw"]);
    for (const r of rows) expect(r.indexdef).toContain("vector_cosine_ops");
  });
});

describe("the search SQL and the index", () => {
  it("scans a small table, and can use the index when a scan is ruled out", async () => {
    const db = pool.take();
    await loadDocument(db, ORG_A, "discounts", [10, 20, 30, 40, 50]);
    const query = vec(20);

    // At this size a sequential scan is cheaper, exact, and what the planner picks.
    expect(await plan(db, ORG_A, POLICY_SEARCH_SQL, query, false)).not.toContain("policy_passages_embedding_hnsw");
    // The query shape lets the index serve it (an extra sort key would not).
    expect(await plan(db, ORG_A, POLICY_SEARCH_SQL, query, true)).toContain("Index Scan using policy_passages_embedding_hnsw");
    expect(await plan(db, ORG_A, PRODUCT_SEARCH_SQL, query, true)).toContain("Index Scan using products_description_embedding_hnsw");
  });

  it("through the index, a small company beside a large one still gets its own full top three", async () => {
    const db = pool.take();
    // Company B: 200 passages near the same axes as company A's few.
    for (let d = 0; d < 4; d++) await loadDocument(db, ORG_B, `doc-${d}`, Array.from({ length: 50 }, (_, i) => 100 + ((d * 50 + i) % 40)));
    await loadDocument(db, ORG_A, "discounts", [100, 101, 102, 300, 400]);
    const query = vec(101);

    const exact = await createPolicySearch(asRole(db, "stockroom_app"), ORG_A, fixed(query), { policyThreshold: -2 }).searchPolicies("q");

    // Same search with the planner pushed onto the index, as on a large table.
    const viaIndex = await withTenant(
      asRole(db, "stockroom_app"),
      ORG_A,
      async (q) => {
        await q(ITERATIVE_SCAN_SQL);
        for (const off of FORCE_HNSW) await q(off);
        return (await q<{ slug: string; line: number }>(POLICY_SEARCH_SQL, [ORG_A, literal(query), MODEL, 3])).rows;
      },
      { readOnly: true },
    );

    expect(exact.passages).toHaveLength(3);
    expect([exact.passages[0]!.document, exact.passages[0]!.line]).toEqual(["discounts", 2]);
    expect(await plan(db, ORG_A, POLICY_SEARCH_SQL, query, true)).toContain("Index Scan using policy_passages_embedding_hnsw");
    expect(viaIndex.map((r) => [r.slug, r.line])).toEqual(exact.passages.map((p) => [p.document, p.line]));
  });

  it("shows why the iterative scan is on: without it, the index stops early and the small company gets fewer rows", async () => {
    const db = pool.take();
    for (let d = 0; d < 4; d++) await loadDocument(db, ORG_B, `doc-${d}`, Array.from({ length: 50 }, (_, i) => 100 + ((d * 50 + i) % 40)));
    await loadDocument(db, ORG_A, "discounts", [100, 101, 102, 300, 400]);
    const rows = await withTenant(
      asRole(db, "stockroom_app"),
      ORG_A,
      async (q) => {
        // pgvector's default before 0.8: read ef_search candidates, then filter.
        await q("SET LOCAL hnsw.iterative_scan = off");
        await q("SET LOCAL hnsw.ef_search = 10");
        for (const off of FORCE_HNSW) await q(off);
        return (await q(POLICY_SEARCH_SQL, [ORG_A, literal(vec(101)), MODEL, 3])).rows;
      },
      { readOnly: true },
    );
    // Most of the nearest candidates belong to company B, which row-level
    // security removes after the index has stopped reading.
    expect(rows.length).toBeLessThan(3);
  });
});
