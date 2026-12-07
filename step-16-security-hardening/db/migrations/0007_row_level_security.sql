-- 0007: row-level security on every business table (book lessons 19.8, 19.9).
--
-- The tools already filter by org_id. This is the second guard: the
-- database itself shows and accepts only the current company's rows, even
-- if a query forgets its filter.
--
-- The company is set per transaction by the Worker's forTenant() helper:
--   SELECT set_config('app.tenant_id', $1, true)   -- true = this transaction only
-- with $1 taken from the verified token, never from tool input.
--
-- ENABLE turns the policies on; FORCE applies them to the table's owner too,
-- so no role we connect as skips them by accident. (Roles with BYPASSRLS,
-- like Neon's console-made owner, still skip them; the Worker's role has
-- NOBYPASSRLS, see 0006.)
--
-- USING decides which rows a query may see (and update or delete);
-- WITH CHECK decides which rows it may write. Both compare org_id with the
-- company setting. current_setting(..., true) returns NULL when no company
-- is set, and org_id = NULL is never true, so a query with no company sees
-- nothing and can write nothing: it fails closed.
--
-- The policies are for all roles (no TO clause), not only the Worker's.

DO $$
DECLARE
  t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['public.categories', 'public.products', 'public.customers',
                           'public.orders', 'public.order_items', 'staging.flat_sales']
  LOOP
    EXECUTE format('ALTER TABLE %s ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %s FORCE ROW LEVEL SECURITY', t);
    EXECUTE format(
      'CREATE POLICY tenant_isolation ON %s
         USING (org_id = current_setting(''app.tenant_id'', true))
         WITH CHECK (org_id = current_setting(''app.tenant_id'', true))', t);
    -- Row-level security doesn't apply to TRUNCATE, so nobody may truncate,
    -- not even the owner (who could grant it back deliberately, in a migration).
    EXECUTE format('REVOKE TRUNCATE ON %s FROM PUBLIC, stockroom_app, CURRENT_USER', t);
  END LOOP;
END
$$;
