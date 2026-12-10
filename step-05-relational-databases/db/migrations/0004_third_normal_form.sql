-- 0004_third_normal_form.sql: third normal form (3NF), and the final tables.
--
-- 3NF: every non-key column depends on the key, the whole key and nothing but
-- the key, with no column depending on another non-key column. The 2NF tables
-- still had two such chains:
--   orders_2nf:   order_number -> customer_name -> customer_email
--   products_2nf: product_name -> product_category (the category as a value)
-- So customers and categories become tables of their own.
--
-- These are the business tables the server's tools will read. Every row
-- belongs to a company (org_id, the company from step 4), and org_id is part
-- of every primary, unique and foreign key, so a row can never point at
-- another company's row. The sample data goes into a demo company with the
-- fixed id 'demo-company'; a separate seed script copies it into your own.
-- org_id has no foreign key to the companies themselves, because those live in
-- D1 and these tables live in Neon.
--
-- Decisions kept from the walkthrough:
--   * orders.customer_city_at_order keeps the city exactly as the source
--     recorded it on each order. customer -> city does not hold in the data
--     (Lakeside Grocers moved from Lahore to Islamabad), so customers has no
--     city column and history is never overwritten.
--   * order_items.unit_price is a copy on purpose: the price at the time of
--     sale, which changed for Thermal Receipt Paper mid-year.
--   * The three mixed-product source lines (948.75 in total) are stored once in
--     unallocated_amounts. Their six items keep NULL price and quantity and
--     point at that amount instead of being given a guessed share.
--   * Single-product amounts are not stored: they are quantity * unit_price.
--     The view sales_amounts lists every amount exactly once.
-- Reads the 2NF staging tables only. The runner wraps this file in one
-- transaction, and the check block at the end rolls everything back on any mismatch.

create table public.categories (
  org_id      text not null,
  category_id integer generated always as identity,
  name        text not null check (length(trim(name)) > 0),
  primary key (org_id, category_id),
  unique (org_id, name)
);

create table public.customers (
  org_id      text not null,
  customer_id integer generated always as identity,
  name        text not null check (length(trim(name)) > 0),
  email       text not null check (email like '%_@_%'),
  primary key (org_id, customer_id),
  unique (org_id, email)
);

create table public.products (
  org_id      text not null,
  product_id  integer generated always as identity,
  category_id integer not null,
  name        text not null check (length(trim(name)) > 0),
  primary key (org_id, product_id),
  unique (org_id, name),
  foreign key (org_id, category_id) references public.categories (org_id, category_id)
);

create table public.orders (
  org_id                 text not null,
  order_id               integer generated always as identity,
  order_number           text not null,
  order_date             date not null,
  customer_id            integer not null,
  customer_city_at_order text not null,  -- the city as recorded on this order; never updated later
  primary key (org_id, order_id),
  unique (org_id, order_number),
  foreign key (org_id, customer_id) references public.customers (org_id, customer_id)
);

create table public.unallocated_amounts (
  org_id        text not null,
  order_id      integer not null,
  source_row_no integer not null,  -- the spreadsheet row the amount came from
  amount        numeric(10, 2) not null check (amount > 0),
  primary key (org_id, order_id, source_row_no),
  foreign key (org_id, order_id) references public.orders (org_id, order_id)
);

create table public.order_items (
  org_id        text not null,
  order_id      integer not null,
  product_id    integer not null,
  quantity      integer check (quantity > 0),           -- NULL means unknown
  unit_price    numeric(10, 2) check (unit_price >= 0), -- price at the time of sale; NULL means unknown
  source_row_no integer,  -- set only when the item's amount is unallocated
  primary key (org_id, order_id, product_id),
  foreign key (org_id, order_id) references public.orders (org_id, order_id),
  foreign key (org_id, product_id) references public.products (org_id, product_id),
  -- An unknown item points at the shared amount on the same order and company.
  foreign key (org_id, order_id, source_row_no)
    references public.unallocated_amounts (org_id, order_id, source_row_no),
  -- Either price and quantity are known and there is no shared amount,
  -- or both are unknown and the item points at its shared amount.
  check (
    (quantity is not null and unit_price is not null and source_row_no is null)
    or (quantity is null and unit_price is null and source_row_no is not null)
  )
);

-- Every amount exactly once: known items at quantity * unit_price, plus each
-- unallocated amount once (product_id NULL, allocated false). Unknown items
-- add nothing here, because their money is already in unallocated_amounts.
create view public.sales_amounts as
select i.org_id, i.order_id, i.product_id,
       (i.quantity * i.unit_price)::numeric(12, 2) as amount,
       true as allocated
from public.order_items as i
where i.source_row_no is null
union all
select u.org_id, u.order_id, null::integer as product_id,
       u.amount::numeric(12, 2),
       false as allocated
from public.unallocated_amounts as u;

comment on column public.orders.customer_city_at_order is
  'The customer city exactly as the source recorded it on this order. A historical snapshot, not a shipping address.';
comment on table public.unallocated_amounts is
  'Amounts from source lines that listed several products with no per-product split. Never divided between products.';
comment on view public.sales_amounts is
  'Every sales amount exactly once: allocated item amounts plus unallocated amounts (product_id NULL).';

-- Load the demo company from the 2NF staging tables. ORDER BY keeps the
-- generated ids the same on every branch.
insert into public.categories (org_id, name)
select distinct 'demo-company', product_category
from staging.products_2nf
order by 2;

