-- 0005: where an enterprise company's data lives.
--
-- One new column on the tenants catalog. tier already says shared versus
-- enterprise; enterprise means a dedicated database (TENANCY.md section 2),
-- so the only thing missing is WHICH dedicated database:
--
--   database_key  a fixed short name such as 'enterprise_1'. The Worker maps
--                 it to a Hyperdrive binding through a fixed allowlist in
--                 code (src/data/database-map.ts). It is never a host,
--                 connection string or binding name.
--
-- Rules, enforced here and again by the Worker:
-- - A shared company never has a database_key.
-- - An enterprise company with no database_key is not provisioned yet: the
--   Worker refuses it rather than use the shared database. (Allowed here so
--   this migration applies to a catalog that already has enterprise rows.)
-- - Only the owner writes the catalog; the Worker's role still only reads.
SET ROLE stockroom_owner;

ALTER TABLE stockroom.tenants
  ADD COLUMN database_key text
    CHECK (database_key ~ '^[a-z][a-z0-9_]{0,31}$'),
  ADD CONSTRAINT tenants_shared_has_no_database_key
    CHECK (database_key IS NULL OR tier = 'enterprise');

RESET ROLE;
