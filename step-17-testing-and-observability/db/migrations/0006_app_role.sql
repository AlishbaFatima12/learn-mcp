-- 0006: the connector role the Worker uses, with least privilege.
--
-- Made here in SQL, not in the Neon console: a role made in the console or
-- through the API joins neon_superuser and gets BYPASSRLS, which skips every
-- row-level security policy. This one is NOBYPASSRLS, can't create anything,
-- and owns nothing, so it can't change the schema.
--
-- It has no password here (a password must never be in git). The script
-- scripts/set-app-password.mjs sets one per branch, and Hyperdrive stores it.

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'stockroom_app') THEN
    CREATE ROLE stockroom_app LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS;
  END IF;
END
$$;

-- (Neon's owner may create a role but not change these attributes later;
-- a test reads rolbypassrls and fails if it is ever true.)

GRANT CONNECT ON DATABASE neondb TO stockroom_app;
GRANT USAGE ON SCHEMA public, staging TO stockroom_app;

-- What the tools need, and nothing more:
-- read the five business tables and the flat spreadsheet (compare_designs),
-- and add orders and their lines (create_order). No UPDATE or DELETE yet.
GRANT SELECT ON categories, products, customers, orders, order_items TO stockroom_app;
GRANT SELECT ON staging.flat_sales TO stockroom_app;
GRANT INSERT ON orders, order_items TO stockroom_app;

-- Not granted: the 1NF and 2NF working tables, schema_migrations, CREATE on
-- any schema (PUBLIC lost CREATE on public in Postgres 15), and TRUNCATE.
REVOKE ALL ON public.schema_migrations FROM stockroom_app;
