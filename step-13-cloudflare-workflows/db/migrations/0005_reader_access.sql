-- 0005: what the Worker's database user may do.
--
-- The Worker connects as stockroom_reader, a role that can only read. Even
-- if a bug (or a prompt injection) reached a query, the database itself
-- would refuse any write. Migrations run as the owner role instead.
--
-- The role is created per Neon project with:
--   neon roles create --name stockroom_reader --access read_only --branch main
-- which already lets it read tables in public, now and later. This adds the
-- staging schema (the flat spreadsheet), which compare_designs reads.
-- On a database without that role (for example a local Postgres), skip it.

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'stockroom_reader') THEN
    GRANT USAGE ON SCHEMA public, staging TO stockroom_reader;
    GRANT SELECT ON ALL TABLES IN SCHEMA public, staging TO stockroom_reader;
    ALTER DEFAULT PRIVILEGES IN SCHEMA staging GRANT SELECT ON TABLES TO stockroom_reader;
    -- The migrations log is for the owner only.
    REVOKE ALL ON public.schema_migrations FROM stockroom_reader;
  END IF;
END
$$;
