-- 0002_first_normal_form.sql: first normal form (1NF).
--
-- 1NF: every cell holds one value, with no lists, and every row has a key.
-- staging.flat_sales breaks it in rows 15, 51 and 59, where product_name (and
-- in row 51 product_category) holds two products, and quantity and unit_price
-- are blank because the spreadsheet never recorded them per product.
--
-- The fix for a repeating group is to move it into its own table:
--   staging.sales_line          one row per spreadsheet line (83), holding the
--                               facts about the whole line, including its
--                               line_total, copied once and never split
--   staging.sales_line_product  one row per product on a line (86), keyed by
--                               (row_no, position)
-- Unknown prices and quantities stay NULL. We never work them out from
-- catalog prices: that would be a guess, and the customer is the one to ask.
-- staging.flat_sales is only read here, never changed.
-- The runner wraps this file in one transaction, and the check block at the
-- end raises an error if any count or total is off, so nothing is kept.

create table staging.sales_line (
  row_no         integer primary key references staging.flat_sales (row_no), -- same number as the spreadsheet row
  order_number   text not null,
  order_date     date not null,
  customer_name  text not null,
  customer_email text not null,
  customer_city  text not null,
  line_total     numeric(10, 2) not null  -- the source amount for the whole line
);

create table staging.sales_line_product (
  row_no           integer not null references staging.sales_line (row_no),
  position         smallint not null check (position >= 1), -- 1, 2, ... in the order the cell listed them
  product_name     text not null,
  product_category text not null,
  unit_price       numeric(10, 2) check (unit_price >= 0),  -- NULL means unknown
  quantity         integer check (quantity > 0),            -- NULL means unknown
  primary key (row_no, position),
  -- Price and quantity are recorded together or not at all.
  check ((unit_price is null) = (quantity is null))
);

comment on table staging.sales_line is
  'Step 5, 1NF: one row per spreadsheet line, with the line total exactly as the source gave it.';
comment on table staging.sales_line_product is
  'Step 5, 1NF: one row per product on a sales line. NULL price and quantity mean the source never recorded them.';

-- Every spreadsheet line, with its line-level facts and total, copied as is.
insert into staging.sales_line
  (row_no, order_number, order_date, customer_name, customer_email, customer_city, line_total)
select row_no, order_number, order_date, customer_name, customer_email, customer_city, line_total
from staging.flat_sales;

-- Lines that name one product: that product is position 1, with its price and quantity.
insert into staging.sales_line_product
  (row_no, position, product_name, product_category, unit_price, quantity)
select row_no, 1, product_name, product_category, unit_price, quantity
from staging.flat_sales
where quantity is not null;

-- Lines whose cell lists several products: one row per product, split on
-- ",", ";" or "+" in the order written. When the category cell lists as many
-- categories as there are products (row 51), each product takes the one in the
-- same position; otherwise the single category applies to every product
-- (rows 15 and 59). Price and quantity stay NULL.
insert into staging.sales_line_product
  (row_no, position, product_name, product_category, unit_price, quantity)
select f.row_no,
       item.position,
       item.product_name,
       case when cardinality(split.categories) = cardinality(split.products)
            then split.categories[item.position]
            else f.product_category
       end,
       null,
       null
from staging.flat_sales as f
cross join lateral (
  select regexp_split_to_array(f.product_name, '\s*[,;+]\s*') as products,
         regexp_split_to_array(f.product_category, '\s*[,;+]\s*') as categories
) as split
cross join lateral unnest(split.products) with ordinality as item (product_name, position)
where f.quantity is null;

-- Checks. Any failure raises an error, which rolls back this whole file.
do $$
declare
  line_count        integer;
  product_count     integer;
  unknown_count     integer;
  source_total      numeric;
  new_total         numeric;
  unrecognised      integer;
  mixed_categories  integer;
begin
  select count(*), sum(line_total) into line_count, new_total from staging.sales_line;
  select sum(line_total) into source_total from staging.flat_sales;
  select count(*), count(*) filter (where quantity is null)
    into product_count, unknown_count
    from staging.sales_line_product;
  -- A split name that never appears as a single product would mean a bad split.
  select count(*) into unrecognised
    from staging.sales_line_product as p
   where p.quantity is null
     and not exists (select 1 from staging.flat_sales as f
                      where f.quantity is not null and f.product_name = p.product_name);
  -- Each product should end up with exactly one category.
  select count(*) into mixed_categories
    from (select product_name from staging.sales_line_product
           group by product_name having count(distinct product_category) > 1) as m;

  if line_count <> 83 then
    raise exception '1NF check: expected 83 sales lines, found %', line_count;
  end if;
  if product_count <> 86 then
    raise exception '1NF check: expected 86 product rows, found %', product_count;
  end if;
  if new_total is distinct from source_total then
    raise exception '1NF check: line totals changed from % to %', source_total, new_total;
  end if;
  if unknown_count <> 6 then
    raise exception '1NF check: expected 6 product rows with unknown price and quantity, found %', unknown_count;
  end if;
  if unrecognised > 0 then
    raise exception '1NF check: % split product names do not match any known product', unrecognised;
  end if;
  if mixed_categories > 0 then
    raise exception '1NF check: % products have more than one category', mixed_categories;
  end if;
end
$$;
