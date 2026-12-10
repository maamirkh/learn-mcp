-- 0007_row_level_security.sql: the database itself keeps each company's rows
-- apart (book lessons 19.8 to 19.10).
--
-- On every business table:
--   * ENABLE ROW LEVEL SECURITY turns policies on.
--   * FORCE ROW LEVEL SECURITY makes them apply to the table's owner as well,
--     unless that owner has BYPASSRLS (see "What this does not cover").
--   * One policy, tenant_isolation, FOR ALL commands and with no TO clause, so
--     it applies to every role:
--       USING      (org_id = current_setting('app.tenant_id', true))
--         which rows a query may see, update or delete;
--       WITH CHECK (org_id = current_setting('app.tenant_id', true))
--         which rows it may insert or update to.
--     current_setting(..., true) returns NULL when no company is set, and
--     org_id = NULL is never true, so a query with no company sees nothing and
--     can write nothing: it fails closed.
--
-- The company is set once per transaction by the Worker's forTenant() helper,
-- set_config('app.tenant_id', <company from the verified token>, true). The
-- `true` makes it local to that transaction, so a pooled Hyperdrive connection
-- never carries one request's company into the next (lesson 19.9).
--
-- sales_amounts becomes security_invoker: a view normally reads its tables
-- with its OWNER's rights, which would skip these policies for anyone reading
-- through it. With security_invoker it reads with the caller's rights and
-- policies.
--
-- TRUNCATE is revoked from the owner too: row-level security never applies to
-- TRUNCATE, and stockroom_app never had it (migration 0005). The owner could
-- grant it back to itself, so this is a guard rail, not a lock.
--
-- What this does NOT cover: PostgreSQL never applies row-level security
-- policies to a superuser or to a role with BYPASSRLS, even with FORCE ROW
-- LEVEL SECURITY. Neon's owner role is usually a member of neon_superuser with
-- BYPASSRLS, so these policies do NOT constrain it. That is why the Worker only
-- ever connects as stockroom_app (NOBYPASSRLS), and why the owner scripts set
-- app.tenant_id anyway. `npm run db:status` prints whether your owner role has
-- BYPASSRLS.
--
-- staging.flat_sales is not covered: it is the shared synthetic sample
-- spreadsheet from migration 0001, with no org_id and no company's data
-- (documented in src/sales.ts). The connector can only read it.

-- ----- categories
alter table public.categories enable row level security;
alter table public.categories force row level security;
create policy tenant_isolation on public.categories
  for all
  using (org_id = current_setting('app.tenant_id', true))
  with check (org_id = current_setting('app.tenant_id', true));

-- ----- customers
alter table public.customers enable row level security;
alter table public.customers force row level security;
create policy tenant_isolation on public.customers
  for all
  using (org_id = current_setting('app.tenant_id', true))
  with check (org_id = current_setting('app.tenant_id', true));

-- ----- products
alter table public.products enable row level security;
alter table public.products force row level security;
create policy tenant_isolation on public.products
  for all
  using (org_id = current_setting('app.tenant_id', true))
  with check (org_id = current_setting('app.tenant_id', true));

-- ----- orders
alter table public.orders enable row level security;
alter table public.orders force row level security;
create policy tenant_isolation on public.orders
  for all
  using (org_id = current_setting('app.tenant_id', true))
  with check (org_id = current_setting('app.tenant_id', true));

-- ----- order_items
alter table public.order_items enable row level security;
alter table public.order_items force row level security;
create policy tenant_isolation on public.order_items
  for all
  using (org_id = current_setting('app.tenant_id', true))
  with check (org_id = current_setting('app.tenant_id', true));

-- ----- unallocated_amounts
alter table public.unallocated_amounts enable row level security;
alter table public.unallocated_amounts force row level security;
create policy tenant_isolation on public.unallocated_amounts
  for all
  using (org_id = current_setting('app.tenant_id', true))
  with check (org_id = current_setting('app.tenant_id', true));

-- ----- the amounts view reads with the caller's rights and policies
alter view public.sales_amounts set (security_invoker = true);