insert into public.customers (org_id, name, email)
select distinct 'demo-company', customer_name, customer_email
from staging.orders_2nf
order by 2;

insert into public.products (org_id, category_id, name)
select 'demo-company', c.category_id, p.product_name
from staging.products_2nf as p
join public.categories as c on c.org_id = 'demo-company' and c.name = p.product_category
order by p.product_name;

insert into public.orders (org_id, order_number, order_date, customer_id, customer_city_at_order)
select 'demo-company', o.order_number, o.order_date, c.customer_id, o.customer_city
from staging.orders_2nf as o
join public.customers as c on c.org_id = 'demo-company' and c.email = o.customer_email
order by o.order_number;

-- One unallocated amount per source line whose items have no price.
insert into public.unallocated_amounts (org_id, order_id, source_row_no, amount)
select 'demo-company', o.order_id, l.row_no, l.line_total
from staging.order_lines_2nf as l
join public.orders as o on o.org_id = 'demo-company' and o.order_number = l.order_number
where exists (select 1 from staging.order_items_2nf as i
               where i.row_no = l.row_no and i.quantity is null)
order by l.row_no;

-- Every item. Unknown items keep NULL price and quantity and point at their source line's amount.
insert into public.order_items (org_id, order_id, product_id, quantity, unit_price, source_row_no)
select 'demo-company', o.order_id, p.product_id, i.quantity, i.unit_price,
       case when i.quantity is null then i.row_no end
from staging.order_items_2nf as i
join public.orders as o on o.org_id = 'demo-company' and o.order_number = i.order_number
join public.products as p on p.org_id = 'demo-company' and p.name = i.product_name
order by o.order_id, p.product_id;

-- Checks. Any failure raises an error, which rolls back this whole file.
do $$
declare
  n_categories   integer;
  n_customers    integer;
  n_products     integer;
  n_orders       integer;
  n_unallocated  integer;
  n_items        integer;
  n_unknown      integer;
  n_view         integer;
  allocated_total   numeric;
  unallocated_total numeric;
  source_total   numeric;
  orders_off     integer;
  lahore_orders  integer;
  islamabad_orders integer;
begin
  select count(*) into n_categories  from public.categories          where org_id = 'demo-company';
  select count(*) into n_customers   from public.customers           where org_id = 'demo-company';
  select count(*) into n_products    from public.products            where org_id = 'demo-company';
  select count(*) into n_orders      from public.orders              where org_id = 'demo-company';
  select count(*) into n_unallocated from public.unallocated_amounts where org_id = 'demo-company';
  select count(*), count(*) filter (where quantity is null)
    into n_items, n_unknown
    from public.order_items where org_id = 'demo-company';
  select count(*),
         coalesce(sum(amount) filter (where allocated), 0),
         coalesce(sum(amount) filter (where not allocated), 0)
    into n_view, allocated_total, unallocated_total
    from public.sales_amounts where org_id = 'demo-company';
  select sum(line_total) into source_total from staging.flat_sales;
  -- Each order's amounts must add up to that order's source lines, so no amount
  -- is missing or counted twice.
  select count(*) into orders_off
    from (select o.order_number, coalesce(sum(s.amount), 0) as amount
            from public.orders as o
            left join public.sales_amounts as s on s.org_id = o.org_id and s.order_id = o.order_id
           where o.org_id = 'demo-company'
           group by o.order_number) as got
    join (select order_number, sum(line_total) as amount
            from staging.order_lines_2nf group by order_number) as want using (order_number)
   where got.amount <> want.amount;
  select count(*) filter (where o.customer_city_at_order = 'Lahore'),
         count(*) filter (where o.customer_city_at_order = 'Islamabad')
    into lahore_orders, islamabad_orders
    from public.orders as o
    join public.customers as c on c.org_id = o.org_id and c.customer_id = o.customer_id
   where o.org_id = 'demo-company' and c.name = 'Lakeside Grocers';

  if n_categories <> 4 then raise exception '3NF check: expected 4 categories, found %', n_categories; end if;
  if n_customers <> 6 then raise exception '3NF check: expected 6 customers, found %', n_customers; end if;
  if n_products <> 10 then raise exception '3NF check: expected 10 products, found %', n_products; end if;
  if n_orders <> 42 then raise exception '3NF check: expected 42 orders, found %', n_orders; end if;
  if n_unallocated <> 3 then raise exception '3NF check: expected 3 unallocated amounts, found %', n_unallocated; end if;
  if n_items <> 86 then raise exception '3NF check: expected 86 order items, found %', n_items; end if;
  if n_unknown <> 6 then raise exception '3NF check: expected 6 unknown items, found %', n_unknown; end if;
  if n_view <> 83 then raise exception '3NF check: expected 83 rows in sales_amounts, found %', n_view; end if;
  if allocated_total <> 23647.00 then raise exception '3NF check: expected 23647.00 allocated, found %', allocated_total; end if;
  if unallocated_total <> 948.75 then raise exception '3NF check: expected 948.75 unallocated, found %', unallocated_total; end if;
  if allocated_total + unallocated_total is distinct from source_total then
    raise exception '3NF check: total % does not match the source total %', allocated_total + unallocated_total, source_total;
  end if;
  if orders_off > 0 then raise exception '3NF check: % orders do not add up to their source lines', orders_off; end if;
  if lahore_orders <> 2 or islamabad_orders <> 8 then
    raise exception '3NF check: expected Lakeside Grocers on 2 Lahore and 8 Islamabad orders, found % and %',
      lahore_orders, islamabad_orders;
  end if;
end
$$;
