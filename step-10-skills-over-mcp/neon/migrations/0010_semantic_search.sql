-- 0010: search by meaning (Step 08). Sales policies split into passages, one
-- per numbered rule, each with a bge-m3 embedding (1,024 numbers), plus a
-- plain-sentence description and its embedding on every product.
--
-- Same rules as every business table (0002, 0003):
-- - org_id in every row and every key, so no key can point across companies.
-- - Row-level security ENABLEd and FORCEd, with USING and WITH CHECK on the
--   company withTenant() sets for the transaction (app.tenant_id). FORCE
--   means even stockroom_owner (the embed script, the function below) works
--   one company at a time.
-- - The Worker's role, stockroom_app, gets SELECT only. It never gets
--   INSERT, UPDATE or DELETE on these tables: admins replace a document only
--   through sales.replace_policy_document() below (the pattern of 0009), so
--   the Worker still cannot delete a row directly.
--
-- embedding_model records which model made each vector. A question must be
-- embedded by the same model as the passages it is compared with, so search
-- only compares vectors whose model matches the one the Worker uses.
--
-- The vector index (HNSW) is not created here: Step 08 measures first with
-- EXPLAIN and adds it in its own migration.

-- pgvector. Created by the migration runner's role (neondb_owner on Neon, the
-- superuser in tests), which Neon allows to create this extension. It goes
-- into the public schema; stockroom_app can already use public's types and
-- operators. Code in a function with a fixed search_path names them in full
-- (public.vector, OPERATOR(public.<=>)).
CREATE EXTENSION IF NOT EXISTS vector WITH SCHEMA public;

SET ROLE stockroom_owner;

CREATE TABLE sales.policy_documents (
  org_id      text NOT NULL CHECK (length(org_id) BETWEEN 1 AND 128),
  id          uuid NOT NULL DEFAULT gen_random_uuid(),
  -- A short, stable name such as "discounts"; the document a citation names.
  slug        text NOT NULL CHECK (slug ~ '^[a-z0-9][a-z0-9-]{0,63}$'),
  title       text NOT NULL CHECK (length(title) BETWEEN 1 AND 200),
  -- Goes up by one each time an admin replaces the document.
  version     integer NOT NULL DEFAULT 1 CHECK (version >= 1),
  updated_at  timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, id),
  UNIQUE (org_id, slug)
);

CREATE TABLE sales.policy_passages (
  org_id           text NOT NULL CHECK (length(org_id) BETWEEN 1 AND 128),
  document_id      uuid NOT NULL,
  -- The rule's number in its document: what a citation's "line" points to.
  line             integer NOT NULL CHECK (line BETWEEN 1 AND 1000),
  content          text NOT NULL CHECK (length(content) BETWEEN 1 AND 2000),
  embedding        public.vector(1024) NOT NULL,
  embedding_model  text NOT NULL CHECK (length(embedding_model) BETWEEN 1 AND 100),
  PRIMARY KEY (org_id, document_id, line),
  -- The company is part of the reference, so a passage can only belong to a
  -- document of its own company.
  FOREIGN KEY (org_id, document_id) REFERENCES sales.policy_documents (org_id, id) ON DELETE CASCADE
);

ALTER TABLE sales.products
  ADD COLUMN description            text CHECK (length(description) BETWEEN 1 AND 500),
  ADD COLUMN description_embedding  public.vector(1024),
  ADD COLUMN description_model      text CHECK (length(description_model) BETWEEN 1 AND 100),
  -- An embedding always says which model made it.
  ADD CONSTRAINT products_embedding_has_model
    CHECK ((description_embedding IS NULL) = (description_model IS NULL));

ALTER TABLE sales.policy_documents ENABLE ROW LEVEL SECURITY;
ALTER TABLE sales.policy_documents FORCE ROW LEVEL SECURITY;
ALTER TABLE sales.policy_passages  ENABLE ROW LEVEL SECURITY;
ALTER TABLE sales.policy_passages  FORCE ROW LEVEL SECURITY;

CREATE POLICY tenant_isolation ON sales.policy_documents FOR ALL TO PUBLIC
  USING      (org_id = NULLIF(current_setting('app.tenant_id', true), ''))
  WITH CHECK (org_id = NULLIF(current_setting('app.tenant_id', true), ''));
CREATE POLICY tenant_isolation ON sales.policy_passages FOR ALL TO PUBLIC
  USING      (org_id = NULLIF(current_setting('app.tenant_id', true), ''))
  WITH CHECK (org_id = NULLIF(current_setting('app.tenant_id', true), ''));

