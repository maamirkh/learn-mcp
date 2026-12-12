-- Demo data for two made-up companies. Deterministic (fixed IDs and dates)
-- and fictional: no real people, companies, addresses or contact details.
--
--   demo-org-a  "Harbor Supply (demo)"    shared tier
--   demo-org-b  "Ridgeline Retail (demo)" enterprise tier, database key enterprise_1.
--               Its sales rows are seeded here too, for the single-database
--               tests; the router never reads them (tests use them as a decoy).
--
-- Both companies use order number SO-1001 on purpose, so tests can show that
-- the same order number resolves to each company's own order.
--
-- Runs as stockroom_owner. Row-level security is forced on the owner too, so
-- each company's rows are written with that company set for the transaction.
-- For local and test databases only; never seed a production branch.
BEGIN;
SET LOCAL ROLE stockroom_owner;

-- Company A
SELECT set_config('app.tenant_id', 'demo-org-a', true);

INSERT INTO stockroom.tenants (org_id, tier) VALUES ('demo-org-a', 'shared');

INSERT INTO sales.customers (org_id, id, name, city) VALUES
  ('demo-org-a', 'a1000000-0000-4000-8000-000000000001', 'Bayside Hardware (demo)', 'Port Example'),
  ('demo-org-a', 'a1000000-0000-4000-8000-000000000002', 'Cedar Lane Builders (demo)', 'Sample City'),
  ('demo-org-a', 'a1000000-0000-4000-8000-000000000003', 'Dockside Paints (demo)', 'Port Example');

INSERT INTO sales.products (org_id, id, sku, name, unit_price_cents, description) VALUES
  ('demo-org-a', 'a2000000-0000-4000-8000-000000000001', 'HS-ROPE-10', 'Marine rope, 10 m', 2499, 'Ten metres of braided marine rope for mooring boats and tying down heavy loads, resistant to salt water.'),
  ('demo-org-a', 'a2000000-0000-4000-8000-000000000002', 'HS-CLEAT-S', 'Steel cleat, small', 899, 'A small stainless steel cleat that bolts to a dock or deck so a rope can be tied off quickly.'),
  ('demo-org-a', 'a2000000-0000-4000-8000-000000000003', 'HS-TARP-L', 'Canvas tarp, large', 5450, 'A large waterproof canvas tarpaulin for covering cargo, boats or equipment outdoors in rain and sun.');

INSERT INTO sales.orders (org_id, id, order_number, customer_id, status, ordered_at) VALUES
  ('demo-org-a', 'a3000000-0000-4000-8000-000000000001', 'SO-1001', 'a1000000-0000-4000-8000-000000000001', 'shipped',   '2026-11-02T09:15:00Z'),
  ('demo-org-a', 'a3000000-0000-4000-8000-000000000002', 'SO-1002', 'a1000000-0000-4000-8000-000000000002', 'paid',      '2026-11-10T14:30:00Z'),
  ('demo-org-a', 'a3000000-0000-4000-8000-000000000003', 'SO-1003', 'a1000000-0000-4000-8000-000000000003', 'cancelled', '2026-11-18T11:00:00Z'),
  ('demo-org-a', 'a3000000-0000-4000-8000-000000000004', 'SO-1004', 'a1000000-0000-4000-8000-000000000001', 'pending',   '2026-12-01T08:45:00Z');

INSERT INTO sales.order_items (org_id, order_id, line_no, product_id, quantity, unit_price_cents) VALUES
  ('demo-org-a', 'a3000000-0000-4000-8000-000000000001', 1, 'a2000000-0000-4000-8000-000000000001', 4, 2499),
  ('demo-org-a', 'a3000000-0000-4000-8000-000000000001', 2, 'a2000000-0000-4000-8000-000000000002', 10, 899),
  ('demo-org-a', 'a3000000-0000-4000-8000-000000000002', 1, 'a2000000-0000-4000-8000-000000000003', 2, 5450),
  ('demo-org-a', 'a3000000-0000-4000-8000-000000000003', 1, 'a2000000-0000-4000-8000-000000000001', 1, 2499),
  ('demo-org-a', 'a3000000-0000-4000-8000-000000000004', 1, 'a2000000-0000-4000-8000-000000000002', 6, 899),
  ('demo-org-a', 'a3000000-0000-4000-8000-000000000004', 2, 'a2000000-0000-4000-8000-000000000003', 1, 5450);

-- Company B
SELECT set_config('app.tenant_id', 'demo-org-b', true);

INSERT INTO stockroom.tenants (org_id, tier, database_key) VALUES ('demo-org-b', 'enterprise', 'enterprise_1');

INSERT INTO sales.customers (org_id, id, name, city) VALUES
  ('demo-org-b', 'b1000000-0000-4000-8000-000000000001', 'Summit Outfitters (demo)', 'Highland Example'),
  ('demo-org-b', 'b1000000-0000-4000-8000-000000000002', 'Valley Home Goods (demo)', 'Sample Valley');

INSERT INTO sales.products (org_id, id, sku, name, unit_price_cents, description) VALUES
  ('demo-org-b', 'b2000000-0000-4000-8000-000000000001', 'RR-LAMP-01', 'Desk lamp', 3999, 'An adjustable desk lamp with a warm LED light for reading and working at a desk.'),
  ('demo-org-b', 'b2000000-0000-4000-8000-000000000002', 'RR-RUG-02', 'Wool rug, 2 x 3 m', 18900, 'A soft wool rug, two by three metres, that warms and quiets a living room floor.');

INSERT INTO sales.orders (org_id, id, order_number, customer_id, status, ordered_at) VALUES
  ('demo-org-b', 'b3000000-0000-4000-8000-000000000001', 'SO-1001', 'b1000000-0000-4000-8000-000000000001', 'paid',    '2026-11-05T10:00:00Z'),
  ('demo-org-b', 'b3000000-0000-4000-8000-000000000002', 'SO-1002', 'b1000000-0000-4000-8000-000000000002', 'shipped', '2026-11-20T16:20:00Z'),
  ('demo-org-b', 'b3000000-0000-4000-8000-000000000003', 'SO-2001', 'b1000000-0000-4000-8000-000000000001', 'pending', '2026-12-02T12:00:00Z');

INSERT INTO sales.order_items (org_id, order_id, line_no, product_id, quantity, unit_price_cents) VALUES
  ('demo-org-b', 'b3000000-0000-4000-8000-000000000001', 1, 'b2000000-0000-4000-8000-000000000002', 1, 18900),
  ('demo-org-b', 'b3000000-0000-4000-8000-000000000002', 1, 'b2000000-0000-4000-8000-000000000001', 3, 3999),
  ('demo-org-b', 'b3000000-0000-4000-8000-000000000003', 1, 'b2000000-0000-4000-8000-000000000001', 2, 3999),
  ('demo-org-b', 'b3000000-0000-4000-8000-000000000003', 2, 'b2000000-0000-4000-8000-000000000002', 1, 18900);

COMMIT;
