-- 0005_connector_role.sql: the least-privilege role the Worker connects as.
--
-- Two roles from step 6 on:
--   * The owner role (your Neon project's owner, used by npm run db:migrate and
--     db:seed) owns the tables and runs migrations. On Neon it is usually a
--     member of neon_superuser and may have BYPASSRLS. PostgreSQL never applies
--     row-level security policies to a role with BYPASSRLS (or a superuser),
--     even on tables with FORCE ROW LEVEL SECURITY, so the owner is never used
--     by the Worker. `npm run db:status` prints whether it has BYPASSRLS.
--   * stockroom_app, created here, is the only role the Worker uses, through
--     Hyperdrive. It can read the business tables, insert orders and their
--     items, and read the shared sample spreadsheet. It can't change the
--     schema, update, delete or truncate anything, or skip row-level security.
--
-- It is created in SQL, not in the Neon Console, on purpose: Console-created
-- roles join neon_superuser and get BYPASSRLS. It starts as NOLOGIN with no
-- password, because a password must never be committed. After this migration
-- you give it a password yourself from psql, on each branch, which also turns
-- LOGIN on: ALTER ROLE stockroom_app WITH LOGIN PASSWORD '...'. Use psql, not
-- the Neon SQL Editor, whose query history would record the password.
--
-- Neon branches copy roles only when the branch is created, so this migration
-- must run on both step-06-dev and step-06.

do $$
begin
  if not exists (select 1 from pg_roles where rolname = 'stockroom_app') then
    create role stockroom_app with nologin nosuperuser nocreatedb nocreaterole
      noreplication nobypassrls noinherit;
  else
    -- Already there (for example copied from a parent branch): make sure it
    -- still has none of the powers it must not have. LOGIN is left as it is.
    alter role stockroom_app with nosuperuser nocreatedb nocreaterole
      noreplication nobypassrls noinherit;
  end if;
end
$$;

comment on role stockroom_app is
  'Step 6 connector role used by the Worker through Hyperdrive. NOBYPASSRLS; no schema changes, updates, deletes or truncates.';

-- Nobody but the owner may create objects in public (already the default on
-- PostgreSQL 15 and later; stated here so the rule is visible).
revoke create on schema public from public;

-- Read the business tables and the amounts view.
grant usage on schema public to stockroom_app;
grant select on public.categories, public.customers, public.products,
                public.orders, public.order_items, public.unallocated_amounts,
                public.sales_amounts
  to stockroom_app;

-- create_order (README instruction 5) inserts an order and its items. Identity
-- columns need no separate sequence privilege.
grant insert on public.orders, public.order_items to stockroom_app;

-- compare_designs reads the shared synthetic spreadsheet from migration 0001.
-- It has no org_id and holds no company's data, so it is the one table the
-- connector reads outside row-level security (documented in src/sales.ts).
grant usage on schema staging to stockroom_app;
grant select on staging.flat_sales to stockroom_app;

-- Checks. Any failure raises an error, which rolls back this whole file.
do $$
declare
  r record;
  t text;
begin
  select rolsuper, rolbypassrls, rolcreaterole, rolcreatedb into r
    from pg_roles where rolname = 'stockroom_app';
  if r.rolsuper or r.rolbypassrls or r.rolcreaterole or r.rolcreatedb then
    raise exception 'stockroom_app has a power it must not have (superuser, BYPASSRLS, CREATEROLE or CREATEDB)';
  end if;
  if exists (select 1 from pg_roles where rolname = 'neon_superuser') then
    if pg_has_role('stockroom_app', 'neon_superuser', 'member') then
      raise exception 'stockroom_app must not be a member of neon_superuser';
    end if;
  end if;
  if has_schema_privilege('stockroom_app', 'public', 'create') then
    raise exception 'stockroom_app must not be able to create objects in public';
  end if;
  foreach t in array array['categories', 'customers', 'products', 'orders',
                           'order_items', 'unallocated_amounts'] loop
    if has_table_privilege('stockroom_app', format('public.%I', t), 'update')
       or has_table_privilege('stockroom_app', format('public.%I', t), 'delete')
       or has_table_privilege('stockroom_app', format('public.%I', t), 'truncate') then
      raise exception 'stockroom_app may update, delete or truncate public.%', t;
    end if;
  end loop;
  if has_table_privilege('stockroom_app', 'public.schema_migrations', 'select') then
    raise exception 'stockroom_app must not read public.schema_migrations';
  end if;
end
$$;
