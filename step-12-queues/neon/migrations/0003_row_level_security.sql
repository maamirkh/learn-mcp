-- 0003: row-level security on every tenant-owned table, and the Worker's grants.
--
-- The company for a transaction is set by withTenant() (src/data/tenant-db.ts)
-- with set_config('app.tenant_id', <orgId>, true): transaction-local, so it
-- is gone at COMMIT or ROLLBACK and never carries over on a pooled connection.
--
-- Each policy compares org_id with that setting in USING (which rows can be
-- seen, updated or deleted) and WITH CHECK (which rows can be written).
-- Fails closed: with no company set, current_setting(..., true) is NULL (or
-- '' after an earlier transaction set it), NULLIF turns '' into NULL, and
-- org_id = NULL is never true, so no row is visible or writable.
--
-- FORCE makes the policies apply to the table owner too, so even
-- stockroom_owner (seeds, later admin scripts) works one company at a time.
SET ROLE stockroom_owner;

ALTER TABLE sales.customers   ENABLE ROW LEVEL SECURITY;
ALTER TABLE sales.customers   FORCE ROW LEVEL SECURITY;
ALTER TABLE sales.products    ENABLE ROW LEVEL SECURITY;
ALTER TABLE sales.products    FORCE ROW LEVEL SECURITY;
ALTER TABLE sales.orders      ENABLE ROW LEVEL SECURITY;
ALTER TABLE sales.orders      FORCE ROW LEVEL SECURITY;
ALTER TABLE sales.order_items ENABLE ROW LEVEL SECURITY;
ALTER TABLE sales.order_items FORCE ROW LEVEL SECURITY;

CREATE POLICY tenant_isolation ON sales.customers FOR ALL TO PUBLIC
  USING      (org_id = NULLIF(current_setting('app.tenant_id', true), ''))
  WITH CHECK (org_id = NULLIF(current_setting('app.tenant_id', true), ''));
CREATE POLICY tenant_isolation ON sales.products FOR ALL TO PUBLIC
  USING      (org_id = NULLIF(current_setting('app.tenant_id', true), ''))
  WITH CHECK (org_id = NULLIF(current_setting('app.tenant_id', true), ''));
CREATE POLICY tenant_isolation ON sales.orders FOR ALL TO PUBLIC
  USING      (org_id = NULLIF(current_setting('app.tenant_id', true), ''))
  WITH CHECK (org_id = NULLIF(current_setting('app.tenant_id', true), ''));
CREATE POLICY tenant_isolation ON sales.order_items FOR ALL TO PUBLIC
  USING      (org_id = NULLIF(current_setting('app.tenant_id', true), ''))
  WITH CHECK (org_id = NULLIF(current_setting('app.tenant_id', true), ''));

-- Least privilege: the three tools only read, so the Worker may only read.
-- Writes get their own grants when a write tool needs them.
REVOKE ALL ON ALL TABLES IN SCHEMA sales FROM PUBLIC;
GRANT SELECT ON sales.customers, sales.products, sales.orders, sales.order_items TO stockroom_app;

RESET ROLE;
