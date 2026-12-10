-- 0002: the tenant-owned sales tables.
--
-- Every table carries org_id (the Better Auth organization ID) and leads its
-- primary key with it. Every foreign key includes org_id too, so a row can
-- only point at a row of the same company: an order for company A cannot
-- name company B's customer, even by a correct ID. Postgres checks foreign
-- keys without row-level security, so these keys are a guard of their own.
SET ROLE stockroom_owner;

CREATE TABLE sales.customers (
  org_id      text NOT NULL CHECK (length(org_id) BETWEEN 1 AND 128),
  id          uuid NOT NULL DEFAULT gen_random_uuid(),
  name        text NOT NULL CHECK (length(name) BETWEEN 1 AND 200),
  city        text,
  created_at  timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, id)
);

CREATE TABLE sales.products (
  org_id            text NOT NULL CHECK (length(org_id) BETWEEN 1 AND 128),
  id                uuid NOT NULL DEFAULT gen_random_uuid(),
  sku               text NOT NULL CHECK (length(sku) BETWEEN 1 AND 64),
  name              text NOT NULL CHECK (length(name) BETWEEN 1 AND 200),
  unit_price_cents  integer NOT NULL CHECK (unit_price_cents >= 0),
  created_at        timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, id),
  UNIQUE (org_id, sku)
);

CREATE TABLE sales.orders (
  org_id        text NOT NULL CHECK (length(org_id) BETWEEN 1 AND 128),
  id            uuid NOT NULL DEFAULT gen_random_uuid(),
  order_number  text NOT NULL CHECK (order_number ~ '^[A-Za-z0-9-]{1,32}$'),
  customer_id   uuid NOT NULL,
  status        text NOT NULL CHECK (status IN ('pending', 'paid', 'shipped', 'cancelled')),
  ordered_at    timestamptz NOT NULL,
  PRIMARY KEY (org_id, id),
  UNIQUE (org_id, order_number),
  FOREIGN KEY (org_id, customer_id) REFERENCES sales.customers (org_id, id)
);

CREATE TABLE sales.order_items (
  org_id            text NOT NULL,
  order_id          uuid NOT NULL,
  line_no           integer NOT NULL CHECK (line_no > 0),
  product_id        uuid NOT NULL,
  quantity          integer NOT NULL CHECK (quantity > 0),
  unit_price_cents  integer NOT NULL CHECK (unit_price_cents >= 0),
  PRIMARY KEY (org_id, order_id, line_no),
  FOREIGN KEY (org_id, order_id) REFERENCES sales.orders (org_id, id) ON DELETE CASCADE,
  FOREIGN KEY (org_id, product_id) REFERENCES sales.products (org_id, id)
);

-- Indexes lead with org_id, matching how every query filters.
CREATE INDEX orders_org_ordered_at ON sales.orders (org_id, ordered_at DESC);
CREATE INDEX orders_org_customer ON sales.orders (org_id, customer_id);
CREATE INDEX order_items_org_product ON sales.order_items (org_id, product_id);

RESET ROLE;
