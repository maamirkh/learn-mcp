-- 0013: background order imports (Step 12).
--
-- bulk_import_orders records an import here, then puts its rows on a queue
-- in batches of 50. The Worker's queue consumer writes each row's order and,
-- in the same transaction, one row in sales.import_rows. get_import_status
-- reads both tables back.
--
-- - sales.imports: one row per import. status is 'queued' until something
--   stops it: 'refused' (the person who started it is no longer allowed to
--   import orders, checked again by the consumer before every batch) or
--   'not_queued' (the queue could not take every batch). An import is
--   finished when every row has an outcome, or when it was stopped.
-- - sales.import_rows: one row per CSV row that has been handled, keyed by
--   (org_id, import_id, row_number). This key is what makes the consumer
--   idempotent: a message delivered twice finds its rows already there and
--   writes nothing again. The order and its import row are written in one
--   transaction, so there is never an order without its import row.
--
-- Both tables carry org_id, lead their keys with it, use composite foreign
-- keys (an import row can only point at its own company's import and order)
-- and have forced row-level security, like every other tenant table (0003).
-- The Worker's role may read both, insert the columns it writes, and update
-- only an import's status and stop_reason. No DELETE anywhere.
SET ROLE stockroom_owner;

CREATE TABLE sales.imports (
  org_id       text NOT NULL CHECK (org_id ~ '^[A-Za-z0-9_-]{1,128}$'),
  id           uuid NOT NULL DEFAULT gen_random_uuid(),
  started_by   text NOT NULL CHECK (started_by ~ '^[A-Za-z0-9_-]{1,128}$'),
  request_id   uuid NOT NULL,
  total_rows   integer NOT NULL CHECK (total_rows BETWEEN 1 AND 1000),
  status       text NOT NULL DEFAULT 'queued' CHECK (status IN ('queued', 'refused', 'not_queued')),
  stop_reason  text CHECK (stop_reason IS NULL OR char_length(stop_reason) BETWEEN 1 AND 300),
  created_at   timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, id),
  CHECK ((status = 'queued') = (stop_reason IS NULL))
);

CREATE INDEX imports_org_started_by ON sales.imports (org_id, started_by, created_at DESC);

CREATE TABLE sales.import_rows (
  org_id        text NOT NULL,
  import_id     uuid NOT NULL,
  row_number    integer NOT NULL CHECK (row_number BETWEEN 1 AND 1000),
  outcome       text NOT NULL CHECK (outcome IN ('imported', 'failed')),
  order_id      uuid,
  reason        text CHECK (reason IS NULL OR char_length(reason) BETWEEN 1 AND 300),
  processed_at  timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, import_id, row_number),
  FOREIGN KEY (org_id, import_id) REFERENCES sales.imports (org_id, id),
  FOREIGN KEY (org_id, order_id) REFERENCES sales.orders (org_id, id),
  CHECK ((outcome = 'imported') = (order_id IS NOT NULL)),
  CHECK ((outcome = 'failed') = (reason IS NOT NULL))
);

ALTER TABLE sales.imports     ENABLE ROW LEVEL SECURITY;
ALTER TABLE sales.imports     FORCE ROW LEVEL SECURITY;
ALTER TABLE sales.import_rows ENABLE ROW LEVEL SECURITY;
ALTER TABLE sales.import_rows FORCE ROW LEVEL SECURITY;

CREATE POLICY tenant_isolation ON sales.imports FOR ALL TO PUBLIC
  USING      (org_id = NULLIF(current_setting('app.tenant_id', true), ''))
  WITH CHECK (org_id = NULLIF(current_setting('app.tenant_id', true), ''));
CREATE POLICY tenant_isolation ON sales.import_rows FOR ALL TO PUBLIC
  USING      (org_id = NULLIF(current_setting('app.tenant_id', true), ''))
  WITH CHECK (org_id = NULLIF(current_setting('app.tenant_id', true), ''));

REVOKE ALL ON sales.imports, sales.import_rows FROM PUBLIC;
GRANT SELECT ON sales.imports, sales.import_rows TO stockroom_app;
GRANT INSERT (org_id, started_by, request_id, total_rows) ON sales.imports TO stockroom_app;
-- Lets the consumer stop an import, and lock its row (SELECT ... FOR UPDATE)
-- so two deliveries of one import's messages never write at the same time.
GRANT UPDATE (status, stop_reason) ON sales.imports TO stockroom_app;
GRANT INSERT (org_id, import_id, row_number, outcome, order_id, reason) ON sales.import_rows TO stockroom_app;

RESET ROLE;
