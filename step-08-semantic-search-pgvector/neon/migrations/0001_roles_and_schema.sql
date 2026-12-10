-- 0001: database roles and the schema for Stockroom's business data.
--
-- Run by the project's own owner role (neondb_owner on Neon) over a direct,
-- unpooled connection, never through Hyperdrive. Neon gives that role
-- BYPASSRLS, so the Worker must never connect as it.
--
-- Two roles, both created here with SQL. Roles created in the Neon Console or
-- API join neon_superuser, which can bypass row-level security; roles created
-- with SQL do not.
--
--   stockroom_owner  Owns the schema and tables. NOLOGIN: used only through
--                    SET ROLE by whoever runs migrations.
--   stockroom_app    What the Worker connects as. Not an owner, not a
--                    superuser, no BYPASSRLS, not a member of stockroom_owner.
--                    Created NOLOGIN; login is switched on by hand, with a
--                    password nobody commits (see the Step 07 notes).
DO $$
BEGIN
  IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'stockroom_owner') THEN
    CREATE ROLE stockroom_owner NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS;
  END IF;
  IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'stockroom_app') THEN
    CREATE ROLE stockroom_app NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS NOINHERIT;
  END IF;
END
$$;

-- Lets the migration runner act as the owner with SET ROLE.
GRANT stockroom_owner TO CURRENT_USER;

-- Business tables live in their own schema, owned by stockroom_owner.
CREATE SCHEMA sales AUTHORIZATION stockroom_owner;
REVOKE ALL ON SCHEMA sales FROM PUBLIC;
GRANT USAGE ON SCHEMA sales TO stockroom_app;
