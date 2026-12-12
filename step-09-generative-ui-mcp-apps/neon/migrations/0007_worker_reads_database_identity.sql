-- 0007: lets the Worker check WHICH database it reached (TENANCY.md section 5).
--
-- The migration runner records, in every database it migrates, which target
-- that database is: one row in stockroom_migrations.database_identity
-- ('shared', 'enterprise_1', ...; scripts/lib/neon-migrator.ts). The tenant
-- router reads it at the start of every transaction on a dedicated database
-- and refuses to go on unless it names the company's database key, so a
-- dedicated Hyperdrive binding that points at the wrong Neon branch fails
-- closed. The connection string can't show this: every Hyperdrive binding
-- has its own generated host, and both branches are called neondb.
--
-- The Worker's role (stockroom_app) gets read access to that one-row table
-- only. The migration ledger itself (stockroom_migrations.applied) stays
-- hidden from it, and it gets no write access to anything here.
--
-- Runs as the role that runs migrations, which owns the ledger schema (it
-- is created by the runner before any migration is applied). No SET ROLE.
GRANT USAGE ON SCHEMA stockroom_migrations TO stockroom_app;
GRANT SELECT ON stockroom_migrations.database_identity TO stockroom_app;
