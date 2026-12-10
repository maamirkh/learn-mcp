-- 0011: HNSW vector indexes for search by meaning (Step 08).
--
-- At Step 08's size (a few dozen passages and products per company) the
-- planner scans the table, and that is the right choice: a scan is exact
-- and takes well under a millisecond. These indexes are for when the tables
-- grow to many thousands of rows; until then EXPLAIN keeps showing a
-- sequential scan (npm run explain:search shows both plans).
--
-- HNSW is approximate: it can miss a near neighbour that an exact scan would
-- find. It never crosses companies: row-level security and "org_id = $1"
-- still filter every row it returns. Because those filters are applied to
-- the rows the index hands back, the search turns on pgvector's iterative
-- scan (hnsw.iterative_scan, pgvector 0.8+) for its transaction, so a
-- filtered search keeps reading the index until it has enough rows from
-- the signed-in company. See src/data/search-sql.ts.
--
-- vector_cosine_ops matches the search's operator, cosine distance (<=>).
-- An index with another operator class would never be used by it.
-- Plain CREATE INDEX (not CONCURRENTLY) because each migration runs in a
-- transaction, and these tables are small; it locks writes for milliseconds.

SET ROLE stockroom_owner;

CREATE INDEX policy_passages_embedding_hnsw
  ON sales.policy_passages USING hnsw (embedding public.vector_cosine_ops);

-- Rows with no description embedding (NULL) are simply not in the index.
CREATE INDEX products_description_embedding_hnsw
  ON sales.products USING hnsw (description_embedding public.vector_cosine_ops);

RESET ROLE;
