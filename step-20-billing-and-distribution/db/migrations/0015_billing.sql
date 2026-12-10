-- 0015: plans, each company's plan, Stripe Checkout records and processed
-- Stripe events (step 20). Runs in every tenant database like every
-- migration, but billing is Stockroom's own record about its customers, so the
-- Worker keeps it in the SHARED database for every company, dedicated ones
-- included (src/db.ts withBillingDb). Still one row set per company, under
-- forced row-level security on org_id.
--
-- Who decides a company's plan: only our own checkout record. A Checkout
-- session is created on the server for the signed-in company (owners and
-- admins only) and its session ID is stored here with the company and plan.
-- When Stripe's webhook arrives, the company is found from THAT record, never
-- from Stripe metadata or anything a client sent.

-- The three plans. Reference data the same for every company (no org_id), so
-- no row-level security: it holds nothing about any company.
CREATE TABLE plans (
  plan_id            text    PRIMARY KEY CHECK (plan_id IN ('free', 'pro', 'team')),
  name               text    NOT NULL,
  -- Ordered free < pro < team. Background work paid for on one plan stops if
  -- the company's plan drops below it before the work runs.
  rank               integer NOT NULL UNIQUE,
  -- Usage units per calendar month (UTC). Every tool call is 1 unit; a sales
  -- report is 5 per month it covers; an import is 1 per 10 rows.
  monthly_units      integer NOT NULL CHECK (monthly_units > 0),
  -- Bulk imports write many orders: paid plans only.
  allows_imports     boolean NOT NULL,
  price_usd_cents    integer NOT NULL CHECK (price_usd_cents >= 0),
  -- The Stripe Price's lookup key (test mode), set by `npm run stripe:setup`.
  -- No Stripe IDs here: they differ per Stripe account.
  stripe_lookup_key  text    UNIQUE
);

INSERT INTO plans (plan_id, name, rank, monthly_units, allows_imports, price_usd_cents, stripe_lookup_key) VALUES
  ('free', 'Free', 0, 100,    false, 0,    NULL),
  ('pro',  'Pro',  1, 2000,   true,  1900, 'stockroom_pro_monthly'),
  ('team', 'Team', 2, 10000,  true,  7900, 'stockroom_team_monthly');

GRANT SELECT ON plans TO stockroom_app;

-- A company's current plan, as Stripe last told us. No row = Free.
CREATE TABLE company_plans (
  org_id                  text        PRIMARY KEY,
  plan_id                 text        NOT NULL REFERENCES plans (plan_id),
  status                  text        NOT NULL
                          CHECK (status IN ('active', 'trialing', 'past_due', 'canceled', 'unpaid', 'incomplete', 'incomplete_expired', 'paused')),
  stripe_customer_id      text        CHECK (length(stripe_customer_id) <= 255),
  stripe_subscription_id  text        UNIQUE CHECK (length(stripe_subscription_id) <= 255),
  -- When Stripe created the last event we applied: an older event arriving
  -- later (Stripe doesn't promise order) is ignored instead of undoing it.
  stripe_event_at         timestamptz NOT NULL,
  updated_at              timestamptz NOT NULL DEFAULT now()
);

-- Every Checkout session we created, against the company that asked for it.
CREATE TABLE checkout_sessions (
  org_id        text        NOT NULL,
  session_id    text        PRIMARY KEY CHECK (length(session_id) <= 255),
  plan_id       text        NOT NULL REFERENCES plans (plan_id) CHECK (plan_id <> 'free'),
  created_by    text        NOT NULL,
  status        text        NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'completed')),
  created_at    timestamptz NOT NULL DEFAULT now(),
  completed_at  timestamptz
);
CREATE INDEX checkout_sessions_by_company ON checkout_sessions (org_id, created_at DESC);

-- Stripe event IDs already processed, so a repeated delivery changes nothing.
CREATE TABLE stripe_events (
  org_id        text        NOT NULL,
  event_id      text        PRIMARY KEY CHECK (length(event_id) <= 255),
  type          text        NOT NULL CHECK (length(type) <= 100),
  -- applied | stale (older than what we have) | ignored (nothing to change)
  outcome       text        NOT NULL CHECK (outcome IN ('applied', 'stale', 'ignored')),
  processed_at  timestamptz NOT NULL DEFAULT now()
);

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['company_plans', 'checkout_sessions', 'stripe_events'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format(
      'CREATE POLICY tenant_isolation ON %I
         USING (org_id = current_setting(''app.tenant_id'', true))
         WITH CHECK (org_id = current_setting(''app.tenant_id'', true))', t);
    EXECUTE format('REVOKE TRUNCATE, DELETE ON %I FROM PUBLIC, stockroom_app', t);
  END LOOP;
END
$$;

GRANT SELECT, INSERT, UPDATE ON company_plans, checkout_sessions TO stockroom_app;
GRANT SELECT, INSERT ON stripe_events TO stockroom_app;

-- The webhook arrives with no signed-in user, so no company is set and the
-- policies above hide every row. These two lookups are the ONLY way past
-- them: each takes one Stripe ID and returns only the company that OUR record
-- holds for it (or NULL), nothing else. They run as the table owner
-- (SECURITY DEFINER) with a fixed search_path; the webhook then sets that
-- company with forTenant before it reads or changes anything.
CREATE FUNCTION billing_company_for_checkout(p_session_id text) RETURNS text
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public
  AS $$ SELECT org_id FROM public.checkout_sessions WHERE session_id = p_session_id $$;

CREATE FUNCTION billing_company_for_subscription(p_subscription_id text) RETURNS text
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public
  AS $$ SELECT org_id FROM public.company_plans WHERE stripe_subscription_id = p_subscription_id $$;

REVOKE ALL ON FUNCTION billing_company_for_checkout(text), billing_company_for_subscription(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION billing_company_for_checkout(text), billing_company_for_subscription(text) TO stockroom_app;

DO $$
BEGIN
  EXECUTE format('GRANT CONNECT ON DATABASE %I TO stockroom_app', current_database());
END
$$;
