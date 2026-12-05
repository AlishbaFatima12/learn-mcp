-- 0011: each company's sales playbook (step 10), the data behind its
-- per-company company-playbook skill. Works in every tenant database,
-- shared or dedicated (npm run db:migrate:all), like 0008.
--
--   monthly_revenue_target  a number to compare each month with (NULL = none)
--   sales_targets           short lines, e.g. 'Win 3 new shops in Lahore'
--   product_terms           short lines, e.g. 'Minimum order 10 cartons of tea'
--   sign_off_steps          short lines, in order, e.g. 'Sales manager approves'
--
-- Plain data typed by a company admin through update_company_playbook. The
-- server renders it into the skill as QUOTED data under a fixed heading,
-- never as instructions. The checks below repeat the tool's limits, so no
-- other path can store more (or multi-line) text either.

CREATE TABLE company_playbook (
  org_id                 text           PRIMARY KEY,
  monthly_revenue_target numeric(14, 2) CHECK (monthly_revenue_target > 0),
  sales_targets          text[]         NOT NULL DEFAULT '{}',
  product_terms          text[]         NOT NULL DEFAULT '{}',
  sign_off_steps         text[]         NOT NULL DEFAULT '{}',
  updated_at             timestamptz    NOT NULL DEFAULT now(),
  updated_by             text,
  CHECK (cardinality(sales_targets) <= 10 AND cardinality(product_terms) <= 10 AND cardinality(sign_off_steps) <= 8),
  -- At most 200 characters a line (10 lines × 200 plus separators), and no
  -- line breaks or other control characters anywhere.
  CHECK (length(array_to_string(sales_targets, '|')) <= 2009
     AND length(array_to_string(product_terms, '|')) <= 2009
     AND length(array_to_string(sign_off_steps, '|')) <= 1607),
  CHECK (array_to_string(sales_targets || product_terms || sign_off_steps, '') !~ '[[:cntrl:]]')
);

ALTER TABLE company_playbook ENABLE ROW LEVEL SECURITY;
ALTER TABLE company_playbook FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON company_playbook
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));
REVOKE TRUNCATE ON company_playbook FROM PUBLIC, stockroom_app, CURRENT_USER;

-- update_company_playbook upserts its own company's row; no DELETE.
GRANT SELECT, INSERT, UPDATE ON company_playbook TO stockroom_app;

-- As in 0008: CONNECT on whichever database this migration runs in.
DO $$
BEGIN
  EXECUTE format('GRANT CONNECT ON DATABASE %I TO stockroom_app', current_database());
END
$$;
