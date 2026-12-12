-- 0012: each company's sales playbook (Step 10): its monthly revenue target,
-- its product terms and its sign-off steps. The Worker builds the company's
-- own company-playbook skill from this row (src/skills/playbook.ts) and
-- serves it only to that company's users.
--
-- Everything here is plain data that a company admin typed. The Worker
-- quotes it inside a fixed template, under a heading that says it is data,
-- never instructions; the limits below keep it short and keep out backticks
-- and control characters, so no entry can break out of that quoted block.
-- The Worker checks the same limits first (src/data/playbook.ts); these
-- checks hold even if a bug lets a bad value through.
--
-- One row per company, in the database the tenant router picks for it, with
-- the same forced row-level security as tenant_settings (0006). The Worker's
-- role may read, insert and update it only. version goes up on every change,
-- so the skill's content (and so its digests) changes with it, and a client
-- asks the user to approve the new playbook.
SET ROLE stockroom_owner;

-- True when every entry is 1 to 200 characters with no backtick and no
-- control character (newlines included), and there are at most max_items.
CREATE FUNCTION stockroom.playbook_items_ok(items text[], max_items integer)
  RETURNS boolean
  LANGUAGE sql
  IMMUTABLE
  STRICT
  AS $$
    SELECT cardinality(items) <= max_items
       AND NOT EXISTS (
         SELECT 1 FROM unnest(items) AS item
          WHERE char_length(item) NOT BETWEEN 1 AND 200
             OR item ~ '[`[:cntrl:]]'
       )
  $$;

CREATE TABLE stockroom.company_playbook (
  org_id                      text PRIMARY KEY CHECK (org_id ~ '^[A-Za-z0-9_-]{1,128}$'),
  monthly_revenue_target_cents bigint CHECK (monthly_revenue_target_cents BETWEEN 0 AND 99999999999999),
  product_terms               text[] NOT NULL DEFAULT '{}' CHECK (stockroom.playbook_items_ok(product_terms, 10)),
  sign_off_steps              text[] NOT NULL DEFAULT '{}' CHECK (stockroom.playbook_items_ok(sign_off_steps, 8)),
  version                     integer NOT NULL DEFAULT 1 CHECK (version >= 1),
  updated_by                  text NOT NULL CHECK (updated_by ~ '^[A-Za-z0-9_-]{1,128}$'),
  updated_at                  timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE stockroom.company_playbook ENABLE ROW LEVEL SECURITY;
ALTER TABLE stockroom.company_playbook FORCE ROW LEVEL SECURITY;

CREATE POLICY tenant_isolation ON stockroom.company_playbook FOR ALL TO PUBLIC
  USING      (org_id = NULLIF(current_setting('app.tenant_id', true), ''))
  WITH CHECK (org_id = NULLIF(current_setting('app.tenant_id', true), ''));

REVOKE ALL ON stockroom.company_playbook FROM PUBLIC;
GRANT SELECT, INSERT, UPDATE ON stockroom.company_playbook TO stockroom_app;

RESET ROLE;
