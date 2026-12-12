-- 0008: lets the Worker create customers, products and orders (TENANCY.md
-- section 8).
--
-- Until now the Worker's role (stockroom_app) could only read the sales
-- tables (0003: "Writes get their own grants when a write tool needs them").
-- The create_customer, create_product and create_order tools need to add
-- rows, so the role gets INSERT and nothing more:
--
-- - Column by column, only the columns the tools write. The keys (id) and
--   timestamps (created_at) keep their defaults: a caller can never choose a
--   row's ID. orders.ordered_at has no default, so the Worker sets it (to
--   now(), never from input).
-- - No UPDATE, no DELETE, no TRUNCATE, on any table: an order, once created,
--   is not changed or removed by the Worker.
-- - Nothing outside the four sales tables. The tenants catalog and the
--   migration ledger stay read-only to the Worker.
--
-- Row-level security is unchanged and still forced (0003): the policy's
-- WITH CHECK half refuses any row whose org_id is not the company set for
-- the transaction by withTenant(). The composite foreign keys (0002) still
-- refuse an order that points at another company's customer, or a line that
-- points at another company's order or product.
SET ROLE stockroom_owner;

GRANT INSERT (org_id, name, city) ON sales.customers TO stockroom_app;
GRANT INSERT (org_id, sku, name, unit_price_cents) ON sales.products TO stockroom_app;
GRANT INSERT (org_id, order_number, customer_id, status, ordered_at) ON sales.orders TO stockroom_app;
GRANT INSERT (org_id, order_id, line_no, product_id, quantity, unit_price_cents) ON sales.order_items TO stockroom_app;

RESET ROLE;
