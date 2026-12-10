-- 0003_second_normal_form.sql: second normal form (2NF).
--
-- 2NF: when a key has several columns, every non-key column must depend on the
-- whole key, not on part of it.
--
-- The 1NF tables from 0002 already pass 2NF, because sales_line is keyed by the
-- single column row_no. But row_no is only the spreadsheet's row number. In
-- business terms an order item is identified by (order_number, product_name),
-- which is unique across all 86 items, and against that key two partial
-- dependencies appear:
--   order_number -> order_date, customer_name, customer_email, customer_city
--   product_name -> product_category
-- This migration moves each of those facts to a table keyed by the part it
-- depends on, and keys the items by (order_number, product_name):
--   staging.orders_2nf       one row per order    (42)
--   staging.products_2nf     one row per product  (10)
--   staging.order_lines_2nf  one row per source line (83), holding line_total
--                            once, because a mixed line's total belongs to two
--                            items together and can't be split honestly
--   staging.order_items_2nf  one row per item (86), price and quantity NULL
--                            where the source never recorded them
-- Still left for 3NF: customer_name -> customer_email inside orders_2nf, and
-- the category as its own table.
-- Reads the 0002 tables only. The runner wraps this file in one transaction,
-- and the check block at the end rolls everything back if a count or total is off.

create table staging.orders_2nf (
  order_number   text primary key,  -- the key every order fact depends on
  order_date     date not null,
  customer_name  text not null,
  customer_email text not null,
  customer_city  text not null
);

create table staging.products_2nf (
  product_name     text primary key,  -- the key the category depends on
  product_category text not null
);

create table staging.order_lines_2nf (
  row_no       integer primary key references staging.sales_line (row_no), -- the source spreadsheet row
  order_number text not null references staging.orders_2nf (order_number),
  line_total   numeric(10, 2) not null,  -- kept once per source line, never split
  -- row_no alone is already unique, so this adds no new rule. Postgres needs it
  -- because a foreign key must point at a declared unique set of columns, and
  -- order_items_2nf points at (row_no, order_number) together.
  unique (row_no, order_number)
);

create table staging.order_items_2nf (
  order_number text not null,
  product_name text not null references staging.products_2nf (product_name),
  row_no       integer not null,   -- which source line this item came from
  position     smallint not null check (position >= 1),
  unit_price   numeric(10, 2) check (unit_price >= 0), -- NULL means unknown
  quantity     integer check (quantity > 0),           -- NULL means unknown
  primary key (order_number, product_name),  -- the business key
  unique (row_no, position),                 -- the other candidate key, from 1NF
  -- The item's line must belong to the same order as the item.
  foreign key (row_no, order_number) references staging.order_lines_2nf (row_no, order_number),
  -- Each item traces back to exactly one 1NF product row (its primary key there).
  foreign key (row_no, position) references staging.sales_line_product (row_no, position),
  check ((unit_price is null) = (quantity is null))
);

comment on table staging.orders_2nf is 'Step 5, 2NF: one row per order; the facts that depend on order_number alone.';
comment on table staging.products_2nf is 'Step 5, 2NF: one row per product; the category depends on product_name alone.';
comment on table staging.order_lines_2nf is 'Step 5, 2NF: one row per source spreadsheet line, holding its line_total exactly once.';
comment on table staging.order_items_2nf is 'Step 5, 2NF: one row per item, keyed by (order_number, product_name). NULL price and quantity mean unknown.';

-- One row per order. If any order had two different dates or customers,
-- DISTINCT would return two rows for it and the primary key would reject them.
insert into staging.orders_2nf (order_number, order_date, customer_name, customer_email, customer_city)
select distinct order_number, order_date, customer_name, customer_email, customer_city
from staging.sales_line;

-- One row per product. A product with two categories would break the primary key the same way.
insert into staging.products_2nf (product_name, product_category)
select distinct product_name, product_category
from staging.sales_line_product;

-- Every source line, with its total, copied once.
insert into staging.order_lines_2nf (row_no, order_number, line_total)
select row_no, order_number, line_total
from staging.sales_line;

-- Every item, now carrying its order number, so it can be keyed by (order_number, product_name).
insert into staging.order_items_2nf (order_number, product_name, row_no, position, unit_price, quantity)
select l.order_number, p.product_name, p.row_no, p.position, p.unit_price, p.quantity
from staging.sales_line_product as p
join staging.sales_line as l on l.row_no = p.row_no;

-- Checks. Any failure raises an error, which rolls back this whole file.
do $$
declare
  order_count    integer;
  product_count  integer;
  line_count     integer;
  item_count     integer;
  unknown_count  integer;
  lines_no_item  integer;
  source_total   numeric;
  new_total      numeric;
begin
  select count(*) into order_count from staging.orders_2nf;
  select count(*) into product_count from staging.products_2nf;
  select count(*), sum(line_total) into line_count, new_total from staging.order_lines_2nf;
  select sum(line_total) into source_total from staging.sales_line;
  select count(*), count(*) filter (where quantity is null)
    into item_count, unknown_count
    from staging.order_items_2nf;
  select count(*) into lines_no_item
    from staging.order_lines_2nf as l
   where not exists (select 1 from staging.order_items_2nf as i where i.row_no = l.row_no);

  if order_count <> 42 then
    raise exception '2NF check: expected 42 orders, found %', order_count;
  end if;
  if product_count <> 10 then
    raise exception '2NF check: expected 10 products, found %', product_count;
  end if;
  if line_count <> 83 then
    raise exception '2NF check: expected 83 order lines, found %', line_count;
  end if;
  if item_count <> 86 then
    raise exception '2NF check: expected 86 order items, found %', item_count;
  end if;
  if new_total is distinct from source_total then
    raise exception '2NF check: line totals changed from % to %', source_total, new_total;
  end if;
  if unknown_count <> 6 then
    raise exception '2NF check: expected 6 items with unknown price and quantity, found %', unknown_count;
  end if;
  if lines_no_item > 0 then
    raise exception '2NF check: % order lines have no items', lines_no_item;
  end if;
end
$$;
