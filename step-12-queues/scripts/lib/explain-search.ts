// npm run explain:search: what the planner does with the Worker's policy
// search on a real database (book lesson 19.14, Step 08 phase 8).
//
// Read-only and rolled back. Runs the search as the Worker does: the company
// set for the transaction, the iterative scan on, and the exact SQL from
// src/data/search-sql.ts. The role is stockroom_owner, because the owner
// connection (neondb_owner) is a member of stockroom_owner only, not of the
// Worker's stockroom_app. Row-level security is FORCEd on these tables, so
// stockroom_owner sees exactly the rows stockroom_app would, through the same
// policy, and the plan is the same. The question vector is one
// of the company's own passage embeddings, so no model call is needed.
// Shows two plans: the planner's own choice, and the plan with every other
// path ruled out, which is what the HNSW index would do on a large table.
import { ITERATIVE_SCAN_SQL, POLICY_SEARCH_SQL } from "../../src/data/search-sql.ts";

export type ExplainSession = { query(text: string, params?: unknown[]): Promise<{ rows: Record<string, unknown>[] }> };

/** The settings that rule out a scan and the primary key, leaving the HNSW index. */
export const FORCE_HNSW_SQL = ["SET LOCAL enable_seqscan = off", "SET LOCAL enable_bitmapscan = off", "SET LOCAL enable_sort = off"] as const;

export const INDEX_NAME = "policy_passages_embedding_hnsw";

export type ExplainResult = {
  passages: number;
  model: string;
  plannerPlan: string;
  forcedPlan: string;
  plannerUsesIndex: boolean;
  sizes: { tableBytes: number; indexBytes: number };
};

/** A 1,024-number vector literal in a plan, shortened so the plan stays readable. */
export function shortenVectors(plan: string): string {
  return plan.replace(/'\[[^\]]{60,}\]'::vector/g, "'[1,024 numbers]'::vector");
}

async function planText(db: ExplainSession, params: unknown[]): Promise<string> {
  const { rows } = await db.query(`EXPLAIN (ANALYZE, BUFFERS) ${POLICY_SEARCH_SQL}`, params);
  return shortenVectors(rows.map((r) => String(r["QUERY PLAN"])).join("\n"));
}

export async function explainSearch(db: ExplainSession, orgId: string): Promise<ExplainResult> {
  // Sizes need no company: they come from the catalog, read as the owner.
  const size = await db.query(
    "SELECT pg_total_relation_size('sales.policy_passages')::bigint - pg_indexes_size('sales.policy_passages')::bigint AS table_bytes, pg_relation_size(to_regclass($1))::bigint AS index_bytes",
    [`sales.${INDEX_NAME}`],
  );
  await db.query("BEGIN READ ONLY");
  try {
    await db.query("SET LOCAL ROLE stockroom_owner");
    await db.query("SELECT set_config('app.tenant_id', $1, true)", [orgId]);
    const sample = await db.query(
      "SELECT embedding::text AS v, embedding_model AS m, count(*) OVER () AS n FROM sales.policy_passages WHERE org_id = $1 ORDER BY document_id, line LIMIT 1",
      [orgId],
    );
    const row = sample.rows[0];
    if (!row) throw new Error("This company has no policy passages yet. Run npm run embed for it first.");
    const params = [orgId, String(row.v), String(row.m), 3];
    await db.query(ITERATIVE_SCAN_SQL);
    const plannerPlan = await planText(db, params);
    for (const sql of FORCE_HNSW_SQL) await db.query(sql);
    const forcedPlan = await planText(db, params);
    return {
      passages: Number(row.n),
      model: String(row.m),
      plannerPlan,
      forcedPlan,
      plannerUsesIndex: plannerPlan.includes(INDEX_NAME),
      sizes: { tableBytes: Number(size.rows[0]?.table_bytes ?? 0), indexBytes: Number(size.rows[0]?.index_bytes ?? 0) },
    };
  } finally {
    await db.query("ROLLBACK");
  }
}