REVOKE ALL ON sales.policy_documents, sales.policy_passages FROM PUBLIC;
GRANT SELECT ON sales.policy_documents, sales.policy_passages TO stockroom_app;

-- Replaces one policy document of the company set for the transaction, in
-- one step: the old passages go, the new ones arrive, the version goes up.
--
-- - The company comes only from app.tenant_id (set by withTenant() from the
--   verified token), never from an argument.
-- - SECURITY DEFINER runs it as stockroom_owner with a fixed search_path.
--   Row-level security is FORCED, so it applies here too: the DELETE only
--   sees this company's rows and every INSERT must carry this company.
-- - Who may call it (owner or admin of the company) is checked by the Worker
--   against the auth database right before the call; this function can't
--   see roles, which live in D1.
-- - passages: a JSON array of {line, content, embedding}, 1 to 50 of them,
--   each embedding exactly 1,024 numbers (the cast to vector(1024) refuses
--   any other length).
-- Returns the new version number.
CREATE FUNCTION sales.replace_policy_document(doc_slug text, doc_title text, model text, passages jsonb)
  RETURNS integer
  LANGUAGE plpgsql
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  org text := NULLIF(current_setting('app.tenant_id', true), '');
  previous integer;
  doc_id uuid;
  n integer;
BEGIN
  IF org IS NULL OR org !~ '^[A-Za-z0-9_-]{1,128}$' THEN
    RAISE EXCEPTION 'No company is set for this transaction.' USING ERRCODE = '42501';
  END IF;
  IF jsonb_typeof(passages) IS DISTINCT FROM 'array' THEN
    RAISE EXCEPTION 'passages must be a JSON array.' USING ERRCODE = '22023';
  END IF;
  n := jsonb_array_length(passages);
  IF n < 1 OR n > 50 THEN
    RAISE EXCEPTION 'A policy document needs 1 to 50 passages, not %.', n USING ERRCODE = '22023';
  END IF;

  SELECT d.version INTO previous FROM sales.policy_documents d WHERE d.org_id = org AND d.slug = doc_slug;
  DELETE FROM sales.policy_documents d WHERE d.org_id = org AND d.slug = doc_slug;

  INSERT INTO sales.policy_documents (org_id, slug, title, version)
    VALUES (org, doc_slug, doc_title, coalesce(previous, 0) + 1)
    RETURNING id INTO doc_id;

  INSERT INTO sales.policy_passages (org_id, document_id, line, content, embedding, embedding_model)
    SELECT org, doc_id, (p->>'line')::integer, p->>'content', (p->'embedding')::text::public.vector(1024), model
      FROM jsonb_array_elements(passages) AS p;

  RETURN coalesce(previous, 0) + 1;
END
$$;

REVOKE ALL ON FUNCTION sales.replace_policy_document(text, text, text, jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION sales.replace_policy_document(text, text, text, jsonb) TO stockroom_app;

RESET ROLE;

-- Descriptions for the demo products (the harbor and ridgeline datasets in
-- scripts/lib/demo-seed.ts and neon/seed/demo.sql), one plain sentence each,
-- matched by SKU in every company that has them.
--
-- A reviewed exception: this UPDATE runs as the migration runner's role, not
-- stockroom_owner. Row-level security is forced on sales.products, so
-- stockroom_owner with no company set would see no rows at all; the runner's
-- role (neondb_owner, which has BYPASSRLS on Neon) can fill in a column for
-- every company in one statement. It only sets description, only on rows
-- whose description is still empty, and only for these SKUs. The embeddings
-- of these sentences are added later by `npm run embed`, one company at a
-- time with the company set.
UPDATE sales.products AS p
   SET description = d.description
  FROM (VALUES
    ('HS-ROPE-10', 'Ten metres of braided marine rope for mooring boats and tying down heavy loads, resistant to salt water.'),
    ('HS-CLEAT-S', 'A small stainless steel cleat that bolts to a dock or deck so a rope can be tied off quickly.'),
    ('HS-TARP-L',  'A large waterproof canvas tarpaulin for covering cargo, boats or equipment outdoors in rain and sun.'),
    ('RR-LAMP-01', 'An adjustable desk lamp with a warm LED light for reading and working at a desk.'),
    ('RR-RUG-02',  'A soft wool rug, two by three metres, that warms and quiets a living room floor.')
  ) AS d(sku, description)
 WHERE p.sku = d.sku
   AND p.description IS NULL;
