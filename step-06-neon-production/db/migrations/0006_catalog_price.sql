-- 0006_catalog_price.sql: a catalog price for new orders.
--
-- Step 5 deliberately kept no price on products: each order item keeps the
-- price at the time of sale (order_items.unit_price), because prices change
-- (Thermal Receipt Paper went up on 2025-07-01). create_order (step 6) needs a
-- price to copy into new order items, so products now get one:
--
--   current_unit_price              the catalog price a NEW order item copies.
--                                   NULL means "no price yet": create_order
--                                   refuses the product instead of guessing.
--   current_unit_price_verified_at  when an owner confirmed that price with
--                                   npm run catalog:prices. NULL means the price
--                                   is unverified, and create_order refuses it.
--
-- IMPORTANT: the values filled in below are INFERRED, not verified. Each one is
-- the product's latest known sale price (newest order date, then newest order),
-- copied once as a starting point. A product never sold at a known price stays
-- NULL. These are NOT confirmed current catalog prices: review them with
--   npm run catalog:prices -- --org <orgId>
-- and verify or correct each one before using create_order.
--
-- Historical prices never change: this file only reads order_items and never
-- updates it. Row-level security comes in 0007, after this backfill.

alter table public.products
  add column current_unit_price numeric(10, 2) check (current_unit_price >= 0),
  add column current_unit_price_verified_at timestamptz,
  -- A price can only be verified if there is one.
  add constraint products_verified_price_needs_price
    check (current_unit_price_verified_at is null or current_unit_price is not null);

comment on column public.products.current_unit_price is
  'Catalog price copied into order_items.unit_price by create_order. NULL = no price yet (create_order refuses). Backfilled by migration 0006 from the latest known sale price as an INFERRED starting value; verify with npm run catalog:prices.';
comment on column public.products.current_unit_price_verified_at is
  'When an owner verified current_unit_price with npm run catalog:prices. NULL = unverified (inferred or unset); create_order refuses unverified prices.';

-- Inferred starting prices: each product's latest known sale price, per company.
-- Verified stays NULL on purpose.
update public.products as p
   set current_unit_price = latest.unit_price
  from (select distinct on (i.org_id, i.product_id)
               i.org_id, i.product_id, i.unit_price
          from public.order_items as i
          join public.orders as o on o.org_id = i.org_id and o.order_id = i.order_id
         where i.unit_price is not null
         order by i.org_id, i.product_id, o.order_date desc, o.order_id desc) as latest
 where p.org_id = latest.org_id
   and p.product_id = latest.product_id;

-- Checks. Any failure raises an error, which rolls back this whole file.
do $$
declare
  n_priced   integer;
  n_verified integer;
  n_wrong    integer;
begin
  select count(*) filter (where current_unit_price is not null),
         count(*) filter (where current_unit_price_verified_at is not null)
    into n_priced, n_verified
    from public.products;
  if n_verified <> 0 then
    raise exception 'No price may start verified, found %', n_verified;
  end if;
  -- Every backfilled price must equal that product's latest known sale price.
  select count(*) into n_wrong
    from public.products as p
   where p.current_unit_price is distinct from (
           select i.unit_price
             from public.order_items as i
             join public.orders as o on o.org_id = i.org_id and o.order_id = i.order_id
            where i.org_id = p.org_id and i.product_id = p.product_id and i.unit_price is not null
            order by o.order_date desc, o.order_id desc
            limit 1);
  if n_wrong <> 0 then
    raise exception '% product(s) did not get their latest known sale price', n_wrong;
  end if;
  raise notice '% product(s) got an inferred, unverified starting price', n_priced;
end
$$;
