-- 0009: lets a new company be set up on the shared tier when it is created
-- (TENANCY.md section 6).
--
-- Until now every company needed its tenants catalog row (0004) added by an
-- operator before /mcp would serve it, so a company created on the account
-- page got 403 until someone ran SQL. The Worker now registers a company on
-- the shared tier itself, right after its owner creates it (and when an
-- owner chooses it while connecting an app, for companies made earlier).
--
-- It does that through one function, and the Worker's role gets nothing else:
--
-- - stockroom.register_shared_tenant() takes no arguments. The company comes
--   only from app.tenant_id, the transaction setting withTenant() makes from
--   the verified company, never from input.
-- - It can only add a row that is tier 'shared', status 'active' and has no
--   database_key. It never updates: a company that is already in the
--   catalog (enterprise, or closed) is left exactly as it is, so a closed
--   company is never reopened and nobody can move to or from enterprise.
--   Returns true if it added the row, false if one was already there.
-- - SECURITY DEFINER runs it as its owner, stockroom_owner, with a fixed
--   search_path so no other schema can be slipped in. Row-level security is
--   FORCED on the catalog (0004), so it applies to stockroom_owner too: the
--   policy's WITH CHECK half refuses any row whose org_id is not the
--   company set for the transaction.
-- - Only stockroom_app may execute it (not PUBLIC). stockroom_app still has
--   SELECT only on stockroom.tenants: no INSERT, UPDATE or DELETE.
--
-- Enterprise companies and closing a company are still operator work
-- (npm run neon:tenant and reviewed SQL).
SET ROLE stockroom_owner;

CREATE FUNCTION stockroom.register_shared_tenant() RETURNS boolean
  LANGUAGE plpgsql
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  org text := NULLIF(current_setting('app.tenant_id', true), '');
BEGIN
  IF org IS NULL OR org !~ '^[A-Za-z0-9_-]{1,128}$' THEN
    RAISE EXCEPTION 'No company is set for this transaction.' USING ERRCODE = '42501';
  END IF;
  INSERT INTO stockroom.tenants (org_id, tier, status)
    VALUES (org, 'shared', 'active')
    ON CONFLICT (org_id) DO NOTHING;
  RETURN FOUND;
END
$$;

REVOKE ALL ON FUNCTION stockroom.register_shared_tenant() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION stockroom.register_shared_tenant() TO stockroom_app;

RESET ROLE;
