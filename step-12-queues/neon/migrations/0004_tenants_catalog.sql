-- 0004: the tenants catalog, the one trusted source of a company's tier.
--
-- One row per company (Better Auth organization ID). The Worker reads it on
-- every /mcp request (src/data/tenants.ts) inside withTenant(), so it has
-- row-level security like every other table: a transaction sees only the
-- row of the company it set, and with no company set it sees nothing.
--
-- tier decides where a company's data lives (TENANCY.md section 5):
-- 'shared' (this database, with RLS) or 'enterprise' (its own database, wired
-- up by the tenant router in a later prompt, which adds the binding column).
-- status 'closed' refuses every request for the company at once.
--
-- Rows are written only by the owner (operator command npm run neon:tenant);
-- the Worker's role may only read. No row means the company is not set up,
-- and the Worker refuses it (fail closed): there is no default tier.
-- Created by the connecting owner, like the sales schema in 0001 (the
-- NOLOGIN stockroom_owner role cannot create schemas), then owned by it.
CREATE SCHEMA stockroom AUTHORIZATION stockroom_owner;
REVOKE ALL ON SCHEMA stockroom FROM PUBLIC;
GRANT USAGE ON SCHEMA stockroom TO stockroom_app;

SET ROLE stockroom_owner;

CREATE TABLE stockroom.tenants (
  org_id      text PRIMARY KEY CHECK (org_id ~ '^[A-Za-z0-9_-]{1,128}$'),
  tier        text NOT NULL CHECK (tier IN ('shared', 'enterprise')),
  status      text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'closed')),
  created_at  timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE stockroom.tenants ENABLE ROW LEVEL SECURITY;
ALTER TABLE stockroom.tenants FORCE ROW LEVEL SECURITY;

CREATE POLICY tenant_isolation ON stockroom.tenants FOR ALL TO PUBLIC
  USING      (org_id = NULLIF(current_setting('app.tenant_id', true), ''))
  WITH CHECK (org_id = NULLIF(current_setting('app.tenant_id', true), ''));

REVOKE ALL ON stockroom.tenants FROM PUBLIC;
GRANT SELECT ON stockroom.tenants TO stockroom_app;

RESET ROLE;