-- ----- no TRUNCATE for the owner either (stockroom_app never had it)
revoke truncate on public.categories, public.customers, public.products,
                   public.orders, public.order_items, public.unallocated_amounts
  from current_user;

-- Checks. Any failure raises an error, which rolls back this whole file.
do $$
declare
  t text;
  r record;
  n integer;
  expected text := '(org_id = current_setting(''app.tenant_id''::text, true))';
  is_super boolean;
begin
  foreach t in array array['categories', 'customers', 'products', 'orders',
                           'order_items', 'unallocated_amounts'] loop
    -- Enabled and forced.
    select c.relrowsecurity, c.relforcerowsecurity into r
      from pg_class as c join pg_namespace as ns on ns.oid = c.relnamespace
     where ns.nspname = 'public' and c.relname = t;
    if not (r.relrowsecurity and r.relforcerowsecurity) then
      raise exception 'public.% must have row level security enabled and forced', t;
    end if;
    -- Exactly one policy, for every command and every role, with both clauses
    -- matching the company setting.
    select count(*) into n from pg_policies where schemaname = 'public' and tablename = t;
    if n <> 1 then
      raise exception 'public.% must have exactly one policy, found %', t, n;
    end if;
    select p.cmd, p.roles, p.permissive, p.qual, p.with_check into r
      from pg_policies as p where p.schemaname = 'public' and p.tablename = t;
    if r.cmd <> 'ALL' or r.roles <> array['public']::name[] or r.permissive <> 'PERMISSIVE' then
      raise exception 'public.%: the policy must be PERMISSIVE, FOR ALL and apply to every role (no TO clause)', t;
    end if;
    if r.qual is distinct from expected then
      raise exception 'public.%: USING must be %, found %', t, expected, coalesce(r.qual, 'nothing');
    end if;
    if r.with_check is distinct from expected then
      raise exception 'public.%: WITH CHECK must be %, found %', t, expected, coalesce(r.with_check, 'nothing');
    end if;
  end loop;

  -- Every view the connector can read must use the caller's rights.
  for r in
    select ns.nspname, c.relname
      from pg_class as c join pg_namespace as ns on ns.oid = c.relnamespace
     where c.relkind = 'v' and ns.nspname in ('public', 'staging')
       and has_table_privilege('stockroom_app', c.oid, 'select')
       and not coalesce('security_invoker=true' = any(c.reloptions), false)
  loop
    raise exception 'View %.% is readable by stockroom_app but is not security_invoker', r.nspname, r.relname;
  end loop;

  -- No materialized views (they store rows and ignore policies when read).
  select count(*) into n from pg_matviews where schemaname in ('public', 'staging');
  if n <> 0 then
    raise exception 'Found % materialized view(s) in public or staging; they would bypass row-level security', n;
  end if;

  -- No SECURITY DEFINER functions (they run with their owner's rights).
  select count(*) into n
    from pg_proc as p join pg_namespace as ns on ns.oid = p.pronamespace
   where ns.nspname in ('public', 'staging') and p.prosecdef;
  if n <> 0 then
    raise exception 'Found % SECURITY DEFINER function(s) in public or staging', n;
  end if;

  -- The connector still can't skip the policies.
  if (select rolbypassrls or rolsuper from pg_roles where rolname = 'stockroom_app') then
    raise exception 'stockroom_app must not have BYPASSRLS or be a superuser';
  end if;

  -- Nobody keeps TRUNCATE. (A superuser passes every privilege check, so the
  -- owner check is skipped for one; Neon's owner role is not a superuser.)
  select rolsuper into is_super from pg_roles where rolname = current_user;
  foreach t in array array['categories', 'customers', 'products', 'orders',
                           'order_items', 'unallocated_amounts'] loop
    if has_table_privilege('stockroom_app', format('public.%I', t), 'truncate') then
      raise exception 'stockroom_app may truncate public.%', t;
    end if;
    if not is_super and has_table_privilege(current_user, format('public.%I', t), 'truncate') then
      raise exception 'The owner role may still truncate public.%', t;
    end if;
  end loop;
end
$$;
