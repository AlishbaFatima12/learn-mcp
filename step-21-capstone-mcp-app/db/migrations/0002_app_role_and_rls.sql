-- 0002: the Worker's database role, least privilege, and row-level security
-- on every business table (book lessons 19.8 and 19.9).
--
-- stockroom_app is made in SQL, not in the Neon console: a console-made role
-- joins neon_superuser and gets BYPASSRLS. This one is NOBYPASSRLS, owns
-- nothing and can't change the schema. A role belongs to the whole Neon
-- branch, so on branch step-13 it already exists (made by an earlier step's
-- migration) and keeps its password; nothing here sets one.

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'stockroom_app') THEN
    CREATE ROLE stockroom_app LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS;
  END IF;
  -- CONNECT on whichever database this runs in (shared or dedicated).
  EXECUTE format('GRANT CONNECT ON DATABASE %I TO stockroom_app', current_database());
END
$$;

GRANT USAGE ON SCHEMA public TO stockroom_app;

-- What the tools need, and nothing more. No DELETE anywhere: a purchase order
-- is cancelled by its status, stock is corrected by a new movement, so the
-- history stays complete. No TRUNCATE (row-level security doesn't apply to it).
GRANT SELECT ON categories, suppliers, products, stock_movements, purchase_orders, purchase_order_lines,
                company_settings, company_playbook TO stockroom_app;
GRANT INSERT ON categories, suppliers, products, stock_movements, purchase_orders, purchase_order_lines TO stockroom_app;
-- Products: reorder levels and prices (managers). Suppliers: contact and notes (managers).
-- Purchase orders: status and the approval/delivery columns (the Workflow and the tools).
GRANT UPDATE (unit_cost, sale_price, reorder_point, reorder_qty, preferred_supplier_id, active) ON products TO stockroom_app;
GRANT UPDATE (contact_name, phone, email, city, lead_time_days, payment_terms, notes, active) ON suppliers TO stockroom_app;
GRANT UPDATE (status, expected_on, approval_required, decided_by, decided_at, decision_note, sent_at, received_at,
              received_by, workflow_id, reminders_sent, last_reminder_at) ON purchase_orders TO stockroom_app;
GRANT INSERT, UPDATE ON company_settings, company_playbook TO stockroom_app;
-- The identity columns' sequences, for INSERT.
GRANT USAGE ON ALL SEQUENCES IN SCHEMA public TO stockroom_app;
REVOKE ALL ON public.schema_migrations FROM stockroom_app;

-- Row-level security: USING decides which rows a query sees, WITH CHECK which
-- rows it may write. current_setting(..., true) is NULL when no company is
-- set, and org_id = NULL is never true, so a query with no company sees
-- nothing and writes nothing (fails closed). FORCE applies it to the owner too.
DO $$
DECLARE
  t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['categories', 'suppliers', 'products', 'stock_movements', 'purchase_orders',
                           'purchase_order_lines', 'company_settings', 'company_playbook']
  LOOP
    EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE public.%I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format(
      'CREATE POLICY tenant_isolation ON public.%I
         USING (org_id = current_setting(''app.tenant_id'', true))
         WITH CHECK (org_id = current_setting(''app.tenant_id'', true))', t);
    EXECUTE format('REVOKE TRUNCATE ON public.%I FROM PUBLIC, stockroom_app, CURRENT_USER', t);
  END LOOP;
END
$$;
