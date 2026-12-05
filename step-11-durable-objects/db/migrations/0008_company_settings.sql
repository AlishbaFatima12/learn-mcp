-- 0008: each company's own settings (book lesson 19.11), and a migration
-- that works in every tenant database, shared or dedicated.
--
-- Per-company rules without per-company code: the tools read these values
-- and behave differently for each company, but the code is the same.
--   currency                 shown with every amount
--   fiscal_year_start_month  1–12 (Pakistan's fiscal year starts in July)
--   large_order_threshold    orders at or above this total are flagged "large"
--
-- A company with no row gets the defaults below. Stored under the same
-- row-level security as the business tables, and cached by the Worker in
-- Workers KV under org:<orgId>:settings.

CREATE TABLE company_settings (
  org_id                  text           PRIMARY KEY,
  currency                text           NOT NULL DEFAULT 'PKR' CHECK (currency ~ '^[A-Z]{3}$'),
  fiscal_year_start_month smallint       NOT NULL DEFAULT 7 CHECK (fiscal_year_start_month BETWEEN 1 AND 12),
  large_order_threshold   numeric(14, 2) NOT NULL DEFAULT 0 CHECK (large_order_threshold >= 0),
  updated_at              timestamptz    NOT NULL DEFAULT now(),
  updated_by              text
);

ALTER TABLE company_settings ENABLE ROW LEVEL SECURITY;
ALTER TABLE company_settings FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON company_settings
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));
REVOKE TRUNCATE ON company_settings FROM PUBLIC, stockroom_app, CURRENT_USER;

-- update_company_settings upserts its own company's row; no DELETE.
GRANT SELECT, INSERT, UPDATE ON company_settings TO stockroom_app;

-- 0006 granted CONNECT on "neondb" by name. A dedicated tenant database has
-- another name, so grant it on whichever database this migration runs in.
DO $$
BEGIN
  EXECUTE format('GRANT CONNECT ON DATABASE %I TO stockroom_app', current_database());
END
$$;
