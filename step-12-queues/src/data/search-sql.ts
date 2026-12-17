// The SQL of search by meaning, kept import-free so the Worker
// (src/data/policies.ts) and npm run explain:search run the same text.
//
// Shaped so a vector index can serve it: the inner query orders by distance
// alone with a LIMIT, which is the only shape an HNSW index answers. Any
// other sort key there (a tie-breaker, a joined column) makes the planner
// scan and sort instead. The join to the document and the tie-breakers come
// after, on the few rows that are left.
//
// Parameters: $1 company (org_id), $2 question vector, $3 embedding model,
// $4 how many rows.

/**
 * Run first in the search's transaction. When the planner uses the HNSW
 * index, row-level security and the WHERE clause filter what the index
 * returns; the iterative scan keeps reading until $4 rows pass (or the
 * index is exhausted) instead of stopping at the first ef_search candidates.
 * strict_order keeps results in exact distance order. SET LOCAL ends with
 * the transaction. Without an index, it changes nothing.
 */
export const ITERATIVE_SCAN_SQL = "SET LOCAL hnsw.iterative_scan = strict_order";

export const POLICY_SEARCH_SQL = `WITH nearest AS (
  SELECT p.document_id, p.line, p.content, p.embedding <=> $2::vector AS distance
    FROM sales.policy_passages p
   WHERE p.org_id = $1 AND p.embedding_model = $3
   ORDER BY p.embedding <=> $2::vector
   LIMIT $4
)
SELECT d.slug, d.title, n.line, n.content, 1 - n.distance AS similarity
  FROM nearest n
  JOIN sales.policy_documents d ON d.org_id = $1 AND d.id = n.document_id
 ORDER BY n.distance, d.slug, n.line`;

export const PRODUCT_SEARCH_SQL = `WITH nearest AS (
  SELECT sku, name, description, unit_price_cents, description_embedding <=> $2::vector AS distance
    FROM sales.products
   WHERE org_id = $1 AND description_model = $3
   ORDER BY description_embedding <=> $2::vector
   LIMIT $4
)
SELECT sku, name, description, unit_price_cents, 1 - distance AS similarity
  FROM nearest
 ORDER BY distance, sku`;
