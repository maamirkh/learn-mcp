-- 0006: each company's own settings (README Prompt 5, TENANCY.md sections 4
-- and 6): currency, the month its fiscal year starts and its sales threshold.
--
-- One row per company, in the database the tenant router picks for it (the
-- shared database, or an enterprise company's own database), with the same
-- forced row-level security as every other table: a transaction sees and
-- writes only the row of the company it set. There is no shared default row
-- (book 19.11): a company without a row has no settings yet, and the Worker
-- says so instead of inventing values.
--
-- The Worker's role may read, insert and update this table only. It gets no
-- DELETE, and no write access to any other table. The WITH CHECK half of the
-- policy stops it writing a row for any company but the one it set.
-- The Worker caches a row in Workers KV under org:<orgId>:settings and clears
-- that key after every update (src/data/settings.ts).
SET ROLE stockroom_owner;

CREATE TABLE stockroom.tenant_settings (
  org_id                  text PRIMARY KEY CHECK (org_id ~ '^[A-Za-z0-9_-]{1,128}$'),
  currency                text NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
  fiscal_year_start_month smallint NOT NULL CHECK (fiscal_year_start_month BETWEEN 1 AND 12),
  sales_threshold_cents   bigint NOT NULL CHECK (sales_threshold_cents BETWEEN 0 AND 99999999999999),
  updated_by              text NOT NULL CHECK (updated_by ~ '^[A-Za-z0-9_-]{1,128}$'),
  updated_at              timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE stockroom.tenant_settings ENABLE ROW LEVEL SECURITY;
ALTER TABLE stockroom.tenant_settings FORCE ROW LEVEL SECURITY;

CREATE POLICY tenant_isolation ON stockroom.tenant_settings FOR ALL TO PUBLIC
  USING      (org_id = NULLIF(current_setting('app.tenant_id', true), ''))
  WITH CHECK (org_id = NULLIF(current_setting('app.tenant_id', true), ''));

REVOKE ALL ON stockroom.tenant_settings FROM PUBLIC;
GRANT SELECT, INSERT, UPDATE ON stockroom.tenant_settings TO stockroom_app;

RESET ROLE;
